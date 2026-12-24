package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// DingTalk login: an alternative to the OIDC handler for the gateway's
// /auth/login|callback|logout routes. DingTalk's unified login is NOT standard
// OIDC (no discovery document, JSON token endpoint, no id_token), so instead
// of brokering through an external IdP the gateway speaks DingTalk's OAuth2
// dialect directly and issues the very same signed session cookie — every
// downstream consumer (identity headers, grants, admins, PATs) is IdP-agnostic.
//
// Flow (https://open.dingtalk.com — 统一授权登录):
//
//	login    → state cookie (HMAC-signed with the gateway auth secret)
//	           → 302 login.dingtalk.com/oauth2/auth (scan QR / in-app consent)
//	callback → verify state → POST /v1.0/oauth2/userAccessToken (JSON body)
//	           → GET /v1.0/contact/users/me (x-acs-dingtalk-access-token)
//	           → username = org address book email first (org_email, then
//	             contact email), personal email fallback, fail-closed
//	             when both absent → session cookie
//	logout   → clear the session cookies, back to "/"
//
// The username prefers the org address book (contacts.go: org_email, the
// DingTalk-hosted org mailbox, then the admin-maintained contact email) —
// org-maintained and stable across personal rebinds, the same precedence as
// the Feishu mode. The personal email from users/me is the fallback when the
// contacts chain yields nothing (needs the email permission on the app).
// Accounts with neither are refused rather than silently mapped to a
// different principal. Email is the same identity shape the OIDC mode
// produces, so grants/admins/PATs work unchanged.

const (
	dingtalkAuthURL     = "https://login.dingtalk.com/oauth2/auth"
	dingtalkTokenURL    = "https://api.dingtalk.com/v1.0/oauth2/userAccessToken"
	dingtalkUserInfoURL = "https://api.dingtalk.com/v1.0/contact/users/me"

	// dingtalkFlowCookie carries the CSRF state between login and callback.
	dingtalkFlowCookie = "radar_dt_flow"
	dingtalkFlowTTL    = 5 * time.Minute
)

// dingtalkHandler implements loginHandler (gateway.go). The endpoint fields
// default to the real DingTalk API and are overridden in tests only.
type dingtalkHandler struct {
	clientID     string // DingTalk AppKey
	clientSecret string // DingTalk AppSecret
	corpID       string // optional: restrict login to members of this org
	redirectURL  string // gateway CallbackURL(), registered in the DingTalk app
	secret       string // gateway auth secret: signs state + session cookies
	cookieTTL    time.Duration
	httpClient   *http.Client

	authURL     string
	tokenURL    string
	userInfoURL string

	// groupResolver maps the login's unionId to radar:<cluster>:<project>
	// groups via the contacts chain + existing-project match (main.go wires
	// it; nil in tests that don't exercise department grants). Any error is
	// fail-closed: the login proceeds with zero department groups.
	groupResolver func(unionID string) ([]string, error)

	// orgEmailResolver maps unionId to the org address book email, the
	// preferred username source (main.go wires it to contacts.orgEmail; nil
	// keeps personal email only). Errors are logged and fall back to the
	// personal email — a contacts outage must not break logins.
	orgEmailResolver func(unionID string) (string, error)
}

func newDingTalkHandler(cfg *Config) *dingtalkHandler {
	return &dingtalkHandler{
		clientID:     cfg.DingTalk.ClientID,
		clientSecret: cfg.DingTalk.ClientSecret,
		corpID:       cfg.DingTalk.CorpID,
		redirectURL:  cfg.CallbackURL(),
		secret:       cfg.AuthSecret,
		cookieTTL:    4 * time.Hour, // matches the gateway session window (main.go)
		httpClient:   &http.Client{Timeout: 10 * time.Second},
		authURL:      dingtalkAuthURL,
		tokenURL:     dingtalkTokenURL,
		userInfoURL:  dingtalkUserInfoURL,
	}
}

// HandleLogin starts the authorization-code flow. prompt=consent makes DingTalk
// show the QR/consent page on every login (no silent re-auth of a stale scan).
// With corpID set, scope gains "corpid" and the corpId parameter pins the org
// selection: DingTalk requires it to be an org the scanning user belongs to,
// so outsiders cannot authorize (the callback re-checks the returned corpId).
func (h *dingtalkHandler) HandleLogin(w http.ResponseWriter, r *http.Request) {
	state, err := randomHex(16)
	if err != nil {
		http.Error(w, "login failed: cannot generate state", http.StatusInternalServerError)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     dingtalkFlowCookie,
		Value:    state + "." + h.sign(state),
		Path:     "/auth",
		MaxAge:   int(dingtalkFlowTTL.Seconds()),
		HttpOnly: true,
		Secure:   requestSecure(r),
		SameSite: http.SameSiteLaxMode, // top-level GET redirect back from DingTalk
	})
	scope := "openid"
	if h.corpID != "" {
		scope = "openid corpid"
	}
	q := url.Values{
		"client_id":     {h.clientID},
		"redirect_uri":  {h.redirectURL},
		"response_type": {"code"},
		"scope":         {scope},
		"state":         {state},
		"prompt":        {"consent"},
	}
	if h.corpID != "" {
		q.Set("corpId", h.corpID)
	}
	http.Redirect(w, r, h.authURL+"?"+q.Encode(), http.StatusFound)
}

// HandleCallback finishes the flow: state check, code exchange, userinfo,
// session issue. Identity comes from a server-to-server TLS call (DingTalk has
// no id_token) — the same trust model as Dex's generic OAuth connector.
func (h *dingtalkHandler) HandleCallback(w http.ResponseWriter, r *http.Request) {
	if err := r.URL.Query().Get("error"); err != "" {
		http.Error(w, "DingTalk login denied: "+err, http.StatusForbidden)
		return
	}
	if !h.validState(w, r) {
		http.Error(w, "login failed: missing or invalid state (restart from /auth/login)", http.StatusBadRequest)
		return
	}
	code := r.URL.Query().Get("code")
	if code == "" {
		http.Error(w, "login failed: missing code", http.StatusBadRequest)
		return
	}
	token, err := h.exchangeCode(r, code)
	if err != nil {
		log.Printf("[multicluster] dingtalk token exchange: %v", err)
		http.Error(w, "DingTalk token exchange failed", http.StatusBadGateway)
		return
	}
	// Defense in depth: the authorize page already pins the org, but verify
	// the org actually selected at login matches the configured one.
	if h.corpID != "" && token.CorpID != h.corpID {
		log.Printf("[multicluster] dingtalk login refused: corpId %q != configured %q", token.CorpID, h.corpID)
		http.Error(w, "DingTalk login refused: account is not a member of the configured organization", http.StatusForbidden)
		return
	}
	info, err := h.fetchUserInfo(r, token.AccessToken)
	if err != nil {
		log.Printf("[multicluster] dingtalk userinfo: %v", err)
		http.Error(w, "DingTalk user info failed", http.StatusBadGateway)
		return
	}
	// Org address book first (org_email preferred, contact email next) via
	// the enterprise token: org-maintained and stable across personal
	// rebinds. The personal email from users/me is the fallback.
	var email string
	if h.orgEmailResolver != nil && info.UnionID != "" {
		orgEmail, err := h.orgEmailResolver(info.UnionID)
		if err != nil {
			log.Printf("[multicluster] dingtalk org email lookup for %s: %v (falling back to personal email)", info.UnionID, err)
		}
		email = strings.TrimSpace(orgEmail)
	}
	if email == "" {
		email = strings.TrimSpace(info.Email)
	}
	if email == "" {
		http.Error(w, "DingTalk returned no email for this account (org address book and personal email both empty). "+
			"The gateway maps username=email: grant the contacts read + 「邮箱等个人信息」 permissions to the DingTalk app, "+
			"and have the admin fill the org email in the contacts or bind a personal email.",
			http.StatusForbidden)
		return
	}
	if pkgauth.IsReservedPrincipal(email) {
		http.Error(w, "DingTalk email is a reserved Kubernetes principal", http.StatusForbidden)
		return
	}

	// Department grants are a login-time snapshot: contacts chain →
	// department codes (部门编码) of the user's departments + ancestors →
	// groups for existing same-name projects. Fail-closed on any upstream
	// failure — the session is still issued, just without department groups
	// (manual grants are unaffected). Changes take effect on the next login.
	var groups []string
	if h.groupResolver != nil && info.UnionID != "" {
		resolved, err := h.groupResolver(info.UnionID)
		if err != nil {
			log.Printf("[multicluster] dingtalk department groups for %s: %v (fail-closed: no department grants this login)", email, err)
		} else {
			groups = resolved
			sort.Strings(groups)
		}
	}

	user := &pkgauth.User{Username: email, Groups: groups}
	sid := pkgauth.NewSessionID()
	for _, c := range pkgauth.CreateSessionCookie(user, sid, "", h.secret, h.cookieTTL, requestSecure(r)) {
		http.SetCookie(w, c)
	}
	log.Printf("[multicluster] User %s authenticated (dingtalk, groups: %v)", email, groups)
	// "/" applies the radar_mc_return hop, exactly like the OIDC callback.
	http.Redirect(w, r, "/", http.StatusFound)
}

// HandleLogout clears the gateway session. There is no IdP session to end
// (DingTalk login is per-scan), so "/" bounces straight back to login.
func (h *dingtalkHandler) HandleLogout(w http.ResponseWriter, r *http.Request) {
	for _, c := range pkgauth.ClearSessionCookie(r) {
		http.SetCookie(w, c)
	}
	http.Redirect(w, r, "/", http.StatusFound)
}

// validState consumes the flow cookie and compares its signed state against
// the callback query (constant-time). Single use: the cookie is always cleared.
func (h *dingtalkHandler) validState(w http.ResponseWriter, r *http.Request) bool {
	c, err := r.Cookie(dingtalkFlowCookie)
	http.SetCookie(w, &http.Cookie{Name: dingtalkFlowCookie, Path: "/auth", MaxAge: -1})
	if err != nil || c.Value == "" {
		return false
	}
	state, sig, ok := strings.Cut(c.Value, ".")
	if !ok || state == "" || !hmac.Equal([]byte(sig), []byte(h.sign(state))) {
		return false
	}
	return hmac.Equal([]byte(state), []byte(r.URL.Query().Get("state")))
}

// dingtalkToken is the userAccessToken response. CorpID is only present when
// the authorize request asked for scope "openid corpid".
type dingtalkToken struct {
	AccessToken string `json:"accessToken"`
	CorpID      string `json:"corpId"`
}

// exchangeCode swaps the auth code for a user access token. DingTalk's token
// endpoint takes a JSON body (clientId/clientSecret/code/grantType), unlike
// OAuth2's form encoding — one of the reasons it is not OIDC-compatible.
func (h *dingtalkHandler) exchangeCode(r *http.Request, code string) (*dingtalkToken, error) {
	body, _ := json.Marshal(map[string]string{
		"clientId":     h.clientID,
		"clientSecret": h.clientSecret,
		"code":         code,
		"grantType":    "authorization_code",
	})
	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, h.tokenURL, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := h.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("token endpoint: %s: %s", resp.Status, truncate(string(raw), 256))
	}
	var out dingtalkToken
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	if out.AccessToken == "" {
		return nil, fmt.Errorf("token endpoint returned no accessToken")
	}
	return &out, nil
}

type dingtalkUserInfo struct {
	Nick    string `json:"nick"`
	UnionID string `json:"unionId"`
	OpenID  string `json:"openId"`
	Email   string `json:"email"`
}

func (h *dingtalkHandler) fetchUserInfo(r *http.Request, accessToken string) (*dingtalkUserInfo, error) {
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, h.userInfoURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-acs-dingtalk-access-token", accessToken)
	resp, err := h.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("userinfo endpoint: %s: %s", resp.Status, truncate(string(raw), 256))
	}
	var info dingtalkUserInfo
	if err := json.Unmarshal(raw, &info); err != nil {
		return nil, err
	}
	return &info, nil
}

func (h *dingtalkHandler) sign(state string) string {
	mac := hmac.New(sha256.New, []byte(h.secret))
	mac.Write([]byte(state))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// requestSecure mirrors the session-cookie Secure decision elsewhere in the
// gateway (gateway_auth.go): TLS termination may happen at a reverse proxy.
func requestSecure(r *http.Request) bool {
	return r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https"
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
