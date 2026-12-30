package main

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/skyhook-io/radar/internal/auth"
	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// The gateway owns the login session; children run proxy mode and receive the
// identity as headers on every request. This file holds the OIDC reuse and the
// request/response hygiene that makes the passthrough trustworthy.

const returnCookieName = "radar_mc_return"

// lastClusterCookie remembers the cluster the user last visited/selected (set
// by GatewayClusterSwitcher, Path=/ so every instance shares it). The gateway
// root redirects straight into it instead of any landing page.
const lastClusterCookie = "radar_mc_last"

// newGatewayOIDC mounts Radar's own OIDC handler at the gateway root. Reusing
// internal/auth (same repository — the internal rule only blocks external
// consumers) keeps state/PKCE/flow-cookie handling identical to a standalone
// Radar, and the IdP only ever registers one callback: CallbackURL().
func newGatewayOIDC(ctx context.Context, cfg *Config) (*auth.OIDCHandler, error) {
	acfg := auth.Config{
		Mode:             "oidc",
		Secret:           cfg.AuthSecret,
		OIDCIssuer:       cfg.OIDC.Issuer,
		OIDCClientID:     cfg.OIDC.ClientID,
		OIDCClientSecret: cfg.OIDC.ClientSecret,
		OIDCRedirectURL:  cfg.CallbackURL(),
	}
	if cfg.OIDC.Scopes != "" {
		for _, part := range strings.Split(cfg.OIDC.Scopes, ",") {
			if s := strings.TrimSpace(part); s != "" {
				acfg.OIDCScopes = append(acfg.OIDCScopes, s)
			}
		}
	}
	acfg.Defaults()
	return auth.NewOIDCHandler(ctx, acfg, "")
}

// injectIdentity replaces any client-supplied identity headers with the
// gateway session's user. Stripping first is the proxy-mode contract: the
// child must never see a header the browser chose. Authorization goes too:
// the child would treat a bearer value as a forwarded Kubernetes token, and
// neither the gateway PAT nor any client-supplied credential may reach it.
func injectIdentity(r *http.Request, user *pkgauth.User) {
	r.Header.Del("X-Forwarded-User")
	r.Header.Del("X-Forwarded-Groups")
	r.Header.Del("Authorization")
	r.Header.Set("X-Forwarded-User", user.Username)
	if len(user.Groups) > 0 {
		r.Header.Set("X-Forwarded-Groups", strings.Join(user.Groups, ","))
	}
}

// stripSessionCookies removes the gateway session (and its chunks) from the
// forwarded request: children authenticate via headers only, and must not
// parse — or re-sign — a cookie they don't own.
func stripSessionCookies(r *http.Request) {
	var kept []string
	for _, c := range r.Cookies() {
		if !strings.HasPrefix(c.Name, pkgauth.DefaultCookieName) {
			kept = append(kept, c.String())
		}
	}
	if len(kept) == 0 {
		r.Header.Del("Cookie")
	} else {
		r.Header.Set("Cookie", strings.Join(kept, "; "))
	}
}

// stripSessionSetCookies drops radar_session* Set-Cookie headers from child
// responses. Proxy mode caches identity in its own session cookie; left
// alone it would overwrite the gateway's cookie in the browser (same name,
// domain and Path=/) and break the single login.
func stripSessionSetCookies(resp *http.Response) error {
	values := resp.Header.Values("Set-Cookie")
	if len(values) == 0 {
		return nil
	}
	kept := make([]string, 0, len(values))
	for _, v := range values {
		name, _, _ := strings.Cut(v, "=")
		if !strings.HasPrefix(strings.TrimSpace(name), pkgauth.DefaultCookieName) {
			kept = append(kept, v)
		}
	}
	resp.Header.Del("Set-Cookie")
	for _, v := range kept {
		resp.Header.Add("Set-Cookie", v)
	}
	return nil
}

const gatewaySessionLifetime = 12 * time.Hour

// 绝对到期时间随 SID 一同签名，续期沿用同一 SID，不从最近访问重新计时。
func newGatewaySessionID(now time.Time) string {
	return pkgauth.NewSessionID() + ":" + strconv.FormatInt(now.Add(gatewaySessionLifetime).Unix(), 10)
}

func sessionDeadline(session *pkgauth.Session) time.Time {
	id, stamp, ok := strings.Cut(session.SID, ":")
	if !ok || id == "" {
		return time.Time{}
	}
	seconds, err := strconv.ParseInt(stamp, 10, 64)
	if err != nil {
		return time.Time{}
	}
	return time.Unix(seconds, 0)
}

// authenticate 是 Cookie/PAT 共用的请求鉴权入口。Cookie 只证明用户名与会话时限；
// PAT 只证明签发用户。两者都只能使用数据库中当前且未停用的身份。
func (g *gateway) authenticate(r *http.Request, allowPAT bool) (*pkgauth.User, *pkgauth.Session) {
	var username, tokenHash string
	var session *pkgauth.Session
	bearer, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if allowPAT && strings.HasPrefix(strings.TrimSpace(bearer), patPrefix) {
		tokenHash = hashAPIToken(strings.TrimSpace(bearer))
		token, err := g.sup.repo.TokenByHash(tokenHash)
		if err != nil {
			return nil, nil
		}
		username = token.Username
	} else {
		session = pkgauth.ParseSessionCookie(r, g.secret)
		if session == nil || session.User == nil || !time.Now().Before(sessionDeadline(session)) {
			return nil, nil
		}
		username = session.User.Username
	}
	groups, err := g.sup.repo.IdentityGroups(username)
	if err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			log.Printf("[multicluster] identity lookup failed: %v", err)
		}
		return nil, nil
	}
	user := &pkgauth.User{Username: username, Groups: groups}
	if session != nil {
		session.User = user
	}
	if tokenHash != "" {
		if err := g.sup.repo.TouchToken(tokenHash); err != nil {
			debugf("[multicluster] token last-used update: %v user=%q", err, username)
		}
	}
	return user, session
}

func (g *gateway) browserSession(r *http.Request) *pkgauth.Session {
	_, session := g.authenticate(r, false)
	return session
}

// 回调只有在验证通过才签发上游会话。网关在响应首次提交前读取本次响应的 Cookie，
// 持久化身份，再替换成带绝对时限的会话。不能用回调请求随带的旧 Cookie 写身份。
func (g *gateway) handleLoginCallback(w http.ResponseWriter, r *http.Request) {
	out := &loginCallbackWriter{ResponseWriter: w, prepare: func(header http.Header) int {
		issued := (&http.Response{Header: header}).Cookies()
		synthetic := &http.Request{Header: make(http.Header), RemoteAddr: r.RemoteAddr}
		var secure bool
		for _, cookie := range issued {
			if strings.HasPrefix(cookie.Name, pkgauth.DefaultCookieName) && cookie.Value != "" && cookie.MaxAge >= 0 {
				synthetic.AddCookie(cookie)
				secure = cookie.Secure
			}
		}
		session := pkgauth.ParseSessionCookie(synthetic, g.secret)
		_ = stripSessionSetCookies(&http.Response{Header: header})
		if session == nil || session.User == nil || session.User.Username == "" {
			return http.StatusBadGateway
		}
		if err := g.recordSSOLogin(session.User); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return http.StatusForbidden
			}
			log.Printf("[multicluster] login persistence failed: %v user=%q", err, session.User.Username)
			return http.StatusServiceUnavailable
		}
		sid := newGatewaySessionID(time.Now())
		user := &pkgauth.User{Username: session.User.Username}
		for _, cookie := range pkgauth.CreateSessionCookie(user, sid, session.IDToken, g.secret, g.cookieTTL, secure) {
			header.Add("Set-Cookie", cookie.String())
		}
		return 0
	}}
	g.login.HandleCallback(out, r)
}

type loginCallbackWriter struct {
	http.ResponseWriter
	prepare            func(http.Header) int
	committed, refused bool
}

func (w *loginCallbackWriter) WriteHeader(code int) {
	if w.committed {
		return
	}
	w.committed = true
	if code == http.StatusFound || code == http.StatusSeeOther {
		if failure := w.prepare(w.Header()); failure != 0 {
			w.refused = true
			w.Header().Del("Location")
			http.Error(w.ResponseWriter, http.StatusText(failure), failure)
			return
		}
	} else {
		_ = stripSessionSetCookies(&http.Response{Header: w.Header()})
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *loginCallbackWriter) Write(p []byte) (int, error) {
	if !w.committed {
		w.WriteHeader(http.StatusOK)
	}
	if w.refused {
		return len(p), nil
	}
	return w.ResponseWriter.Write(p)
}

func (g *gateway) maybeSlide(w http.ResponseWriter, r *http.Request, session *pkgauth.Session) {
	if g.cookieTTL <= 0 || time.Until(session.ExpiresAt) >= g.cookieTTL/2 {
		return
	}
	ttl := min(g.cookieTTL, time.Until(sessionDeadline(session)))
	if ttl < time.Second || time.Until(session.ExpiresAt) >= ttl-time.Second {
		return
	}
	secure := r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" || g.sup.cfg.OIDC.Issuer != ""
	user := &pkgauth.User{Username: session.User.Username}
	for _, cookie := range pkgauth.CreateSessionCookie(user, session.SID, session.IDToken, g.secret, ttl, secure) {
		http.SetCookie(w, cookie)
	}
}

func isNavigation(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	return r.Header.Get("Sec-Fetch-Mode") == "navigate" ||
		strings.Contains(r.Header.Get("Accept"), "text/html")
}

// setReturnCookie remembers where an unauthenticated navigation was headed so
// the post-login landing (the redirect at "/") can hop back to it. Radar's OIDC
// callback always redirects to basePath+"/", so the hop lives at the gateway.
func setReturnCookie(w http.ResponseWriter, r *http.Request, target string) {
	http.SetCookie(w, &http.Cookie{
		Name:     returnCookieName,
		Value:    target,
		Path:     "/",
		MaxAge:   300,
		HttpOnly: true,
		Secure:   r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https",
		SameSite: http.SameSiteLaxMode,
	})
}

// takeReturnCookie consumes the return hop, accepting only paths inside a
// known cluster instance (no open redirect).
func takeReturnCookie(w http.ResponseWriter, r *http.Request, sup *supervisor) string {
	c, err := r.Cookie(returnCookieName)
	if err != nil || c.Value == "" {
		return ""
	}
	http.SetCookie(w, &http.Cookie{Name: returnCookieName, Path: "/", MaxAge: -1})
	target := c.Value
	if !strings.HasPrefix(target, "/c/") || strings.ContainsAny(target, "\r\n\\") {
		return ""
	}
	rest := strings.TrimPrefix(target, "/c/")
	name := rest
	if i := strings.IndexByte(rest, '/'); i >= 0 {
		name = rest[:i]
	}
	if child := sup.find(name); child == nil || child.removing.Load() {
		return ""
	}
	return target
}
