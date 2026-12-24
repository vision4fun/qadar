package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// feishuContactsMock stands in for the three Feishu contacts endpoints. Org
// shape (custom department IDs, department_id_type=department_id):
//
//	root("0") ── engineering(id=engineering)
//	             └── 平台组(id=tech-platform)
//	root("0") ── auto-gen-x9 (auto-generated ID, never matches a project)
//
// user ou_1 belongs to tech-platform and auto-gen-x9.
type feishuContactsMock struct {
	srv          *httptest.Server
	tokenCalls   atomic.Int64
	deptGetCalls map[string]*atomic.Int64
}

func newFeishuContactsMock(t *testing.T) *feishuContactsMock {
	t.Helper()
	m := &feishuContactsMock{deptGetCalls: map[string]*atomic.Int64{}}
	for _, id := range []string{"engineering", "tech-platform", "auto-gen-x9", "0"} {
		m.deptGetCalls[id] = &atomic.Int64{}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/tenant_token", func(w http.ResponseWriter, r *http.Request) {
		m.tokenCalls.Add(1)
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["app_id"] != "cli_app" || body["app_secret"] != "app-secret" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_, _ = io.WriteString(w, `{"code":0,"msg":"ok","tenant_access_token":"tenant-token","expire":7200}`)
	})
	mux.HandleFunc("/users/", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tenant-token" {
			_, _ = io.WriteString(w, `{"code":99991663,"msg":"invalid token"}`)
			return
		}
		// Both reads must pin the custom-ID space; the API default
		// (open_department_id) would return od-… values that never match.
		if r.URL.Query().Get("department_id_type") != "department_id" || r.URL.Query().Get("user_id_type") != "open_id" {
			_, _ = io.WriteString(w, `{"code":40004,"msg":"wrong id type"}`)
			return
		}
		if strings.TrimPrefix(r.URL.Path, "/users/") != "ou_1" {
			_, _ = io.WriteString(w, `{"code":40004,"msg":"user not found"}`)
			return
		}
		_, _ = io.WriteString(w, `{"code":0,"data":{"user":{"department_ids":["tech-platform","auto-gen-x9"]}}}`)
	})
	mux.HandleFunc("/departments/", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tenant-token" {
			_, _ = io.WriteString(w, `{"code":99991663,"msg":"invalid token"}`)
			return
		}
		if r.URL.Query().Get("department_id_type") != "department_id" {
			_, _ = io.WriteString(w, `{"code":40004,"msg":"wrong id type"}`)
			return
		}
		id := strings.TrimPrefix(r.URL.Path, "/departments/")
		if c, ok := m.deptGetCalls[id]; ok {
			c.Add(1)
		}
		parent := ""
		switch id {
		case "tech-platform":
			parent = "engineering"
		case "engineering", "auto-gen-x9":
			parent = "0"
		default:
			_, _ = io.WriteString(w, `{"code":40004,"msg":"dept not found"}`)
			return
		}
		_, _ = io.WriteString(w, `{"code":0,"data":{"department":{"department_id":"`+id+`","parent_department_id":"`+parent+`"}}}`)
	})
	m.srv = httptest.NewServer(mux)
	t.Cleanup(m.srv.Close)
	return m
}

func (m *feishuContactsMock) client() *feishuContacts {
	c := newFeishuContacts("cli_app", "app-secret")
	c.tenantTokenURL = m.srv.URL + "/tenant_token"
	c.userURL = m.srv.URL + "/users/"
	c.deptURL = m.srv.URL + "/departments/"
	return c
}

func TestFeishuDeptIdentifiersAncestorChain(t *testing.T) {
	m := newFeishuContactsMock(t)
	idents, err := m.client().deptIdentifiers("ou_1")
	if err != nil {
		t.Fatal(err)
	}
	// tech-platform → parent engineering; auto-gen-x9 is collected too (the
	// project-match filter downstream drops it); root "0" is never fetched.
	want := map[string]bool{"tech-platform": true, "engineering": true, "auto-gen-x9": true}
	if len(idents) != len(want) {
		t.Fatalf("idents = %v", idents)
	}
	for _, id := range idents {
		if !want[id] {
			t.Fatalf("unexpected identifier %q in %v", id, idents)
		}
	}
	if m.deptGetCalls["0"].Load() != 0 {
		t.Fatal("root department must not be fetched")
	}
}

func TestFeishuDeptContactsCaching(t *testing.T) {
	m := newFeishuContactsMock(t)
	c := m.client()
	for i := 0; i < 3; i++ {
		if _, err := c.deptIdentifiers("ou_1"); err != nil {
			t.Fatal(err)
		}
	}
	if m.tokenCalls.Load() != 1 {
		t.Fatalf("tenant token fetched %d times, want 1", m.tokenCalls.Load())
	}
	if m.deptGetCalls["tech-platform"].Load() != 1 || m.deptGetCalls["engineering"].Load() != 1 {
		t.Fatalf("dept entries not cached: tech-platform=%d engineering=%d",
			m.deptGetCalls["tech-platform"].Load(), m.deptGetCalls["engineering"].Load())
	}
}

func TestFeishuDeptIdentifiersForeignUser(t *testing.T) {
	m := newFeishuContactsMock(t)
	if _, err := m.client().deptIdentifiers("outsider"); err == nil {
		t.Fatal("outsider open_id must fail the chain (no user in this org)")
	}
}

// Full login flow: contacts chain + existing projects → groups in the session
// cookie, ready for syncSSOIdentity on the first authenticated request. The
// auto-generated department ID must not produce a group.
func TestFeishuLoginDepartmentGroups(t *testing.T) {
	m := newFeishuContactsMock(t)
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	_ = repo.CreateProject("alpha", "tech-platform", "")

	h := feishuTestHandler(t, feishuTokenOK, feishuUserInfoOK)
	contacts := m.client()
	h.groupResolver = func(openID string) ([]string, error) {
		idents, err := contacts.deptIdentifiers(openID)
		if err != nil {
			return nil, err
		}
		return deptProjectGroups(repo, idents, "radar:")
	}
	rec := httptest.NewRecorder()
	h.HandleCallback(rec, feishuLoginThenCallback(t, h))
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
func TestFeishuLoginContactsFailClosed(t *testing.T) {
	m := newFeishuContactsMock(t)
	h := feishuTestHandler(t, feishuTokenOK, feishuUserInfoOK)
	contacts := m.client()
	contacts.tenantTokenURL = m.srv.URL + "/nonexistent" // 404 → chain error
	h.groupResolver = func(openID string) ([]string, error) {
		return contacts.deptIdentifiers(openID)
	}
	rec := httptest.NewRecorder()
	h.HandleCallback(rec, feishuLoginThenCallback(t, h))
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
