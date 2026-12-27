package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// feishuTestHandler wires a feishuHandler at a mock Feishu API. The
// token/userinfo handlers let each test drive the upstream responses; the
// real-credential end-to-end flow is left to the operator (docs/multicluster.md).
func feishuTestHandler(t *testing.T, token, userInfo http.HandlerFunc) *feishuHandler {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/token", token)
	mux.HandleFunc("/userinfo", userInfo)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	cfg := &Config{
		AuthSecret: "test-secret",
		PublicURL:  "http://localhost:9290",
		Feishu:     FeishuConfig{ClientID: "cli_app", ClientSecret: "app-secret"},
	}
	h := newFeishuHandler(cfg)
	h.tokenURL = srv.URL + "/token"
	h.userInfoURL = srv.URL + "/userinfo"
	return h
}

func feishuTokenOK(w http.ResponseWriter, r *http.Request) {
	var body map[string]string
	_ = json.NewDecoder(r.Body).Decode(&body)
	if body["client_id"] != "cli_app" || body["client_secret"] != "app-secret" ||
		body["code"] != "the-code" || body["grant_type"] != "authorization_code" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{"access_token":"user-token","token_type":"Bearer","expires_in":7200}`)
}

func feishuUserInfoOK(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer user-token" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{"code":0,"msg":"success","data":{"name":"张三","open_id":"ou_1","union_id":"on_1","tenant_key":"tenant-1","email":"zhangsan@example.com","enterprise_email":"zhangsan@corp.com"}}`)
}

// feishuLoginThenCallback runs HandleLogin, extracts state + flow cookie, and
// returns the callback request a browser would send back.
func feishuLoginThenCallback(t *testing.T, h *feishuHandler) *http.Request {
	t.Helper()
	rec := httptest.NewRecorder()
	h.HandleLogin(rec, httptest.NewRequest("GET", "/auth/login", nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("login code = %d", rec.Code)
	}
	loc, err := url.Parse(rec.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	state := loc.Query().Get("state")
	if state == "" {
		t.Fatal("login redirect carries no state")
	}
	var flow *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == feishuFlowCookie {
			flow = c
		}
	}
	if flow == nil || !strings.HasPrefix(flow.Value, state+".") {
		t.Fatalf("flow cookie missing or not bound to state: %+v", flow)
	}
	req := httptest.NewRequest("GET", "/auth/callback?code=the-code&state="+url.QueryEscape(state), nil)
	req.AddCookie(flow)
	return req
}

func feishuSessionUsername(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	req := httptest.NewRequest("GET", "/", nil)
	for _, c := range rec.Result().Cookies() {
		req.AddCookie(c)
	}
	session := pkgauth.ParseSessionCookie(req, "test-secret")
	if session == nil || session.User == nil {
		t.Fatal("no session issued")
	}
	return session.User.Username
}

func TestFeishuLoginRedirect(t *testing.T) {
	h := feishuTestHandler(t, feishuTokenOK, feishuUserInfoOK)
	rec := httptest.NewRecorder()
	h.HandleLogin(rec, httptest.NewRequest("GET", "/auth/login", nil))
	loc, _ := url.Parse(rec.Header().Get("Location"))
	if loc.Scheme != "https" || loc.Host != "accounts.feishu.cn" || loc.Path != "/open-apis/authen/v1/authorize" {
		t.Fatalf("authorize URL = %s", loc)
	}
	q := loc.Query()
	if q.Get("client_id") != "cli_app" || q.Get("redirect_uri") != "http://localhost:9290/auth/callback" ||
		q.Get("response_type") != "code" {
		t.Fatalf("authorize query = %v", q)
	}
}

func TestFeishuCallbackIssuesSession(t *testing.T) {
	h := feishuTestHandler(t, feishuTokenOK, feishuUserInfoOK)
	rec := httptest.NewRecorder()
	h.HandleCallback(rec, feishuLoginThenCallback(t, h))
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/" {
		t.Fatalf("callback code=%d location=%q", rec.Code, rec.Header().Get("Location"))
	}
	// Enterprise email wins over the personal email.
	if got := feishuSessionUsername(t, rec); got != "zhangsan@corp.com" {
		t.Fatalf("username = %q, want the enterprise email", got)
	}
	req := httptest.NewRequest("GET", "/", nil)
	for _, c := range rec.Result().Cookies() {
		req.AddCookie(c)
	}
	session := pkgauth.ParseSessionCookie(req, "test-secret")
	if len(session.User.Groups) != 0 {
		t.Fatalf("feishu identity must carry no groups without a resolver: %v", session.User.Groups)
	}
	// The flow cookie is single-use: the callback must expire it.
	for _, c := range rec.Result().Cookies() {
		if c.Name == feishuFlowCookie && c.MaxAge >= 0 {
			t.Fatalf("flow cookie not consumed: %+v", c)
		}
	}
}

// Enterprise email absent or empty → the personal email becomes username.
func TestFeishuPersonalEmailFallback(t *testing.T) {
	for _, data := range []string{
		`{"name":"张三","open_id":"ou_1","email":"zhangsan@example.com"}`,
		`{"name":"张三","open_id":"ou_1","email":"zhangsan@example.com","enterprise_email":""}`,
	} {
		h := feishuTestHandler(t, feishuTokenOK, func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, `{"code":0,"data":`+data+`}`)
		})
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, feishuLoginThenCallback(t, h))
		if rec.Code != http.StatusFound {
			t.Fatalf("code=%d body=%q", rec.Code, rec.Body.String())
		}
		if got := feishuSessionUsername(t, rec); got != "zhangsan@example.com" {
			t.Fatalf("username = %q", got)
		}
	}
}

func TestFeishuCallbackEmailRequired(t *testing.T) {
	h := feishuTestHandler(t, feishuTokenOK, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"code":0,"data":{"name":"张三","open_id":"ou_1"}}`)
	})
	rec := httptest.NewRecorder()
	h.HandleCallback(rec, feishuLoginThenCallback(t, h))
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "email") {
		t.Fatalf("code=%d body=%q", rec.Code, rec.Body.String())
	}
	for _, c := range rec.Result().Cookies() {
		if strings.HasPrefix(c.Name, pkgauth.DefaultCookieName) && c.MaxAge >= 0 {
			t.Fatalf("session issued without email: %+v", c)
		}
	}
}

func TestFeishuCallbackReservedPrincipal(t *testing.T) {
	h := feishuTestHandler(t, feishuTokenOK, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"code":0,"data":{"enterprise_email":"system:masters@example.com"}}`)
	})
	rec := httptest.NewRecorder()
	h.HandleCallback(rec, feishuLoginThenCallback(t, h))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("code = %d", rec.Code)
	}
}

func TestFeishuCallbackStateChecks(t *testing.T) {
	h := feishuTestHandler(t, feishuTokenOK, feishuUserInfoOK)
	t.Run("no cookie", func(t *testing.T) {
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, httptest.NewRequest("GET", "/auth/callback?code=the-code&state=abc", nil))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("state mismatch", func(t *testing.T) {
		req := feishuLoginThenCallback(t, h)
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, httptest.NewRequest("GET", "/auth/callback?code=the-code&state=other", nil))
		_ = req
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("tampered signature", func(t *testing.T) {
		req := feishuLoginThenCallback(t, h)
		c, _ := req.Cookie(feishuFlowCookie)
		state, _, _ := strings.Cut(c.Value, ".")
		req2 := httptest.NewRequest("GET", "/auth/callback?code=the-code&state="+state, nil)
		req2.AddCookie(&http.Cookie{Name: feishuFlowCookie, Value: state + ".forged"})
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, req2)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("denied by user", func(t *testing.T) {
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, httptest.NewRequest("GET", "/auth/callback?error=access_denied", nil))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("code = %d", rec.Code)
		}
	})
}

func TestFeishuUpstreamErrors(t *testing.T) {
	t.Run("token endpoint fails", func(t *testing.T) {
		h := feishuTestHandler(t, func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid_grant","error_description":"bad code"}`)
		}, feishuUserInfoOK)
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, feishuLoginThenCallback(t, h))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("token envelope error", func(t *testing.T) {
		h := feishuTestHandler(t, func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, `{"code":20003,"msg":"invalid code"}`)
		}, feishuUserInfoOK)
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, feishuLoginThenCallback(t, h))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("userinfo fails", func(t *testing.T) {
		h := feishuTestHandler(t, feishuTokenOK, func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusForbidden)
		})
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, feishuLoginThenCallback(t, h))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("userinfo envelope error", func(t *testing.T) {
		h := feishuTestHandler(t, feishuTokenOK, func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, `{"code":99991663,"msg":"token expired"}`)
		})
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, feishuLoginThenCallback(t, h))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("code = %d", rec.Code)
		}
	})
}

func TestFeishuLogoutClearsSession(t *testing.T) {
	h := feishuTestHandler(t, feishuTokenOK, feishuUserInfoOK)
	user := &pkgauth.User{Username: "zhangsan@corp.com"}
	req := httptest.NewRequest("GET", "/auth/logout", nil)
	for _, c := range pkgauth.CreateSessionCookie(user, pkgauth.NewSessionID(), "", "test-secret", time.Hour, false) {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	h.HandleLogout(rec, req)
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/" {
		t.Fatalf("logout code=%d location=%q", rec.Code, rec.Header().Get("Location"))
	}
	cleared := false
	for _, c := range rec.Result().Cookies() {
		if c.Name == pkgauth.DefaultCookieName && c.MaxAge < 0 {
			cleared = true
		}
	}
	if !cleared {
		t.Fatal("logout did not clear the session cookie")
	}
}

// The feishu handler must serve the gateway's /auth routes through the
// loginHandler interface (no OIDC handler involved).
func TestFeishuGatewayRoutes(t *testing.T) {
	h := feishuTestHandler(t, feishuTokenOK, feishuUserInfoOK)
	repo := newMemRepo()
	gw, err := newGateway(newSupervisor(testConfig(t), repo), "test-secret", 4*time.Hour, h)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, httptest.NewRequest("GET", "/auth/login", nil))
	if rec.Code != http.StatusFound || !strings.Contains(rec.Header().Get("Location"), "accounts.feishu.cn") {
		t.Fatalf("gateway /auth/login code=%d location=%q", rec.Code, rec.Header().Get("Location"))
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, feishuLoginThenCallback(t, h))
	if rec.Code != http.StatusFound {
		t.Fatalf("callback status=%d: %s", rec.Code, rec.Body)
	}
	r := httptest.NewRequest("GET", "/api/admins/me", nil)
	for _, c := range rec.Result().Cookies() {
		if c.Value != "" {
			r.AddCookie(c)
		}
	}
	if session := gw.browserSession(r); session == nil || session.User.Username != "zhangsan@corp.com" || time.Until(sessionDeadline(session)) < 11*time.Hour {
		t.Fatalf("gateway callback did not persist the identity or issue a bounded session: %+v", session)
	}
}

// With tenantKey configured the callback must re-check the tenant Feishu
// reports on user_info; without it any tenant may log in.
func TestFeishuTenantKeyRestriction(t *testing.T) {
	t.Run("matching tenant issues session", func(t *testing.T) {
		h := feishuTestHandler(t, feishuTokenOK, feishuUserInfoOK)
		h.tenantKey = "tenant-1"
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, feishuLoginThenCallback(t, h))
		if rec.Code != http.StatusFound {
			t.Fatalf("code = %d body=%q", rec.Code, rec.Body.String())
		}
	})
	t.Run("foreign tenant refused", func(t *testing.T) {
		h := feishuTestHandler(t, feishuTokenOK, feishuUserInfoOK)
		h.tenantKey = "tenant-other"
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, feishuLoginThenCallback(t, h))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("missing tenant_key refused", func(t *testing.T) {
		h := feishuTestHandler(t, feishuTokenOK, func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, `{"code":0,"data":{"enterprise_email":"zhangsan@corp.com"}}`)
		})
		h.tenantKey = "tenant-1"
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, feishuLoginThenCallback(t, h))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("unconfigured ignores tenant", func(t *testing.T) {
		h := feishuTestHandler(t, feishuTokenOK, feishuUserInfoOK)
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, feishuLoginThenCallback(t, h))
		if rec.Code != http.StatusFound {
			t.Fatalf("code = %d", rec.Code)
		}
	})
}

func TestFeishuConfigValidation(t *testing.T) {
	t.Run("feishu pair accepted", func(t *testing.T) {
		cfg := &Config{Feishu: FeishuConfig{ClientID: "cli_app", ClientSecret: "s"}}
		if err := cfg.applyDefaults(); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("partial pair rejected", func(t *testing.T) {
		cfg := &Config{Feishu: FeishuConfig{ClientID: "cli_app"}}
		if err := cfg.applyDefaults(); err == nil {
			t.Fatal("partial feishu pair accepted")
		}
	})
	t.Run("feishu and oidc rejected", func(t *testing.T) {
		cfg := &Config{
			OIDC:   OIDCConfig{Issuer: "http://localhost:5556/dex", ClientID: "radar", ClientSecret: "radar-secret"},
			Feishu: FeishuConfig{ClientID: "cli_app", ClientSecret: "s"},
		}
		if err := cfg.applyDefaults(); err == nil || !strings.Contains(err.Error(), "mutually exclusive") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("feishu and dingtalk rejected", func(t *testing.T) {
		cfg := &Config{
			DingTalk: DingTalkConfig{ClientID: "k", ClientSecret: "s"},
			Feishu:   FeishuConfig{ClientID: "cli_app", ClientSecret: "s"},
		}
		if err := cfg.applyDefaults(); err == nil || !strings.Contains(err.Error(), "mutually exclusive") {
			t.Fatalf("err = %v", err)
		}
	})
}
