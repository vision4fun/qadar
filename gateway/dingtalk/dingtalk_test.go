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

// dingtalkTestHandler wires a dingtalkHandler at a mock DingTalk API. The
// token/userinfo handlers let each test drive the upstream responses; the
// real-credential end-to-end flow is left to the operator (docs/multicluster.md).
func dingtalkTestHandler(t *testing.T, token, me http.HandlerFunc) *dingtalkHandler {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/token", token)
	mux.HandleFunc("/me", me)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	cfg := &Config{
		AuthSecret: "test-secret",
		PublicURL:  "http://localhost:9290",
		DingTalk:   DingTalkConfig{ClientID: "app-key", ClientSecret: "app-secret"},
	}
	h := newDingTalkHandler(cfg)
	h.tokenURL = srv.URL + "/token"
	h.userInfoURL = srv.URL + "/me"
	return h
}

func dingtalkTokenOK(w http.ResponseWriter, r *http.Request) {
	var body map[string]string
	_ = json.NewDecoder(r.Body).Decode(&body)
	if body["clientId"] != "app-key" || body["clientSecret"] != "app-secret" ||
		body["code"] != "the-code" || body["grantType"] != "authorization_code" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{"accessToken":"user-token","expireIn":7200}`)
}

func dingtalkMeOK(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("x-acs-dingtalk-access-token") != "user-token" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{"nick":"张三","unionId":"u-1","openId":"o-1","email":"zhangsan@example.com"}`)
}

// loginThenCallback runs HandleLogin, extracts state + flow cookie, and
// returns the callback request a browser would send back.
func loginThenCallback(t *testing.T, h *dingtalkHandler) *http.Request {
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
		if c.Name == dingtalkFlowCookie {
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

func TestDingTalkLoginRedirect(t *testing.T) {
	h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
	rec := httptest.NewRecorder()
	h.HandleLogin(rec, httptest.NewRequest("GET", "/auth/login", nil))
	loc, _ := url.Parse(rec.Header().Get("Location"))
	if loc.Scheme != "https" || loc.Host != "login.dingtalk.com" || loc.Path != "/oauth2/auth" {
		t.Fatalf("authorize URL = %s", loc)
	}
	q := loc.Query()
	if q.Get("client_id") != "app-key" || q.Get("redirect_uri") != "http://localhost:9290/auth/callback" ||
		q.Get("response_type") != "code" || q.Get("scope") != "openid" || q.Get("prompt") != "consent" {
		t.Fatalf("authorize query = %v", q)
	}
}

func TestDingTalkCallbackIssuesSession(t *testing.T) {
	h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
	rec := httptest.NewRecorder()
	h.HandleCallback(rec, loginThenCallback(t, h))
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/" {
		t.Fatalf("callback code=%d location=%q", rec.Code, rec.Header().Get("Location"))
	}
	// The minted cookie must parse with the gateway secret and carry the email.
	req := httptest.NewRequest("GET", "/", nil)
	for _, c := range rec.Result().Cookies() {
		req.AddCookie(c)
	}
	session := pkgauth.ParseSessionCookie(req, "test-secret")
	if session == nil || session.User == nil || session.User.Username != "zhangsan@example.com" {
		t.Fatalf("session = %+v", session)
	}
	if len(session.User.Groups) != 0 {
		t.Fatalf("dingtalk identity must carry no groups: %v", session.User.Groups)
	}
	// The flow cookie is single-use: the callback must expire it.
	for _, c := range rec.Result().Cookies() {
		if c.Name == dingtalkFlowCookie && c.MaxAge >= 0 {
			t.Fatalf("flow cookie not consumed: %+v", c)
		}
	}
}

func TestDingTalkCallbackStateChecks(t *testing.T) {
	h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
	t.Run("no cookie", func(t *testing.T) {
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, httptest.NewRequest("GET", "/auth/callback?code=the-code&state=abc", nil))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("state mismatch", func(t *testing.T) {
		req := loginThenCallback(t, h)
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, httptest.NewRequest("GET", "/auth/callback?code=the-code&state=other", nil))
		_ = req
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("tampered signature", func(t *testing.T) {
		req := loginThenCallback(t, h)
		c, _ := req.Cookie(dingtalkFlowCookie)
		state, _, _ := strings.Cut(c.Value, ".")
		req2 := httptest.NewRequest("GET", "/auth/callback?code=the-code&state="+state, nil)
		req2.AddCookie(&http.Cookie{Name: dingtalkFlowCookie, Value: state + ".forged"})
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

func TestDingTalkCallbackEmailRequired(t *testing.T) {
	h := dingtalkTestHandler(t, dingtalkTokenOK, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"nick":"张三","unionId":"u-1"}`)
	})
	rec := httptest.NewRecorder()
	h.HandleCallback(rec, loginThenCallback(t, h))
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "email") {
		t.Fatalf("code=%d body=%q", rec.Code, rec.Body.String())
	}
	for _, c := range rec.Result().Cookies() {
		if strings.HasPrefix(c.Name, pkgauth.DefaultCookieName) && c.MaxAge >= 0 {
			t.Fatalf("session issued without email: %+v", c)
		}
	}
}

func TestDingTalkCallbackReservedPrincipal(t *testing.T) {
	h := dingtalkTestHandler(t, dingtalkTokenOK, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"email":"system:masters@example.com"}`)
	})
	rec := httptest.NewRecorder()
	h.HandleCallback(rec, loginThenCallback(t, h))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("code = %d", rec.Code)
	}
}

// dingtalkNoEmailHandler wires a login whose personal email is empty plus
// the org address-book resolver backed by the contacts mock (unionId u-1).
func dingtalkNoEmailHandler(t *testing.T, m *contactsMock) *dingtalkHandler {
	t.Helper()
	h := dingtalkTestHandler(t, dingtalkTokenOK, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-acs-dingtalk-access-token") != "user-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(w, `{"nick":"张三","unionId":"u-1","openId":"o-1"}`)
	})
	h.orgEmailResolver = m.client().orgEmail
	return h
}

// The org address book is the preferred username source (org_email first,
// contact email next), even when the personal email is present; the personal
// email is the fallback when the chain yields nothing or fails. Both empty
// stays fail-closed: 403, no session.
func TestDingTalkOrgEmailPreferredLogin(t *testing.T) {
	sessionUsername := func(t *testing.T, rec *httptest.ResponseRecorder) string {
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
	t.Run("org_email wins over personal email", func(t *testing.T) {
		m := newContactsMock(t)
		m.userGetBody = `{"org_email":"zhangsan@corp.com","email":"other@corp.com"}`
		h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK) // personal zhangsan@example.com
		h.orgEmailResolver = m.client().orgEmail
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusFound {
			t.Fatalf("code=%d body=%q", rec.Code, rec.Body.String())
		}
		if got := sessionUsername(t, rec); got != "zhangsan@corp.com" {
			t.Fatalf("username = %q, want the org email", got)
		}
	})
	t.Run("contact email wins over personal email", func(t *testing.T) {
		m := newContactsMock(t)
		m.userGetBody = `{"email":"zhangsan@corp.com"}`
		h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
		h.orgEmailResolver = m.client().orgEmail
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusFound {
			t.Fatalf("code=%d body=%q", rec.Code, rec.Body.String())
		}
		if got := sessionUsername(t, rec); got != "zhangsan@corp.com" {
			t.Fatalf("username = %q, want the contact email", got)
		}
	})
	t.Run("org_email becomes username without personal email", func(t *testing.T) {
		m := newContactsMock(t)
		m.userGetBody = `{"org_email":"zhangsan@corp.com","email":"other@corp.com"}`
		h := dingtalkNoEmailHandler(t, m)
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusFound {
			t.Fatalf("code=%d body=%q", rec.Code, rec.Body.String())
		}
		if got := sessionUsername(t, rec); got != "zhangsan@corp.com" {
			t.Fatalf("username = %q", got)
		}
	})
	t.Run("personal email fallback when org empty", func(t *testing.T) {
		m := newContactsMock(t) // no org_email/email in the address book
		h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
		h.orgEmailResolver = m.client().orgEmail
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusFound {
			t.Fatalf("code=%d body=%q", rec.Code, rec.Body.String())
		}
		if got := sessionUsername(t, rec); got != "zhangsan@example.com" {
			t.Fatalf("username = %q, want the personal email", got)
		}
	})
	t.Run("personal email fallback on contacts outage", func(t *testing.T) {
		m := newContactsMock(t)
		h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
		broken := m.client()
		broken.corpTokenURL = m.srv.URL + "/nonexistent" // 404 → chain error
		h.orgEmailResolver = broken.orgEmail
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusFound {
			t.Fatalf("code=%d body=%q", rec.Code, rec.Body.String())
		}
		if got := sessionUsername(t, rec); got != "zhangsan@example.com" {
			t.Fatalf("username = %q, want the personal email", got)
		}
	})
	t.Run("both empty refused", func(t *testing.T) {
		m := newContactsMock(t)
		h := dingtalkNoEmailHandler(t, m)
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "email") {
			t.Fatalf("code=%d body=%q", rec.Code, rec.Body.String())
		}
		for _, c := range rec.Result().Cookies() {
			if strings.HasPrefix(c.Name, pkgauth.DefaultCookieName) && c.MaxAge >= 0 {
				t.Fatalf("session issued without any email: %+v", c)
			}
		}
	})
	t.Run("contacts outage without personal email refused", func(t *testing.T) {
		m := newContactsMock(t)
		h := dingtalkNoEmailHandler(t, m)
		broken := m.client()
		broken.corpTokenURL = m.srv.URL + "/nonexistent" // 404 → chain error
		h.orgEmailResolver = broken.orgEmail
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("code=%d body=%q", rec.Code, rec.Body.String())
		}
	})
	t.Run("reserved org email refused despite personal email", func(t *testing.T) {
		m := newContactsMock(t)
		m.userGetBody = `{"org_email":"system:masters@example.com"}`
		h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
		h.orgEmailResolver = m.client().orgEmail
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("code = %d", rec.Code)
		}
	})
}

func TestDingTalkUpstreamErrors(t *testing.T) {
	t.Run("token endpoint fails", func(t *testing.T) {
		h := dingtalkTestHandler(t, func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"code":"invalidParameter","message":"bad code"}`)
		}, dingtalkMeOK)
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("userinfo fails", func(t *testing.T) {
		h := dingtalkTestHandler(t, dingtalkTokenOK, func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusForbidden)
		})
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("code = %d", rec.Code)
		}
	})
}

func TestDingTalkLogoutClearsSession(t *testing.T) {
	h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
	user := &pkgauth.User{Username: "zhangsan@example.com"}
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

// The dingtalk handler must serve the gateway's /auth routes through the
// loginHandler interface (no OIDC handler involved).
func TestDingTalkGatewayRoutes(t *testing.T) {
	h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
	repo := newMemRepo()
	gw, err := newGateway(newSupervisor(testConfig(t), repo), "test-secret", 4*time.Hour, h)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, httptest.NewRequest("GET", "/auth/login", nil))
	if rec.Code != http.StatusFound || !strings.Contains(rec.Header().Get("Location"), "login.dingtalk.com") {
		t.Fatalf("gateway /auth/login code=%d location=%q", rec.Code, rec.Header().Get("Location"))
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, loginThenCallback(t, h))
	if rec.Code != http.StatusFound {
		t.Fatalf("callback status=%d: %s", rec.Code, rec.Body)
	}
	r := httptest.NewRequest("GET", "/api/admins/me", nil)
	for _, c := range rec.Result().Cookies() {
		if c.Value != "" {
			r.AddCookie(c)
		}
	}
	if session := gw.browserSession(r); session == nil || session.User.Username != "zhangsan@example.com" || time.Until(sessionDeadline(session)) < 11*time.Hour {
		t.Fatalf("gateway callback did not persist the identity or issue a bounded session: %+v", session)
	}
	if err := repo.SetUserDisabled("zhangsan@example.com", true); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, loginThenCallback(t, h))
	if rec.Code != http.StatusForbidden || rec.Header().Get("Location") != "" {
		t.Fatalf("disabled callback status=%d location=%q", rec.Code, rec.Header().Get("Location"))
	}
	for _, c := range rec.Result().Cookies() {
		if strings.HasPrefix(c.Name, pkgauth.DefaultCookieName) && c.Value != "" {
			t.Fatal("disabled callback issued a session")
		}
	}
}

// With corpId configured the authorize request must pin the org (scope
// "openid corpid" + corpId param) and the callback must re-check the org
// DingTalk reports as selected at login.
func TestDingTalkCorpIDRestriction(t *testing.T) {
	tokenWithCorp := func(corp string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"accessToken":"user-token","corpId":"`+corp+`"}`)
		}
	}
	t.Run("login pins org", func(t *testing.T) {
		h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
		h.corpID = "ding-corp-1"
		rec := httptest.NewRecorder()
		h.HandleLogin(rec, httptest.NewRequest("GET", "/auth/login", nil))
		loc, _ := url.Parse(rec.Header().Get("Location"))
		q := loc.Query()
		if q.Get("scope") != "openid corpid" || q.Get("corpId") != "ding-corp-1" {
			t.Fatalf("authorize query = %v", q)
		}
	})
	t.Run("matching org issues session", func(t *testing.T) {
		h := dingtalkTestHandler(t, tokenWithCorp("ding-corp-1"), dingtalkMeOK)
		h.corpID = "ding-corp-1"
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusFound {
			t.Fatalf("code = %d body=%q", rec.Code, rec.Body.String())
		}
	})
	t.Run("foreign org refused", func(t *testing.T) {
		h := dingtalkTestHandler(t, tokenWithCorp("ding-other"), dingtalkMeOK)
		h.corpID = "ding-corp-1"
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("missing corpId refused", func(t *testing.T) {
		h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK) // no corpId in response
		h.corpID = "ding-corp-1"
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("code = %d", rec.Code)
		}
	})
	t.Run("unconfigured ignores corpId", func(t *testing.T) {
		h := dingtalkTestHandler(t, tokenWithCorp("ding-any"), dingtalkMeOK)
		rec := httptest.NewRecorder()
		h.HandleCallback(rec, loginThenCallback(t, h))
		if rec.Code != http.StatusFound {
			t.Fatalf("code = %d", rec.Code)
		}
	})
}

func TestDingTalkConfigValidation(t *testing.T) {
	t.Run("dingtalk pair accepted", func(t *testing.T) {
		cfg := &Config{DingTalk: DingTalkConfig{ClientID: "k", ClientSecret: "s"}}
		if err := cfg.applyDefaults(); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("partial pair rejected", func(t *testing.T) {
		cfg := &Config{DingTalk: DingTalkConfig{ClientID: "k"}}
		if err := cfg.applyDefaults(); err == nil {
			t.Fatal("partial dingtalk pair accepted")
		}
	})
	t.Run("both modes rejected", func(t *testing.T) {
		cfg := &Config{
			OIDC:     OIDCConfig{Issuer: "http://localhost:5556/dex", ClientID: "radar", ClientSecret: "radar-secret"},
			DingTalk: DingTalkConfig{ClientID: "k", ClientSecret: "s"},
		}
		if err := cfg.applyDefaults(); err == nil || !strings.Contains(err.Error(), "mutually exclusive") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("neither mode rejected", func(t *testing.T) {
		cfg := &Config{}
		if err := cfg.applyDefaults(); err == nil || !strings.Contains(err.Error(), "auth-oidc-issuer") {
			t.Fatalf("err = %v", err)
		}
	})
}
