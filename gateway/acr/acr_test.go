package main

// ACR integration tests: the v3 signature against an independently computed
// golden vector, the write-only config API, and the project-scoped public
// image filtering — all against a stub ACR endpoint (no real credentials).

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// --- memRepo ACR methods (mirror pgStore semantics) -------------------------

func (m *memRepo) GetACRConfig() (acrConfig, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.acrCfg, nil
}

func (m *memRepo) SetACRConfig(cfg acrConfig) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.acrCfg = cfg
	return nil
}

func (m *memRepo) DeleteACRConfig() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.acrCfg = acrConfig{}
	return nil
}

// --- signature ---------------------------------------------------------------

// Golden vector computed with an independent implementation of the
// ACS3-HMAC-SHA256 spec (python hashlib/hmac/urllib.parse).
func TestSignAcrV3Golden(t *testing.T) {
	params := map[string]string{
		"Action":     "ListNamespace",
		"Version":    "2018-12-01",
		"InstanceId": "cri-test123",
		"PageNo":     "1",
		"PageSize":   "30",
	}
	auth, canonical := signAcrV3("GET", "/", "cr.cn-hangzhou.aliyuncs.com", params,
		"test-ak", "test-sk", "2026-12-17T00:00:00Z", "1234567890")
	wantSig := "f3d9aee446c99691a26c4524e4c96ed754021ddfe36b9b6db7346aa267225d07"
	if !strings.Contains(auth, "Signature="+wantSig) {
		t.Fatalf("authorization = %q, want signature %s\ncanonical:\n%s", auth, wantSig, canonical)
	}
	if !strings.HasPrefix(auth, "ACS3-HMAC-SHA256 Credential=test-ak,SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,") {
		t.Fatalf("authorization shape = %q", auth)
	}
	if !strings.Contains(canonical, "Action=ListNamespace&InstanceId=cri-test123&PageNo=1&PageSize=30&Version=2018-12-01") {
		t.Fatalf("canonical query not sorted/encoded:\n%s", canonical)
	}
}

func TestAcrPercentEncode(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"a b", "a%20b"},
		{"a*b", "a%2Ab"},
		{"a~b", "a~b"},
		{"a/b", "a%2Fb"},
	} {
		if got := acrPercentEncode(tc.in); got != tc.want {
			t.Errorf("acrPercentEncode(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// --- config API ---------------------------------------------------------------

func TestAcrConfigAPI(t *testing.T) {
	gw, sup, _ := testGatewayWithAdmins(t, "alice@example.com")
	repo := sup.repo.(*memRepo)

	// Unset: the view reports configured=false with no fields.
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("GET", "/api/acr/config"))
	if rec.Code != 200 {
		t.Fatalf("get code = %d body = %s", rec.Code, rec.Body.String())
	}
	var view acrConfigView
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if view.Configured {
		t.Fatal("fresh gateway reports configured")
	}

	// First PUT bootstraps alice as super admin and stores the connection.
	body := `{"region":"cn-hangzhou","instanceId":"cri-test","accessKeyId":"ak-id","accessKeySecret":"sk-secret"}`
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestWithBody("PUT", "/api/acr/config", body))
	if rec.Code != 200 {
		t.Fatalf("put code = %d body = %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "sk-secret") {
		t.Fatal("PUT response echoed the secret")
	}
	cfg, _ := repo.GetACRConfig()
	if !cfg.complete() || cfg.AccessKeySecret != "sk-secret" {
		t.Fatalf("stored cfg = %+v", cfg)
	}

	// GET never echoes the secret either.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("GET", "/api/acr/config"))
	if strings.Contains(rec.Body.String(), "sk-secret") {
		t.Fatal("GET response echoed the secret")
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if !view.Configured || view.Region != "cn-hangzhou" || view.AccessKeyID != "ak-id" {
		t.Fatalf("view = %+v", view)
	}

	// Empty secret keeps the stored one.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestWithBody("PUT", "/api/acr/config",
		`{"region":"cn-beijing","instanceId":"cri-test","accessKeyId":"ak-id"}`))
	if rec.Code != 200 {
		t.Fatalf("keep-secret put code = %d body = %s", rec.Code, rec.Body.String())
	}
	cfg, _ = repo.GetACRConfig()
	if cfg.Region != "cn-beijing" || cfg.AccessKeySecret != "sk-secret" {
		t.Fatalf("keep-secret cfg = %+v", cfg)
	}

	// Non-admins cannot read or write the connection.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/acr/config", "bob@example.com", ""))
	if rec.Code != 403 {
		t.Fatalf("bob get code = %d, want 403", rec.Code)
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("PUT", "/api/acr/config", "bob@example.com", body))
	if rec.Code != 403 {
		t.Fatalf("bob put code = %d, want 403", rec.Code)
	}

	// Invalid region is refused (it shapes the outbound endpoint).
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestWithBody("PUT", "/api/acr/config",
		`{"region":"evil.com/x","instanceId":"cri-test","accessKeyId":"ak","accessKeySecret":"sk"}`))
	if rec.Code != 400 {
		t.Fatalf("bad region code = %d, want 400", rec.Code)
	}

	// DELETE clears the connection.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("DELETE", "/api/acr/config"))
	if rec.Code != 200 {
		t.Fatalf("delete code = %d", rec.Code)
	}
	cfg, _ = repo.GetACRConfig()
	if cfg.complete() {
		t.Fatalf("cfg after delete = %+v", cfg)
	}
	// With nothing stored, an empty secret is refused.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestWithBody("PUT", "/api/acr/config",
		`{"region":"cn-hangzhou","instanceId":"cri-test","accessKeyId":"ak-id"}`))
	if rec.Code != 400 {
		t.Fatalf("no-secret put code = %d, want 400", rec.Code)
	}
}

// sessionRequestWithBody is sessionRequest (alice) with a JSON body.
func sessionRequestWithBody(method, path, body string) *http.Request {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	user := &pkgauth.User{Username: "alice@example.com", Groups: []string{"devs", "ops"}}
	for _, c := range pkgauth.CreateSessionCookie(user, newGatewaySessionID(time.Now()), "", "test-secret", time.Hour, false) {
		r.AddCookie(c)
	}
	return r
}

// --- picker drill-down API -----------------------------------------------------

// stubAcr serves the four cr actions the picker drill-down uses, counting
// hits so tests can assert every level fetches live (no cache).
func stubAcr(t *testing.T, hits *atomic.Int64) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		q := r.URL.Query()
		if !strings.HasPrefix(r.Header.Get("Authorization"), "ACS3-HMAC-SHA256 Credential=ak-id,") {
			t.Errorf("missing/odd Authorization: %q", r.Header.Get("Authorization"))
		}
		w.Header().Set("Content-Type", "application/json")
		switch q.Get("Action") {
		case "GetInstanceEndpoint":
			_, _ = w.Write([]byte(`{"IsSuccess":true,"Domains":[{"Domain":"cri-test-registry.cn-hangzhou.cr.aliyuncs.com"}]}`))
		case "ListNamespace":
			_, _ = w.Write([]byte(`{"IsSuccess":true,"Namespaces":[
				{"NamespaceName":"shop","NamespaceStatus":"NORMAL","DefaultRepoType":"PUBLIC"},
				{"NamespaceName":"infra","NamespaceStatus":"NORMAL","DefaultRepoConfiguration":{"RepoType":"PUBLIC"}},
				{"NamespaceName":"secret-team","NamespaceStatus":"NORMAL","DefaultRepoType":"PRIVATE"},
				{"NamespaceName":"other","NamespaceStatus":"NORMAL","DefaultRepoType":"PUBLIC"}
			]}`))
		case "ListRepository":
			switch q.Get("RepoNamespaceName") {
			case "shop":
				_, _ = w.Write([]byte(`{"IsSuccess":true,"Repositories":[
					{"RepoId":"crr-api","RepoName":"api","RepoNamespaceName":"shop","RepoType":"PUBLIC"},
					{"RepoId":"crr-worker","RepoName":"worker","RepoNamespaceName":"shop","RepoType":"PRIVATE"}
				]}`))
			case "infra":
				_, _ = w.Write([]byte(`{"IsSuccess":true,"Repositories":[
					{"RepoId":"crr-tool","RepoName":"tool","RepoNamespaceName":"infra","RepoType":"PUBLIC"}
				]}`))
			default:
				_, _ = w.Write([]byte(`{"IsSuccess":true,"Repositories":[
					{"RepoId":"crr-x","RepoName":"x","RepoNamespaceName":"` + q.Get("RepoNamespaceName") + `","RepoType":"PUBLIC"}
				]}`))
			}
		case "ListRepoTag":
			switch q.Get("RepoId") {
			case "crr-api":
				// Out of order on purpose: the picker wants newest first.
				// ImageUpdate as JSON numbers — the live API's form.
				_, _ = w.Write([]byte(`{"IsSuccess":true,"Images":[
					{"Tag":"v1","ImageUpdate":1000},
					{"Tag":"v3","ImageUpdate":3000},
					{"Tag":"v2","ImageUpdate":2000}
				]}`))
			default:
				_, _ = w.Write([]byte(`{"IsSuccess":true,"Images":[{"Tag":"latest","ImageUpdate":1}]}`))
			}
		default:
			t.Errorf("unexpected action %q", q.Get("Action"))
			http.Error(w, "unexpected action", 400)
		}
	}))
}

func acrTestGateway(t *testing.T, srv *httptest.Server) (*gateway, *memRepo) {
	t.Helper()
	gw, sup, _ := testGateway(t)
	repo := sup.repo.(*memRepo)
	gw.acrClientFor = func(cfg acrConfig) *acrClient {
		c := newAcrClient(cfg)
		c.endpoint = srv.URL
		c.http = srv.Client()
		return c
	}
	_ = repo.SetACRConfig(acrConfig{
		Region: "cn-hangzhou", InstanceID: "cri-test",
		AccessKeyID: "ak-id", AccessKeySecret: "sk-secret",
	})
	// Projects in cluster alpha: shop (bob is a member), infra, secret-team
	// (bob is a member of this one too — its PRIVATE ACR namespace must stay
	// invisible regardless), other.
	for _, p := range []string{"shop", "infra", "secret-team", "other"} {
		if err := repo.CreateProject("alpha", p, ""); err != nil {
			t.Fatal(err)
		}
	}
	_ = repo.SetProjectMember("alpha", "shop", "bob@example.com", roleReadonly, sourceManual)
	_ = repo.SetProjectMember("alpha", "secret-team", "bob@example.com", roleOps, sourceManual)
	return gw, repo
}

func decodeAcrNamespaces(t *testing.T, rec *httptest.ResponseRecorder) (registry string, namespaces []string, configured bool) {
	t.Helper()
	var body struct {
		Configured bool     `json:"configured"`
		Registry   string   `json:"registry"`
		Namespaces []string `json:"namespaces"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode %q: %v", rec.Body.String(), err)
	}
	return body.Registry, body.Namespaces, body.Configured
}

func decodeAcrList(t *testing.T, rec *httptest.ResponseRecorder, key string) []string {
	t.Helper()
	var body map[string][]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode %q: %v", rec.Body.String(), err)
	}
	return body[key]
}

// The live ListRepoTag carries ImageUpdate as a JSON number; other response
// forms carry it as a string. Both must decode and sort identically.
func TestAcrTagImageUpdateNumberAndString(t *testing.T) {
	var tags []acrTag
	if err := json.Unmarshal([]byte(`[{"Tag":"a","ImageUpdate":1700000000000},{"Tag":"b","ImageUpdate":"1700000000001"}]`), &tags); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if tags[0].updatedMillis() != 1700000000000 || tags[1].updatedMillis() != 1700000000001 {
		t.Fatalf("millis = %d, %d", tags[0].updatedMillis(), tags[1].updatedMillis())
	}
	if got := acrNewestTags(tags); len(got) != 2 || got[0] != "b" {
		t.Fatalf("newest = %v", got)
	}
}

func TestAcrPickerDrillDown(t *testing.T) {
	var hits atomic.Int64
	srv := stubAcr(t, &hits)
	defer srv.Close()
	gw, repo := acrTestGateway(t, srv)

	// bob: only the PUBLIC ACR namespace named after his project (shop);
	// secret-team matches a project but is PRIVATE, infra is not his.
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/acr/namespaces?cluster=alpha", "bob@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("bob code = %d body = %s", rec.Code, rec.Body.String())
	}
	registry, namespaces, configured := decodeAcrNamespaces(t, rec)
	if !configured || registry != "cri-test-registry.cn-hangzhou.cr.aliyuncs.com" {
		t.Fatalf("configured=%v registry=%q", configured, registry)
	}
	if strings.Join(namespaces, ",") != "shop" {
		t.Fatalf("bob namespaces = %v, want only shop", namespaces)
	}

	// Drill into shop: only the PUBLIC repo, then its tags newest first.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/acr/repos?cluster=alpha&namespace=shop", "bob@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("repos code = %d body = %s", rec.Code, rec.Body.String())
	}
	if got := decodeAcrList(t, rec, "repos"); strings.Join(got, ",") != "api" {
		t.Fatalf("bob repos = %v, want only api (PUBLIC repo)", got)
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/acr/tags?cluster=alpha&namespace=shop&repo=api", "bob@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("tags code = %d body = %s", rec.Code, rec.Body.String())
	}
	if got := decodeAcrList(t, rec, "tags"); strings.Join(got, ",") != "v3,v2,v1" {
		t.Fatalf("tags = %v, want newest first", got)
	}

	// Every level fetches live: a second namespaces call hits ACR again.
	first := hits.Load()
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/acr/namespaces?cluster=alpha", "bob@example.com", ""))
	if rec.Code != 200 || hits.Load() <= first {
		t.Fatalf("expected a live refetch: code=%d hits %d→%d", rec.Code, first, hits.Load())
	}

	// Out-of-scope drill-downs are refused: infra is not bob's project,
	// secret-team is PRIVATE, worker is a PRIVATE repo, ghost does not exist.
	for _, path := range []string{
		"/api/acr/repos?cluster=alpha&namespace=infra",
		"/api/acr/repos?cluster=alpha&namespace=secret-team",
		"/api/acr/tags?cluster=alpha&namespace=shop&repo=worker",
		"/api/acr/tags?cluster=alpha&namespace=shop&repo=ghost",
		"/api/acr/tags?cluster=alpha&namespace=infra&repo=tool",
	} {
		rec = httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequestAs("GET", path, "bob@example.com", ""))
		if rec.Code != 404 {
			t.Fatalf("%s: code = %d, want 404 (body %s)", path, rec.Code, rec.Body.String())
		}
	}

	// Missing drill-down parameters are a client error.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/acr/repos?cluster=alpha", "bob@example.com", ""))
	if rec.Code != 400 {
		t.Fatalf("missing namespace code = %d, want 400", rec.Code)
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/acr/tags?cluster=alpha&namespace=shop", "bob@example.com", ""))
	if rec.Code != 400 {
		t.Fatalf("missing repo code = %d, want 400", rec.Code)
	}

	// alice is a super admin: she browses the whole instance — every
	// namespace and repo, including PRIVATE ones.
	_ = repo.AddAdmin("alice@example.com")
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("GET", "/api/acr/namespaces?cluster=alpha"))
	if rec.Code != 200 {
		t.Fatalf("alice code = %d body = %s", rec.Code, rec.Body.String())
	}
	_, namespaces, _ = decodeAcrNamespaces(t, rec)
	// secret-team (PRIVATE) is now included; sorted for a stable picker.
	if strings.Join(namespaces, ",") != "infra,other,secret-team,shop" {
		t.Fatalf("alice namespaces = %v", namespaces)
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("GET", "/api/acr/repos?cluster=alpha&namespace=infra"))
	if rec.Code != 200 {
		t.Fatalf("alice infra repos code = %d body = %s", rec.Code, rec.Body.String())
	}
	if got := decodeAcrList(t, rec, "repos"); strings.Join(got, ",") != "tool" {
		t.Fatalf("alice infra repos = %v", got)
	}
	// PRIVATE repo worker and PRIVATE namespace secret-team are browsable.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("GET", "/api/acr/repos?cluster=alpha&namespace=shop"))
	if rec.Code != 200 {
		t.Fatalf("alice shop repos code = %d body = %s", rec.Code, rec.Body.String())
	}
	if got := decodeAcrList(t, rec, "repos"); strings.Join(got, ",") != "api,worker" {
		t.Fatalf("alice shop repos = %v, want PUBLIC and PRIVATE", got)
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("GET", "/api/acr/tags?cluster=alpha&namespace=shop&repo=worker"))
	if rec.Code != 200 {
		t.Fatalf("alice worker tags code = %d body = %s", rec.Code, rec.Body.String())
	}
	if got := decodeAcrList(t, rec, "tags"); strings.Join(got, ",") != "latest" {
		t.Fatalf("alice worker tags = %v", got)
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("GET", "/api/acr/repos?cluster=alpha&namespace=secret-team"))
	if rec.Code != 200 {
		t.Fatalf("alice secret-team repos code = %d body = %s", rec.Code, rec.Body.String())
	}
	if got := decodeAcrList(t, rec, "repos"); strings.Join(got, ",") != "x" {
		t.Fatalf("alice secret-team repos = %v", got)
	}

	// carol holds no project: configured, but nothing browsable.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/acr/namespaces?cluster=alpha", "carol@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("carol code = %d", rec.Code)
	}
	_, namespaces, configured = decodeAcrNamespaces(t, rec)
	if !configured || len(namespaces) != 0 {
		t.Fatalf("carol configured=%v namespaces=%v", configured, namespaces)
	}

	// Unknown cluster and anonymous callers are refused.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("GET", "/api/acr/namespaces?cluster=nope"))
	if rec.Code != 404 {
		t.Fatalf("unknown cluster code = %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, httptest.NewRequest("GET", "/api/acr/namespaces?cluster=alpha", nil))
	if rec.Code != 401 {
		t.Fatalf("anonymous code = %d", rec.Code)
	}
}

func TestAcrPickerUnconfigured(t *testing.T) {
	gw, sup, _ := testGateway(t)
	repo := sup.repo.(*memRepo)
	_ = repo.CreateProject("alpha", "shop", "")
	_ = repo.SetProjectMember("alpha", "shop", "bob@example.com", roleReadonly, sourceManual)
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/acr/namespaces?cluster=alpha", "bob@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
	}
	_, namespaces, configured := decodeAcrNamespaces(t, rec)
	if configured || len(namespaces) != 0 {
		t.Fatalf("unconfigured answer: configured=%v namespaces=%v", configured, namespaces)
	}
	// Drill-downs stay inert without a connection too.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/acr/repos?cluster=alpha&namespace=shop", "bob@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("repos code = %d body = %s", rec.Code, rec.Body.String())
	}
	if got := decodeAcrList(t, rec, "repos"); len(got) != 0 {
		t.Fatalf("unconfigured repos = %v", got)
	}
}

func TestAcrGlobalCredentials(t *testing.T) {
	const inherited = `{"region":"cn-hangzhou","instanceId":"cri-inherited"}`
	const local = `{"region":"cn-hangzhou","instanceId":"cri-local","accessKeyId":"local-key","accessKeySecret":"local-secret"}`
	global := aliyunCredentials{AccessKeyID: "startup-key", AccessKeySecret: "startup-secret"}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("InstanceId") == "cri-local" {
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]string{"Code": "NoPrivilege", "Message": r.Header.Get("Authorization")})
			return
		}
		_, _ = w.Write([]byte(`{"IsSuccess":true,"Namespaces":[]}`))
	}))
	defer srv.Close()
	g, repo := acrTestGateway(t, srv)
	g.sup.cfg.aliyun = global
	_ = repo.AddAdmin("alice@example.com")
	factory := g.acrClientFor
	var used []acrConfig
	g.acrClientFor = func(cfg acrConfig) *acrClient {
		used = append(used, cfg)
		return factory(cfg)
	}
	call := func(method, path, body string, code int) string {
		t.Helper()
		r := doJSON(g, sessionRequestWithBody(method, path, body))
		if r.Code != code {
			t.Fatalf("%s %s: %d %s", method, path, r.Code, r.Body)
		}
		return r.Body.String()
	}
	call(http.MethodPost, "/api/acr/test", inherited, http.StatusOK)
	stored, _ := repo.GetACRConfig()
	if stored.InstanceID != "cri-test" || stored.AccessKeyID != "ak-id" {
		t.Fatal("probe changed the saved override")
	}
	view := call(http.MethodPut, "/api/acr/config", inherited, http.StatusOK)
	if !strings.Contains(view, `"configured":true`) || !strings.Contains(view, `"globalAvailable":true`) || strings.Contains(view, global.AccessKeyID) || strings.Contains(view, global.AccessKeySecret) {
		t.Fatal("inheritance view is incorrect or exposes the startup credentials")
	}
	stored, _ = repo.GetACRConfig()
	if stored.InstanceID != "cri-inherited" || stored.AccessKeyID != "" || stored.AccessKeySecret != "" {
		t.Fatal("startup credentials were persisted or the target was lost")
	}
	call(http.MethodPost, "/api/acr/test", "", http.StatusOK)
	call(http.MethodPost, "/api/acr/test", `{"region":"cn-hangzhou","instanceId":"cri-inherited","accessKeyId":"startup-key"}`, http.StatusBadRequest)
	if body := call(http.MethodPost, "/api/acr/test", local, http.StatusBadGateway); !strings.Contains(body, "NoPrivilege") || strings.Contains(body, "local-key") || strings.Contains(body, "Signature=") {
		t.Fatal("upstream error was not safely redacted")
	}
	if len(used) != 3 || used[0].AccessKeyID != global.AccessKeyID || used[0].AccessKeySecret != global.AccessKeySecret ||
		used[1].AccessKeyID != global.AccessKeyID || used[2].AccessKeyID != "local-key" || used[2].AccessKeySecret != "local-secret" {
		t.Fatal("probe used the wrong credential or retried with the startup credential")
	}
}

func TestAcrTestEndpoint(t *testing.T) {
	var hits atomic.Int64
	srv := stubAcr(t, &hits)
	defer srv.Close()
	gw, repo := acrTestGateway(t, srv)
	_ = repo.AddAdmin("alice@example.com")

	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("POST", "/api/acr/test"))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("test code = %d body = %s", rec.Code, rec.Body.String())
	}

	// A failing ACR answers 502 with the upstream message.
	srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(403)
		_, _ = w.Write([]byte(`{"Code":"NoPrivilege","Message":"Access denied for this user."}`))
	})
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("POST", "/api/acr/test"))
	if rec.Code != 502 || !strings.Contains(rec.Body.String(), "NoPrivilege") {
		t.Fatalf("failing test code = %d body = %s", rec.Code, rec.Body.String())
	}

	// A submitted form is tested as-is and never persisted: the ping must
	// carry the form's instance id while the stored connection stays intact.
	var gotInstance string
	srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotInstance = r.URL.Query().Get("InstanceId")
		_, _ = w.Write([]byte(`{"IsSuccess":true,"Namespaces":[]}`))
	})
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestWithBody("POST", "/api/acr/test",
		`{"region":"cn-shanghai","instanceId":"cri-unsaved","accessKeyId":"ak-id","accessKeySecret":"sk-other"}`))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("form test code = %d body = %s", rec.Code, rec.Body.String())
	}
	if gotInstance != "cri-unsaved" {
		t.Fatalf("ping used instance %q, want the submitted cri-unsaved", gotInstance)
	}
	stored, _ := repo.GetACRConfig()
	if stored.Region != "cn-hangzhou" || stored.InstanceID != "cri-test" || stored.AccessKeySecret != "sk-secret" {
		t.Fatalf("test persisted the form: stored = %+v", stored)
	}

	// An empty secret in the form falls back to the stored one.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestWithBody("POST", "/api/acr/test",
		`{"region":"cn-hangzhou","instanceId":"cri-test","accessKeyId":"ak-id"}`))
	if rec.Code != 200 {
		t.Fatalf("keep-secret test code = %d body = %s", rec.Code, rec.Body.String())
	}

	// Invalid forms are refused without touching ACR or the store.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestWithBody("POST", "/api/acr/test",
		`{"region":"evil.com/x","instanceId":"cri-test","accessKeyId":"ak-id","accessKeySecret":"sk"}`))
	if rec.Code != 400 {
		t.Fatalf("bad region test code = %d, want 400", rec.Code)
	}

	// With nothing stored, a form without a secret is refused.
	_ = repo.DeleteACRConfig()
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestWithBody("POST", "/api/acr/test",
		`{"region":"cn-hangzhou","instanceId":"cri-test","accessKeyId":"ak-id"}`))
	if rec.Code != 400 {
		t.Fatalf("no-secret test code = %d, want 400", rec.Code)
	}

	// Non-admins cannot test either.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("POST", "/api/acr/test", "bob@example.com", ""))
	if rec.Code != 403 {
		t.Fatalf("bob test code = %d, want 403", rec.Code)
	}
}
