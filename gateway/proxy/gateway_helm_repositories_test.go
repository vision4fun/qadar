package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"helm.sh/helm/v3/pkg/helmpath"
	"helm.sh/helm/v3/pkg/repo"
)

type helmIndexRoundTrip func(*http.Request) (*http.Response, error)

func (f helmIndexRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestManagedHelmRepositories(t *testing.T) {
	const admin = "alice@example.com"
	const ops = "bob@example.com"
	g, sup, children := testGatewayWithAdmins(t, admin)
	if err := sup.repo.SetUserNamespace(ops, "alpha", "team-a", roleOps); err != nil {
		t.Fatal(err)
	}
	hits := 0
	indexBody := "apiVersion: v1\nentries: {}\n"
	g.helmIndexClient = &http.Client{Transport: helmIndexRoundTrip(func(r *http.Request) (*http.Response, error) {
		hits++
		if r.URL.String() != "https://charts.example.org/library/index.yaml" || r.Header.Get("Authorization") != "" {
			t.Fatalf("unexpected index request: %s", r.URL)
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(indexBody))}, nil
	})}
	const add = `{"name":"demo", "url":"https://charts.example.org/library/"}`
	const remove = `{"name":"demo", "url":"https://charts.example.org/library"}`
	path := "/c/alpha" + helmReposPath
	call := func(method, user, body string, want int) {
		t.Helper()
		res := doJSON(g, sessionRequestAs(method, path, user, body))
		if res.Code != want {
			t.Fatalf("%s %s as %s: got %d, want %d: %s", method, path, user, res.Code, want, res.Body)
		}
	}
	call(http.MethodPost, ops, add, http.StatusForbidden)
	call(http.MethodDelete, ops, remove, http.StatusForbidden)
	res := doJSON(g, httptest.NewRequest(http.MethodPost, path, strings.NewReader(add)))
	if res.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated add: %d %s", res.Code, res.Body)
	}
	crossOrigin := sessionRequestAs(http.MethodPost, path, admin, add)
	crossOrigin.Header.Set("Origin", "https://other.example.org")
	if got := doJSON(g, crossOrigin).Code; got != http.StatusForbidden {
		t.Fatalf("cross-origin add got %d", got)
	}
	call(http.MethodPost, admin, `{"name":"../demo","url":"https://charts.example.org"}`, http.StatusBadRequest)
	call(http.MethodPost, admin, `{"name":"demo","url":"http://169.254.169.254"}`, http.StatusBadRequest)
	call(http.MethodPost, admin, `{"name":"demo","url":"https://charts.example.org","namespace":"team-a","releaseName":"demo"}`, http.StatusBadRequest)
	if hits != 0 {
		t.Fatalf("invalid requests downloaded %d indexes", hits)
	}
	config, cache := sup.find("alpha").helmRepoPaths()
	other, _ := sup.find("beta").helmRepoPaths()
	index := filepath.Join(cache, helmpath.CacheIndexFile("demo"))
	assertMissing := func(path string) {
		t.Helper()
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be absent, stat: %v", path, err)
		}
	}
	indexBody = "apiVersion: v1\nkind: ConfigMap\n"
	call(http.MethodPost, admin, add, http.StatusBadGateway)
	assertMissing(config)
	assertMissing(index)
	indexBody = "apiVersion: v1\nentries: {}\n"
	call(http.MethodPost, admin, add, http.StatusOK)
	f, err := repo.LoadFile(config)
	if err != nil || f.Get("demo") == nil || f.Get("demo").URL != "https://charts.example.org/library" {
		t.Fatalf("Helm could not read the new repository: %v, %v", f, err)
	}
	if _, err := repo.LoadIndexFile(index); err != nil {
		t.Fatal(err)
	}
	assertMissing(other)
	call(http.MethodPost, admin, add, http.StatusConflict)
	if hits != 2 {
		t.Fatalf("expected one valid and one invalid index request, got %d", hits)
	}
	call(http.MethodDelete, admin, `{"name":"demo","url":"https://other.example.org"}`, http.StatusConflict)
	call(http.MethodDelete, admin, remove, http.StatusOK)
	assertMissing(index)
	call(http.MethodDelete, admin, remove, http.StatusNotFound)
	f, err = repo.LoadFile(config)
	if err != nil || f.Get("demo") != nil {
		t.Fatalf("Helm file still contains removed repository: %v, %v", f, err)
	}

	// ops 的查询、刷新、安装仍以本人身份走子进程，而不是走超管配置接口。
	for _, request := range []struct{ method, path, body string }{
		{http.MethodGet, path, ""},
		{http.MethodPost, path + "/demo/update", ""},
		{http.MethodPost, "/c/alpha/api/helm/releases/install-stream", `{"namespace":"team-a","chartName":"example"}`},
	} {
		res := doJSON(g, sessionRequestAs(request.method, request.path, ops, request.body))
		if res.Code != http.StatusOK || children["alpha"].path != request.path || children["alpha"].user != ops {
			t.Fatalf("ops %s %s was not forwarded with their identity: %d %s", request.method, request.path, res.Code, res.Body)
		}
	}
}

func TestManagedHelmRepositoryNetworkRules(t *testing.T) {
	for _, addr := range []string{"127.0.0.1", "::1", "::ffff:127.0.0.1", "10.0.0.2", "192.168.0.1", "fd00::1", "169.254.169.254", "100.100.100.200", "0.0.0.0"} {
		if publicHelmRepoIP(netip.MustParseAddr(addr)) {
			t.Errorf("unexpectedly allowed %s", addr)
		}
	}
	for _, raw := range []string{"oci://packages.example.org/charts", "https://user:pw@charts.example.org", "https://charts.example.org?token=abc", "https://charts.example.org#fragment"} {
		if _, err := parseManagedHelmRepoURL(raw); err == nil {
			t.Errorf("accepted %q", raw)
		}
	}
	if _, err := parseManagedHelmRepoURL("https://charts.example.org/team"); err != nil {
		t.Fatal(err)
	}
}

func TestManagedHelmRepositoryPathsIgnoreSharedEnv(t *testing.T) {
	t.Setenv("HELM_REPOSITORY_CONFIG", "/shared/repositories.yaml")
	t.Setenv("HELM_REPOSITORY_CACHE", "/shared/cache")
	s := &supervisor{}
	c := &child{dir: t.TempDir()}
	config, cache := c.helmRepoPaths()
	for key, want := range map[string]string{"HELM_REPOSITORY_CONFIG": config, "HELM_REPOSITORY_CACHE": cache} {
		last := ""
		for _, kv := range s.childEnv(c) {
			if value, ok := strings.CutPrefix(kv, key+"="); ok {
				last = value
			}
		}
		if last != want || !strings.HasPrefix(last, filepath.Join(c.dir, "home")+string(os.PathSeparator)) {
			t.Errorf("%s resolves to %q, want private path %q", key, last, want)
		}
	}
}
