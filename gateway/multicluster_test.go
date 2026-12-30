package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	pkgauth "github.com/skyhook-io/radar/pkg/auth"
	"github.com/skyhook-io/radar/pkg/traffic"
	appsv1 "k8s.io/api/apps/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

func writeTemp(t *testing.T, name, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestResolvePostgresDSN(t *testing.T) {
	const (
		user     = "user@tenant:radar+ test"
		password = " fixture p@ss:/?#%'\\="
		database = "radar/tenant?db#%"
		flagDSN  = "host=flag.example dbname=radar"
		envDSN   = "postgres://env.example/radar"
	)
	for _, key := range []string{"HOST", "PORT", "USER", "PASSWORD", "DATABASE", "SSLMODE"} {
		t.Setenv(postgresEnvPrefix+key, "")
	}
	t.Setenv(postgresDSNEnv, "")

	resolve := func(t *testing.T, args ...string) (string, error) {
		t.Helper()
		fs := flag.NewFlagSet("test", flag.ContinueOnError)
		fs.String("postgres-dsn", "", postgresDSNFlagHelp)
		if err := fs.Parse(args); err != nil {
			t.Fatal(err)
		}
		return resolvePostgresDSN(fs)
	}

	t.Run("missing", func(t *testing.T) {
		if _, err := resolve(t); err == nil || !strings.Contains(err.Error(), "PostgreSQL configuration is required") {
			t.Fatalf("expected missing PostgreSQL configuration, got %v", err)
		}
	})
	t.Run("partial", func(t *testing.T) {
		t.Setenv("RADAR_POSTGRES_PASSWORD", password)
		_, err := resolve(t)
		if err == nil || !strings.Contains(err.Error(), "RADAR_POSTGRES_HOST, RADAR_POSTGRES_USER, RADAR_POSTGRES_DATABASE") || strings.Contains(err.Error(), password) {
			t.Fatal("expected required variable names without credential values")
		}
	})
	t.Run("precedence", func(t *testing.T) {
		t.Setenv("RADAR_POSTGRES_PORT", "invalid")
		t.Setenv(postgresDSNEnv, envDSN)
		if got, err := resolve(t, "--postgres-dsn", flagDSN); err != nil || got != flagDSN {
			t.Fatal("explicit DSN must win over both environment forms")
		}
		if got, err := resolve(t); err != nil || got != envDSN {
			t.Fatal("complete DSN environment variable must win over incomplete split configuration")
		}
		if _, err := resolve(t, "--postgres-dsn="); err == nil || !strings.Contains(err.Error(), "must not be empty") {
			t.Fatal("an explicitly empty DSN must not fall back to environment values")
		}
	})

	t.Setenv("RADAR_POSTGRES_HOST", "db.example")
	t.Setenv("RADAR_POSTGRES_USER", user)
	t.Setenv("RADAR_POSTGRES_PASSWORD", password)
	t.Setenv("RADAR_POSTGRES_DATABASE", database)
	t.Run("defaults and escaping", func(t *testing.T) {
		dsn, err := resolve(t)
		if err != nil {
			t.Fatal(err)
		}
		cfg, err := pgx.ParseConfig(dsn)
		if err != nil {
			t.Fatal("pgx rejected the generated DSN")
		}
		if cfg.Host != "db.example" || cfg.Port != 5432 || cfg.User != user || cfg.Password != password || cfg.Database != database || cfg.TLSConfig == nil || len(cfg.Fallbacks) != 0 {
			t.Fatal("pgx did not recover the original fields or the default port and TLS settings")
		}
	})
	t.Run("IPv6 and child schema", func(t *testing.T) {
		t.Setenv("RADAR_POSTGRES_HOST", "[2001:db8::1]")
		t.Setenv("RADAR_POSTGRES_PORT", "55432")
		t.Setenv("RADAR_POSTGRES_SSLMODE", "disable")
		dsn, err := resolve(t)
		if err != nil {
			t.Fatal(err)
		}
		dsn, err = timelineChildDSN(dsn, "radar_tl_test")
		if err != nil {
			t.Fatal(err)
		}
		cfg, err := pgx.ParseConfig(dsn)
		if err != nil || cfg.Host != "2001:db8::1" || cfg.Port != 55432 || cfg.Password != password || cfg.Database != database || cfg.TLSConfig != nil || cfg.RuntimeParams["search_path"] != "radar_tl_test" {
			t.Fatal("child DSN did not retain IPv6, connection fields and its schema")
		}
	})
	for _, tc := range []struct{ key, value string }{
		{"RADAR_POSTGRES_HOST", "db.example:5432"},
		{"RADAR_POSTGRES_PORT", "0"},
		{"RADAR_POSTGRES_PORT", "65536"},
		{"RADAR_POSTGRES_PORT", "not-a-port"},
		{"RADAR_POSTGRES_SSLMODE", "invalid"},
	} {
		t.Run(tc.key+"/"+tc.value, func(t *testing.T) {
			t.Setenv(tc.key, tc.value)
			_, err := resolve(t)
			if err == nil || !strings.Contains(err.Error(), tc.key) || strings.Contains(err.Error(), password) {
				t.Fatal("expected a validation error naming the variable without credential values")
			}
		})
	}
}

func TestLoadAliyunCredentialsFromEnv(t *testing.T) {
	const fixtureID, fixtureSecret = "fixture-id", "fixture-secret"
	for _, tc := range []struct {
		name, id, secret string
		invalid          bool
	}{
		{"disabled", "", "", false},
		{"configured", fixtureID, fixtureSecret, false},
		{"missing secret", fixtureID, "", true},
		{"missing ID", "", fixtureSecret, true},
		{"invalid ID", " " + fixtureID, fixtureSecret, true},
		{"invalid secret", fixtureID, fixtureSecret + "\n", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv(aliyunAccessKeyIDEnv, tc.id)
			t.Setenv(aliyunAccessKeySecretEnv, tc.secret)
			key, err := loadAliyunCredentialsFromEnv()
			if !tc.invalid {
				if err != nil || key != (aliyunCredentials{AccessKeyID: tc.id, AccessKeySecret: tc.secret}) {
					t.Fatal("valid credential configuration rejected")
				}
				return
			}
			if err == nil || key != (aliyunCredentials{}) || strings.Contains(err.Error(), fixtureID) || strings.Contains(err.Error(), fixtureSecret) {
				t.Fatal("invalid credential configuration accepted or exposed its values")
			}
		})
	}
}

const minimalKubeconfig = `apiVersion: v1
kind: Config
clusters:
- cluster: {server: "https://one.example.com"}
  name: one
- cluster: {server: "https://two.example.com"}
  name: two
contexts:
- context: {cluster: one, user: u}
  name: ctx-one
- context: {cluster: two, user: u}
  name: ctx-two
current-context: ctx-one
users:
- name: u
  user: {token: abc}
`

// replacedKubeconfig keeps the ctx-one context name but points at a new
// server with a new token — a wholesale credential replacement that must
// restart the child even though the resolved context name is unchanged.
const replacedKubeconfig = `apiVersion: v1
kind: Config
clusters:
- cluster: {server: "https://three.example.com"}
  name: three
contexts:
- context: {cluster: three, user: u}
  name: ctx-one
current-context: ctx-one
users:
- name: u
  user: {token: xyz}
`

// memRepo is the in-memory clusterRepo used by tests; the production seam is
// pgStore against the same database the children use for timelines.
type memRepo struct {
	mu     sync.Mutex
	recs   map[string]ClusterRecord
	admins []string // registration order, like radar_mc_admins.created_at
	// Authorization model (store_grants.go), mirroring the PG tables.
	users      map[string]bool
	identities map[string][]string
	disabled   map[string]bool
	projects   []Project
	members    []ProjectMember
	projectNS  []memProjectNS
	userNS     []memUserNS
	// Quota expansion workflow (store_quota.go), mirroring radar_mc_quota_requests.
	quotaReqs []QuotaRequest
	quotaSeq  int64
	// Production write approvals (store_apply_requests.go), mirroring
	// radar_mc_apply_requests.
	applyReqs []ApplyRequest
	applySeq  int64
	// Personal access tokens (store_tokens.go), mirroring radar_mc_tokens.
	tokens []memToken
	// Gateway-wide ACR connection (store_acr.go), mirroring the
	// radar_mc_state 'acr_config' blob; the zero value means unset.
	acrCfg      acrConfig
	ackAgentCfg map[string]ackAgentConfig
	ackIndexes  []ackInvestigationIndex
	// Per-cluster child launch parameter overrides (store_childparams.go),
	// mirroring radar_mc_cluster_params; only non-empty overrides stored.
	childParams map[string]map[string]string
}

type memToken struct {
	rec       APIToken
	hash      string
	plaintext string
}

type memProjectNS struct {
	cluster   string
	project   string
	namespace string
}

type memUserNS struct {
	username string
	g        NamespaceGrant
}

func newMemRepo() *memRepo {
	return &memRepo{
		recs:  map[string]ClusterRecord{},
		users: map[string]bool{},
		// 路由测试签发 Cookie 前已认证的账号；登录专测通过真实回调或仓库夹具注册。
		identities: map[string][]string{
			"alice@example.com": {"devs", "ops"}, "bob@example.com": nil,
			"carol@example.com": nil, "dave@example.com": nil,
		},
		disabled:    map[string]bool{},
		ackAgentCfg: map[string]ackAgentConfig{},
		childParams: map[string]map[string]string{},
	}
}

func (m *memRepo) ListClusters() ([]ClusterRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	names := make([]string, 0, len(m.recs))
	for name := range m.recs {
		names = append(names, name)
	}
	sort.Strings(names)
	out := make([]ClusterRecord, 0, len(names))
	for _, name := range names {
		out = append(out, m.recs[name])
	}
	return out, nil
}

func (m *memRepo) AddCluster(rec ClusterRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.recs[rec.Name]; ok {
		return fmt.Errorf("duplicate key value violates unique constraint")
	}
	m.recs[rec.Name] = rec
	return nil
}

func (m *memRepo) UpdateCluster(rec ClusterRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.recs[rec.Name]; !ok {
		return sql.ErrNoRows
	}
	m.recs[rec.Name] = rec
	return nil
}

func (m *memRepo) MarkClusterRemoving(name string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.recs[name]
	if !ok {
		return sql.ErrNoRows
	}
	rec.Removing = true
	m.recs[name] = rec
	return nil
}

func (m *memRepo) DeleteCluster(name string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.recs, name)
	delete(m.ackAgentCfg, name)
	// FK ON DELETE CASCADE: the cluster's projects (and their members and
	// namespace associations) and direct grant rows go with it.
	projects := m.projects[:0]
	for _, p := range m.projects {
		if p.Cluster != name {
			projects = append(projects, p)
		}
	}
	m.projects = projects
	members := m.members[:0]
	for _, mem := range m.members {
		if mem.Cluster != name {
			members = append(members, mem)
		}
	}
	m.members = members
	pns := m.projectNS[:0]
	for _, pn := range m.projectNS {
		if pn.cluster != name {
			pns = append(pns, pn)
		}
	}
	m.projectNS = pns
	uns := m.userNS[:0]
	for _, un := range m.userNS {
		if un.g.Cluster != name {
			uns = append(uns, un)
		}
	}
	m.userNS = uns
	reqs := m.applyReqs[:0]
	for _, req := range m.applyReqs {
		if req.Cluster != name {
			reqs = append(reqs, req)
		}
	}
	m.applyReqs = reqs
	// FK ON DELETE CASCADE: the cluster's child parameter overrides go too.
	delete(m.childParams, name)
	return nil
}

func (m *memRepo) ListAdmins() ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]string(nil), m.admins...), nil
}

func (m *memRepo) IsAdmin(username string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, name := range m.admins {
		if name == username {
			return true, nil
		}
	}
	return false, nil
}

func (m *memRepo) AddAdmin(username string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, name := range m.admins {
		if name == username {
			return fmt.Errorf("duplicate key value violates unique constraint")
		}
	}
	m.admins = append(m.admins, username)
	return nil
}

func (m *memRepo) RemoveAdmin(username string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, name := range m.admins {
		if name == username {
			if len(m.admins) == 1 {
				return errLastAdmin
			}
			m.admins = append(m.admins[:i], m.admins[i+1:]...)
			return nil
		}
	}
	return sql.ErrNoRows
}

// fakeKube swaps the supervisor's RBAC clientset factory for an in-memory
// fake, so admin-binding assertions never touch a real cluster.
func fakeKube(sup *supervisor) *fake.Clientset {
	cs := fake.NewSimpleClientset()
	sup.kubeClient = func(rec ClusterRecord) (kubernetes.Interface, error) { return cs, nil }
	return cs
}

func testConfig(t *testing.T) *Config {
	t.Helper()
	cfg := &Config{
		StateDir:   t.TempDir(),
		AuthSecret: "test-secret",
		OIDC: OIDCConfig{
			Issuer: "http://localhost:5556/dex", ClientID: "radar", ClientSecret: "radar-secret",
		},
	}
	if err := cfg.applyDefaults(); err != nil {
		t.Fatal(err)
	}
	return cfg
}

func TestConfigDefaults(t *testing.T) {
	cfg := testConfig(t)
	if cfg.Listen != "127.0.0.1:9290" {
		t.Errorf("listen default = %q", cfg.Listen)
	}
	if cfg.PublicURL != "http://localhost:9290" {
		t.Errorf("publicURL default = %q", cfg.PublicURL)
	}
	if cfg.ChildPortBase != 9310 {
		t.Errorf("childPortBase default = %d", cfg.ChildPortBase)
	}
	// One callback for the whole gateway — children never talk to the IdP.
	if got, want := cfg.CallbackURL(), "http://localhost:9290/auth/callback"; got != want {
		t.Errorf("CallbackURL = %q, want %q", got, want)
	}
}

func TestConfigValidation(t *testing.T) {
	t.Run("oidc required", func(t *testing.T) {
		cfg := &Config{}
		if err := cfg.applyDefaults(); err == nil || !strings.Contains(err.Error(), "auth-oidc-issuer") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("explicit oidc accepted", func(t *testing.T) {
		cfg := &Config{OIDC: OIDCConfig{
			Issuer: "http://localhost:5556/dex", ClientID: "radar", ClientSecret: "radar-secret",
		}}
		if err := cfg.applyDefaults(); err != nil {
			t.Fatal(err)
		}
		if cfg.OIDC.Issuer != "http://localhost:5556/dex" || cfg.OIDC.ClientID != "radar" {
			t.Fatalf("oidc = %+v", cfg.OIDC)
		}
	})
	t.Run("bad listen", func(t *testing.T) {
		cfg := &Config{Listen: "no-port"}
		if err := cfg.applyDefaults(); err == nil {
			t.Fatal("expected error")
		}
	})
}

func TestValidateCluster(t *testing.T) {
	cases := []struct {
		name, cluster, kubeconfig, context, wantErr string
	}{
		{"ok", "alpha", minimalKubeconfig, "", ""},
		{"ok with context", "alpha", minimalKubeconfig, "ctx-two", ""},
		{"bad name", "Bad_Name", minimalKubeconfig, "", "name must match"},
		{"empty kubeconfig", "alpha", "", "", "kubeconfig is required"},
		{"garbage kubeconfig", "alpha", "not-yaml: [", "", "kubeconfig"},
		{"unknown context", "alpha", minimalKubeconfig, "nope", "not found"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateCluster(tc.cluster, tc.kubeconfig, tc.context)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("err = %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("err = %v, want containing %q", err, tc.wantErr)
			}
		})
	}
}

func TestPinKubeconfig(t *testing.T) {
	apiCfg, err := loadKubeconfigContent(minimalKubeconfig)
	if err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(t.TempDir(), "pinned.yaml")
	if err := pinKubeconfig(apiCfg, "ctx-two", dst); err != nil {
		t.Fatalf("pinKubeconfig: %v", err)
	}
	got, err := clientcmd.LoadFromFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if got.CurrentContext != "ctx-two" {
		t.Errorf("current-context = %q, want ctx-two", got.CurrentContext)
	}
	if len(got.Contexts) != 2 {
		t.Errorf("contexts lost: %d", len(got.Contexts))
	}
	// The in-memory source must be untouched — siblings share it.
	if apiCfg.CurrentContext != "ctx-one" {
		t.Errorf("source mutated: %q", apiCfg.CurrentContext)
	}
	if err := pinKubeconfig(apiCfg, "missing", dst); err == nil {
		t.Error("expected error for unknown context")
	}
}

// fakeRadarBin stands in for the Radar binary: it stays alive until
// SIGTERM, so spawn/supervise/remove can be exercised without a cluster.
func fakeRadarBin(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "fake-radar")
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexec sleep 60\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

// childEcho stands in for a Radar child on a real loopback port. It records
// what the gateway forwarded (method, path, body, identity headers, cookies)
// and tries to set its own radar_session cookie — which the gateway must
// strip. code overrides the response status (0 = 200) for failure-path tests.
type childEcho struct {
	path   string
	method string
	body   string
	user   string
	groups string
	cookie string
	authz  string
	code   int
}

func stubChild(t *testing.T, name string) (port int, echo *childEcho) {
	t.Helper()
	e := &childEcho{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		e.path = r.URL.Path
		e.method = r.Method
		body, _ := io.ReadAll(r.Body)
		e.body = string(body)
		e.user = r.Header.Get("X-Forwarded-User")
		e.groups = r.Header.Get("X-Forwarded-Groups")
		e.cookie = r.Header.Get("Cookie")
		e.authz = r.Header.Get("Authorization")
		http.SetCookie(w, &http.Cookie{Name: "radar_session", Value: "child-junk", Path: "/"})
		http.SetCookie(w, &http.Cookie{Name: "other_cookie", Value: "keep", Path: "/"})
		code := e.code
		if code == 0 {
			code = http.StatusOK
		}
		w.WriteHeader(code)
		_, _ = w.Write([]byte(name))
	}))
	t.Cleanup(srv.Close)
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	p, err := strconv.Atoi(u.Port())
	if err != nil {
		t.Fatal(err)
	}
	return p, e
}

// injectChild places a stub-backed child directly into the supervisor,
// bypassing process spawn — routing tests don't need a real binary.
func injectChild(t *testing.T, sup *supervisor, name string, port int) {
	t.Helper()
	done := make(chan struct{})
	close(done) // no supervise loop: removeCluster must not wait
	sup.mu.Lock()
	sup.children[name] = &child{
		name: name, port: port, base: "/c/" + name,
		dir: t.TempDir(), context: "ctx-" + name,
		cancel: func() {}, done: done,
	}
	sup.mu.Unlock()
}

func testGateway(t *testing.T) (*gateway, *supervisor, map[string]*childEcho) {
	return testGatewayWithAdmins(t)
}

func testGatewayWithAdmins(t *testing.T, admins ...string) (*gateway, *supervisor, map[string]*childEcho) {
	t.Helper()
	cfg := testConfig(t)
	repo := newMemRepo()
	for _, username := range admins {
		if err := repo.AddAdmin(username); err != nil {
			t.Fatal(err)
		}
	}
	sup := newSupervisor(cfg, repo)
	fakeKube(sup)
	echoes := map[string]*childEcho{}
	for _, name := range []string{"alpha", "beta"} {
		// Repo records alongside the stub children: grant FKs and the
		// visibility gate read the store, not the process table.
		_ = repo.AddCluster(ClusterRecord{Name: name, Kubeconfig: minimalKubeconfig})
		port, echo := stubChild(t, name)
		injectChild(t, sup, name, port)
		echoes[name] = echo
	}
	// nil OIDC handler: routing tests don't exercise the IdP flow.
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	return gw, sup, echoes
}

func sessionRequest(method, path string) *http.Request {
	r := httptest.NewRequest(method, path, nil)
	user := &pkgauth.User{Username: "alice@example.com", Groups: []string{"stale-cookie-group"}}
	for _, c := range pkgauth.CreateSessionCookie(user, newGatewaySessionID(time.Now()), "", "test-secret", time.Hour, false) {
		r.AddCookie(c)
	}
	return r
}

func TestGatewayRouting(t *testing.T) {
	gw, _, echoes := testGatewayWithAdmins(t, "alice@example.com")

	t.Run("proxies with base path intact", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest("GET", "/c/alpha/api/topology"))
		if rec.Code != 200 || rec.Body.String() != "alpha" {
			t.Fatalf("code = %d body = %q", rec.Code, rec.Body.String())
		}
		if echoes["alpha"].path != "/c/alpha/api/topology" {
			t.Fatalf("child saw path %q", echoes["alpha"].path)
		}
	})

	t.Run("second cluster isolated", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest("GET", "/c/beta/health"))
		if rec.Body.String() != "beta" || echoes["beta"].path != "/c/beta/health" {
			t.Fatalf("body = %q path = %q", rec.Body.String(), echoes["beta"].path)
		}
	})

	t.Run("unknown cluster 404", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest("GET", "/c/nope/"))
		if rec.Code != 404 {
			t.Fatalf("code = %d", rec.Code)
		}
	})

	t.Run("unknown cluster navigation bounces to root", func(t *testing.T) {
		// A tab left open on a removed cluster lands in a survivor (or the
		// setup page) on its next full load instead of a dead 404.
		req := sessionRequest("GET", "/c/nope/")
		req.Header.Set("Accept", "text/html")
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, req)
		if rec.Code != 302 || rec.Header().Get("Location") != "/" {
			t.Fatalf("code = %d location = %q", rec.Code, rec.Header().Get("Location"))
		}
	})

	t.Run("bare cluster path redirects", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest("GET", "/c/alpha"))
		if rec.Code != 301 || rec.Header().Get("Location") != "/c/alpha/" {
			t.Fatalf("code = %d location = %q", rec.Code, rec.Header().Get("Location"))
		}
	})

	t.Run("root lands in first cluster", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
		if rec.Code != 302 || rec.Header().Get("Location") != "/c/alpha/" {
			t.Fatalf("code = %d location = %q", rec.Code, rec.Header().Get("Location"))
		}
	})

	t.Run("setup page only when nothing adopted", func(t *testing.T) {
		cfg := testConfig(t)
		empty, err := newGateway(newSupervisor(cfg, newMemRepo()), cfg.AuthSecret, time.Hour, nil)
		if err != nil {
			t.Fatal(err)
		}
		rec := httptest.NewRecorder()
		empty.ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `id="adopt"`) {
			t.Fatalf("code = %d body missing setup form", rec.Code)
		}
	})

	t.Run("clusters api", func(t *testing.T) {
		// Fixture Alice is an admin. Anonymous callers see an empty list.
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest("GET", "/api/clusters"))
		var st []struct {
			Name  string `json:"name"`
			URL   string `json:"url"`
			Ready bool   `json:"ready"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
			t.Fatal(err)
		}
		if len(st) != 2 || st[0].Name != "alpha" || st[1].URL != "/c/beta/" {
			t.Fatalf("status = %+v", st)
		}
	})

	t.Run("healthz", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, httptest.NewRequest("GET", "/healthz", nil))
		if rec.Code != 200 {
			t.Fatalf("code = %d", rec.Code)
		}
	})
}

func TestGatewayTerwayTrafficSources(t *testing.T) {
	for _, tc := range []struct {
		name, daemonSet, upstreamCNI, active, detected, wantCNI, wantRecommendation string
	}{
		{"shared ENI replaces Beyla", "terway-eniip", "unknown", "", `[]`, "terway", "ack-terway-hubble"},
		{"exclusive ENI identifies Terway", "terway-eni", "unknown", "", `[]`, "terway", "ack-terway-hubble"},
		{"legacy Terway takes precedence", "terway", "cilium", "", `[]`, "terway", "ack-terway-hubble"},
		{"other CNI keeps its advice", "cilium", "cilium", "", `[]`, "cilium", "beyla"},
		{"installed Hubble keeps diagnostics", "terway-eniip", "unknown", "", `[{"name":"hubble","status":"not_found","message":"Relay pending"}]`, "terway", ""},
		{"available Hubble needs no advice", "terway-eniip", "unknown", "hubble", `[{"name":"hubble","status":"available"}]`, "terway", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			gw, _, kube := nodeVisGateway(t)
			_, err := kube.AppsV1().DaemonSets("kube-system").Create(context.Background(), &appsv1.DaemonSet{
				ObjectMeta: metav1.ObjectMeta{Name: tc.daemonSet, Namespace: "kube-system"},
			}, metav1.CreateOptions{})
			if err != nil {
				t.Fatal(err)
			}
			recommendation := `,"recommended":{"name":"beyla","helmChart":{"chartName":"beyla"}}`
			if tc.active != "" {
				recommendation = ""
			}
			upstream := fmt.Sprintf(`{"cluster":{"platform":"generic","cni":%q,"futureField":42},"active":%q,"detected":%s%s}`,
				tc.upstreamCNI, tc.active, tc.detected, recommendation)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Accept-Encoding") != "identity" {
					t.Errorf("Accept-Encoding = %q, want identity", r.Header.Get("Accept-Encoding"))
				}
				_, _ = io.WriteString(w, upstream)
			}))
			t.Cleanup(srv.Close)
			port := srv.Listener.Addr().(*net.TCPAddr).Port
			req := httptest.NewRequest(http.MethodGet, "/c/alpha/api/traffic/sources?recent=1", nil)
			req.Header.Set("Accept-Encoding", "gzip")
			res := httptest.NewRecorder()
			gw.proxyFor(&child{name: "alpha", port: port}).ServeHTTP(res, req)
			var got traffic.SourcesResponse
			if err := json.Unmarshal(res.Body.Bytes(), &got); err != nil || res.Code != http.StatusOK {
				t.Fatalf("response %d: %s (%v)", res.Code, res.Body, err)
			}
			if got.Cluster.CNI != tc.wantCNI || got.Active != tc.active || !strings.Contains(res.Body.String(), `"futureField":42`) {
				t.Errorf("unexpected cluster or active source: %s", res.Body)
			}
			if tc.wantRecommendation == "" {
				if got.Recommended != nil {
					t.Errorf("unexpected recommendation: %+v", got.Recommended)
				}
			} else if got.Recommended == nil || got.Recommended.Name != tc.wantRecommendation {
				t.Errorf("recommendation = %+v, want %s", got.Recommended, tc.wantRecommendation)
			} else if tc.wantRecommendation == "ack-terway-hubble" && (got.Recommended.DocsURL != ackTerwayHubbleDocsURL ||
				got.Recommended.HelmChart != nil || got.Recommended.InstallCommand != "") {
				t.Errorf("expected ACK documentation and no in-app install: %+v", got.Recommended)
			}
			if tc.wantCNI != "terway" && res.Body.String() != upstream {
				t.Errorf("non-Terway response was rewritten: %s", res.Body)
			}
			if strings.Contains(tc.detected, "Relay pending") && !strings.Contains(res.Body.String(), "Relay pending") {
				t.Errorf("Hubble diagnostic was dropped: %s", res.Body)
			}
		})
	}
}

func TestGatewaySessionAbsoluteLifetime(t *testing.T) {
	gw, _, _ := testGatewayWithAdmins(t, "alice@example.com")
	user := &pkgauth.User{Username: "alice@example.com"}
	request := func(cluster string, cookies []*http.Cookie) *http.Request {
		r := httptest.NewRequest("GET", "/c/"+cluster+"/api/pods", nil)
		for _, c := range cookies {
			if c.Value != "" {
				r.AddCookie(c)
			}
		}
		return r
	}
	// 已接近绝对到期，但仍可滑动。续期只能补到第一次认证的时限。
	sid := newGatewaySessionID(time.Now().Add(-11*time.Hour - 30*time.Minute))
	initial := pkgauth.CreateSessionCookie(user, sid, "", gw.secret, time.Minute, false)
	res := doJSON(gw, request("alpha", initial))
	if res.Code != http.StatusOK {
		t.Fatalf("alpha status=%d: %s", res.Code, res.Body)
	}
	switched := request("beta", res.Result().Cookies())
	if parsed := pkgauth.ParseSessionCookie(switched, gw.secret); parsed == nil || parsed.SID != sid || parsed.ExpiresAt.After(sessionDeadline(parsed)) || time.Until(parsed.ExpiresAt) < 25*time.Minute {
		t.Fatalf("renewed session did not respect its absolute deadline: %+v", parsed)
	}
	if got := doJSON(gw, switched); got.Code != http.StatusOK {
		t.Fatalf("cluster switch returned %d: %s", got.Code, got.Body)
	}
	v := pkgauth.CreateSessionCookie(user, newGatewaySessionID(time.Now().Add(-13*time.Hour)), "", gw.secret, time.Hour, false)
	if got := doJSON(gw, request("beta", v)); got.Code != http.StatusUnauthorized {
		t.Fatalf("absolutely expired cookie returned %d", got.Code)
	}
}

func TestGatewayIdentityPassthrough(t *testing.T) {
	gw, _, echoes := testGatewayWithAdmins(t, "alice@example.com")

	t.Run("injects session identity", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest("GET", "/c/alpha/api/topology"))
		if echoes["alpha"].user != "alice@example.com" {
			t.Fatalf("forwarded user = %q", echoes["alpha"].user)
		}
		if echoes["alpha"].groups != "devs,ops" {
			t.Fatalf("forwarded groups = %q", echoes["alpha"].groups)
		}
	})

	t.Run("spoofed headers never reach child", func(t *testing.T) {
		r := sessionRequest("GET", "/c/alpha/api/topology")
		r.Header.Set("X-Forwarded-User", "system:admin")
		r.Header.Set("X-Forwarded-Groups", "system:masters")
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if echoes["alpha"].user != "alice@example.com" || echoes["alpha"].groups != "devs,ops" {
			t.Fatalf("spoof leaked: user=%q groups=%q", echoes["alpha"].user, echoes["alpha"].groups)
		}
	})

	t.Run("gateway cookie stripped from request", func(t *testing.T) {
		r := sessionRequest("GET", "/c/alpha/api/topology")
		r.AddCookie(&http.Cookie{Name: "theme", Value: "dark"})
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if strings.Contains(echoes["alpha"].cookie, "radar_session") {
			t.Fatalf("session cookie leaked to child: %q", echoes["alpha"].cookie)
		}
		if !strings.Contains(echoes["alpha"].cookie, "theme=dark") {
			t.Fatalf("unrelated cookie dropped: %q", echoes["alpha"].cookie)
		}
	})

	t.Run("child session Set-Cookie stripped from response", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest("GET", "/c/alpha/api/topology"))
		var keptOther bool
		for _, c := range rec.Result().Cookies() {
			if strings.HasPrefix(c.Name, "radar_session") && c.Value == "child-junk" {
				t.Fatal("child radar_session overwrote the gateway session")
			}
			if c.Name == "other_cookie" {
				keptOther = true
			}
		}
		if !keptOther {
			t.Fatal("unrelated Set-Cookie was dropped")
		}
	})
}

func TestGatewayProxyErrorLogUsesAuthenticatedUser(t *testing.T) {
	gw, sup, _ := testGatewayWithAdmins(t, "alice@example.com")
	proxy := gw.proxyFor(sup.find("alpha"))
	direct := proxy.Director
	proxy.Director = func(r *http.Request) {
		direct(r)
		r.URL.Scheme = "unavailable"
	}

	out := captureLog(t)
	r := sessionRequest(http.MethodGet, "/c/alpha/api/topology")
	r.Header.Set("X-Forwarded-User", "spoofed@example.com")
	if rec := doJSON(gw, r); rec.Code != http.StatusBadGateway {
		t.Fatalf("proxy error status = %d, body = %q", rec.Code, rec.Body)
	}
	line := out.String()
	if strings.Count(line, "\n") != 1 || !strings.HasPrefix(line, "[multicluster] proxy alpha: ") ||
		!strings.Contains(line, `user="alice@example.com"`) || strings.Contains(line, "spoofed@example.com") {
		t.Fatalf("unexpected proxy log: %q", line)
	}
}

func TestGatewayUnauthenticated(t *testing.T) {
	gw, _, _ := testGateway(t)

	t.Run("api gets 401 oidc shape", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, httptest.NewRequest("GET", "/c/alpha/api/topology", nil))
		if rec.Code != 401 {
			t.Fatalf("code = %d", rec.Code)
		}
		var body map[string]string
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		if body["authMode"] != "oidc" {
			t.Fatalf("body = %v", body)
		}
	})

	t.Run("navigation redirects to login with return hop", func(t *testing.T) {
		r := httptest.NewRequest("GET", "/c/alpha/resources/pods?ns=default", nil)
		r.Header.Set("Accept", "text/html")
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if rec.Code != 302 || rec.Header().Get("Location") != "/auth/login" {
			t.Fatalf("code = %d location = %q", rec.Code, rec.Header().Get("Location"))
		}
		var ret *http.Cookie
		for _, c := range rec.Result().Cookies() {
			if c.Name == returnCookieName {
				ret = c
			}
		}
		if ret == nil || ret.Value != "/c/alpha/resources/pods?ns=default" {
			t.Fatalf("return cookie = %+v", ret)
		}
		// The root redirect consumes the hop and lands back on the original target.
		r2 := httptest.NewRequest("GET", "/", nil)
		r2.AddCookie(ret)
		rec2 := httptest.NewRecorder()
		gw.ServeHTTP(rec2, r2)
		if rec2.Code != 302 || rec2.Header().Get("Location") != ret.Value {
			t.Fatalf("hop code = %d location = %q", rec2.Code, rec2.Header().Get("Location"))
		}
	})

	t.Run("return hop refuses unknown cluster", func(t *testing.T) {
		r := httptest.NewRequest("GET", "/", nil)
		r.AddCookie(&http.Cookie{Name: returnCookieName, Value: "/c/evil/"})
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		// Falls through to the landing rule — never the unknown target.
		if rec.Code != 302 || rec.Header().Get("Location") != "/c/alpha/" {
			t.Fatalf("open redirect: code = %d location = %q", rec.Code, rec.Header().Get("Location"))
		}
	})

	t.Run("cluster auth login bounces to gateway", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, httptest.NewRequest("GET", "/c/alpha/auth/login", nil))
		if rec.Code != 302 || rec.Header().Get("Location") != "/auth/login" {
			t.Fatalf("code = %d location = %q", rec.Code, rec.Header().Get("Location"))
		}
	})
}

func TestManagedClustersDuringUnreachableClusterReconcile(t *testing.T) {
	gw, sup, _ := testGatewayWithAdmins(t, "alice@example.com")
	const path = "/api/clusters?managed=1"
	offline := ClusterRecord{Name: "offline", TimelineID: "offline-id", Kubeconfig: minimalKubeconfig, PrometheusHeader: "Bearer not-for-the-response"}
	if err := sup.repo.AddCluster(offline); err != nil {
		t.Fatal(err)
	}
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release); <-done })
	defer unblock()
	var once sync.Once
	sup.kubeClient = func(ClusterRecord) (kubernetes.Interface, error) {
		once.Do(func() {
			close(entered)
			<-release
		})
		return nil, fmt.Errorf("cluster is unreachable")
	}
	go func() {
		defer close(done)
		sup.syncClusterRBAC(offline)
	}()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("RBAC reconcile did not reach the cluster")
	}

	responses := make(chan *httptest.ResponseRecorder, 1)
	go func() { responses <- doJSON(gw, sessionRequest(http.MethodGet, path)) }()
	select {
	case res := <-responses:
		var rows []map[string]any
		if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &rows) != nil || len(rows) != 3 {
			t.Fatalf("managed clusters: %d %s", res.Code, res.Body)
		}
		row := rows[2]
		if row["name"] != "offline" || row["ready"] != false || row["unavailable"] != true || row["url"] != nil || row["prometheusAuth"] != true || strings.Contains(res.Body.String(), "not-for-the-response") {
			t.Fatalf("unexpected offline cluster row: %s", res.Body)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("managed cluster list blocked on RBAC reconcile")
	}

	go func() { responses <- doJSON(gw, asyncRemovalRequest("offline")) }()
	var receipt string
	select {
	case res := <-responses:
		receipt = res.Header().Get("Location")
		if res.Code != http.StatusAccepted || receipt == "" {
			t.Fatalf("queue removal: %d %s", res.Code, res.Body)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("removal request blocked on RBAC reconcile")
	}
	if res := doJSON(gw, asyncRemovalRequest("offline")); res.Code != http.StatusAccepted || res.Header().Get("Location") != receipt {
		t.Fatalf("duplicate removal must return the same receipt: %d %s", res.Code, res.Body)
	}
	if res := doJSON(gw, sessionRequest(http.MethodGet, receipt)); res.Code != http.StatusAccepted {
		t.Fatalf("removal finished while reconcile was blocked: %d %s", res.Code, res.Body)
	}
	if res := doJSON(gw, sessionRequestAs(http.MethodGet, receipt, "bob@example.com", "")); res.Code != http.StatusForbidden {
		t.Fatalf("non-admin could read removal receipt: %d %s", res.Code, res.Body)
	}
	unblock()
	res := waitForClusterRemoval(t, gw, receipt, 2*time.Second)
	var result clusterRemovalResult
	if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &result) != nil || result.Removed != "offline" || !result.RBACCleanupIncomplete {
		t.Fatalf("removal must report incomplete remote cleanup: %d %s", res.Code, res.Body)
	}
	if res := doJSON(gw, sessionRequest(http.MethodGet, path)); res.Code != http.StatusOK || strings.Contains(res.Body.String(), `"offline"`) {
		t.Fatalf("offline cluster still listed: %d %s", res.Code, res.Body)
	}
}

func asyncRemovalRequest(name string) *http.Request {
	r := sessionRequest(http.MethodDelete, "/api/clusters/"+name)
	r.Header.Set("Prefer", "respond-async")
	return r
}

func waitForClusterRemoval(t *testing.T, gw *gateway, receipt string, limit time.Duration) *httptest.ResponseRecorder {
	t.Helper()
	until := time.Now().Add(limit)
	for time.Now().Before(until) {
		res := doJSON(gw, sessionRequest(http.MethodGet, receipt))
		if res.Code != http.StatusAccepted {
			return res
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("cluster removal did not complete before the test deadline")
	return nil
}

func TestClusterRemovalRemoteTimeout(t *testing.T) {
	gw, sup, _ := testGatewayWithAdmins(t, "alice@example.com")
	if err := sup.repo.AddCluster(ClusterRecord{Name: "offline", TimelineID: "offline-id"}); err != nil {
		t.Fatal(err)
	}
	requests := make(chan string, 10)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.URL.Path
		if strings.Contains(r.URL.Path, "/clusterrolebindings/") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`)
			return
		}
		<-r.Context().Done()
	}))
	defer server.Close()
	client, err := kubernetes.NewForConfig(&rest.Config{Host: server.URL, Timeout: 30 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	sup.kubeClient = func(ClusterRecord) (kubernetes.Interface, error) { return client, nil }
	accepted := doJSON(gw, asyncRemovalRequest("offline"))
	if accepted.Code != http.StatusAccepted || accepted.Header().Get("Location") == "" {
		t.Fatalf("queue removal: %d %s", accepted.Code, accepted.Body)
	}
	res := waitForClusterRemoval(t, gw, accepted.Header().Get("Location"), removalRBACTimeout+2*time.Second)
	if res.Code != http.StatusOK || !strings.Contains(res.Body.String(), `"rbacCleanupIncomplete":true`) {
		t.Fatalf("remote timeout did not produce a warning: %d %s", res.Code, res.Body)
	}
	if len(requests) != 2 {
		t.Fatalf("cleanup started more requests after exhausting its budget; got %d, want 2", len(requests))
	}
	if res := doJSON(gw, sessionRequest(http.MethodGet, "/api/clusters?managed=1")); res.Code != http.StatusOK || strings.Contains(res.Body.String(), `"offline"`) {
		t.Fatalf("offline cluster still listed: %d %s", res.Code, res.Body)
	}
}

type failedClusterDeleteRepo struct{ clusterRepo }

func (failedClusterDeleteRepo) DeleteCluster(string) error {
	return fmt.Errorf("timeline cleanup failed")
}

func TestClusterRemovalLocalFailureCanRetry(t *testing.T) {
	gw, sup, _ := testGatewayWithAdmins(t, "alice@example.com")
	repo := sup.repo
	if err := repo.AddCluster(ClusterRecord{Name: "offline", TimelineID: "offline-id"}); err != nil {
		t.Fatal(err)
	}
	sup.repo = failedClusterDeleteRepo{repo}
	remove := func() *httptest.ResponseRecorder {
		t.Helper()
		res := doJSON(gw, asyncRemovalRequest("offline"))
		if res.Code != http.StatusAccepted || res.Header().Get("Location") == "" {
			t.Fatalf("queue removal: %d %s", res.Code, res.Body)
		}
		return waitForClusterRemoval(t, gw, res.Header().Get("Location"), 2*time.Second)
	}
	if res := remove(); res.Code != http.StatusInternalServerError || !strings.Contains(res.Body.String(), "timeline cleanup failed") {
		t.Fatalf("expected local cleanup error: %d %s", res.Code, res.Body)
	}
	if rec, err := sup.clusterForRemoval("offline"); err != nil || !rec.Removing {
		t.Fatalf("failed removal did not retain a retryable record: %v", err)
	}
	sup.repo = repo
	if res := remove(); res.Code != http.StatusOK || strings.Contains(res.Body.String(), "rbacCleanupIncomplete") {
		t.Fatalf("retry should remove the cluster without warning: %d %s", res.Code, res.Body)
	}
}

func TestGatewayClusterManagementPage(t *testing.T) {
	gw, _, _ := testGatewayWithAdmins(t, "alice@example.com")
	page := doJSON(gw, sessionRequest(http.MethodGet, "/clusters"))
	if page.Code != http.StatusOK || page.Header().Get("Location") != "" || !strings.Contains(page.Body.String(), `id="managed-list"`) {
		t.Fatalf("management page must be served directly by the gateway: %d %s", page.Code, page.Body)
	}
	// First-launch empty state carries the one-click ROS entry for the RAM
	// user behind the global Aliyun AccessKey (hidden until the list loads empty).
	if body := page.Body.String(); !strings.Contains(body, `id="managed-onboarding"`) ||
		!strings.Contains(body, "templateUrl=https%3A%2F%2Fraw.githubusercontent.com%2Fvision4fun%2Fqadar%2Frefs%2Fheads%2Fmain%2Fdocs%2Fradar-ram-v2.ros.json") {
		t.Fatalf("management page lost the ROS one-click onboarding link: %s", body)
	}
	const path = "/api/clusters?managed=1"
	for _, tc := range []struct {
		request *http.Request
		want    int
	}{
		{httptest.NewRequest(http.MethodGet, path, nil), http.StatusUnauthorized},
		{sessionRequestAs(http.MethodGet, path, "bob@example.com", ""), http.StatusForbidden},
		{sessionRequestAs(http.MethodDelete, "/api/clusters/alpha", "bob@example.com", ""), http.StatusForbidden},
	} {
		if res := doJSON(gw, tc.request); res.Code != tc.want {
			t.Fatalf("%s %s: got %d, want %d: %s", tc.request.Method, tc.request.URL, res.Code, tc.want, res.Body)
		}
	}
}

// TestGatewayLanding covers the root redirect rule: remembered cluster wins,
// unknown cookie falls back to the first cluster, and the post-login return
// hop outranks both.
func TestGatewayLanding(t *testing.T) {
	gw, _, _ := testGateway(t)

	t.Run("remembered cluster wins", func(t *testing.T) {
		r := httptest.NewRequest("GET", "/", nil)
		r.AddCookie(&http.Cookie{Name: lastClusterCookie, Value: "beta"})
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if rec.Code != 302 || rec.Header().Get("Location") != "/c/beta/" {
			t.Fatalf("code = %d location = %q", rec.Code, rec.Header().Get("Location"))
		}
	})

	t.Run("unknown remembered cluster falls back to first", func(t *testing.T) {
		r := httptest.NewRequest("GET", "/", nil)
		r.AddCookie(&http.Cookie{Name: lastClusterCookie, Value: "removed"})
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if rec.Code != 302 || rec.Header().Get("Location") != "/c/alpha/" {
			t.Fatalf("code = %d location = %q", rec.Code, rec.Header().Get("Location"))
		}
	})

	t.Run("return hop outranks remembered cluster", func(t *testing.T) {
		r := httptest.NewRequest("GET", "/", nil)
		r.AddCookie(&http.Cookie{Name: lastClusterCookie, Value: "beta"})
		r.AddCookie(&http.Cookie{Name: returnCookieName, Value: "/c/alpha/resources/pods"})
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if rec.Code != 302 || rec.Header().Get("Location") != "/c/alpha/resources/pods" {
			t.Fatalf("code = %d location = %q", rec.Code, rec.Header().Get("Location"))
		}
	})
}

// runningSupervisor starts sup.run and waits until it is ready to spawn.
func runningSupervisor(t *testing.T, cfg *Config, repo clusterRepo) *supervisor {
	t.Helper()
	return startTestSupervisor(t, newSupervisor(cfg, repo))
}

func runningSupervisorWithFakeKube(t *testing.T, cfg *Config, repo clusterRepo) (*supervisor, *fake.Clientset) {
	t.Helper()
	sup := newSupervisor(cfg, repo)
	cs := fakeKube(sup)
	return startTestSupervisor(t, sup), cs
}

func startTestSupervisor(t *testing.T, sup *supervisor) *supervisor {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go sup.run(ctx)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		sup.mu.Lock()
		ready := sup.ctx != nil
		sup.mu.Unlock()
		if ready {
			return sup
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("supervisor did not start")
	return nil
}

func TestDynamicClusterLifecycle(t *testing.T) {
	cfg := testConfig(t)
	// 从临时端口开始，避免依赖默认的 9310 端口段是否已被占用。
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg.ChildPortBase = ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	sup, _ := runningSupervisorWithFakeKube(t, cfg, repo)

	rec := ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}
	if err := sup.addCluster(t.Context(), rec); err != nil {
		t.Fatalf("addCluster: %v", err)
	}
	// Persisted first, then spawned.
	if recs, _ := repo.ListClusters(); len(recs) != 1 || recs[0].Name != "alpha" {
		t.Fatalf("repo = %+v", recs)
	}
	c := sup.find("alpha")
	if c == nil || c.port < cfg.ChildPortBase || c.port >= cfg.ChildPortBase+1000 {
		t.Fatalf("child = %+v, want a port in the configured range starting at %d", c, cfg.ChildPortBase)
	}
	if c.context != "ctx-one" {
		t.Fatalf("resolved context = %q", c.context)
	}
	// Pinned kubeconfig exists and the timeline flag rides the DSN-less args.
	if _, err := os.Stat(filepath.Join(c.dir, "kubeconfig")); err != nil {
		t.Fatalf("pinned kubeconfig: %v", err)
	}
	for _, arg := range c.cmdArgs {
		if strings.HasPrefix(arg, "--timeline-storage") {
			t.Fatalf("timeline flag without DSN: %q", arg)
		}
	}

	// 第二个子进程必须使用不同端口，但相邻端口可能已被占用。
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "beta", Kubeconfig: minimalKubeconfig, Context: "ctx-two"}); err != nil {
		t.Fatalf("addCluster beta: %v", err)
	}
	if b := sup.find("beta"); b == nil || b.port == c.port || b.port < cfg.ChildPortBase || b.port >= cfg.ChildPortBase+1000 || b.context != "ctx-two" {
		t.Fatalf("beta = %+v, want a distinct port from %d in the configured range and context ctx-two", b, c.port)
	}
	if err := sup.addCluster(t.Context(), rec); err == nil {
		t.Fatal("duplicate add succeeded")
	}

	// Remove destroys the child, the record and the state dir.
	dir := c.dir
	if _, err := sup.removeCluster("alpha"); err != nil {
		t.Fatalf("removeCluster: %v", err)
	}
	if sup.find("alpha") != nil {
		t.Fatal("child survived removal")
	}
	if recs, _ := repo.ListClusters(); len(recs) != 1 || recs[0].Name != "beta" {
		t.Fatalf("repo after remove = %+v", recs)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("state dir survived: %v", err)
	}
	if _, err := sup.removeCluster("alpha"); err == nil {
		t.Fatal("removing unknown cluster succeeded")
	}
}

func TestSpawnFailureRollsBackRecord(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	sup := runningSupervisor(t, cfg, repo)
	// A kubeconfig that parses but has no usable context fails spawn after
	// the record was persisted — the record must not survive.
	bad := strings.Replace(minimalKubeconfig, "current-context: ctx-one", "current-context: \"\"", 1)
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: bad}); err == nil {
		t.Fatal("expected spawn failure")
	}
	if recs, _ := repo.ListClusters(); len(recs) != 0 {
		t.Fatalf("orphan record: %+v", recs)
	}
}

func TestRestartRestoresPersistedClusters(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	_ = repo.AddCluster(ClusterRecord{Name: "beta", Kubeconfig: minimalKubeconfig, Context: "ctx-two"})
	sup := runningSupervisor(t, cfg, repo)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if sup.find("alpha") != nil && sup.find("beta") != nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("persisted clusters were not restored")
}

func TestTimelineDSNPassedToChildren(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	cfg.PostgresDSN = "postgres://radar:radar@127.0.0.1:55432/radar"
	sup, _ := runningSupervisorWithFakeKube(t, cfg, newMemRepo())
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	c := sup.find("alpha")
	var found bool
	for _, arg := range c.cmdArgs {
		if arg == "--timeline-storage=postgres" {
			found = true
		}
	}
	if !found {
		t.Fatalf("args = %v", c.cmdArgs)
	}
}

func TestValidatePrometheus(t *testing.T) {
	cases := []struct {
		name, url, header, wantErr string
	}{
		{"empty is auto-discovery", "", "", ""},
		{"url only", "http://prom.monitoring:9090", "", ""},
		{"url with header", "https://prom.example.com", "Basic dXNlcjpwYXNz", ""},
		{"header without url", "", "Basic dXNlcjpwYXNz", "requires a prometheus URL"},
		{"relative url", "prom.monitoring:9090", "", "absolute http(s)"},
		{"non-http scheme", "ftp://prom.example.com", "", "absolute http(s)"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validatePrometheus(tc.url, tc.header)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("err = %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("err = %v, want containing %q", err, tc.wantErr)
			}
		})
	}
}

const fixtureAliyunPrometheusURL = "https://cn-hangzhou.arms.aliyuncs.com:9443/api/v1/prometheus/fixture"

func TestGlobalAliyunPrometheusAuthorization(t *testing.T) {
	cfg := Config{aliyun: aliyunCredentials{AccessKeyID: "fixture-id", AccessKeySecret: "fixture-secret"}}
	rec := ClusterRecord{PrometheusURL: fixtureAliyunPrometheusURL, PrometheusUseGlobalAK: true}
	const want = "Basic Zml4dHVyZS1pZDpmaXh0dXJlLXNlY3JldA=="
	if err := cfg.validatePrometheusConnection(rec); err != nil || cfg.prometheusAuthorization(rec) != want {
		t.Fatalf("official HTTPS endpoint rejected: %v", err)
	}
	if (&Config{}).prometheusAuthorization(rec) != "" {
		t.Fatal("derived authorization without startup credentials")
	}
	for _, bad := range []string{
		"", "http://cn-hangzhou.arms.aliyuncs.com:9443/api/v1/prometheus/fixture",
		"https://cn-hangzhou.arms.aliyuncs.com.example.org/api/v1/prometheus/fixture",
		"https://cn-hangzhou.arms.aliyuncs.com:8080/api/v1/prometheus/fixture",
		"https://user@cn-hangzhou.arms.aliyuncs.com/api/v1/prometheus/fixture",
		"https://cn-hangzhou.arms.aliyuncs.com/other",
		fixtureAliyunPrometheusURL + "?x=y", fixtureAliyunPrometheusURL + "#fragment",
	} {
		invalid := rec
		invalid.PrometheusURL = bad
		if cfg.validatePrometheusConnection(invalid) == nil || cfg.prometheusAuthorization(invalid) != "" {
			t.Errorf("global authentication accepted for %q", bad)
		}
	}
	rec.PrometheusHeader = "Bearer local"
	if cfg.validatePrometheusConnection(rec) == nil || cfg.prometheusAuthorization(rec) != "" {
		t.Fatal("accepted conflicting local and global credentials")
	}
	rec.PrometheusUseGlobalAK = false
	if cfg.prometheusAuthorization(rec) != rec.PrometheusHeader {
		t.Fatal("local authorization was overridden by startup credentials")
	}
}

func TestGlobalAliyunPrometheusSLSEndpoint(t *testing.T) {
	const host = "workspace-default-cms-1234567890123456-cn-beijing.cn-beijing.log.aliyuncs.com"
	const path = "/prometheus/workspace-default-cms-1234567890123456-cn-beijing/aliyun-prom-fixture"
	const endpoint = "https://" + host + path
	cfg := Config{aliyun: aliyunCredentials{AccessKeyID: "fixture-id", AccessKeySecret: "fixture-secret"}}
	const wantAuth = "Basic Zml4dHVyZS1pZDpmaXh0dXJlLXNlY3JldA=="
	for _, tc := range []struct {
		name, url string
		allowed   bool
	}{
		{"workspace project", endpoint, true},
		{"another project, explicit HTTPS port and trailing slash", "https://another-project.cn-hangzhou.log.aliyuncs.com:443/prometheus/another-project/metric_store/", true},
		{"plaintext", "http://" + host + path, false},
		{"wrong port", "https://" + host + ":9443" + path, false},
		{"different project in path", "https://" + host + "/prometheus/other-project/aliyun-prom-fixture", false},
		{"missing region", "https://project.log.aliyuncs.com/prometheus/project/store", false},
		{"extra domain label", "https://extra." + host + path, false},
		{"lookalike domain", "https://" + host + ".example.org" + path, false},
		{"userinfo", "https://user@" + host + path, false},
		{"empty metricstore", "https://" + host + strings.TrimSuffix(path, "aliyun-prom-fixture"), false},
		{"extra path", endpoint + "/api/v1/query", false},
		{"wrong path family", "https://" + host + "/api/v1/prometheus/fixture", false},
		{"escaped separator", endpoint + "%2Fother", false},
		{"dot segment", endpoint + "/../other", false},
		{"query string", endpoint + "?query=up", false},
		{"fragment", endpoint + "#fragment", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := ClusterRecord{PrometheusURL: tc.url, PrometheusUseGlobalAK: true}
			err, auth := cfg.validatePrometheusConnection(rec), cfg.prometheusAuthorization(rec)
			if tc.allowed {
				if err != nil || auth != wantAuth {
					t.Fatalf("SLS HTTPS endpoint rejected or missing expected authorization: %v", err)
				}
			} else if err == nil || auth != "" {
				t.Fatal("invalid SLS endpoint was accepted or received authorization")
			}
		})
	}
}

// TestValidatePrometheusScope mirrors the child's own scope rules: the two
// trust assertions are mutually exclusive and the label must be an exact
// key=value with a valid name and nonempty value.
func TestValidatePrometheusScope(t *testing.T) {
	cases := []struct {
		name           string
		single         bool
		label, wantErr string
	}{
		{"none is automatic matching", false, "", ""},
		{"single-cluster trust", true, "", ""},
		{"cluster label", false, "cluster=production", ""},
		{"both refused", true, "cluster=production", "not both"},
		{"missing equals", false, "cluster", "label=value"},
		{"invalid label name", false, "bad key=x", "invalid cluster label"},
		{"empty value", false, "cluster=", "invalid cluster label"},
		{"reserved prefix", false, "__name__=x", "invalid cluster label"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validatePrometheusScope(tc.single, tc.label)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("err = %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("err = %v, want containing %q", err, tc.wantErr)
			}
		})
	}
}

// TestPrometheusConnectionPassedToChildren covers the optional manual metrics
// connection: empty keeps auto-discovery (no flags), a URL adds
// --prometheus-url, and the credential rides an env var — never argv.
func TestPrometheusConnectionPassedToChildren(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	sup, _ := runningSupervisorWithFakeKube(t, cfg, repo)

	t.Run("empty keeps auto-discovery", func(t *testing.T) {
		if err := sup.addCluster(t.Context(), ClusterRecord{Name: "auto", Kubeconfig: minimalKubeconfig}); err != nil {
			t.Fatal(err)
		}
		for _, arg := range sup.find("auto").cmdArgs {
			if strings.HasPrefix(arg, "--prometheus-") {
				t.Fatalf("unexpected prometheus flag: %q", arg)
			}
		}
	})

	t.Run("url and header wired", func(t *testing.T) {
		rec := ClusterRecord{
			Name: "manual", Kubeconfig: minimalKubeconfig,
			PrometheusURL: "http://prom.monitoring:9090", PrometheusHeader: "Basic dXNlcjpwYXNz",
		}
		if err := sup.addCluster(t.Context(), rec); err != nil {
			t.Fatal(err)
		}
		c := sup.find("manual")
		var urlFlag, envFlag bool
		for _, arg := range c.cmdArgs {
			switch arg {
			case "--prometheus-url=http://prom.monitoring:9090":
				urlFlag = true
			case "--prometheus-header-from-env=Authorization=RADAR_MC_PROMETHEUS_AUTH":
				envFlag = true
			}
			if strings.Contains(arg, "dXNlcjpwYXNz") {
				t.Fatalf("credential leaked into argv: %q", arg)
			}
		}
		if !urlFlag || !envFlag {
			t.Fatalf("args = %v", c.cmdArgs)
		}
		// Persisted for restart recovery.
		recs, _ := repo.ListClusters()
		for _, stored := range recs {
			if stored.Name == "manual" && (stored.PrometheusURL != rec.PrometheusURL || stored.PrometheusHeader != rec.PrometheusHeader) {
				t.Fatalf("stored = %+v", stored)
			}
		}
	})

	t.Run("header without url refused", func(t *testing.T) {
		err := sup.addCluster(t.Context(), ClusterRecord{Name: "bad", Kubeconfig: minimalKubeconfig, PrometheusHeader: "Basic x"})
		if err == nil || !strings.Contains(err.Error(), "requires a prometheus URL") {
			t.Fatalf("err = %v", err)
		}
		if sup.find("bad") != nil {
			t.Fatal("invalid record spawned")
		}
	})
}

// TestUpdateClusterPrometheus exercises PATCH semantics end to end: set a
// connection on a running cluster (child restarts on the same port), keep an
// omitted credential, then clear back to auto-discovery.
func TestUpdateClusterPrometheus(t *testing.T) {
	cfg := testConfig(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg.ChildPortBase = ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	cfg.RadarBin = fakeRadarBin(t)
	cfg.aliyun = aliyunCredentials{AccessKeyID: "fixture-id", AccessKeySecret: "fixture-secret"}
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	sup, _ := runningSupervisorWithFakeKube(t, cfg, repo)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}

	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	port := sup.find("alpha").port

	patch := func(body string) *httptest.ResponseRecorder {
		r := sessionRequest("PATCH", "/api/clusters/alpha")
		r.Body = io.NopCloser(strings.NewReader(body))
		r.ContentLength = int64(len(body))
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		return rec
	}
	hasArg := func(prefix string) bool {
		for _, arg := range sup.find("alpha").cmdArgs {
			if strings.HasPrefix(arg, prefix) {
				return true
			}
		}
		return false
	}

	t.Run("set connection restarts child on same port", func(t *testing.T) {
		rec := patch(`{"prometheusUrl":"http://prom.monitoring:9090","prometheusHeader":"Basic dXNlcjpwYXNz"}`)
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		c := sup.find("alpha")
		if c == nil || c.port != port {
			t.Fatalf("child = %+v, want port %d", c, port)
		}
		if !hasArg("--prometheus-url=http://prom.monitoring:9090") || !hasArg("--prometheus-header-from-env=") {
			t.Fatalf("args = %v", c.cmdArgs)
		}
		recs, _ := repo.ListClusters()
		if recs[0].PrometheusURL != "http://prom.monitoring:9090" || recs[0].PrometheusHeader != "Basic dXNlcjpwYXNz" {
			t.Fatalf("stored = %+v", recs[0])
		}
	})

	t.Run("omitted header keeps stored credential", func(t *testing.T) {
		rec := patch(`{"prometheusUrl":"http://other:9090"}`)
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		recs, _ := repo.ListClusters()
		if recs[0].PrometheusHeader != "Basic dXNlcjpwYXNz" {
			t.Fatalf("credential lost: %+v", recs[0])
		}
		if !hasArg("--prometheus-header-from-env=") {
			t.Fatalf("header flag dropped: %v", sup.find("alpha").cmdArgs)
		}
	})

	t.Run("clear back to auto-discovery", func(t *testing.T) {
		rec := patch(`{"prometheusUrl":"","prometheusHeader":""}`)
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		if hasArg("--prometheus-") {
			t.Fatalf("prometheus flags survived clear: %v", sup.find("alpha").cmdArgs)
		}
	})

	t.Run("inherit, then replace with a local credential", func(t *testing.T) {
		if rec := patch(fmt.Sprintf(`{"prometheusUrl":%q}`, fixtureAliyunPrometheusURL)); rec.Code != 200 {
			t.Fatalf("configure URL: %d %s", rec.Code, rec.Body)
		}
		if rec := patch(`{"prometheusSingleCluster":true}`); rec.Code != 200 || !hasArg("--prometheus-single-cluster=") {
			t.Fatalf("configure trust: %d %s", rec.Code, rec.Body)
		}
		before := sup.find("alpha")
		if rec := patch(`{"prometheusUseGlobalAK":true}`); rec.Code != 200 {
			t.Fatalf("select global mode: %d %s", rec.Code, rec.Body)
		}
		recs, _ := repo.ListClusters()
		if !recs[0].PrometheusUseGlobalAK || recs[0].PrometheusHeader != "" || recs[0].PrometheusSingleCluster {
			t.Fatal("expected only the global selector and cleared trust assertions")
		}
		if sup.find("alpha") == before || !hasArg("--prometheus-header-from-env=Authorization=") || hasArg("--prometheus-single-cluster=") {
			t.Fatal("global selection did not restart the child with environment-based authentication")
		}
		status := doJSON(gw, sessionRequest("GET", "/api/clusters?managed=1")).Body.String()
		argv := strings.Join(sup.find("alpha").cmdArgs, " ")
		if !strings.Contains(status, `"prometheusUseGlobalAK":true`) || !strings.Contains(status, `"prometheusAuth":true`) ||
			strings.Contains(status+argv, "fixture-secret") || strings.Contains(status+argv, "fixture-id") ||
			strings.Contains(status+argv, cfg.prometheusAuthorization(recs[0])) {
			t.Fatal("global status or child argv exposed credential material or omitted the authentication state")
		}
		if rec := patch(`{"prometheusHeader":"Bearer fixture-local"}`); rec.Code != 200 {
			t.Fatalf("replace with local header: %d %s", rec.Code, rec.Body)
		}
		recs, _ = repo.ListClusters()
		if recs[0].PrometheusUseGlobalAK || recs[0].PrometheusHeader != "Bearer fixture-local" {
			t.Fatal("local override did not disable inheritance")
		}
	})

	t.Run("status exposes url to admins but never the credential", func(t *testing.T) {
		if rec := patch(`{"prometheusUrl":"http://prom:9090","prometheusHeader":"Basic secret-value"}`); rec.Code != 200 {
			t.Fatalf("code = %d", rec.Code)
		}
		// The pre-provisioned admin sees connection details.
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest("GET", "/api/clusters"))
		if strings.Contains(rec.Body.String(), "secret-value") {
			t.Fatalf("credential leaked via status: %s", rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), `"prometheusUrl":"http://prom:9090"`) || !strings.Contains(rec.Body.String(), `"prometheusAuth":true`) {
			t.Fatalf("status = %s", rec.Body.String())
		}
		// Anonymous callers get the switcher shape only.
		rec = httptest.NewRecorder()
		gw.ServeHTTP(rec, httptest.NewRequest("GET", "/api/clusters", nil))
		if strings.Contains(rec.Body.String(), "prometheusUrl") || strings.Contains(rec.Body.String(), "secret-value") {
			t.Fatalf("connection details leaked to anonymous: %s", rec.Body.String())
		}
	})

	t.Run("unknown cluster 404", func(t *testing.T) {
		r := sessionRequest("PATCH", "/api/clusters/ghost")
		r.Body = io.NopCloser(strings.NewReader(`{}`))
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if rec.Code != 404 {
			t.Fatalf("code = %d", rec.Code)
		}
	})

	t.Run("unauthenticated patch rejected", func(t *testing.T) {
		r := httptest.NewRequest("PATCH", "/api/clusters/alpha", strings.NewReader(`{}`))
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if rec.Code != 401 {
			t.Fatalf("code = %d", rec.Code)
		}
	})
}

// TestUpdateClusterPrometheusScope exercises the operator trust assertions
// end to end: spawn flags, minimal-PATCH semantics (unchanged scope never
// restarts), the backend-change lifetime (a new URL or credential clears
// both assertions even when the request re-sends them), and status exposure.
func TestUpdateClusterPrometheusScope(t *testing.T) {
	cfg := testConfig(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg.ChildPortBase = ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	sup, _ := runningSupervisorWithFakeKube(t, cfg, repo)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}

	if err := sup.addCluster(t.Context(), ClusterRecord{
		Name: "alpha", Kubeconfig: minimalKubeconfig,
		PrometheusURL: "http://prom.monitoring:9090", PrometheusSingleCluster: true,
	}); err != nil {
		t.Fatal(err)
	}
	patch := func(body string) *httptest.ResponseRecorder {
		r := sessionRequest("PATCH", "/api/clusters/alpha")
		r.Body = io.NopCloser(strings.NewReader(body))
		r.ContentLength = int64(len(body))
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		return rec
	}
	hasArg := func(prefix string) bool {
		for _, arg := range sup.find("alpha").cmdArgs {
			if strings.HasPrefix(arg, prefix) {
				return true
			}
		}
		return false
	}
	stored := func() ClusterRecord {
		recs, _ := repo.ListClusters()
		return recs[0]
	}

	t.Run("single-cluster trust rides argv and persists", func(t *testing.T) {
		if !hasArg("--prometheus-single-cluster=true") || hasArg("--prometheus-cluster-label=") {
			t.Fatalf("args = %v", sup.find("alpha").cmdArgs)
		}
		if !stored().PrometheusSingleCluster || stored().PrometheusClusterLabel != "" {
			t.Fatalf("stored = %+v", stored())
		}
	})

	t.Run("label assertion replaces single-cluster trust", func(t *testing.T) {
		rec := patch(`{"prometheusUrl":"http://prom.monitoring:9090","prometheusSingleCluster":false,"prometheusClusterLabel":"cluster=production"}`)
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		if !hasArg("--prometheus-cluster-label=cluster=production") || hasArg("--prometheus-single-cluster") {
			t.Fatalf("args = %v", sup.find("alpha").cmdArgs)
		}
		if stored().PrometheusSingleCluster || stored().PrometheusClusterLabel != "cluster=production" {
			t.Fatalf("stored = %+v", stored())
		}
	})

	t.Run("unchanged scope does not restart", func(t *testing.T) {
		before := sup.find("alpha")
		rec := patch(`{"prometheusUrl":"http://prom.monitoring:9090","prometheusSingleCluster":false,"prometheusClusterLabel":"cluster=production"}`)
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		if sup.find("alpha") != before {
			t.Fatal("unchanged scope restarted the child")
		}
	})

	t.Run("backend change clears assertions", func(t *testing.T) {
		// The request re-sends the label, but the new URL invalidates it.
		rec := patch(`{"prometheusUrl":"http://other:9090","prometheusClusterLabel":"cluster=production"}`)
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		if hasArg("--prometheus-cluster-label=") || hasArg("--prometheus-single-cluster") {
			t.Fatalf("assertions survived backend change: %v", sup.find("alpha").cmdArgs)
		}
		if stored().PrometheusSingleCluster || stored().PrometheusClusterLabel != "" {
			t.Fatalf("stored = %+v", stored())
		}
	})

	t.Run("re-assert against the current backend", func(t *testing.T) {
		rec := patch(`{"prometheusUrl":"http://other:9090","prometheusClusterLabel":"cluster=production"}`)
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		if !hasArg("--prometheus-cluster-label=cluster=production") || stored().PrometheusClusterLabel != "cluster=production" {
			t.Fatalf("re-assertion lost: args = %v stored = %+v", sup.find("alpha").cmdArgs, stored())
		}
	})

	t.Run("invalid combination refused", func(t *testing.T) {
		rec := patch(`{"prometheusUrl":"http://other:9090","prometheusSingleCluster":true,"prometheusClusterLabel":"cluster=production"}`)
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), "not both") {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		if stored().PrometheusClusterLabel != "cluster=production" {
			t.Fatalf("refused patch persisted: %+v", stored())
		}
	})

	t.Run("status exposes assertions to admins, strips for anonymous", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest("GET", "/api/clusters"))
		if !strings.Contains(rec.Body.String(), `"prometheusClusterLabel":"cluster=production"`) {
			t.Fatalf("status = %s", rec.Body.String())
		}
		rec = httptest.NewRecorder()
		gw.ServeHTTP(rec, httptest.NewRequest("GET", "/api/clusters", nil))
		if strings.Contains(rec.Body.String(), "prometheusClusterLabel") || strings.Contains(rec.Body.String(), "prometheusSingleCluster") {
			t.Fatalf("assertions leaked to anonymous: %s", rec.Body.String())
		}
	})
}

// TestUpdateClusterKubeconfig: PATCH replaces the stored kubeconfig
// wholesale (write-only — the API never echoes it), restarting the child on
// the same port; an empty value keeps the stored credential, and invalid
// content is refused before anything is persisted.
func TestUpdateClusterKubeconfig(t *testing.T) {
	cfg := testConfig(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg.ChildPortBase = ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	sup, _ := runningSupervisorWithFakeKube(t, cfg, repo)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	port := sup.find("alpha").port
	// The handler trims the pasted content before persisting it.
	stored := strings.TrimSpace(replacedKubeconfig)

	patch := func(body string) *httptest.ResponseRecorder {
		r := sessionRequest("PATCH", "/api/clusters/alpha")
		r.Body = io.NopCloser(strings.NewReader(body))
		r.ContentLength = int64(len(body))
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		return rec
	}

	t.Run("replacement restarts child on same port and persists", func(t *testing.T) {
		body, err := json.Marshal(map[string]string{"kubeconfig": replacedKubeconfig})
		if err != nil {
			t.Fatal(err)
		}
		rec := patch(string(body))
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		c := sup.find("alpha")
		if c == nil || c.port != port {
			t.Fatalf("child = %+v, want port %d", c, port)
		}
		recs, _ := repo.ListClusters()
		if recs[0].Kubeconfig != stored {
			t.Fatalf("stored kubeconfig not replaced: %q", recs[0].Kubeconfig)
		}
		pinned, err := os.ReadFile(filepath.Join(c.dir, "kubeconfig"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(pinned), "https://three.example.com") {
			t.Fatalf("pinned kubeconfig = %s", pinned)
		}
	})

	t.Run("empty value keeps the stored credential", func(t *testing.T) {
		if rec := patch(`{"kubeconfig":""}`); rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		recs, _ := repo.ListClusters()
		if recs[0].Kubeconfig != stored {
			t.Fatalf("credential lost: %q", recs[0].Kubeconfig)
		}
	})

	t.Run("invalid kubeconfig refused before persistence", func(t *testing.T) {
		if rec := patch(`{"kubeconfig":"not: [valid: yaml"}`); rec.Code != 400 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		recs, _ := repo.ListClusters()
		if recs[0].Kubeconfig != stored {
			t.Fatal("invalid update persisted")
		}
	})

	t.Run("status never echoes the kubeconfig", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest("GET", "/api/clusters"))
		if strings.Contains(rec.Body.String(), "three.example.com") || strings.Contains(rec.Body.String(), "token: xyz") {
			t.Fatalf("kubeconfig leaked via status: %s", rec.Body.String())
		}
	})
}

// GET /api/clusters: cluster names are not secret — every logged-in user
// sees the full switcher list (entering a cluster is still grant-gated in
// serveCluster, covered by TestClusterVisibilityGate); anonymous callers
// see none. Connection details (context, Prometheus URL/auth presence) are
// operator information and only reach a logged-in super admin.
func TestClusterListRedactedForNonAdmins(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	sup, _ := runningSupervisorWithFakeKube(t, cfg, repo)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.addCluster(t.Context(), ClusterRecord{
		Name: "alpha", Kubeconfig: minimalKubeconfig,
		PrometheusURL: "http://prom.monitoring:9090", PrometheusHeader: "Basic secret-value",
	}); err != nil {
		t.Fatal(err)
	}
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "beta", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}

	list := func(r *http.Request) []map[string]any {
		t.Helper()
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		var st []map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
			t.Fatal(err)
		}
		return st
	}
	byName := func(st []map[string]any, name string) map[string]any {
		t.Helper()
		for _, c := range st {
			if c["name"] == name {
				return c
			}
		}
		t.Fatalf("cluster %s missing from list: %v", name, st)
		return nil
	}

	// Anonymous callers see no clusters at all.
	if st := list(httptest.NewRequest("GET", "/api/clusters", nil)); len(st) != 0 {
		t.Fatalf("anonymous saw clusters: %v", st)
	}

	// carol holds no grant anywhere: the list is still fully visible, but
	// operator details are redacted and the switcher shape stays intact.
	st := list(sessionRequestAs("GET", "/api/clusters", "carol@example.com", ""))
	if len(st) != 2 {
		t.Fatalf("grantless user list = %v", st)
	}
	for _, c := range st {
		if _, ok := c["ready"]; !ok {
			t.Fatalf("ready missing: %v", c)
		}
		for _, key := range []string{"context", "prometheusUrl", "prometheusAuth"} {
			if _, ok := c[key]; ok {
				t.Fatalf("%s leaked to non-admin: %v", key, c)
			}
		}
	}

	// bob holds a direct grant on alpha: same full list, same redaction.
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "default", roleReadonly)
	st = list(sessionRequestAs("GET", "/api/clusters", "bob@example.com", ""))
	if len(st) != 2 {
		t.Fatalf("granted user list = %v", st)
	}
	if c := byName(st, "alpha"); c["url"] != "/c/alpha/" {
		t.Fatalf("switcher shape lost: %v", c)
	}

	// Super admin: full connection details, still never the credential.
	st = list(sessionRequest("GET", "/api/clusters"))
	c := byName(st, "alpha")
	if c["context"] != "ctx-one" || c["prometheusUrl"] != "http://prom.monitoring:9090" || c["prometheusAuth"] != true {
		t.Fatalf("admin view = %v", c)
	}
}

func TestChildResponseRedaction(t *testing.T) {
	cfg := testConfig(t)
	sup := newSupervisor(cfg, newMemRepo())
	connJSON := `{"state":"disconnected","context":"ctx-one","clusterName":"prod","connectionId":7,"errorType":"network","error":"Get \"https://10.0.0.1:6443/version\": dial tcp 10.0.0.1:6443: connect: connection refused","progressMessage":"Loading cluster data…","contexts":[{"name":"ctx-one","originalName":"arn:aws:eks:us-east-1:123456789012:cluster/prod","cluster":"prod","user":"oidc-user","isCurrent":true,"source":"/home/op/.kube/config","awsProfile":"prod-admin","namespace":"default"}]}`
	contextsJSON := `[{"name":"ctx-one","originalName":"arn:aws:eks:us-east-1:123456789012:cluster/prod","cluster":"prod","user":"oidc-user","isCurrent":true,"source":"/home/op/.kube/config","awsProfile":"prod-admin","namespace":"default"}]`
	configJSON := `{"management":"operator","file":{"port":9280,"prometheusUrl":"http://prom.monitoring:9090","kubecostUrl":"http://kubecost:9090","kubecostClusterId":"cluster-one","argoCdUrl":"https://argocd.example.com","argoCdToken":"tok","prometheusHeaders":{"Authorization":"Basic secret"}},"effective":{"port":9280,"prometheusUrl":"http://prom.monitoring:9090"},"integrationProfiles":{"prometheus":{"state":"ready","url":"http://prom.monitoring:9090","secretSet":true,"error":"dial http://prom.monitoring:9090 failed"}},"argoCdCliSession":{"server":"argocd.example.com","user":"admin"},"prometheusHeaderKeys":["Authorization"],"prometheusServerManaged":true}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/api/connection"):
			_, _ = w.Write([]byte(connJSON))
		case strings.HasSuffix(r.URL.Path, "/api/contexts"):
			_, _ = w.Write([]byte(contextsJSON))
		case strings.HasSuffix(r.URL.Path, "/api/config"):
			_, _ = w.Write([]byte(configJSON))
		default:
			_, _ = w.Write([]byte("alpha"))
		}
	}))
	t.Cleanup(srv.Close)
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil {
		t.Fatal(err)
	}
	injectChild(t, sup, "alpha", port)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	repo := sup.repo.(*memRepo)
	_ = repo.AddAdmin("alice@example.com")
	// bob needs a grant to reach the cluster at all (visibility gate); the
	// redaction below is about what he sees once inside. The grant's FK
	// needs the cluster record even though the child is stub-injected.
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "default", roleReadonly)

	get := func(username, path string) (int, []byte) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequestAs("GET", "/c/alpha"+path, username, ""))
		return rec.Code, rec.Body.Bytes()
	}

	t.Run("connection redacted for non-admins", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequestAs("GET", "/c/alpha/api/connection", "bob@example.com", ""))
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		if rec.Header().Get("Content-Length") != strconv.Itoa(rec.Body.Len()) {
			t.Fatalf("Content-Length %q != body %d", rec.Header().Get("Content-Length"), rec.Body.Len())
		}
		var st map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
			t.Fatal(err)
		}
		// Functional shell survives: the frontend keys retry logic and views on it.
		if st["state"] != "disconnected" || st["context"] != "ctx-one" || st["errorType"] != "network" || st["connectionId"] != float64(7) {
			t.Fatalf("functional fields lost: %v", st)
		}
		if strings.Contains(st["error"].(string), "10.0.0.1") {
			t.Fatalf("API server URL leaked in error: %v", st["error"])
		}
		c0 := st["contexts"].([]any)[0].(map[string]any)
		if c0["name"] != "ctx-one" || c0["isCurrent"] != true {
			t.Fatalf("functional context fields lost: %v", c0)
		}
		for _, k := range []string{"user", "source", "awsProfile", "namespace", "originalName"} {
			if _, ok := c0[k]; ok {
				t.Fatalf("kubeconfig metadata %q leaked: %v", k, c0)
			}
		}
	})

	t.Run("contexts enumeration redacted", func(t *testing.T) {
		code, body := get("bob@example.com", "/api/contexts")
		if code != 200 {
			t.Fatalf("code = %d body = %s", code, body)
		}
		var arr []any
		if err := json.Unmarshal(body, &arr); err != nil {
			t.Fatal(err)
		}
		c0 := arr[0].(map[string]any)
		if c0["name"] != "ctx-one" || c0["isCurrent"] != true {
			t.Fatalf("functional context fields lost: %v", c0)
		}
		for _, k := range []string{"user", "source", "awsProfile", "namespace", "originalName"} {
			if _, ok := c0[k]; ok {
				t.Fatalf("kubeconfig metadata %q leaked: %v", k, c0)
			}
		}
	})

	t.Run("config redacted", func(t *testing.T) {
		code, body := get("bob@example.com", "/api/config")
		if code != 200 {
			t.Fatalf("code = %d body = %s", code, body)
		}
		var view map[string]any
		if err := json.Unmarshal(body, &view); err != nil {
			t.Fatal(err)
		}
		if view["management"] != "operator" {
			t.Fatalf("management lost: %v", view)
		}
		for _, section := range []string{"file", "effective"} {
			sec := view[section].(map[string]any)
			if sec["port"] != float64(9280) {
				t.Fatalf("%s.port lost: %v", section, sec)
			}
			for _, k := range []string{"prometheusUrl", "kubecostUrl", "kubecostClusterId", "argoCdUrl", "argoCdToken", "prometheusHeaders"} {
				if _, ok := sec[k]; ok {
					t.Fatalf("%s.%s leaked", section, k)
				}
			}
		}
		prof := view["integrationProfiles"].(map[string]any)["prometheus"].(map[string]any)
		if prof["state"] != "ready" || prof["secretSet"] != true {
			t.Fatalf("presence signals lost: %v", prof)
		}
		for _, k := range []string{"url", "error"} {
			if _, ok := prof[k]; ok {
				t.Fatalf("profile %q leaked: %v", k, prof)
			}
		}
		if _, ok := view["argoCdCliSession"]; ok {
			t.Fatal("argoCdCliSession leaked")
		}
		if _, ok := view["prometheusHeaderKeys"]; !ok {
			t.Fatal("header-name presence signal lost")
		}
	})

	t.Run("super admin sees everything", func(t *testing.T) {
		code, body := get("alice@example.com", "/api/connection")
		if code != 200 || !strings.Contains(string(body), "10.0.0.1") || !strings.Contains(string(body), "oidc-user") || !strings.Contains(string(body), "123456789012") {
			t.Fatalf("admin connection view redacted: code=%d body=%s", code, body)
		}
		code, body = get("alice@example.com", "/api/contexts")
		if code != 200 || !strings.Contains(string(body), "/home/op/.kube/config") {
			t.Fatalf("admin contexts view redacted: code=%d body=%s", code, body)
		}
		code, body = get("alice@example.com", "/api/config")
		if code != 200 || !strings.Contains(string(body), "prom.monitoring:9090") || !strings.Contains(string(body), "argoCdCliSession") {
			t.Fatalf("admin config view redacted: code=%d body=%s", code, body)
		}
	})

	t.Run("other paths untouched", func(t *testing.T) {
		code, body := get("bob@example.com", "/api/resources/pods/shop")
		if code != 200 || string(body) != "alpha" {
			t.Fatalf("code = %d body = %q", code, body)
		}
	})
}

func TestClusterAdoptionPreflight(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	sup := newSupervisor(cfg, repo)
	var syncClients atomic.Int32
	cs := fake.NewSimpleClientset()
	sup.kubeClient = func(rec ClusterRecord) (kubernetes.Interface, error) {
		if rec.TimelineID == "" {
			return kubeClientFor(rec)
		}
		syncClients.Add(1)
		return cs, nil
	}
	startTestSupervisor(t, sup)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	var apiStatus atomic.Int32
	var probes atomic.Int32
	api := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		probes.Add(1)
		if r.Method != http.MethodGet || r.URL.Path != "/apis/rbac.authorization.k8s.io/v1/rolebindings" ||
			r.URL.Query().Get("labelSelector") != managedByLabel+"="+managedByValue || r.URL.Query().Get("limit") != "1" {
			t.Errorf("unexpected probe: %s %s", r.Method, r.URL)
		}
		if r.Header.Get("Authorization") != "Bearer abc" {
			t.Error("probe did not use the submitted kubeconfig credentials")
		}
		if records, _ := repo.ListClusters(); len(records) != 0 {
			t.Error("cluster persisted before probe completed")
		}
		w.Header().Set("Content-Type", "application/json")
		switch status := int(apiStatus.Load()); status {
		case http.StatusOK:
			_, _ = io.WriteString(w, `{"apiVersion":"rbac.authorization.k8s.io/v1","kind":"RoleBindingList","items":[]}`)
		case http.StatusGatewayTimeout:
			<-r.Context().Done()
		default:
			w.WriteHeader(status)
			_, _ = fmt.Fprintf(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","code":%d,"message":"upstream private detail"}`, status)
		}
	}))
	defer api.Close()
	offline := httptest.NewServer(http.NotFoundHandler())
	offline.Close()
	post := func(server string) *httptest.ResponseRecorder {
		kubeconfig := strings.Replace(minimalKubeconfig, `server: "https://one.example.com"`,
			fmt.Sprintf("server: %q, insecure-skip-tls-verify: true", api.URL+"/wrong-context"), 1)
		kubeconfig = strings.Replace(kubeconfig, `server: "https://two.example.com"`,
			fmt.Sprintf("server: %q, insecure-skip-tls-verify: true", server), 1)
		body := fmt.Sprintf(`{"name":"alpha","kubeconfig":%q,"context":"ctx-two","params":{"disable-exec":"true"}}`, kubeconfig)
		return doJSON(gw, sessionRequestAs(http.MethodPost, "/api/clusters", "alice@example.com", body))
	}
	for _, tc := range []struct {
		name       string
		upstream   int
		wantStatus int
		wantError  adoptionProbeError
	}{
		{"unreachable", 0, http.StatusBadGateway, adoptionUnreachable},
		{"invalid credentials", http.StatusUnauthorized, http.StatusUnprocessableEntity, adoptionUnauthorized},
		{"missing rolebinding permission", http.StatusForbidden, http.StatusUnprocessableEntity, adoptionForbidden},
		{"timeout", http.StatusGatewayTimeout, http.StatusGatewayTimeout, adoptionTimedOut},
	} {
		t.Run(tc.name, func(t *testing.T) {
			apiStatus.Store(int32(tc.upstream))
			server := api.URL
			if tc.upstream == 0 {
				server = offline.URL
			}
			// 即使已纳管集群正在对账，失败的预检也不等生命周期锁。
			sup.lifecycleMu.Lock()
			defer sup.lifecycleMu.Unlock()
			result := make(chan *httptest.ResponseRecorder, 1)
			go func() { result <- post(server) }()
			select {
			case rec := <-result:
				if rec.Code != tc.wantStatus || strings.TrimSpace(rec.Body.String()) != tc.wantError.Error() {
					t.Fatalf("code = %d, body = %q", rec.Code, rec.Body.String())
				}
			case <-time.After(adoptionProbeTimeout + 2*time.Second):
				t.Fatal("probe waited for the lifecycle lock or exceeded its deadline")
			}
			if records, _ := repo.ListClusters(); len(records) != 0 {
				t.Fatal("rejected cluster was persisted")
			}
			if params, _ := repo.ListClusterParams("alpha"); len(params) != 0 {
				t.Fatal("rejected cluster's parameters were persisted")
			}
			if sup.find("alpha") != nil || syncClients.Load() != 0 {
				t.Fatal("rejected cluster was started or reconciled")
			}
			if _, err := os.Stat(filepath.Join(cfg.StateDir, "alpha")); !os.IsNotExist(err) {
				t.Fatalf("rejected cluster left a state directory: %v", err)
			}
		})
	}
	apiStatus.Store(http.StatusOK)
	rec := post(api.URL)
	if rec.Code != http.StatusCreated {
		t.Fatalf("retry code = %d, body = %s", rec.Code, rec.Body.String())
	}
	if records, _ := repo.ListClusters(); len(records) != 1 || records[0].Context != "ctx-two" || records[0].TimelineID == "" {
		t.Fatal("successful retry did not persist the selected cluster and context")
	}
	if c := sup.find("alpha"); c == nil || c.context != "ctx-two" || syncClients.Load() == 0 {
		t.Fatal("successful retry did not spawn and reconcile the selected cluster")
	}
	if n := probes.Load(); n != 4 {
		t.Fatalf("want one HTTP probe per reachable request, got %d", n)
	}
}

func TestManagementAPI(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	cfg.AuthSecret = "test-secret"
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	sup, _ := runningSupervisorWithFakeKube(t, cfg, repo) // adoption syncs admin RBAC; keep it off the network
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	post := func(body string, authenticated bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/clusters", strings.NewReader(body))
		if authenticated {
			user := &pkgauth.User{Username: "alice@example.com"}
			for _, c := range pkgauth.CreateSessionCookie(user, newGatewaySessionID(time.Now()), "", cfg.AuthSecret, time.Hour, false) {
				r.AddCookie(c)
			}
		}
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		return rec
	}

	t.Run("unauthenticated add rejected", func(t *testing.T) {
		rec := post(`{"name":"alpha","kubeconfig":`+strconv.Quote(minimalKubeconfig)+`}`, false)
		if rec.Code != 401 {
			t.Fatalf("code = %d", rec.Code)
		}
	})

	t.Run("cross-origin add rejected", func(t *testing.T) {
		r := sessionRequest("POST", "/api/clusters")
		r.Header.Set("Origin", "http://evil.example.com")
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if rec.Code != 403 {
			t.Fatalf("code = %d", rec.Code)
		}
	})

	t.Run("add persists and spawns", func(t *testing.T) {
		rec := post(`{"name":"alpha","kubeconfig":`+strconv.Quote(minimalKubeconfig)+`}`, true)
		if rec.Code != 201 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		if sup.find("alpha") == nil {
			t.Fatal("child not spawned")
		}
		if recs, _ := repo.ListClusters(); len(recs) != 1 {
			t.Fatalf("repo = %+v", recs)
		}
	})

	t.Run("duplicate add 409", func(t *testing.T) {
		rec := post(`{"name":"alpha","kubeconfig":`+strconv.Quote(minimalKubeconfig)+`}`, true)
		if rec.Code != 409 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("invalid name 400", func(t *testing.T) {
		rec := post(`{"name":"Bad_Name","kubeconfig":`+strconv.Quote(minimalKubeconfig)+`}`, true)
		if rec.Code != 400 {
			t.Fatalf("code = %d", rec.Code)
		}
	})

	t.Run("delete removes child and record", func(t *testing.T) {
		r := sessionRequest("DELETE", "/api/clusters/alpha")
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		if sup.find("alpha") != nil {
			t.Fatal("child survived delete")
		}
		if recs, _ := repo.ListClusters(); len(recs) != 0 {
			t.Fatalf("repo = %+v", recs)
		}
	})

	t.Run("delete unknown 404", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest("DELETE", "/api/clusters/ghost"))
		if rec.Code != 404 {
			t.Fatalf("code = %d", rec.Code)
		}
	})

	t.Run("unauthenticated delete rejected", func(t *testing.T) {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, httptest.NewRequest("DELETE", "/api/clusters/alpha", nil))
		if rec.Code != 401 {
			t.Fatalf("code = %d", rec.Code)
		}
	})
}

func TestGatewayChildDown(t *testing.T) {
	cfg := testConfig(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	sup := newSupervisor(cfg, repo)
	// A child whose port has nothing listening: proxy must answer 502.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	injectChild(t, sup, "alpha", port)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("GET", "/c/alpha/api/topology"))
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("code = %d", rec.Code)
	}
}

func TestWriteDexConfig(t *testing.T) {
	cfg := testConfig(t)
	out := filepath.Join(t.TempDir(), "dex.yaml")
	if err := writeDexConfig(cfg, out); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	s := string(data)
	if strings.Count(s, "http://localhost:9290/auth/callback") != 1 {
		t.Fatalf("want exactly one callback:\n%s", s)
	}
	if strings.Contains(s, "/c/") {
		t.Fatalf("per-cluster callbacks must be gone:\n%s", s)
	}
	if !strings.Contains(s, "admin@example.com") {
		t.Fatal("static test user missing")
	}
}
