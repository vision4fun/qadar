package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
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

// Feishu login: an alternative to the OIDC handler for the gateway's
// /auth/login|callback|logout routes. Like DingTalk, Feishu's web login is
// NOT standard OIDC (no discovery document, no id_token, {code,msg,data}
// envelopes), so the gateway speaks Feishu's OAuth2 dialect directly and
// issues the very same signed session cookie — every downstream consumer
// (identity headers, grants, admins, PATs) is IdP-agnostic.
//
// Flow (https://open.feishu.cn — 网页应用授权登录):
//
//	login    → state cookie (HMAC-signed with the gateway auth secret)
//	           → 302 accounts.feishu.cn/open-apis/authen/v1/authorize
//	callback → verify state → POST accounts.feishu.cn/oauth/v3/token (JSON)
//	           → GET open.feishu.cn/open-apis/authen/v1/user_info (Bearer)
//	           → optional tenant_key check → username = enterprise email
//	             first, personal email fallback, fail-closed when both
//	             absent → session cookie
//	logout   → clear the session cookies, back to "/"
//
// The username prefers enterprise_email (org-maintained, stable across
// personal rebinds) over email (the personal address bound to the account).
// Both fields are permission-gated (contact:user.email:readonly): when the
// app lacks the permission Feishu omits the keys entirely, so absence and
// emptiness are told apart in the refusal diagnostics. Email is the same
// identity shape the OIDC mode produces, so grants/admins/PATs work
// unchanged.

const (
	feishuAuthURL     = "https://accounts.feishu.cn/open-apis/authen/v1/authorize"
	feishuTokenURL    = "https://accounts.feishu.cn/oauth/v3/token"
	feishuUserInfoURL = "https://open.feishu.cn/open-apis/authen/v1/user_info"

	// feishuFlowCookie carries the CSRF state between login and callback.
	feishuFlowCookie = "radar_fs_flow"
	feishuFlowTTL    = 5 * time.Minute
)

// feishuHandler implements loginHandler (gateway.go). The endpoint fields
// default to the real Feishu API and are overridden in tests only.
type feishuHandler struct {
	clientID     string // Feishu AppID
	clientSecret string // Feishu AppSecret
	tenantKey    string // optional: restrict login to members of this tenant
	redirectURL  string // gateway CallbackURL(), registered in the Feishu app
	secret       string // gateway auth secret: signs state + session cookies
	cookieTTL    time.Duration
	httpClient   *http.Client

	authURL     string
	tokenURL    string
	userInfoURL string

	// groupResolver maps the login's open_id to radar:<cluster>:<project>
	// groups via the contacts chain + existing-project match (main.go wires
	// it; nil in tests that don't exercise department grants). Any error is
	// fail-closed: the login proceeds with zero department groups.
	groupResolver func(openID string) ([]string, error)
}

func newFeishuHandler(cfg *Config) *feishuHandler {
	return &feishuHandler{
		clientID:     cfg.Feishu.ClientID,
		clientSecret: cfg.Feishu.ClientSecret,
		tenantKey:    cfg.Feishu.TenantKey,
		redirectURL:  cfg.CallbackURL(),
		secret:       cfg.AuthSecret,
		cookieTTL:    4 * time.Hour, // matches the gateway session window (main.go)
		httpClient:   &http.Client{Timeout: 10 * time.Second},
		authURL:      feishuAuthURL,
		tokenURL:     feishuTokenURL,
		userInfoURL:  feishuUserInfoURL,
	}
}

// HandleLogin starts the authorization-code flow. No scope parameter: the
// default grant covers the basic identity, and the email fields on user_info
// are governed by the app's approved permissions, not the authorize scope.
func (h *feishuHandler) HandleLogin(w http.ResponseWriter, r *http.Request) {
	state, err := randomHex(16)
	if err != nil {
		http.Error(w, "login failed: cannot generate state", http.StatusInternalServerError)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     feishuFlowCookie,
		Value:    state + "." + h.sign(state),
		Path:     "/auth",
		MaxAge:   int(feishuFlowTTL.Seconds()),
		HttpOnly: true,
		Secure:   requestSecure(r),
		SameSite: http.SameSiteLaxMode, // top-level GET redirect back from Feishu
	})
	q := url.Values{
		"client_id":     {h.clientID},
		"redirect_uri":  {h.redirectURL},
		"response_type": {"code"},
		"state":         {state},
	}
	http.Redirect(w, r, h.authURL+"?"+q.Encode(), http.StatusFound)
}

// HandleCallback finishes the flow: state check, code exchange, userinfo,
// tenant gate, session issue. Identity comes from a server-to-server TLS
// call (Feishu has no id_token) — the same trust model as the DingTalk mode.
func (h *feishuHandler) HandleCallback(w http.ResponseWriter, r *http.Request) {
	if err := r.URL.Query().Get("error"); err != "" {
		http.Error(w, "Feishu login denied: "+err, http.StatusForbidden)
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
		log.Printf("[multicluster] feishu token exchange: %v", err)
		http.Error(w, "Feishu token exchange failed", http.StatusBadGateway)
		return
	}
	info, err := h.fetchUserInfo(r, token.AccessToken)
	if err != nil {
		log.Printf("[multicluster] feishu userinfo: %v", err)
		http.Error(w, "Feishu user info failed", http.StatusBadGateway)
		return
	}
	// Tenant gate: user_info reports the tenant the account authorized in;
	// outsiders (other orgs / personal accounts) are refused.
	if h.tenantKey != "" && info.TenantKey != h.tenantKey {
		log.Printf("[multicluster] feishu login refused: tenant_key %q != configured %q", info.TenantKey, h.tenantKey)
		http.Error(w, "Feishu login refused: account is not a member of the configured organization", http.StatusForbidden)
		return
	}
	email := info.username()
	if email == "" {
		// Presence diagnostics tell a permission gap (keys omitted) apart
		// from an account with no mailbox maintained (keys present, empty).
		log.Printf("[multicluster] feishu login refused: no email (enterprise_email present=%t, email present=%t)",
			info.EnterpriseEmail != nil, info.Email != nil)
		http.Error(w, "Feishu returned no email for this account (enterprise email and personal email both empty). "+
			"The gateway maps username=email: grant the 「获取用户邮箱信息」(contact:user.email:readonly) permission "+
			"to the Feishu app, and maintain the enterprise email in the admin console or bind a personal email.",
			http.StatusForbidden)
		return
	}
	if pkgauth.IsReservedPrincipal(email) {
		http.Error(w, "Feishu email is a reserved Kubernetes principal", http.StatusForbidden)
		return
	}

	// Department grants are a login-time snapshot: contacts chain →
	// custom department IDs (自定义部门ID) of the user's departments +
	// ancestors → groups for existing same-name projects. Fail-closed on
	// any upstream failure — the session is still issued, just without
	// department groups (manual grants are unaffected). Changes take effect
	// on the next login.
	var groups []string
	if h.groupResolver != nil && info.OpenID != "" {
		resolved, err := h.groupResolver(info.OpenID)
		if err != nil {
			log.Printf("[multicluster] feishu department groups for %s: %v (fail-closed: no department grants this login)", email, err)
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
	log.Printf("[multicluster] User %s authenticated (feishu, groups: %v)", email, groups)
	// "/" applies the radar_mc_return hop, exactly like the OIDC callback.
	http.Redirect(w, r, "/", http.StatusFound)
}

// HandleLogout clears the gateway session. There is no IdP session to end
// (Feishu login is per-authorization), so "/" bounces straight back to login.
func (h *feishuHandler) HandleLogout(w http.ResponseWriter, r *http.Request) {
	for _, c := range pkgauth.ClearSessionCookie(r) {
		http.SetCookie(w, c)
	}
	http.Redirect(w, r, "/", http.StatusFound)
}

// validState consumes the flow cookie and compares its signed state against
// the callback query (constant-time). Single use: the cookie is always cleared.
func (h *feishuHandler) validState(w http.ResponseWriter, r *http.Request) bool {
	c, err := r.Cookie(feishuFlowCookie)
	http.SetCookie(w, &http.Cookie{Name: feishuFlowCookie, Path: "/auth", MaxAge: -1})
	if err != nil || c.Value == "" {
		return false
	}
	state, sig, ok := strings.Cut(c.Value, ".")
	if !ok || state == "" || !hmac.Equal([]byte(sig), []byte(h.sign(state))) {
		return false
	}
	return hmac.Equal([]byte(state), []byte(r.URL.Query().Get("state")))
}

// feishuToken models the token response. The v3 endpoint answers with flat
// OAuth2 fields; older v2-style envelopes (code + flat fields) parse too.
// Non-zero code or an error field means the exchange failed.
type feishuToken struct {
	AccessToken      string `json:"access_token"`
	Code             int    `json:"code"`
	Error            string `json:"error"`
	ErrorDescription string `json:"error_description"`
	Msg              string `json:"msg"`
}

// exchangeCode swaps the auth code for a user access token. The token
// endpoint takes a JSON body (grant_type/client_id/client_secret/code),
// unlike OAuth2's form encoding — one of the reasons it is not OIDC-compatible.
func (h *feishuHandler) exchangeCode(r *http.Request, code string) (*feishuToken, error) {
	body, _ := json.Marshal(map[string]string{
		"grant_type":    "authorization_code",
		"client_id":     h.clientID,
		"client_secret": h.clientSecret,
		"code":          code,
		"redirect_uri":  h.redirectURL,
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
	var out feishuToken
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	if out.Code != 0 || out.Error != "" {
		return nil, fmt.Errorf("token endpoint: code %d: %s %s", out.Code, out.Error, out.ErrorDescription+out.Msg)
	}
	if out.AccessToken == "" {
		return nil, fmt.Errorf("token endpoint returned no access_token")
	}
	return &out, nil
}

// feishuUserInfo is the user_info data payload. Email and EnterpriseEmail
// are pointers: Feishu omits the keys when the app lacks the email
// permission, which must read differently from "present but empty".
type feishuUserInfo struct {
	Name            string  `json:"name"`
	OpenID          string  `json:"open_id"`
	UnionID         string  `json:"union_id"`
	UserID          string  `json:"user_id"`
	TenantKey       string  `json:"tenant_key"`
	Email           *string `json:"email"`
	EnterpriseEmail *string `json:"enterprise_email"`
}

// username picks the login principal: enterprise email first (org-maintained,
// stable), personal email as fallback; "" when neither is usable.
func (i *feishuUserInfo) username() string {
	if i.EnterpriseEmail != nil && strings.TrimSpace(*i.EnterpriseEmail) != "" {
		return strings.TrimSpace(*i.EnterpriseEmail)
	}
	if i.Email != nil {
		return strings.TrimSpace(*i.Email)
	}
	return ""
}

func (h *feishuHandler) fetchUserInfo(r *http.Request, accessToken string) (*feishuUserInfo, error) {
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, h.userInfoURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	resp, err := h.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("userinfo endpoint: %s: %s", resp.Status, truncate(string(raw), 256))
	}
	var env struct {
		Code int            `json:"code"`
		Msg  string         `json:"msg"`
		Data feishuUserInfo `json:"data"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, err
	}
	if env.Code != 0 {
		return nil, fmt.Errorf("userinfo endpoint: code %d: %s", env.Code, env.Msg)
	}
	return &env.Data, nil
}

func (h *feishuHandler) sign(state string) string {
	mac := hmac.New(sha256.New, []byte(h.secret))
	mac.Write([]byte(state))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}
