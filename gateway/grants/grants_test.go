package main

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"

	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// --- memRepo authorization methods (mirror pgStore semantics) --------------

func (m *memRepo) TouchUser(username string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.users[username] = true
	return nil
}

func (m *memRepo) ListUsers() ([]KnownUser, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	set := map[string]bool{}
	for u := range m.users {
		set[u] = true
	}
	for _, a := range m.admins {
		set[a] = true
	}
	for _, mem := range m.members {
		set[mem.Username] = true
	}
	for _, un := range m.userNS {
		set[un.username] = true
	}
	out := []KnownUser{}
	for u := range set {
		out = append(out, KnownUser{Username: u})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Username < out[j].Username })
	return out, nil
}

func (m *memRepo) ListProjects() ([]Project, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := append([]Project{}, m.projects...)
	sort.Slice(out, func(i, j int) bool {
		if out[i].Cluster != out[j].Cluster {
			return out[i].Cluster < out[j].Cluster
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

func (m *memRepo) CreateProject(cluster, name, description string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.hasClusterLocked(cluster) {
		return fmt.Errorf("insert on radar_mc_projects violates foreign key constraint")
	}
	for _, p := range m.projects {
		if p.Cluster == cluster && p.Name == name {
			return fmt.Errorf("duplicate key value violates unique constraint")
		}
	}
	m.projects = append(m.projects, Project{Cluster: cluster, Name: name, Description: description})
	return nil
}

func (m *memRepo) DeleteProject(cluster, name string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, p := range m.projects {
		if p.Cluster == cluster && p.Name == name {
			m.projects = append(m.projects[:i], m.projects[i+1:]...)
			members := m.members[:0]
			for _, mem := range m.members {
				if mem.Cluster != cluster || mem.Project != name {
					members = append(members, mem)
				}
			}
			m.members = members
			pns := m.projectNS[:0]
			for _, pn := range m.projectNS {
				if pn.cluster != cluster || pn.project != name {
					pns = append(pns, pn)
				}
			}
			m.projectNS = pns
			return nil
		}
	}
	return sql.ErrNoRows
}

func (m *memRepo) ListProjectMembers(cluster, project string) ([]ProjectMember, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []ProjectMember{}
	for _, mem := range m.members {
		if mem.Cluster == cluster && mem.Project == project {
			out = append(out, mem)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Username < out[j].Username })
	return out, nil
}

func (m *memRepo) SetProjectMember(cluster, project, username, role, source string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.hasProjectLocked(cluster, project) {
		return fmt.Errorf("insert on radar_mc_project_members violates foreign key constraint")
	}
	for i, mem := range m.members {
		if mem.Cluster == cluster && mem.Project == project && mem.Username == username {
			if source == sourceSSO && mem.Source == sourceManual {
				return nil // manual management wins over SSO reconciliation
			}
			m.members[i].Role = role
			m.members[i].Source = source
			return nil
		}
	}
	m.members = append(m.members, ProjectMember{Cluster: cluster, Project: project, Username: username, Role: role, Source: source})
	return nil
}

func (m *memRepo) RemoveProjectMember(cluster, project, username string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, mem := range m.members {
		if mem.Cluster == cluster && mem.Project == project && mem.Username == username {
			m.members = append(m.members[:i], m.members[i+1:]...)
			return nil
		}
	}
	return sql.ErrNoRows
}

func (m *memRepo) ListProjectNamespaces(cluster, project string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []string{}
	for _, pn := range m.projectNS {
		if pn.cluster == cluster && pn.project == project {
			out = append(out, pn.namespace)
		}
	}
	sort.Strings(out)
	return out, nil
}

func (m *memRepo) SetProjectNamespace(cluster, project, namespace string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.hasProjectLocked(cluster, project) {
		return fmt.Errorf("insert on radar_mc_project_namespaces violates foreign key constraint")
	}
	for _, pn := range m.projectNS {
		if pn.cluster == cluster && pn.project == project && pn.namespace == namespace {
			return nil // association already present; no role to update
		}
	}
	m.projectNS = append(m.projectNS, memProjectNS{cluster: cluster, project: project, namespace: namespace})
	return nil
}

func (m *memRepo) RemoveProjectNamespace(cluster, project, namespace string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, pn := range m.projectNS {
		if pn.cluster == cluster && pn.project == project && pn.namespace == namespace {
			m.projectNS = append(m.projectNS[:i], m.projectNS[i+1:]...)
			return nil
		}
	}
	return sql.ErrNoRows
}

func (m *memRepo) ListUserNamespaces(username string) ([]NamespaceGrant, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []NamespaceGrant{}
	for _, un := range m.userNS {
		if un.username == username {
			out = append(out, un.g)
		}
	}
	sortGrants(out)
	return out, nil
}

func (m *memRepo) SetUserNamespace(username, cluster, namespace, role string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.hasClusterLocked(cluster) {
		return fmt.Errorf("insert on radar_mc_user_namespaces violates foreign key constraint")
	}
	for i, un := range m.userNS {
		if un.username == username && un.g.Cluster == cluster && un.g.Namespace == namespace {
			m.userNS[i].g.Role = role
			return nil
		}
	}
	m.userNS = append(m.userNS, memUserNS{username: username, g: NamespaceGrant{Cluster: cluster, Namespace: namespace, Role: role}})
	return nil
}

func (m *memRepo) RemoveUserNamespace(username, cluster, namespace string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, un := range m.userNS {
		if un.username == username && un.g.Cluster == cluster && un.g.Namespace == namespace {
			m.userNS = append(m.userNS[:i], m.userNS[i+1:]...)
			return nil
		}
	}
	return sql.ErrNoRows
}

func (m *memRepo) EffectiveGrants(cluster string) ([]EffectiveGrant, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	admin := map[string]bool{}
	for _, a := range m.admins {
		admin[a] = true
	}
	best := map[string]map[string]string{} // user → ns → highest role
	add := func(user, ns, role string) {
		if admin[user] {
			return
		}
		if best[user] == nil {
			best[user] = map[string]string{}
		}
		if cur, ok := best[user][ns]; !ok || (cur == roleReadonly && role == roleOps) {
			best[user][ns] = role
		}
	}
	for _, mem := range m.members {
		if mem.Cluster != cluster {
			continue
		}
		for _, pn := range m.projectNS {
			if pn.cluster == mem.Cluster && pn.project == mem.Project {
				// Pure scope: the member's own role applies; sources merge at the top.
				add(mem.Username, pn.namespace, mem.Role)
			}
		}
	}
	for _, un := range m.userNS {
		if un.g.Cluster == cluster {
			add(un.username, un.g.Namespace, un.g.Role)
		}
	}
	out := []EffectiveGrant{}
	for user, nss := range best {
		for ns, role := range nss {
			out = append(out, EffectiveGrant{Username: user, Cluster: cluster, Namespace: ns, Role: role})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Username != out[j].Username {
			return out[i].Username < out[j].Username
		}
		return out[i].Namespace < out[j].Namespace
	})
	return out, nil
}

func (m *memRepo) UserClusters(username string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	set := map[string]bool{}
	for _, mem := range m.members {
		if mem.Username != username {
			continue
		}
		for _, pn := range m.projectNS {
			if pn.cluster == mem.Cluster && pn.project == mem.Project {
				set[mem.Cluster] = true
			}
		}
	}
	for _, un := range m.userNS {
		if un.username == username {
			set[un.g.Cluster] = true
		}
	}
	out := []string{}
	for c := range set {
		out = append(out, c)
	}
	sort.Strings(out)
	return out, nil
}

func (m *memRepo) GrantsFingerprint() (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var b strings.Builder
	admins := append([]string(nil), m.admins...)
	sort.Strings(admins)
	fmt.Fprintf(&b, "admins:%s\n", strings.Join(admins, "\x00"))
	projects := append([]Project(nil), m.projects...)
	sort.Slice(projects, func(i, j int) bool {
		if projects[i].Cluster != projects[j].Cluster {
			return projects[i].Cluster < projects[j].Cluster
		}
		return projects[i].Name < projects[j].Name
	})
	for _, p := range projects {
		fmt.Fprintf(&b, "%s:%s:%s\n", p.Cluster, p.Name, p.Description)
	}
	members := append([]ProjectMember(nil), m.members...)
	sort.Slice(members, func(i, j int) bool {
		if members[i].Cluster != members[j].Cluster {
			return members[i].Cluster < members[j].Cluster
		}
		if members[i].Project != members[j].Project {
			return members[i].Project < members[j].Project
		}
		return members[i].Username < members[j].Username
	})
	for _, mem := range members {
		fmt.Fprintf(&b, "%s:%s:%s:%s:%s\n", mem.Cluster, mem.Project, mem.Username, mem.Role, mem.Source)
	}
	pns := append([]memProjectNS(nil), m.projectNS...)
	sort.Slice(pns, func(i, j int) bool {
		return pns[i].cluster+"/"+pns[i].project+"/"+pns[i].namespace < pns[j].cluster+"/"+pns[j].project+"/"+pns[j].namespace
	})
	for _, pn := range pns {
		fmt.Fprintf(&b, "%s:%s:%s\n", pn.cluster, pn.project, pn.namespace)
	}
	uns := append([]memUserNS(nil), m.userNS...)
	sort.Slice(uns, func(i, j int) bool {
		return uns[i].username+"/"+uns[i].g.Cluster+"/"+uns[i].g.Namespace < uns[j].username+"/"+uns[j].g.Cluster+"/"+uns[j].g.Namespace
	})
	for _, un := range uns {
		fmt.Fprintf(&b, "%s:%s:%s:%s\n", un.username, un.g.Cluster, un.g.Namespace, un.g.Role)
	}
	return b.String(), nil
}

func (m *memRepo) ReconcileSSOMemberships(username string, desired map[[2]string]string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	current := map[[2]string]string{}
	for _, mem := range m.members {
		if mem.Username == username && mem.Source == sourceSSO {
			current[[2]string{mem.Cluster, mem.Project}] = mem.Role
		}
	}
	changed := len(current) != len(desired)
	if !changed {
		for p, r := range desired {
			if current[p] != r {
				changed = true
				break
			}
		}
	}
	if !changed {
		return false, nil
	}
	kept := m.members[:0]
	for _, mem := range m.members {
		if mem.Username == username && mem.Source == sourceSSO {
			if _, ok := desired[[2]string{mem.Cluster, mem.Project}]; !ok {
				continue // dropped from the groups
			}
		}
		kept = append(kept, mem)
	}
	m.members = kept
	for p, r := range desired {
		found := false
		for i, mem := range m.members {
			if mem.Cluster == p[0] && mem.Project == p[1] && mem.Username == username {
				found = true
				if mem.Source == sourceSSO {
					m.members[i].Role = r
				}
				break // manual row survives untouched
			}
		}
		if !found {
			m.members = append(m.members, ProjectMember{Cluster: p[0], Project: p[1], Username: username, Role: r, Source: sourceSSO})
		}
	}
	return true, nil
}

func (m *memRepo) hasProjectLocked(cluster, name string) bool {
	for _, p := range m.projects {
		if p.Cluster == cluster && p.Name == name {
			return true
		}
	}
	return false
}

func (m *memRepo) hasClusterLocked(name string) bool {
	_, ok := m.recs[name]
	return ok
}

func sortGrants(gs []NamespaceGrant) {
	sort.Slice(gs, func(i, j int) bool {
		if gs[i].Cluster != gs[j].Cluster {
			return gs[i].Cluster < gs[j].Cluster
		}
		return gs[i].Namespace < gs[j].Namespace
	})
}

// --- store semantics -------------------------------------------------------

func TestEffectiveGrantsResolution(t *testing.T) {
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	_ = repo.AddCluster(ClusterRecord{Name: "beta", Kubeconfig: minimalKubeconfig})
	_ = repo.AddAdmin("root@example.com")
	_ = repo.CreateProject("alpha", "team-a", "")
	_ = repo.CreateProject("alpha", "team-b", "")
	// carol: readonly via team-a, ops via team-b on the same ns → ops wins.
	_ = repo.SetProjectMember("alpha", "team-a", "carol@example.com", roleReadonly, sourceManual)
	_ = repo.SetProjectMember("alpha", "team-b", "carol@example.com", roleOps, sourceManual)
	_ = repo.SetProjectNamespace("alpha", "team-a", "shop")
	_ = repo.SetProjectNamespace("alpha", "team-b", "shop")
	// erin: ops member — the association is pure scope, so she gets ops even
	// though carol's team-a membership on other namespaces is readonly.
	_ = repo.SetProjectMember("alpha", "team-b", "erin@example.com", roleOps, sourceManual)
	_ = repo.SetProjectNamespace("alpha", "team-b", "build")
	// dave: direct readonly on another ns; root: admin, excluded everywhere.
	_ = repo.SetUserNamespace("dave@example.com", "alpha", "logs", roleReadonly)
	_ = repo.SetUserNamespace("root@example.com", "alpha", "shop", roleOps)
	// beta has its own team-a project; its grants must not leak into alpha.
	_ = repo.CreateProject("beta", "team-a", "")
	_ = repo.SetProjectMember("beta", "team-a", "carol@example.com", roleReadonly, sourceManual)
	_ = repo.SetProjectNamespace("beta", "team-a", "shop")

	grants, err := repo.EffectiveGrants("alpha")
	if err != nil {
		t.Fatal(err)
	}
	want := []EffectiveGrant{
		{Username: "carol@example.com", Cluster: "alpha", Namespace: "build", Role: roleOps},
		{Username: "carol@example.com", Cluster: "alpha", Namespace: "shop", Role: roleOps},
		{Username: "dave@example.com", Cluster: "alpha", Namespace: "logs", Role: roleReadonly},
		{Username: "erin@example.com", Cluster: "alpha", Namespace: "build", Role: roleOps},
		{Username: "erin@example.com", Cluster: "alpha", Namespace: "shop", Role: roleOps},
	}
	if len(grants) != len(want) {
		t.Fatalf("grants = %+v, want %+v", grants, want)
	}
	for i := range want {
		if grants[i] != want[i] {
			t.Fatalf("grants[%d] = %+v, want %+v", i, grants[i], want[i])
		}
	}

	// Cluster visibility: carol reaches both clusters, dave only alpha.
	if cs, _ := repo.UserClusters("carol@example.com"); len(cs) != 2 || cs[0] != "alpha" || cs[1] != "beta" {
		t.Fatalf("carol clusters = %v", cs)
	}
	if cs, _ := repo.UserClusters("dave@example.com"); len(cs) != 1 || cs[0] != "alpha" {
		t.Fatalf("dave clusters = %v", cs)
	}

	// Deleting the cluster cascades its projects and grant rows.
	_ = repo.DeleteCluster("alpha")
	if gs, _ := repo.EffectiveGrants("alpha"); len(gs) != 0 {
		t.Fatalf("grants survived cluster delete: %+v", gs)
	}
	if gs, _ := repo.ListUserNamespaces("dave@example.com"); len(gs) != 0 {
		t.Fatalf("direct grant survived cluster delete: %+v", gs)
	}
	if ps, _ := repo.ListProjects(); len(ps) != 1 || ps[0].Cluster != "beta" {
		t.Fatalf("projects survived cluster delete: %+v", ps)
	}
	// Deleting a project cascades members and namespace associations.
	_ = repo.DeleteProject("beta", "team-a")
	if ms, _ := repo.ListProjectMembers("beta", "team-a"); len(ms) != 0 {
		t.Fatalf("members survived project delete: %+v", ms)
	}
	if gs, _ := repo.ListProjectNamespaces("beta", "team-a"); len(gs) != 0 {
		t.Fatalf("ns grants survived project delete: %+v", gs)
	}
}

// --- namespace RoleBinding sync ---------------------------------------------

func grantTestSetup(t *testing.T) (*supervisor, *memRepo, *fake.Clientset) {
	t.Helper()
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	sup := runningSupervisor(t, cfg, repo)
	cs := fakeKube(sup)
	return sup, repo, cs
}

func TestGrantRBACSync(t *testing.T) {
	sup, repo, cs := grantTestSetup(t)
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleReadonly)
	_ = repo.SetUserNamespace("carol@example.com", "alpha", "shop", roleOps)
	_ = repo.SetUserNamespace("dave@example.com", "alpha", "logs", roleReadonly)
	rec, _ := repo.ListClusters()

	if err := sup.syncGrantBindings(rec[0]); err != nil {
		t.Fatalf("sync: %v", err)
	}
	get := func(ns, name string) *rbacv1.RoleBinding {
		t.Helper()
		b, err := cs.RbacV1().RoleBindings(ns).Get(context.Background(), name, metav1.GetOptions{})
		if err != nil {
			t.Fatalf("get %s/%s: %v", ns, name, err)
		}
		return b
	}
	ro := get("shop", readonlyBindingName)
	if ro.RoleRef.Name != "view" || len(ro.Subjects) != 1 || ro.Subjects[0].Name != "bob@example.com" {
		t.Fatalf("readonly binding = %+v", ro)
	}
	if ro.Labels[managedByLabel] != managedByValue {
		t.Fatalf("managed-by label missing: %+v", ro.Labels)
	}
	ops := get("shop", opsBindingName)
	if ops.RoleRef.Name != "edit" || len(ops.Subjects) != 1 || ops.Subjects[0].Name != "carol@example.com" {
		t.Fatalf("ops binding = %+v", ops)
	}
	get("logs", readonlyBindingName)

	// Converged sync must not write.
	before := len(cs.Actions())
	if err := sup.syncGrantBindings(rec[0]); err != nil {
		t.Fatal(err)
	}
	for _, a := range cs.Actions()[before:] {
		if a.GetVerb() == "create" || a.GetVerb() == "update" || a.GetVerb() == "delete" {
			t.Fatalf("converged sync wrote: %v", a)
		}
	}

	// Role change: bob moves to ops → readonly binding loses him, ops gains.
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleOps)
	if err := sup.syncGrantBindings(rec[0]); err != nil {
		t.Fatal(err)
	}
	ops = get("shop", opsBindingName)
	if len(ops.Subjects) != 2 || ops.Subjects[0].Name != "bob@example.com" || ops.Subjects[1].Name != "carol@example.com" {
		t.Fatalf("ops subjects after promote = %+v", ops.Subjects)
	}
	if _, err := cs.RbacV1().RoleBindings("shop").Get(context.Background(), readonlyBindingName, metav1.GetOptions{}); err == nil {
		t.Fatal("empty readonly binding survived")
	}

	// Revocation removes the binding entirely.
	_ = repo.RemoveUserNamespace("dave@example.com", "alpha", "logs")
	if err := sup.syncGrantBindings(rec[0]); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.RbacV1().RoleBindings("logs").Get(context.Background(), readonlyBindingName, metav1.GetOptions{}); err == nil {
		t.Fatal("revoked namespace binding survived")
	}

	// Cluster removal cleans every owned binding.
	sup.cleanupGrantBindings(rec[0])
	list, err := cs.RbacV1().RoleBindings("").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Items) != 0 {
		t.Fatalf("bindings survived cleanup: %+v", list.Items)
	}
}

func TestGrantRBACForeignBindingUntouched(t *testing.T) {
	for _, variant := range []string{"foreign", "tampered-roleRef"} {
		t.Run(variant, func(t *testing.T) {
			sup, repo, cs := grantTestSetup(t)
			foreign := &rbacv1.RoleBinding{
				ObjectMeta: metav1.ObjectMeta{Name: readonlyBindingName, Namespace: "shop"},
				RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "admin"},
				Subjects:   []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "someone-else"}},
			}
			if variant == "tampered-roleRef" {
				foreign.Labels = map[string]string{managedByLabel: managedByValue}
			}
			if _, err := cs.RbacV1().RoleBindings("shop").Create(context.Background(), foreign, metav1.CreateOptions{}); err != nil {
				t.Fatal(err)
			}
			_ = repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleReadonly)
			rec, _ := repo.ListClusters()
			// Sync reports the conflict but never touches the foreign binding.
			_ = sup.syncGrantBindings(rec[0])
			b, err := cs.RbacV1().RoleBindings("shop").Get(context.Background(), readonlyBindingName, metav1.GetOptions{})
			if err != nil {
				t.Fatalf("foreign binding deleted: %v", err)
			}
			if b.RoleRef.Name != "admin" || len(b.Subjects) != 1 || b.Subjects[0].Name != "someone-else" {
				t.Fatalf("foreign binding modified: %+v", b)
			}
			// Cleanup must not delete it either.
			sup.cleanupGrantBindings(rec[0])
			if _, err := cs.RbacV1().RoleBindings("shop").Get(context.Background(), readonlyBindingName, metav1.GetOptions{}); err != nil {
				t.Fatalf("cleanup deleted foreign binding: %v", err)
			}
		})
	}
}

// Out-of-band grant edits (offline CLI / direct SQL) must reconcile on a
// running gateway via the fingerprint watch — no restart, no API call.
func TestGrantRBACLiveReconcile(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	sup := newSupervisor(cfg, repo)
	sup.adminWatchInterval = 10 * time.Millisecond
	cs := fakeKube(sup)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go sup.run(ctx)

	waitBinding := func(ns, name string, wantSubjects int) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			b, err := cs.RbacV1().RoleBindings(ns).Get(context.Background(), name, metav1.GetOptions{})
			if err == nil && len(b.Subjects) == wantSubjects {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("binding %s/%s with %d subjects never appeared (live reconcile did not run)", ns, name, wantSubjects)
	}
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleReadonly)
	waitBinding("shop", readonlyBindingName, 1)
	_ = repo.SetUserNamespace("carol@example.com", "alpha", "shop", roleReadonly)
	waitBinding("shop", readonlyBindingName, 2)
	_ = repo.RemoveUserNamespace("bob@example.com", "alpha", "shop")
	waitBinding("shop", readonlyBindingName, 1)
}

// --- SSO synchronization -----------------------------------------------------

func TestParseSSOGroups(t *testing.T) {
	got := parseSSOGroups([]string{
		"radar:alpha:team-a", "radar:alpha:team-b:ops", "radar:alpha:team-a:ops", // ops wins for team-a
		"radar:Bad_Name:team-a", "radar:alpha", "other:alpha:team-c", "radar:", "unrelated",
	}, "radar:")
	if len(got) != 2 || got[[2]string{"alpha", "team-a"}] != roleOps || got[[2]string{"alpha", "team-b"}] != roleOps {
		t.Fatalf("parsed = %v", got)
	}
	if got := parseSSOGroups([]string{"x:alpha:team-a"}, ""); len(got) != 0 {
		t.Fatalf("empty prefix must disable mapping: %v", got)
	}
	if got := parseSSOGroups([]string{"grp:alpha:team-a"}, "grp:"); got[[2]string{"alpha", "team-a"}] != roleReadonly {
		t.Fatalf("custom prefix = %v", got)
	}
}

func TestSSOReconcile(t *testing.T) {
	gw, sup, _ := testGateway(t)
	repo := sup.repo.(*memRepo)
	_ = repo.CreateProject("alpha", "team-a", "")
	// A manual membership SSO must never clobber.
	_ = repo.SetProjectMember("alpha", "team-a", "bob@example.com", roleOps, sourceManual)

	// ghost is not adopted: its group must be ignored, not auto-created.
	user := &pkgauth.User{Username: "bob@example.com", Groups: []string{"radar:alpha:team-a", "radar:alpha:team-b:ops", "radar:ghost:team-x"}}
	gw.syncSSOIdentity(user)

	members, _ := repo.ListProjectMembers("alpha", "team-a")
	if len(members) != 1 || members[0].Role != roleOps || members[0].Source != sourceManual {
		t.Fatalf("manual membership clobbered: %+v", members)
	}
	members, _ = repo.ListProjectMembers("alpha", "team-b")
	if len(members) != 1 || members[0].Role != roleOps || members[0].Source != sourceSSO {
		t.Fatalf("sso membership missing: %+v", members)
	}
	if ps, _ := repo.ListProjects(); len(ps) != 2 {
		t.Fatalf("team-b was not auto-created (or ghost leaked in): %+v", ps)
	}
	if !repo.users["bob@example.com"] {
		t.Fatal("user not registered")
	}
	// The membership change hands RBAC convergence to the watch loop via a
	// non-blocking signal — the login request path never touches the K8s API.
	select {
	case <-sup.rbacReconcileReq:
	default:
		t.Fatal("membership change did not signal the background reconcile")
	}

	// Groups change: team-b dropped, team-c added → sso rows follow.
	user.Groups = []string{"radar:alpha:team-a", "radar:alpha:team-c"}
	gw.syncSSOIdentity(user)
	if ms, _ := repo.ListProjectMembers("alpha", "team-b"); len(ms) != 0 {
		t.Fatalf("dropped group survived: %+v", ms)
	}
	if ms, _ := repo.ListProjectMembers("alpha", "team-c"); len(ms) != 1 || ms[0].Role != roleReadonly {
		t.Fatalf("new group missing: %+v", ms)
	}
	// The manual team-a row still stands even though the group is readonly.
	if ms, _ := repo.ListProjectMembers("alpha", "team-a"); len(ms) != 1 || ms[0].Source != sourceManual || ms[0].Role != roleOps {
		t.Fatalf("manual row changed: %+v", ms)
	}

	// All groups gone → every sso row removed, manual untouched.
	user.Groups = nil
	gw.syncSSOIdentity(user)
	if ms, _ := repo.ListProjectMembers("alpha", "team-c"); len(ms) != 0 {
		t.Fatalf("sso rows survived empty groups: %+v", ms)
	}
	if ms, _ := repo.ListProjectMembers("alpha", "team-a"); len(ms) != 1 {
		t.Fatalf("manual row removed: %+v", ms)
	}
}

func TestSSOSyncCache(t *testing.T) {
	gw, sup, _ := testGateway(t)
	repo := sup.repo.(*memRepo)
	user := &pkgauth.User{Username: "bob@example.com", Groups: []string{"radar:alpha:team-a"}}
	gw.syncSSOIdentity(user)
	// Drain the change signal so the cached call below is checked in isolation.
	select {
	case <-sup.rbacReconcileReq:
	default:
	}
	// Same groups within the TTL: the cache must skip the store entirely.
	_ = repo.DeleteProject("alpha", "team-a")
	gw.syncSSOIdentity(user)
	if ms, _ := repo.ListProjectMembers("alpha", "team-a"); len(ms) != 0 {
		t.Fatal("cached identity re-hit the store")
	}
	select {
	case <-sup.rbacReconcileReq:
		t.Fatal("cached identity signaled a background reconcile")
	default:
	}
	// A groups change bypasses the TTL.
	user.Groups = []string{"radar:alpha:team-a:ops"}
	gw.syncSSOIdentity(user)
	ms, _ := repo.ListProjectMembers("alpha", "team-a")
	if len(ms) != 1 || ms[0].Role != roleOps {
		t.Fatalf("groups change not reconciled immediately: %+v", ms)
	}
}

// --no-sso-sync freezes every existing grant (sso rows included) and stops
// auto-creating projects; users still register so admins can grant manually.
func TestSSOSyncDisabled(t *testing.T) {
	gw, sup, _ := testGateway(t)
	repo := sup.repo.(*memRepo)
	_ = repo.CreateProject("alpha", "team-a", "")
	// Seed an sso membership while the sync is still on.
	user := &pkgauth.User{Username: "bob@example.com", Groups: []string{"radar:alpha:team-a:ops"}}
	gw.syncSSOIdentity(user)
	select {
	case <-sup.rbacReconcileReq:
	default:
	}

	sup.cfg.NoSSOSync = true
	// Groups change: the frozen sso row survives, nothing is auto-created.
	user.Groups = []string{"radar:alpha:team-b"}
	gw.syncSSOIdentity(user)
	if ms, _ := repo.ListProjectMembers("alpha", "team-a"); len(ms) != 1 || ms[0].Role != roleOps || ms[0].Source != sourceSSO {
		t.Fatalf("frozen sso row changed: %+v", ms)
	}
	if ps, _ := repo.ListProjects(); len(ps) != 1 {
		t.Fatalf("project auto-created while sync disabled: %+v", ps)
	}
	// All groups gone: still frozen (no reconcile-to-empty).
	user.Groups = nil
	gw.syncSSOIdentity(user)
	if ms, _ := repo.ListProjectMembers("alpha", "team-a"); len(ms) != 1 {
		t.Fatalf("frozen sso row removed: %+v", ms)
	}
	// A newcomer registers into the roster but receives no membership.
	newcomer := &pkgauth.User{Username: "carol@example.com", Groups: []string{"radar:alpha:team-a"}}
	gw.syncSSOIdentity(newcomer)
	if !repo.users["carol@example.com"] {
		t.Fatal("new user not registered while sync disabled")
	}
	if ms, _ := repo.ListProjectMembers("alpha", "team-a"); len(ms) != 1 {
		t.Fatalf("newcomer auto-granted while sync disabled: %+v", ms)
	}
	select {
	case <-sup.rbacReconcileReq:
		t.Fatal("disabled sync signaled a background RBAC reconcile")
	default:
	}
}

// --- switch-time RBAC reconcile ----------------------------------------------

// Entering a cluster self-heals its bindings against the desired grants (the
// async login reconcile may not have converged yet). Targeted, cached per
// cluster, and a no-op for unknown names. No watch loop here: the reconcile
// under test is the only writer, so action counts are deterministic.
func TestReconcileClusterOnSwitch(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	sup := newSupervisor(cfg, repo)
	cs := fakeKube(sup)
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleReadonly)

	sup.reconcileClusterOnSwitch("alpha")
	b, err := cs.RbacV1().RoleBindings("shop").Get(context.Background(), readonlyBindingName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("switch reconcile did not heal the binding: %v", err)
	}
	if len(b.Subjects) != 1 || b.Subjects[0].Name != "bob@example.com" {
		t.Fatalf("readonly subjects = %+v", b.Subjects)
	}

	// Within the TTL the cache must skip the reconcile entirely.
	before := len(cs.Actions())
	sup.reconcileClusterOnSwitch("alpha")
	if len(cs.Actions()) != before {
		t.Fatalf("cached switch reconcile hit the API: %v", cs.Actions()[before:])
	}

	// Unknown cluster: no API traffic, and nothing cached under its name.
	sup.reconcileClusterOnSwitch("ghost")
	if len(cs.Actions()) != before {
		t.Fatalf("unknown cluster reconcile hit the API: %v", cs.Actions()[before:])
	}
	sup.mu.Lock()
	_, cached := sup.rbacSwitchAt["ghost"]
	sup.mu.Unlock()
	if cached {
		t.Fatal("unknown cluster was cached")
	}

	// Expired cache entry: the next switch reconciles again and picks up
	// grants added since the last reconcile.
	sup.mu.Lock()
	sup.rbacSwitchAt["alpha"] = time.Now().Add(-switchReconcileTTL - time.Second)
	sup.mu.Unlock()
	_ = repo.SetUserNamespace("carol@example.com", "alpha", "shop", roleOps)
	sup.reconcileClusterOnSwitch("alpha")
	ops, err := cs.RbacV1().RoleBindings("shop").Get(context.Background(), opsBindingName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("expired-cache reconcile missed the new grant: %v", err)
	}
	if len(ops.Subjects) != 1 || ops.Subjects[0].Name != "carol@example.com" {
		t.Fatalf("ops subjects = %+v", ops.Subjects)
	}
}

// The navigation path uses the async wrapper: it returns immediately, the
// reconcile converges in the background, and once finished the TTL cache
// skips further calls (no watch loop here, so action counts are stable).
func TestReconcileClusterOnSwitchAsync(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	sup := newSupervisor(cfg, repo)
	cs := fakeKube(sup)
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleReadonly)

	sup.reconcileClusterOnSwitchAsync("alpha")
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		sup.mu.Lock()
		_, cached := sup.rbacSwitchAt["alpha"]
		busy := sup.rbacSwitchBusy["alpha"]
		sup.mu.Unlock()
		if cached && !busy {
			break // background sync finished and stamped the cache
		}
		time.Sleep(5 * time.Millisecond)
	}
	b, err := cs.RbacV1().RoleBindings("shop").Get(context.Background(), readonlyBindingName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("async switch reconcile did not heal the binding: %v", err)
	}
	if len(b.Subjects) != 1 || b.Subjects[0].Name != "bob@example.com" {
		t.Fatalf("readonly subjects = %+v", b.Subjects)
	}

	// Finished + cached: another navigation must not start a second sync.
	before := len(cs.Actions())
	sup.reconcileClusterOnSwitchAsync("alpha")
	if len(cs.Actions()) != before {
		t.Fatalf("cached async switch reconcile hit the API: %v", cs.Actions()[before:])
	}
}
