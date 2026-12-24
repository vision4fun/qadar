package main

import (
	"context"
	"net/http"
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

// maybeSlideSession mirrors Radar's sliding TTL: re-issue the gateway cookie
// past half-life so an active user isn't logged out mid-work. The gateway has
// no Authenticate middleware of its own, so this is the only place it happens.
func maybeSlideSession(w http.ResponseWriter, r *http.Request, session *pkgauth.Session, secret string, ttl time.Duration) {
	remaining := time.Until(session.ExpiresAt)
	if remaining >= ttl/2 && remaining <= ttl {
		return
	}
	sid := session.SID
	if sid == "" {
		sid = pkgauth.NewSessionID()
	}
	secure := r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https"
	for _, c := range pkgauth.CreateSessionCookie(session.User, sid, session.IDToken, secret, ttl, secure) {
		http.SetCookie(w, c)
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
	if sup.find(name) == nil {
		return ""
	}
	return target
}
