package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// contactsMock stands in for the four DingTalk contacts endpoints. Org shape:
//
//	root(1) ── engineering(10, code=engineering)
//	           ├── 平台组(100, code=tech-platform; a stale source_identifier
//	           │        must be ignored — the mapping key is the dept code)
//	           └── 行政组(200, no code)
//
// user u-1 belongs to dept 100 and 200.
type contactsMock struct {
	srv          *httptest.Server
	tokenCalls   atomic.Int64
	deptGetCalls map[string]*atomic.Int64
	// userGetBody overrides the /userget result JSON (orgEmail tests).
	userGetBody string
}

func newContactsMock(t *testing.T) *contactsMock {
	t.Helper()
	m := &contactsMock{deptGetCalls: map[string]*atomic.Int64{}}
	for _, id := range []string{"10", "100", "200"} {
		m.deptGetCalls[id] = &atomic.Int64{}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/corptoken", func(w http.ResponseWriter, r *http.Request) {
		m.tokenCalls.Add(1)
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["appKey"] != "app-key" || body["appSecret"] != "app-secret" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_, _ = io.WriteString(w, `{"accessToken":"corp-token","expireIn":7200}`)
	})
	mux.HandleFunc("/getbyunionid", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("access_token") != "corp-token" {
			_, _ = io.WriteString(w, `{"errcode":40014,"errmsg":"invalid token"}`)
			return
		}
		if r.FormValue("unionid") != "u-1" {
			_, _ = io.WriteString(w, `{"errcode":60121,"errmsg":"user not found"}`)
			return
		}
		_, _ = io.WriteString(w, `{"errcode":0,"errmsg":"ok","result":{"userid":"user-1"}}`)
	})
	mux.HandleFunc("/userget", func(w http.ResponseWriter, r *http.Request) {
		if r.FormValue("userid") != "user-1" {
			_, _ = io.WriteString(w, `{"errcode":60121,"errmsg":"user not found"}`)
			return
		}
		body := m.userGetBody
		if body == "" {
			body = `{"dept_id_list":[100,200]}`
		}
		_, _ = io.WriteString(w, `{"errcode":0,"errmsg":"ok","result":`+body+`}`)
	})
	mux.HandleFunc("/deptget", func(w http.ResponseWriter, r *http.Request) {
		id := r.FormValue("dept_id")
		if c, ok := m.deptGetCalls[id]; ok {
			c.Add(1)
		}
		switch id {
		case "100":
			_, _ = io.WriteString(w, `{"errcode":0,"result":{"dept_id":100,"name":"平台组","parent_id":10,"code":"tech-platform","source_identifier":"legacy-ignored"}}`)
		case "200":
			_, _ = io.WriteString(w, `{"errcode":0,"result":{"dept_id":200,"name":"行政组","parent_id":1}}`)
		case "10":
			_, _ = io.WriteString(w, `{"errcode":0,"result":{"dept_id":10,"name":"技术部","parent_id":1,"code":"engineering"}}`)
		default:
			_, _ = io.WriteString(w, `{"errcode":60003,"errmsg":"dept not found"}`)
		}
	})
	m.srv = httptest.NewServer(mux)
	t.Cleanup(m.srv.Close)
	return m
}

func (m *contactsMock) client() *dingtalkContacts {
	c := newDingTalkContacts("app-key", "app-secret")
	c.corpTokenURL = m.srv.URL + "/corptoken"
	c.getByUnionURL = m.srv.URL + "/getbyunionid"
	c.userGetURL = m.srv.URL + "/userget"
	c.deptGetURL = m.srv.URL + "/deptget"
	return c
}

func TestDeptIdentifiersAncestorChain(t *testing.T) {
	m := newContactsMock(t)
	idents, err := m.client().deptIdentifiers("u-1")
	if err != nil {
		t.Fatal(err)
	}
	// dept 100 → tech-platform (its source_identifier must NOT leak in),
	// parent 10 → engineering; dept 200 has no code and root(1) is never
	// fetched.
	want := map[string]bool{"tech-platform": true, "engineering": true}
	if len(idents) != len(want) {
		t.Fatalf("idents = %v", idents)
	}
	for _, id := range idents {
		if !want[id] {
			t.Fatalf("unexpected identifier %q in %v", id, idents)
		}
	}
}

func TestDeptContactsCaching(t *testing.T) {
	m := newContactsMock(t)
	c := m.client()
	for i := 0; i < 3; i++ {
		if _, err := c.deptIdentifiers("u-1"); err != nil {
			t.Fatal(err)
		}
	}
	if m.tokenCalls.Load() != 1 {
		t.Fatalf("corp token fetched %d times, want 1", m.tokenCalls.Load())
	}
	if m.deptGetCalls["100"].Load() != 1 || m.deptGetCalls["10"].Load() != 1 {
		t.Fatalf("dept entries not cached: 100=%d 10=%d", m.deptGetCalls["100"].Load(), m.deptGetCalls["10"].Load())
	}
}

func TestDeptIdentifiersForeignUser(t *testing.T) {
	m := newContactsMock(t)
	if _, err := m.client().deptIdentifiers("outsider"); err == nil {
		t.Fatal("outsider unionId must fail the chain (no userid in this org)")
	}
}

// orgEmail: org_email wins over the admin-maintained contact email; an
// outsider's unionId fails the chain (no userid in this org).
func TestOrgEmail(t *testing.T) {
	t.Run("org_email preferred", func(t *testing.T) {
		m := newContactsMock(t)
		m.userGetBody = `{"org_email":"zhangsan@corp.com","email":"other@corp.com"}`
		got, err := m.client().orgEmail("u-1")
		if err != nil || got != "zhangsan@corp.com" {
			t.Fatalf("orgEmail = %q, err = %v", got, err)
		}
	})
	t.Run("contact email fallback", func(t *testing.T) {
		m := newContactsMock(t)
		m.userGetBody = `{"email":"zhangsan@corp.com"}`
		got, err := m.client().orgEmail("u-1")
		if err != nil || got != "zhangsan@corp.com" {
			t.Fatalf("orgEmail = %q, err = %v", got, err)
		}
	})
	t.Run("both empty", func(t *testing.T) {
		m := newContactsMock(t)
		// Absent fields (permission gap) and present-but-empty fields both
		// error with the presence diagnostics in the message.
		if _, err := m.client().orgEmail("u-1"); err == nil {
			t.Fatal("absent email fields must error")
		}
		m.userGetBody = `{"org_email":"","email":""}`
		if _, err := m.client().orgEmail("u-1"); err == nil {
			t.Fatal("empty email fields must error")
		}
	})
	t.Run("foreign user fails", func(t *testing.T) {
		m := newContactsMock(t)
		if _, err := m.client().orgEmail("outsider"); err == nil {
			t.Fatal("outsider unionId must fail the orgEmail chain")
		}
	})
}

func TestDeptProjectGroups(t *testing.T) {
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	_ = repo.AddCluster(ClusterRecord{Name: "beta", Kubeconfig: minimalKubeconfig})
	_ = repo.CreateProject("alpha", "tech-platform", "")
	_ = repo.CreateProject("beta", "tech-platform", "")
	_ = repo.CreateProject("alpha", "other", "")

	groups, err := deptProjectGroups(repo, []string{"tech-platform", "engineering", "中文标识"}, "radar:")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{"radar:alpha:tech-platform": true, "radar:beta:tech-platform": true}
	if len(groups) != len(want) {
		t.Fatalf("groups = %v", groups)
	}
	for _, g := range groups {
		if !want[g] {
			t.Fatalf("unexpected group %q", g)
		}
	}
	// The groups must parse as readonly memberships via the existing seam.
	desired := parseSSOGroups(groups, "radar:")
	if len(desired) != 2 {
		t.Fatalf("desired = %v", desired)
	}
	for _, role := range desired {
		if role != roleReadonly {
			t.Fatalf("department mapping must be readonly, got %q", role)
		}
	}
	// No identifiers / no prefix → nothing, no store hit needed.
	if g, _ := deptProjectGroups(repo, nil, "radar:"); len(g) != 0 {
		t.Fatalf("empty idents produced %v", g)
	}
}

// Full login flow: contacts chain + existing projects → groups in the session
// cookie, ready for syncSSOIdentity on the first authenticated request.
func TestDingTalkLoginDepartmentGroups(t *testing.T) {
	m := newContactsMock(t)
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	_ = repo.CreateProject("alpha", "tech-platform", "")

	h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
	contacts := m.client()
	h.groupResolver = func(unionID string) ([]string, error) {
		idents, err := contacts.deptIdentifiers(unionID)
		if err != nil {
			return nil, err
		}
		return deptProjectGroups(repo, idents, "radar:")
	}
	rec := httptest.NewRecorder()
	h.HandleCallback(rec, loginThenCallback(t, h))
	if rec.Code != http.StatusFound {
		t.Fatalf("code=%d body=%q", rec.Code, rec.Body.String())
	}
	req := httptest.NewRequest("GET", "/", nil)
	for _, c := range rec.Result().Cookies() {
		req.AddCookie(c)
	}
	session := pkgauth.ParseSessionCookie(req, "test-secret")
	if session == nil || session.User == nil {
		t.Fatal("no session")
	}
	if len(session.User.Groups) != 1 || session.User.Groups[0] != "radar:alpha:tech-platform" {
		t.Fatalf("groups = %v", session.User.Groups)
	}
}

// Fail-closed: contacts outage must not block login, only drop dept groups.
func TestDingTalkLoginContactsFailClosed(t *testing.T) {
	m := newContactsMock(t)
	h := dingtalkTestHandler(t, dingtalkTokenOK, dingtalkMeOK)
	contacts := m.client()
	contacts.corpTokenURL = m.srv.URL + "/nonexistent" // 404 → chain error
	h.groupResolver = func(unionID string) ([]string, error) {
		return contacts.deptIdentifiers(unionID)
	}
	rec := httptest.NewRecorder()
	h.HandleCallback(rec, loginThenCallback(t, h))
	if rec.Code != http.StatusFound {
		t.Fatalf("contacts outage blocked login: code=%d", rec.Code)
	}
	req := httptest.NewRequest("GET", "/", nil)
	for _, c := range rec.Result().Cookies() {
		req.AddCookie(c)
	}
	session := pkgauth.ParseSessionCookie(req, "test-secret")
	if session == nil || session.User == nil || len(session.User.Groups) != 0 {
		t.Fatalf("fail-closed must yield zero groups: %+v", session)
	}
}
