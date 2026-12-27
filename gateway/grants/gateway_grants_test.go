package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
)

// grantsAPITest builds a running gateway with one adopted cluster and alice
// as super admin; fakeKube keeps the RBAC assertions off the network.
func grantsAPITest(t *testing.T) (*gateway, *supervisor, *memRepo) {
	t.Helper()
	return grantsAPITestWithUnavailableCluster(t, "")
}

func grantsAPITestWithUnavailableCluster(t *testing.T, unavailableCluster string) (*gateway, *supervisor, *memRepo) {
	t.Helper()
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	sup := newSupervisor(cfg, repo)
	cs := fakeKube(sup)
	if unavailableCluster != "" {
		sup.kubeClient = func(rec ClusterRecord) (kubernetes.Interface, error) {
			if rec.Name == unavailableCluster && rec.TimelineID != "" {
				return nil, errors.New("cluster unreachable")
			}
			return cs, nil
		}
	}
	startTestSupervisor(t, sup)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	return gw, sup, repo
}

func doJSON(gw *gateway, r *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, r)
	return rec
}

func TestGrantsAPIAuth(t *testing.T) {
	gw, _, _ := grantsAPITest(t)

	// Unauthenticated management reads/writes get the 401 oidc shape.
	rec := doJSON(gw, httptest.NewRequest("GET", "/api/clusters/alpha/projects", nil))
	if rec.Code != 401 {
		t.Fatalf("anonymous list code = %d", rec.Code)
	}
	rec = doJSON(gw, httptest.NewRequest("POST", "/api/clusters/alpha/projects", strings.NewReader(`{"name":"x"}`)))
	if rec.Code != 401 {
		t.Fatalf("anonymous create code = %d", rec.Code)
	}
	// Logged-in non-admin is refused.
	rec = doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/projects", "bob@example.com", ""))
	if rec.Code != 403 {
		t.Fatalf("bob list code = %d", rec.Code)
	}
	rec = doJSON(gw, sessionRequestAs("POST", "/api/users/bob@example.com/namespaces", "bob@example.com",
		`{"cluster":"alpha","namespace":"default","role":"ops"}`))
	if rec.Code != 403 {
		t.Fatalf("bob self-grant code = %d", rec.Code)
	}
	// Cross-origin admin write is refused (CSRF).
	r := sessionRequest("POST", "/api/clusters/alpha/projects")
	r.Header.Set("Origin", "http://evil.example.com")
	r.Body = io.NopCloser(strings.NewReader(`{"name":"x"}`))
	if rec := doJSON(gw, r); rec.Code != 403 {
		t.Fatalf("cross-origin code = %d", rec.Code)
	}
}

func TestGrantsAPIProjectsFlow(t *testing.T) {
	gw, sup, repo := grantsAPITest(t)
	iface, err := sup.kubeClient(ClusterRecord{})
	if err != nil {
		t.Fatal(err)
	}
	cs := iface.(*fake.Clientset)

	create := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/projects", "alice@example.com", `{"name":"team-a","description":"shop team"}`))
	if create.Code != 201 {
		t.Fatalf("create code = %d body = %s", create.Code, create.Body.String())
	}
	if dup := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/projects", "alice@example.com", `{"name":"team-a"}`)); dup.Code != 409 {
		t.Fatalf("duplicate code = %d", dup.Code)
	}
	if bad := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/projects", "alice@example.com", `{"name":"Bad_Name"}`)); bad.Code != 400 {
		t.Fatalf("bad name code = %d", bad.Code)
	}
	// Projects live inside adopted clusters — an unknown one is a 404.
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/ghost/projects", "alice@example.com", "")); rec.Code != 404 {
		t.Fatalf("unknown cluster code = %d", rec.Code)
	}

	// Members: add, re-role, list, remove.
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/projects/team-a/members", "alice@example.com",
		`{"username":"bob@example.com","role":"readonly"}`)); rec.Code != 200 {
		t.Fatalf("add member code = %d body = %s", rec.Code, rec.Body.String())
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/projects/team-a/members/bob@example.com", "alice@example.com",
		`{"role":"ops"}`)); rec.Code != 200 {
		t.Fatalf("re-role code = %d body = %s", rec.Code, rec.Body.String())
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/projects/team-a/members/bob@example.com", "alice@example.com",
		`{"role":"admin"}`)); rec.Code != 400 {
		t.Fatalf("bad role code = %d", rec.Code)
	}
	rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/projects/team-a/members", "alice@example.com", ""))
	var members struct {
		Members []ProjectMember `json:"members"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &members); err != nil {
		t.Fatal(err)
	}
	if len(members.Members) != 1 || members.Members[0].Role != roleOps || members.Members[0].Source != sourceManual {
		t.Fatalf("members = %+v", members.Members)
	}

	// Namespace associations: validation then the happy path (no role — pure
	// scope, and always the project's own cluster).
	for _, body := range []string{
		`{"namespace":"Bad_NS"}`, // bad namespace
		`{}`,                     // missing namespace
	} {
		if rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/projects/team-a/namespaces", "alice@example.com", body)); rec.Code != 400 {
			t.Fatalf("validation %s: code = %d", body, rec.Code)
		}
	}
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/projects/team-a/namespaces", "alice@example.com",
		`{"namespace":"shop"}`)); rec.Code != 200 {
		t.Fatalf("grant ns code = %d body = %s", rec.Code, rec.Body.String())
	}
	// The mutation signaled the background reconcile; play the watch loop here
	// so the assertion is deterministic (bob is an ops member, so the
	// association grants him ops).
	sup.syncAllClusterRBAC()
	if _, err := cs.RbacV1().RoleBindings("shop").Get(context.Background(), opsBindingName, metav1.GetOptions{}); err != nil {
		t.Fatalf("ops binding not synced after grant: %v", err)
	}

	// Unknown project sub-resources are 404, not raw FK errors.
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/projects/ghost/members", "alice@example.com", "")); rec.Code != 404 {
		t.Fatalf("unknown project code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("DELETE", "/api/clusters/alpha/projects/ghost", "alice@example.com", "")); rec.Code != 404 {
		t.Fatalf("delete unknown code = %d", rec.Code)
	}

	// Revocations: ns grant, member, project (cascade).
	if rec := doJSON(gw, sessionRequestAs("DELETE", "/api/clusters/alpha/projects/team-a/namespaces/shop", "alice@example.com", "")); rec.Code != 200 {
		t.Fatalf("revoke ns code = %d body = %s", rec.Code, rec.Body.String())
	}
	sup.syncAllClusterRBAC() // drain the signaled reconcile deterministically
	if _, err := cs.RbacV1().RoleBindings("shop").Get(context.Background(), opsBindingName, metav1.GetOptions{}); err == nil {
		t.Fatal("binding survived revocation")
	}
	if rec := doJSON(gw, sessionRequestAs("DELETE", "/api/clusters/alpha/projects/team-a/members/bob@example.com", "alice@example.com", "")); rec.Code != 200 {
		t.Fatalf("remove member code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("DELETE", "/api/clusters/alpha/projects/team-a", "alice@example.com", "")); rec.Code != 200 {
		t.Fatalf("delete project code = %d", rec.Code)
	}
	if ps, _ := repo.ListProjects(); len(ps) != 0 {
		t.Fatalf("projects = %+v", ps)
	}
}

func TestGrantsAPIDirectUserGrants(t *testing.T) {
	gw, _, repo := grantsAPITest(t)
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/users/bob@example.com/namespaces", "alice@example.com",
		`{"cluster":"alpha","namespace":"logs","role":"ops"}`)); rec.Code != 200 {
		t.Fatalf("grant code = %d body = %s", rec.Code, rec.Body.String())
	}
	rec := doJSON(gw, sessionRequestAs("GET", "/api/users/bob@example.com/namespaces", "alice@example.com", ""))
	var list struct {
		Namespaces []NamespaceGrant `json:"namespaces"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Namespaces) != 1 || list.Namespaces[0].Role != roleOps {
		t.Fatalf("list = %+v", list.Namespaces)
	}
	if rec := doJSON(gw, sessionRequestAs("DELETE", "/api/users/bob@example.com/namespaces/alpha/logs", "alice@example.com", "")); rec.Code != 200 {
		t.Fatalf("revoke code = %d", rec.Code)
	}
	if gs, _ := repo.ListUserNamespaces("bob@example.com"); len(gs) != 0 {
		t.Fatalf("grant survived revoke: %+v", gs)
	}
	if rec := doJSON(gw, sessionRequestAs("DELETE", "/api/users/bob@example.com/namespaces/alpha/logs", "alice@example.com", "")); rec.Code != 404 {
		t.Fatalf("revoke unknown code = %d", rec.Code)
	}
}

func TestMyGrantsAPI(t *testing.T) {
	gw, _, repo := grantsAPITest(t)
	_ = repo.CreateProject("alpha", "team-a", "")
	_ = repo.SetProjectMember("alpha", "team-a", "bob@example.com", roleReadonly, sourceManual)
	_ = repo.SetProjectNamespace("alpha", "team-a", "shop")
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleOps) // direct ops wins
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "logs", roleReadonly)

	// Anonymous gets 401; login is the only requirement.
	if rec := doJSON(gw, httptest.NewRequest("GET", "/api/me/grants", nil)); rec.Code != 401 {
		t.Fatalf("anonymous me code = %d", rec.Code)
	}
	rec := doJSON(gw, sessionRequestAs("GET", "/api/me/grants", "bob@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("me code = %d body = %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Username string    `json:"username"`
		Admin    bool      `json:"admin"`
		Grants   []myGrant `json:"grants"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Username != "bob@example.com" || body.Admin || len(body.Grants) != 2 {
		t.Fatalf("me = %+v", body)
	}
	shop := body.Grants[1] // logs < shop
	if shop.Namespace != "shop" || shop.Role != roleOps || len(shop.Sources) != 2 ||
		shop.Sources[0] != "direct" || shop.Sources[1] != "project:team-a" {
		t.Fatalf("shop grant = %+v", shop)
	}
	if body.Grants[0].Namespace != "logs" || body.Grants[0].Sources[0] != "direct" {
		t.Fatalf("logs grant = %+v", body.Grants[0])
	}
	// Super admin: flagged, no namespace grants (cluster-admin instead).
	rec = doJSON(gw, sessionRequest("GET", "/api/me/grants"))
	var adminBody struct {
		Admin  bool      `json:"admin"`
		Grants []myGrant `json:"grants"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &adminBody)
	if !adminBody.Admin || len(adminBody.Grants) != 0 {
		t.Fatalf("admin me = %+v", adminBody)
	}
}

func TestMyGrantsOpsPending(t *testing.T) {
	gw, sup, repo := grantsAPITest(t)
	recs, err := repo.ListClusters()
	if err != nil || len(recs) != 1 {
		t.Fatalf("clusters = %+v, err = %v", recs, err)
	}
	alpha := recs[0]
	kube, err := sup.kubeClient(alpha)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	namespaces := kube.CoreV1().Namespaces()
	shop, err := namespaces.Create(ctx, protectedNamespace("shop"), metav1.CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	const existing = "existing@example.com"
	const pending = "pending@example.com"
	for _, user := range []string{existing, pending} {
		if _, err := repo.RecordLogin(user, nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := repo.SetUserNamespace(existing, alpha.Name, shop.Name, roleOps); err != nil {
		t.Fatal(err)
	}
	if err := sup.syncGrantBindings(alpha); err != nil {
		t.Fatal(err)
	}
	delete(shop.Labels, psaEnforceLabel)
	shop, err = namespaces.Update(ctx, shop, metav1.UpdateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.SetUserNamespace(pending, alpha.Name, shop.Name, roleOps); err != nil {
		t.Fatal(err)
	}
	if err := sup.syncGrantBindings(alpha); err == nil {
		t.Fatal("expected PodSecurity gate to block the new ops grant")
	}
	if err := repo.AddCluster(ClusterRecord{Name: "beta", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	if err := repo.SetUserNamespace(pending, "beta", "other", roleOps); err != nil {
		t.Fatal(err)
	}

	read := func(user string) myGrant {
		t.Helper()
		res := doJSON(gw, sessionRequestAs("GET", "/api/me/grants?cluster=alpha&username="+existing, user, ""))
		var body struct {
			Username string    `json:"username"`
			Grants   []myGrant `json:"grants"`
		}
		if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &body) != nil || body.Username != user || len(body.Grants) != 1 {
			t.Fatalf("my grants for %s = %d %s", user, res.Code, res.Body.String())
		}
		return body.Grants[0]
	}
	if grant := read(pending); grant.Cluster != "alpha" || grant.Namespace != "shop" || grant.Role != roleOps || !grant.Gated {
		t.Fatalf("pending grant = %+v", grant)
	}
	if grant := read(existing); grant.Gated {
		t.Fatalf("existing ops binding was marked pending: %+v", grant)
	}
	shop.Labels[psaEnforceLabel] = "restricted"
	if _, err := namespaces.Update(ctx, shop, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := sup.syncGrantBindings(alpha); err != nil {
		t.Fatal(err)
	}
	if grant := read(pending); grant.Gated {
		t.Fatalf("pending state survived PodSecurity protection: %+v", grant)
	}
}

// --- cluster visibility gate -------------------------------------------------

func TestClusterVisibilityGate(t *testing.T) {
	cfg := testConfig(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	_ = repo.AddCluster(ClusterRecord{Name: "beta", Kubeconfig: minimalKubeconfig})
	sup := newSupervisor(cfg, repo)
	fakeKube(sup)
	for _, name := range []string{"alpha", "beta"} {
		port, _ := stubChild(t, name)
		injectChild(t, sup, name, port)
	}
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}

	// bob without any grant: API 403, navigation a 403 notice that lists the
	// clusters (a way out, never a dead end).
	alphaRead := "/c/alpha/api/resources/deployments/shop/web"
	betaRead := "/c/beta/api/resources/deployments/shop/web"
	rec := doJSON(gw, sessionRequestAs("GET", alphaRead, "bob@example.com", ""))
	if rec.Code != 403 {
		t.Fatalf("bob api code = %d", rec.Code)
	}
	r := sessionRequestAs("GET", "/c/alpha/", "bob@example.com", "")
	r.Header.Set("Accept", "text/html")
	rec = doJSON(gw, r)
	if rec.Code != 403 || !strings.Contains(rec.Body.String(), "没有该集群的访问权限") {
		t.Fatalf("bob navigation code = %d body = %s", rec.Code, rec.Body.String())
	}
	// The notice names the caller's account so it can be handed to an admin.
	if !strings.Contains(rec.Body.String(), "当前账号：<code>bob@example.com</code>") {
		t.Fatalf("no-access page missing account line: %s", rec.Body.String())
	}
	// The notice links the other cluster so bob can switch away.
	if !strings.Contains(rec.Body.String(), `href="/c/beta/"`) {
		t.Fatalf("no-access page missing cluster link: %s", rec.Body.String())
	}
	// Root with clusters but no grant: the no-access notice (with the cluster
	// list), not setup.
	rec = doJSON(gw, sessionRequestAs("GET", "/", "bob@example.com", ""))
	if rec.Code != 403 || !strings.Contains(rec.Body.String(), "没有可访问的集群") ||
		!strings.Contains(rec.Body.String(), `href="/c/alpha/"`) {
		t.Fatalf("bob root code = %d body = %s", rec.Code, rec.Body.String())
	}
	// The switcher list is fully visible to any logged-in user (cluster names
	// are not secret) — only entry is grant-gated, as asserted above.
	rec = doJSON(gw, sessionRequestAs("GET", "/api/clusters", "bob@example.com", ""))
	var st []map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	if len(st) != 2 {
		t.Fatalf("bob clusters = %v", st)
	}

	// A direct grant on alpha opens exactly alpha.
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleReadonly)
	rec = doJSON(gw, sessionRequestAs("GET", alphaRead, "bob@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("granted bob code = %d body = %s", rec.Code, rec.Body.String())
	}
	if rec := doJSON(gw, sessionRequestAs("GET", betaRead, "bob@example.com", "")); rec.Code != 403 {
		t.Fatalf("beta still open: code = %d", rec.Code)
	}
	// Navigating to beta (no grant) shows the notice, not a dead end: alpha is
	// listed as accessible so bob can switch back.
	r = sessionRequestAs("GET", "/c/beta/", "bob@example.com", "")
	r.Header.Set("Accept", "text/html")
	rec = doJSON(gw, r)
	if rec.Code != 403 || !strings.Contains(rec.Body.String(), "没有该集群的访问权限") {
		t.Fatalf("bob beta navigation code = %d body = %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `href="/c/alpha/"`) || !strings.Contains(rec.Body.String(), "可访问") {
		t.Fatalf("beta notice missing accessible alpha link: %s", rec.Body.String())
	}
	rec = doJSON(gw, sessionRequestAs("GET", "/api/clusters", "bob@example.com", ""))
	st = nil
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	if len(st) != 2 {
		t.Fatalf("bob clusters after grant = %v", st)
	}
	// Landing picks the accessible cluster, never beta.
	rec = doJSON(gw, sessionRequestAs("GET", "/", "bob@example.com", ""))
	if rec.Code != 302 || rec.Header().Get("Location") != "/c/alpha/" {
		t.Fatalf("bob landing code = %d location = %q", rec.Code, rec.Header().Get("Location"))
	}
	// A project membership opens its cluster too.
	_ = repo.CreateProject("beta", "team-b", "")
	_ = repo.SetProjectMember("beta", "team-b", "bob@example.com", roleReadonly, sourceManual)
	_ = repo.SetProjectNamespace("beta", "team-b", "shop")
	if rec := doJSON(gw, sessionRequestAs("GET", betaRead, "bob@example.com", "")); rec.Code != 200 {
		t.Fatalf("project grant code = %d", rec.Code)
	}
	// Super admin reaches everything without any grant row.
	if rec := doJSON(gw, sessionRequest("GET", betaRead)); rec.Code != 200 {
		t.Fatalf("admin code = %d", rec.Code)
	}
}

// --- CLI ---------------------------------------------------------------------

func TestProjectsCLI(t *testing.T) {
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	var out bytes.Buffer
	run := func(args ...string) error {
		out.Reset()
		return projectsCommand(repo, args, &out)
	}

	if err := run("create", "alpha", "team-a", "shop team"); err != nil {
		t.Fatal(err)
	}
	if err := run("create", "alpha", "team-a"); err == nil || !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("duplicate create err = %v", err)
	}
	if err := run("create", "alpha", "Bad_Name"); err == nil {
		t.Fatal("bad name accepted")
	}
	if err := run("create", "ghost", "team-a"); err == nil || !strings.Contains(err.Error(), "unknown cluster") {
		t.Fatalf("unadopted cluster err = %v", err)
	}
	if err := run("add-member", "alpha", "team-a", "bob@example.com", "readonly"); err != nil {
		t.Fatal(err)
	}
	if err := run("add-member", "alpha", "team-a", "bob@example.com", "writer"); err == nil {
		t.Fatal("bad role accepted")
	}
	if err := run("grant-ns", "alpha", "team-a", "shop"); err != nil {
		t.Fatal(err)
	}
	if err := run("grant-ns", "ghost", "team-a", "shop"); err == nil || !strings.Contains(err.Error(), "unknown cluster") {
		t.Fatalf("unknown cluster err = %v", err)
	}
	if err := run("grant-ns", "alpha", "ghost", "shop"); err == nil {
		t.Fatal("unknown project accepted")
	}
	if err := run("members", "alpha", "team-a"); err != nil || !strings.Contains(out.String(), "bob@example.com\treadonly\tmanual") {
		t.Fatalf("members: err=%v out=%q", err, out.String())
	}
	if err := run("namespaces", "alpha", "team-a"); err != nil || !strings.Contains(out.String(), "shop") {
		t.Fatalf("namespaces: err=%v out=%q", err, out.String())
	}
	if err := run("list"); err != nil || !strings.Contains(out.String(), "alpha/team-a\tshop team") {
		t.Fatalf("list: err=%v out=%q", err, out.String())
	}
	if err := run("list", "alpha"); err != nil || !strings.Contains(out.String(), "alpha/team-a") {
		t.Fatalf("list cluster: err=%v out=%q", err, out.String())
	}
	if err := run("revoke-ns", "alpha", "team-a", "shop"); err != nil {
		t.Fatal(err)
	}
	if err := run("revoke-ns", "alpha", "team-a", "shop"); err == nil || !strings.Contains(err.Error(), "unknown") {
		t.Fatalf("revoke unknown err = %v", err)
	}
	if err := run("remove-member", "alpha", "team-a", "bob@example.com"); err != nil {
		t.Fatal(err)
	}
	if err := run("delete", "alpha", "team-a"); err != nil {
		t.Fatal(err)
	}
	if err := run("delete", "alpha", "team-a"); err == nil {
		t.Fatal("delete unknown accepted")
	}
	if err := run("bogus"); err == nil {
		t.Fatal("unknown action accepted")
	}
}

func TestUsersAPI(t *testing.T) {
	gw, sup, repo := grantsAPITest(t)

	// Management read: anonymous 401, non-admin 403, wrong method 405.
	if rec := doJSON(gw, httptest.NewRequest("GET", "/api/users", nil)); rec.Code != 401 {
		t.Fatalf("anonymous code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/users", "bob@example.com", "")); rec.Code != 403 {
		t.Fatalf("non-admin code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/users", "alice@example.com", "")); rec.Code != 405 {
		t.Fatalf("post code = %d", rec.Code)
	}

	// bob: project member; carol: pre-provisioned direct grants on two
	// clusters (never logged in); dave: logged in, no grants yet.
	_ = repo.CreateProject("alpha", "team-a", "")
	_ = repo.SetProjectMember("alpha", "team-a", "bob@example.com", roleReadonly, sourceManual)
	_ = repo.SetProjectNamespace("alpha", "team-a", "shop")
	_ = repo.SetUserNamespace("carol@example.com", "alpha", "logs", roleOps)
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "beta", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	_ = repo.SetUserNamespace("carol@example.com", "beta", "web", roleReadonly)
	_ = repo.TouchUser("dave@example.com")

	rec := doJSON(gw, sessionRequestAs("GET", "/api/users", "alice@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("list code = %d body = %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Users []userSummary `json:"users"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Users) != 4 {
		t.Fatalf("users = %+v", body.Users)
	}
	byName := map[string]userSummary{}
	for _, u := range body.Users {
		byName[u.Username] = u
	}
	alice := byName["alice@example.com"]
	if !alice.Admin || len(alice.Grants) != 0 {
		t.Fatalf("admin row = %+v (admins carry cluster-admin, no grants)", alice)
	}
	bob := byName["bob@example.com"]
	if bob.Admin || len(bob.Grants) != 1 || bob.Grants[0] != (EffectiveGrant{Username: "bob@example.com", Cluster: "alpha", Namespace: "shop", Role: roleReadonly}) {
		t.Fatalf("bob row = %+v", bob)
	}
	carol := byName["carol@example.com"]
	if carol.Admin || len(carol.Grants) != 2 ||
		carol.Grants[0] != (EffectiveGrant{Username: "carol@example.com", Cluster: "alpha", Namespace: "logs", Role: roleOps}) ||
		carol.Grants[1] != (EffectiveGrant{Username: "carol@example.com", Cluster: "beta", Namespace: "web", Role: roleReadonly}) {
		t.Fatalf("carol row = %+v (pre-provisioned user must appear before first login)", carol)
	}
	dave := byName["dave@example.com"]
	if dave.Admin || len(dave.Grants) != 0 {
		t.Fatalf("dave row = %+v", dave)
	}
}

func TestClusterNamespacesAPI(t *testing.T) {
	gw, sup, _ := grantsAPITestWithUnavailableCluster(t, "beta")
	iface, err := sup.kubeClient(ClusterRecord{})
	if err != nil {
		t.Fatal(err)
	}
	cs := iface.(*fake.Clientset)
	// Created out of order — the response must be sorted.
	for _, ns := range []string{"web", "logs", "shop"} {
		if _, err := cs.CoreV1().Namespaces().Create(context.Background(),
			&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: ns}}, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
	}

	if rec := doJSON(gw, httptest.NewRequest("GET", "/api/clusters/alpha/namespaces", nil)); rec.Code != 401 {
		t.Fatalf("anonymous code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/namespaces", "bob@example.com", "")); rec.Code != 403 {
		t.Fatalf("non-admin code = %d", rec.Code)
	}
	// POST is the quota panel's namespace creation route now; an empty body
	// is a bad request, and unsupported methods stay 405.
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/namespaces", "alice@example.com", "")); rec.Code != 400 {
		t.Fatalf("empty post code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("DELETE", "/api/clusters/alpha/namespaces", "alice@example.com", "")); rec.Code != 405 {
		t.Fatalf("delete code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/ghost/namespaces", "alice@example.com", "")); rec.Code != 404 {
		t.Fatalf("unknown cluster code = %d", rec.Code)
	}

	rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/namespaces", "alice@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("list code = %d body = %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Namespaces []string `json:"namespaces"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Namespaces) != 3 || body.Namespaces[0] != "logs" || body.Namespaces[1] != "shop" || body.Namespaces[2] != "web" {
		t.Fatalf("namespaces = %v", body.Namespaces)
	}

	// An unreachable cluster is a 502, never a silent empty list.
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "beta", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/beta/namespaces", "alice@example.com", "")); rec.Code != 502 {
		t.Fatalf("unreachable code = %d", rec.Code)
	}
}

// The create-project auto-namespace switch: same-name namespace in the
// project's own cluster, created when missing, best-effort when unreachable.
func TestCreateProjectAutoNamespace(t *testing.T) {
	gw, sup, repo := grantsAPITestWithUnavailableCluster(t, "beta")
	iface, err := sup.kubeClient(ClusterRecord{})
	if err != nil {
		t.Fatal(err)
	}
	cs := iface.(*fake.Clientset)

	type createResp struct {
		Name            string `json:"name"`
		NamespaceResult string `json:"namespaceResult"`
	}

	// The namespace is created in the cluster and associated as pure scope.
	rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/projects", "alice@example.com",
		`{"name":"team-x","autoNamespace":true}`))
	if rec.Code != 201 {
		t.Fatalf("create code = %d body = %s", rec.Code, rec.Body.String())
	}
	var resp createResp
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.NamespaceResult != "created" {
		t.Fatalf("result = %+v", resp)
	}
	if _, err := cs.CoreV1().Namespaces().Get(context.Background(), "team-x", metav1.GetOptions{}); err != nil {
		t.Fatalf("namespace not created: %v", err)
	}
	if g, _ := repo.ListProjectNamespaces("alpha", "team-x"); len(g) != 1 || g[0] != "team-x" {
		t.Fatalf("grants = %+v", g)
	}

	// An existing namespace is reused ("exists").
	if _, err := cs.CoreV1().Namespaces().Create(context.Background(), &corev1.Namespace{
		ObjectMeta: metav1.ObjectMeta{Name: "team-y"},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	rec = doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/projects", "alice@example.com",
		`{"name":"team-y","autoNamespace":true}`))
	if rec.Code != 201 {
		t.Fatalf("create existing code = %d body = %s", rec.Code, rec.Body.String())
	}
	resp = createResp{}
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	if resp.NamespaceResult != "exists" {
		t.Fatalf("result = %+v", resp)
	}
	if g, _ := repo.ListProjectNamespaces("alpha", "team-y"); len(g) != 1 {
		t.Fatalf("grants = %+v", g)
	}

	// Validation: trailing hyphen is a legal project name but not a namespace
	// name; it must not leave a project behind.
	if bad := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/projects", "alice@example.com",
		`{"name":"team-","autoNamespace":true}`)); bad.Code != 400 {
		t.Fatalf("trailing hyphen code = %d", bad.Code)
	}
	if ps, _ := repo.ListProjects(); len(ps) != 2 {
		t.Fatalf("projects = %+v", ps)
	}

	// An unreachable cluster must not roll back the project: the failure is
	// reported and the association is still recorded — the binding sync
	// creates the namespace once the cluster is reachable.
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "beta", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	rec = doJSON(gw, sessionRequestAs("POST", "/api/clusters/beta/projects", "alice@example.com",
		`{"name":"team-z","autoNamespace":true}`))
	if rec.Code != 201 {
		t.Fatalf("unreachable create code = %d body = %s", rec.Code, rec.Body.String())
	}
	resp = createResp{}
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	if !strings.HasPrefix(resp.NamespaceResult, "error:") {
		t.Fatalf("result = %+v", resp)
	}
	if g, _ := repo.ListProjectNamespaces("beta", "team-z"); len(g) != 1 || g[0] != "team-z" {
		t.Fatalf("grants = %+v", g)
	}
}

func TestGrantsCLI(t *testing.T) {
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	_ = repo.AddAdmin("root@example.com")
	var out bytes.Buffer
	run := func(args ...string) error {
		out.Reset()
		return grantsCommand(repo, args, &out)
	}

	if err := run("grant", "bob@example.com", "alpha", "shop", "readonly"); err != nil {
		t.Fatal(err)
	}
	if err := run("grant", "root@example.com", "alpha", "shop", "ops"); err != nil {
		t.Fatal(err)
	}
	if err := run("grant", "bob@example.com", "alpha", "Bad_NS", "ops"); err == nil {
		t.Fatal("bad namespace accepted")
	}
	if err := run("list"); err != nil {
		t.Fatal(err)
	}
	// Admins are excluded from effective grants.
	if strings.Contains(out.String(), "root@example.com") || !strings.Contains(out.String(), "bob@example.com\talpha/shop\treadonly") {
		t.Fatalf("list out = %q", out.String())
	}
	if err := run("list", "alpha"); err != nil || !strings.Contains(out.String(), "bob@example.com") {
		t.Fatalf("list cluster: err=%v out=%q", err, out.String())
	}
	if err := run("user", "bob@example.com"); err != nil || !strings.Contains(out.String(), "alpha/shop\treadonly") {
		t.Fatalf("user: err=%v out=%q", err, out.String())
	}
	if err := run("revoke", "bob@example.com", "alpha", "shop"); err != nil {
		t.Fatal(err)
	}
	if err := run("revoke", "bob@example.com", "alpha", "shop"); err == nil {
		t.Fatal("revoke unknown accepted")
	}
	if err := run("bogus"); err == nil {
		t.Fatal("unknown action accepted")
	}
}

// The account line and cluster rows are HTML-escaped: usernames come from the
// IdP and cluster names/URLs must not inject markup into the notice page.
// Anonymous callers get no account line; an empty cluster list omits the list.
func TestClusterNoticePageEscapesUsername(t *testing.T) {
	clusters := []noticeCluster{
		{Name: "alpha", URL: "/c/alpha/", Accessible: true},
		{Name: `<img src=x onerror=alert(1)>`, URL: `/c/"><script>alert(1)</script>/`, Current: true},
	}
	page := clusterNoticePage(`<img src=x onerror=alert(1)>@x.com`, "没有该集群的访问权限", "detail", clusters)
	if strings.Contains(page, "<img") || !strings.Contains(page, "&lt;img") {
		t.Fatalf("username not escaped: %s", page)
	}
	if strings.Contains(page, "<script>") || !strings.Contains(page, "&lt;script&gt;") {
		t.Fatalf("cluster name/url not escaped: %s", page)
	}
	if !strings.Contains(page, "可访问") || !strings.Contains(page, "当前") {
		t.Fatalf("accessibility tags missing: %s", page)
	}
	if strings.Contains(clusterNoticePage("", "h", "d", nil), "当前账号") {
		t.Fatal("anonymous notice must omit the account line")
	}
	if strings.Contains(clusterNoticePage("u", "h", "d", nil), `class="clusters"`) {
		t.Fatal("empty cluster list must omit the list")
	}
}
