package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// sessionRequestAs builds an authenticated request for an arbitrary user
// (sessionRequest is pinned to alice@example.com).
func sessionRequestAs(method, path, username, body string) *http.Request {
	var r *http.Request
	if body != "" {
		r = httptest.NewRequest(method, path, strings.NewReader(body))
	} else {
		r = httptest.NewRequest(method, path, nil)
	}
	user := &pkgauth.User{Username: username}
	for _, c := range pkgauth.CreateSessionCookie(user, newGatewaySessionID(time.Now()), "", "test-secret", time.Hour, false) {
		r.AddCookie(c)
	}
	return r
}

func TestAdminRequiresOfflineProvisioning(t *testing.T) {
	gw, sup, _ := testGateway(t)
	repo := sup.repo.(*memRepo)

	for _, request := range []struct {
		method, path string
		code         int
	}{
		{"GET", "/c/alpha/health", http.StatusForbidden},
		{"GET", "/api/admins/me", http.StatusOK},
		{"POST", "/api/clusters", http.StatusForbidden},
	} {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequest(request.method, request.path))
		if rec.Code != request.code {
			t.Fatalf("%s %s: code = %d, want %d", request.method, request.path, rec.Code, request.code)
		}
	}
	if admins, _ := repo.ListAdmins(); len(admins) != 0 {
		t.Fatalf("authenticated requests modified the empty roster: %v", admins)
	}
	if err := adminsCommand(repo, []string{"add", "alice@example.com"}, &strings.Builder{}); err != nil {
		t.Fatal(err)
	}

	// /api/admins/me reflects membership per user.
	for _, tc := range []struct {
		user string
		want bool
	}{{"alice@example.com", true}, {"bob@example.com", false}} {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/admins/me", tc.user, ""))
		if rec.Code != 200 {
			t.Fatalf("me code = %d", rec.Code)
		}
		var body struct {
			Username string `json:"username"`
			Admin    bool   `json:"admin"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body.Username != tc.user || body.Admin != tc.want {
			t.Fatalf("me(%s) = %+v, want admin=%v", tc.user, body, tc.want)
		}
	}

	// Unauthenticated /me gets the 401 oidc shape.
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, httptest.NewRequest("GET", "/api/admins/me", nil))
	if rec.Code != 401 {
		t.Fatalf("unauthenticated me code = %d", rec.Code)
	}
}

// POST /c/<name>/api/connection/retry rebuilds the child's informer cache
// and drops every user's exec/port-forward sessions — a process-level
// operator action the gateway reserves for super admins, regardless of the
// caller's (unmapped) Kubernetes RBAC. Other connection paths stay open.
func TestConnectionRetryRequiresSuperAdmin(t *testing.T) {
	gw, sup, echoes := testGateway(t)
	repo := sup.repo.(*memRepo)
	_ = repo.AddAdmin("alice@example.com")
	// bob holds a namespace grant so the visibility gate lets him in; the
	// retry gate below is the super-admin check, not cluster access.
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "default", roleReadonly)

	// bob (logged in, not admin) is refused before the child sees anything.
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("POST", "/c/alpha/api/connection/retry", "bob@example.com", ""))
	if rec.Code != 403 {
		t.Fatalf("bob retry code = %d body = %s, want 403", rec.Code, rec.Body.String())
	}
	if echoes["alpha"].path != "" {
		t.Fatalf("refused retry reached the child: %q", echoes["alpha"].path)
	}

	// Read-only connection status is still forwarded for any logged-in user.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/c/alpha/api/connection", "bob@example.com", ""))
	if rec.Code != 200 || echoes["alpha"].path != "/c/alpha/api/connection" {
		t.Fatalf("bob connection status code = %d path = %q", rec.Code, echoes["alpha"].path)
	}

	// Cross-origin retry is refused even for an admin.
	r := sessionRequest("POST", "/c/alpha/api/connection/retry")
	r.Header.Set("Origin", "http://evil.example")
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, r)
	if rec.Code != 403 {
		t.Fatalf("cross-origin retry code = %d, want 403", rec.Code)
	}

	// Super admin passes through with identity injected.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequest("POST", "/c/alpha/api/connection/retry"))
	if rec.Code != 200 {
		t.Fatalf("admin retry code = %d body = %s", rec.Code, rec.Body.String())
	}
	if echoes["alpha"].path != "/c/alpha/api/connection/retry" || echoes["alpha"].user != "alice@example.com" {
		t.Fatalf("admin retry forward = %q user = %q", echoes["alpha"].path, echoes["alpha"].user)
	}

	// Unauthenticated retry gets the 401 oidc shape, never the child.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, httptest.NewRequest("POST", "/c/beta/api/connection/retry", nil))
	if rec.Code != 401 {
		t.Fatalf("unauthenticated retry code = %d, want 401", rec.Code)
	}
	if echoes["beta"].path != "" {
		t.Fatalf("unauthenticated retry reached the child: %q", echoes["beta"].path)
	}
}

func TestAdminGatesClusterMutations(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	sup, _ := runningSupervisorWithFakeKube(t, cfg, repo)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.AddAdmin("alice@example.com"); err != nil {
		t.Fatal(err)
	}
	body := `{"name":"alpha","kubeconfig":` + strconv.Quote(minimalKubeconfig) + `}`
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("POST", "/api/clusters", "alice@example.com", body))
	if rec.Code != 201 {
		t.Fatalf("admin adopt code = %d body = %s", rec.Code, rec.Body.String())
	}

	// bob (logged in, not admin) is refused for adopt, remove and roster reads.
	for _, r := range []*http.Request{
		sessionRequestAs("POST", "/api/clusters", "bob@example.com", `{"name":"beta","kubeconfig":`+strconv.Quote(minimalKubeconfig)+`}`),
		sessionRequestAs("DELETE", "/api/clusters/alpha", "bob@example.com", ""),
		sessionRequestAs("GET", "/api/admins", "bob@example.com", ""),
		sessionRequestAs("POST", "/api/admins", "bob@example.com", `{"username":"bob@example.com"}`),
	} {
		rec := httptest.NewRecorder()
		gw.ServeHTTP(rec, r)
		if rec.Code != 403 {
			t.Fatalf("%s %s as bob: code = %d, want 403", r.Method, r.URL.Path, rec.Code)
		}
	}
	if sup.find("alpha") == nil {
		t.Fatal("bob's refused delete removed the cluster")
	}
}

func TestAdminRosterAPI(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	sup, cs := runningSupervisorWithFakeKube(t, cfg, repo)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.AddAdmin("alice@example.com"); err != nil {
		t.Fatal(err)
	}
	adopt := `{"name":"alpha","kubeconfig":` + strconv.Quote(minimalKubeconfig) + `}`
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("POST", "/api/clusters", "alice@example.com", adopt))
	if rec.Code != 201 {
		t.Fatalf("adopt code = %d body = %s", rec.Code, rec.Body.String())
	}

	bindingSubjects := func() []string {
		b, err := cs.RbacV1().ClusterRoleBindings().Get(context.Background(), adminBindingName, metav1.GetOptions{})
		if err != nil {
			t.Fatalf("binding: %v", err)
		}
		if b.RoleRef.Name != "cluster-admin" || b.RoleRef.Kind != "ClusterRole" {
			t.Fatalf("roleRef = %+v", b.RoleRef)
		}
		var names []string
		for _, s := range b.Subjects {
			if s.Kind != rbacv1.UserKind {
				t.Fatalf("subject kind = %q", s.Kind)
			}
			names = append(names, s.Name)
		}
		return names
	}
	if got := bindingSubjects(); len(got) != 1 || got[0] != "alice@example.com" {
		t.Fatalf("subjects after adopt = %v", got)
	}

	// Add bob → roster grows; the API signals the background reconcile, so run
	// it here deterministically before asserting the binding.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("POST", "/api/admins", "alice@example.com", `{"username":"bob@example.com"}`))
	if rec.Code != 201 {
		t.Fatalf("add admin code = %d body = %s", rec.Code, rec.Body.String())
	}
	sup.syncAllClusterRBAC()
	if got := bindingSubjects(); len(got) != 2 {
		t.Fatalf("subjects after add = %v", got)
	}

	// Duplicate add → 409; empty username → 400.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("POST", "/api/admins", "alice@example.com", `{"username":"bob@example.com"}`))
	if rec.Code != 409 {
		t.Fatalf("duplicate code = %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("POST", "/api/admins", "alice@example.com", `{"username":"  "}`))
	if rec.Code != 400 {
		t.Fatalf("empty username code = %d", rec.Code)
	}

	// Roster read lists both.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("GET", "/api/admins", "alice@example.com", ""))
	var roster struct {
		Admins []string `json:"admins"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &roster); err != nil {
		t.Fatal(err)
	}
	if len(roster.Admins) != 2 {
		t.Fatalf("roster = %v", roster.Admins)
	}

	// Remove bob → binding shrinks back to alice after the signaled reconcile.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("DELETE", "/api/admins/bob@example.com", "alice@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("remove code = %d body = %s", rec.Code, rec.Body.String())
	}
	sup.syncAllClusterRBAC()
	if got := bindingSubjects(); len(got) != 1 || got[0] != "alice@example.com" {
		t.Fatalf("subjects after remove = %v", got)
	}

	// The last admin cannot be removed; unknown admin → 404.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("DELETE", "/api/admins/alice@example.com", "alice@example.com", ""))
	if rec.Code != 400 {
		t.Fatalf("last admin removal code = %d, want 400", rec.Code)
	}
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, sessionRequestAs("DELETE", "/api/admins/ghost@example.com", "alice@example.com", ""))
	if rec.Code != 404 {
		t.Fatalf("unknown admin code = %d", rec.Code)
	}

	// Unauthenticated roster mutation → 401.
	rec = httptest.NewRecorder()
	gw.ServeHTTP(rec, httptest.NewRequest("POST", "/api/admins", strings.NewReader(`{"username":"x"}`)))
	if rec.Code != 401 {
		t.Fatalf("unauthenticated add code = %d", rec.Code)
	}
}

func TestAdminRBACClusterLifecycle(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	sup, cs := runningSupervisorWithFakeKube(t, cfg, repo)

	// Adoption grants the registered admins immediately.
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.RbacV1().ClusterRoleBindings().Get(context.Background(), adminBindingName, metav1.GetOptions{}); err != nil {
		t.Fatalf("binding after adopt: %v", err)
	}

	// Removing the cluster deletes the binding.
	if incomplete, err := sup.removeCluster("alpha"); err != nil || incomplete {
		t.Fatalf("remove reachable cluster: incomplete=%v err=%v", incomplete, err)
	}
	if _, err := cs.RbacV1().ClusterRoleBindings().Get(context.Background(), adminBindingName, metav1.GetOptions{}); err == nil {
		t.Fatal("binding survived cluster removal")
	}
}

func TestAdminRBACBootReconcile(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	sup := newSupervisor(cfg, repo)
	cs := fakeKube(sup)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go sup.run(ctx)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := cs.RbacV1().ClusterRoleBindings().Get(context.Background(), adminBindingName, metav1.GetOptions{}); err == nil {
			return // boot reconciled the grant
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("boot did not reconcile admin RBAC")
}

// Roster edits made outside the HTTP API (the offline admins subcommand,
// direct SQL) must reconcile on a running gateway — no restart. The
// supervisor's roster watch polls the repo; here the repo is mutated
// directly, exactly like the CLI does against PostgreSQL.
func TestAdminRBACLiveReconcile(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	sup := newSupervisor(cfg, repo)
	sup.adminWatchInterval = 10 * time.Millisecond
	cs := fakeKube(sup)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go sup.run(ctx)

	subjects := func() []string {
		b, err := cs.RbacV1().ClusterRoleBindings().Get(context.Background(), adminBindingName, metav1.GetOptions{})
		if err != nil {
			return nil
		}
		var names []string
		for _, s := range b.Subjects {
			names = append(names, s.Name)
		}
		return names
	}
	waitSubjects := func(want ...string) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			got := subjects()
			if len(got) == len(want) {
				match := true
				for i := range want {
					if got[i] != want[i] {
						match = false
					}
				}
				if match {
					return
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("binding subjects = %v, want %v (live reconcile did not run)", subjects(), want)
	}

	waitSubjects("alice@example.com") // boot reconcile
	_ = repo.AddAdmin("bob@example.com")
	waitSubjects("alice@example.com", "bob@example.com")
	_ = repo.RemoveAdmin("alice@example.com")
	waitSubjects("bob@example.com")
}

// 预检成功后如果连接中断，仍会重试权限对账，无需重启或更改管理员名单。
func TestAdminRBACOutageAfterAdoptionProbeHeals(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	sup := newSupervisor(cfg, repo)
	sup.adminWatchInterval = 10 * time.Millisecond
	cs := fakeKube(sup)
	var down atomic.Bool
	down.Store(true)
	sup.kubeClient = func(rec ClusterRecord) (kubernetes.Interface, error) {
		if rec.TimelineID != "" && down.Load() {
			return nil, fmt.Errorf("cluster unreachable")
		}
		return cs, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go sup.run(ctx)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		sup.mu.Lock()
		ready := sup.ctx != nil
		sup.mu.Unlock()
		if ready {
			break
		}
		time.Sleep(time.Millisecond)
	}

	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatalf("adoption must succeed when the probe passes: %v", err)
	}
	if _, err := cs.RbacV1().ClusterRoleBindings().Get(context.Background(), adminBindingName, metav1.GetOptions{}); err == nil {
		t.Fatal("binding exists despite the cluster being unreachable")
	}

	down.Store(false) // network recovers; roster unchanged, no restart
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := cs.RbacV1().ClusterRoleBindings().Get(context.Background(), adminBindingName, metav1.GetOptions{}); err == nil {
			// The binding appears before the sync finishes clearing the
			// pending marker; poll instead of asserting instantaneously.
			sup.mu.Lock()
			pending := len(sup.adminSyncPending)
			sup.mu.Unlock()
			if pending == 0 {
				return
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("grant was not retried (or pending marker not cleared) after connectivity returned")
}

// The periodic reconcile is stateless (PG is the source of truth): it heals
// a binding deleted out of band even when no roster change or pending marker
// exists — the same path that converges after a process restart.
func TestAdminRBACPeriodicReconcileHealsDrift(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	sup := newSupervisor(cfg, repo)
	sup.adminWatchInterval = 10 * time.Millisecond
	sup.adminReconcileInterval = 20 * time.Millisecond
	cs := fakeKube(sup)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go sup.run(ctx)

	getBinding := func() error {
		_, err := cs.RbacV1().ClusterRoleBindings().Get(context.Background(), adminBindingName, metav1.GetOptions{})
		return err
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && getBinding() != nil {
		time.Sleep(10 * time.Millisecond)
	}
	if getBinding() != nil {
		t.Fatal("boot did not create the binding")
	}

	// Out-of-band deletion: no roster change, no pending marker.
	if err := cs.RbacV1().ClusterRoleBindings().Delete(context.Background(), adminBindingName, metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && getBinding() != nil {
		time.Sleep(10 * time.Millisecond)
	}
	if getBinding() != nil {
		t.Fatal("periodic reconcile did not heal the deleted binding")
	}

	// A converged roster must not cause writes on later reconciles: let a
	// few reconcile ticks pass, then assert no update ever happened (the
	// binding was only ever created, never rewritten).
	time.Sleep(200 * time.Millisecond)
	for _, a := range cs.Actions() {
		if a.GetVerb() == "update" && a.GetResource().Resource == "clusterrolebindings" {
			t.Fatalf("converged binding was rewritten by a reconcile: %v", a)
		}
	}
}

// A same-name ClusterRoleBinding created by someone else must never be
// hijacked (subjects overwritten) or deleted — on adopt, on roster changes,
// or on cluster removal. Variants: no managed-by label, and our label but a
// different roleRef (tampered).
func TestAdminRBACForeignBindingUntouched(t *testing.T) {
	for _, variant := range []string{"foreign", "tampered-roleRef"} {
		t.Run(variant, func(t *testing.T) {
			cfg := testConfig(t)
			cfg.RadarBin = fakeRadarBin(t)
			repo := newMemRepo()
			_ = repo.AddAdmin("alice@example.com")
			sup, cs := runningSupervisorWithFakeKube(t, cfg, repo)

			foreign := &rbacv1.ClusterRoleBinding{
				ObjectMeta: metav1.ObjectMeta{Name: adminBindingName},
				RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "view"},
				Subjects:   []rbacv1.Subject{{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: "ops-team"}},
			}
			if variant == "tampered-roleRef" {
				foreign.Labels = map[string]string{"app.kubernetes.io/managed-by": "radar-multicluster"}
			}
			if _, err := cs.RbacV1().ClusterRoleBindings().Create(context.Background(), foreign, metav1.CreateOptions{}); err != nil {
				t.Fatal(err)
			}

			// Adoption must not overwrite the foreign binding.
			if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
				t.Fatalf("adopt must succeed despite RBAC conflict: %v", err)
			}
			assertForeignIntact := func(stage string) {
				t.Helper()
				b, err := cs.RbacV1().ClusterRoleBindings().Get(context.Background(), adminBindingName, metav1.GetOptions{})
				if err != nil {
					t.Fatalf("%s: foreign binding deleted: %v", stage, err)
				}
				if b.RoleRef.Name != "view" || len(b.Subjects) != 1 || b.Subjects[0].Name != "ops-team" {
					t.Fatalf("%s: foreign binding modified: roleRef=%+v subjects=%+v", stage, b.RoleRef, b.Subjects)
				}
			}
			assertForeignIntact("after adopt")

			// Roster changes must not touch it either.
			sup.syncAllClusterRBAC()
			assertForeignIntact("after roster sync")

			// Cluster removal must not delete it.
			if incomplete, err := sup.removeCluster("alpha"); err != nil || incomplete {
				t.Fatalf("remove reachable cluster: incomplete=%v err=%v", incomplete, err)
			}
			assertForeignIntact("after cluster removal")
		})
	}
}
