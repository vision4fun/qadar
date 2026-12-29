package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	kubetesting "k8s.io/client-go/testing"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// --- memRepo authorization methods (mirror pgStore semantics) --------------

func (m *memRepo) ProjectOpsNamespaces(_ context.Context, cluster, username string) (map[string]bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]bool)
	for _, member := range m.members {
		if member.Cluster != cluster || member.Username != username || member.Role != roleOps {
			continue
		}
		for _, target := range m.projectNS {
			if target.cluster == cluster && target.project == member.Project {
				out[target.namespace] = true
			}
		}
	}
	return out, nil
}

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

func (m *memRepo) DeleteUser(actor, username string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if actor == username {
		return errDeleteSelf
	}
	_, wasSignedIn := m.identities[username]
	found := m.users[username] || wasSignedIn
	for i, name := range m.admins {
		if name == username {
			if len(m.admins) == 1 {
				return errLastAdmin
			}
			m.admins = append(m.admins[:i], m.admins[i+1:]...)
			found = true
			break
		}
	}
	members := m.members[:0]
	for _, member := range m.members {
		if member.Username == username {
			found = true
		} else {
			members = append(members, member)
		}
	}
	m.members = members
	namespaces := m.userNS[:0]
	for _, grant := range m.userNS {
		if grant.username == username {
			found = true
		} else {
			namespaces = append(namespaces, grant)
		}
	}
	m.userNS = namespaces
	tokens := m.tokens[:0]
	for _, token := range m.tokens {
		if token.rec.Username == username {
			found = true
		} else {
			tokens = append(tokens, token)
		}
	}
	m.tokens = tokens
	if !found {
		return sql.ErrNoRows
	}
	delete(m.identities, username)
	delete(m.users, username)
	delete(m.disabled, username)
	return nil
}

func (m *memRepo) IdentityGroups(username string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	groups, ok := m.identities[username]
	if !ok || m.disabled[username] {
		return nil, sql.ErrNoRows
	}
	return append([]string(nil), groups...), nil
}

func (m *memRepo) SetUserDisabled(username string, disabled bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.disabled[username] = disabled
	return nil
}

func (m *memRepo) RecordLogin(username string, groups []string, desired map[[2]string]string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.disabled[username] {
		return false, sql.ErrNoRows
	}
	m.users[username] = true
	m.identities[username] = append([]string(nil), groups...)
	if desired == nil {
		return false, nil
	}
	for key := range desired {
		if rec, ok := m.recs[key[0]]; !ok || rec.Removing {
			delete(desired, key)
		} else if !m.hasProjectLocked(key[0], key[1]) {
			m.projects = append(m.projects, Project{Cluster: key[0], Name: key[1], Description: "auto-created from SSO group"})
		}
	}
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
	sup, cs := runningSupervisorWithFakeKube(t, cfg, repo)
	return sup, repo, cs
}

func TestOpsBindingRequiresProtectedNamespace(t *testing.T) {
	repo := newMemRepo()
	sup := newSupervisor(testConfig(t), repo)
	cs := fakeKube(sup)
	rec := ClusterRecord{Name: "alpha"}
	if err := repo.AddCluster(rec); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	nss := cs.CoreV1().Namespaces()
	bindings := cs.RbacV1().RoleBindings("shop")
	ns := protectedNamespace("shop")
	delete(ns.Labels, psaEnforceLabel)
	if _, err := nss.Create(ctx, ns, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	const first = "old@example.com"
	const next = "new@example.com"
	if err := repo.SetUserNamespace(first, rec.Name, ns.Name, roleOps); err != nil {
		t.Fatal(err)
	}
	if err := sup.syncGrantBindings(rec); err != errOpsPSAPending {
		t.Fatalf("未启用 PodSecurity 应进入待生效状态: %v", err)
	}
	sup.syncClusterRBAC(rec)
	sup.mu.Lock()
	_, pending := sup.adminSyncPending[rec.Name]
	sup.mu.Unlock()
	if !pending {
		t.Fatal("运维授权待生效应保留后台复查")
	}
	if _, err := bindings.Get(ctx, opsBindingName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("unexpected binding: %v", err)
	}
	if _, err := bindings.Get(ctx, ackOpsRBACName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("PSA 拦截时不应授予 ACK 权限: %v", err)
	}
	// The refused ops subject keeps read access via the view binding.
	if ro, err := bindings.Get(ctx, readonlyBindingName, metav1.GetOptions{}); err != nil || len(ro.Subjects) != 1 || ro.Subjects[0].Name != first || ro.RoleRef.Name != "view" {
		t.Fatalf("ops fallback to readonly missing: %v, %v", ro, err)
	}
	setLevel := func(level string) {
		t.Helper()
		current, err := nss.Get(ctx, ns.Name, metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		current.Labels[psaEnforceLabel] = level
		if _, err := nss.Update(ctx, current, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	setLevel("restricted")
	sup.retryPendingAdminSync()
	sup.mu.Lock()
	_, pending = sup.adminSyncPending[rec.Name]
	sup.mu.Unlock()
	if pending {
		t.Fatal("启用 PodSecurity 后应清除待生效状态")
	}
	if current, err := nss.Get(ctx, ns.Name, metav1.GetOptions{}); err != nil || current.Labels[psaEnforceLabel] != "restricted" {
		t.Fatalf("restricted label changed: %v, %v", current, err)
	}
	if b, err := bindings.Get(ctx, opsBindingName, metav1.GetOptions{}); err != nil || len(b.Subjects) != 1 || b.Subjects[0].Name != first {
		t.Fatalf("ops did not land once restricted: %v, %v", b, err)
	}
	if _, err := bindings.Get(ctx, readonlyBindingName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("readonly fallback survived after ops landed: %v", err)
	}
	if b, err := bindings.Get(ctx, ackOpsRBACName, metav1.GetOptions{}); err != nil || len(b.Subjects) != 1 || b.Subjects[0].Name != first {
		t.Fatalf("restricted 命名空间未授予 ACK 权限: %v, %v", b, err)
	}
	setLevel("privileged")
	if err := sup.syncGrantBindings(rec); err == nil {
		t.Fatal("未报告 PSA 降级")
	}
	if b, err := bindings.Get(ctx, opsBindingName, metav1.GetOptions{}); err != nil || len(b.Subjects) != 1 || b.Subjects[0].Name != first {
		t.Fatalf("不应改变存量 edit 行为: %v, %v", b, err)
	}
	if _, err := bindings.Get(ctx, ackOpsRBACName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("PSA 降级后 ACK 权限未收回: %v", err)
	}
	if err := repo.RemoveUserNamespace(first, rec.Name, ns.Name); err != nil {
		t.Fatal(err)
	}
	if err := repo.SetUserNamespace(next, rec.Name, ns.Name, roleOps); err != nil {
		t.Fatal(err)
	}
	if err := sup.syncGrantBindings(rec); err == nil {
		t.Fatal("unprotected namespace not reported after downgrade")
	}
	if _, err := bindings.Get(ctx, opsBindingName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("revoked or newly granted ops remained: %v", err)
	}
	if ro, err := bindings.Get(ctx, readonlyBindingName, metav1.GetOptions{}); err != nil || len(ro.Subjects) != 1 || ro.Subjects[0].Name != next {
		t.Fatalf("readonly fallback after downgrade = %v, %v", ro, err)
	}
	setLevel(psaBaseline)
	if err := sup.syncGrantBindings(rec); err != nil {
		t.Fatal(err)
	}
	binding, err := bindings.Get(ctx, opsBindingName, metav1.GetOptions{})
	if err != nil || len(binding.Subjects) != 1 || binding.Subjects[0].Name != next {
		t.Fatalf("binding did not converge once protected: %v, %v", binding, err)
	}
	if _, err := bindings.Get(ctx, readonlyBindingName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("readonly fallback survived after baseline: %v", err)
	}
	readErr := errors.New("namespace lookup failed")
	cs.PrependReactor("get", "namespaces", func(kubetesting.Action) (bool, runtime.Object, error) {
		return true, nil, readErr
	})
	if err := sup.syncGrantBindings(rec); !errors.Is(err, readErr) {
		t.Fatalf("真实的集群读取错误不应当作待生效状态静默处理: %v", err)
	}
}

// TestOpsGateUpgradeNeverShrinks reproduces the reported bug: a user holding
// readonly on an unprotected namespace is upgraded to ops. The PSA gate
// refuses ops there, but the user must keep read access (view) rather than
// lose the namespace entirely. A grandfathered ops subject on the same
// namespace stays ops while the newcomer falls back to readonly.
func TestOpsGateUpgradeNeverShrinks(t *testing.T) {
	repo := newMemRepo()
	sup := newSupervisor(testConfig(t), repo)
	cs := fakeKube(sup)
	rec := ClusterRecord{Name: "alpha"}
	if err := repo.AddCluster(rec); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	nss := cs.CoreV1().Namespaces()
	bindings := cs.RbacV1().RoleBindings("shop")
	ns := protectedNamespace("shop")
	delete(ns.Labels, psaEnforceLabel) // unprotected, like a pre-existing ns
	if _, err := nss.Create(ctx, ns, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	const user = "nieziteng@example.com"
	// Starts readonly: the view binding lands (readonly has no PSA gate).
	if err := repo.SetUserNamespace(user, rec.Name, ns.Name, roleReadonly); err != nil {
		t.Fatal(err)
	}
	if err := sup.syncGrantBindings(rec); err != nil {
		t.Fatal(err)
	}
	if ro, err := bindings.Get(ctx, readonlyBindingName, metav1.GetOptions{}); err != nil || len(ro.Subjects) != 1 || ro.Subjects[0].Name != user {
		t.Fatalf("initial readonly binding = %v, %v", ro, err)
	}
	// Upgrade to ops on the unprotected namespace: ops is refused, but the
	// user keeps view — reach must not shrink to zero.
	if err := repo.SetUserNamespace(user, rec.Name, ns.Name, roleOps); err != nil {
		t.Fatal(err)
	}
	if err := sup.syncGrantBindings(rec); err == nil {
		t.Fatal("unprotected namespace not reported")
	}
	if _, err := bindings.Get(ctx, opsBindingName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("ops landed on unprotected namespace: %v", err)
	}
	if ro, err := bindings.Get(ctx, readonlyBindingName, metav1.GetOptions{}); err != nil || len(ro.Subjects) != 1 || ro.Subjects[0].Name != user {
		t.Fatalf("upgrade shrank reach to nothing: %v, %v", ro, err)
	}
	// Once the namespace is protected, ops lands and the fallback disappears.
	current, err := nss.Get(ctx, ns.Name, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	current.Labels[psaEnforceLabel] = psaBaseline
	if _, err := nss.Update(ctx, current, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := sup.syncGrantBindings(rec); err != nil {
		t.Fatal(err)
	}
	if b, err := bindings.Get(ctx, opsBindingName, metav1.GetOptions{}); err != nil || len(b.Subjects) != 1 || b.Subjects[0].Name != user {
		t.Fatalf("ops did not converge once protected: %v, %v", b, err)
	}
	if _, err := bindings.Get(ctx, readonlyBindingName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("readonly fallback survived after ops landed: %v", err)
	}
}

// A cluster opted out of the gate (OpsPSAExempt) lands ops in any namespace,
// with no read-only fallback and no gated-namespace annotation.
func TestOpsGateExemptLandsAnywhere(t *testing.T) {
	repo := newMemRepo()
	sup := newSupervisor(testConfig(t), repo)
	cs := fakeKube(sup)
	rec := ClusterRecord{Name: "alpha", OpsPSAExempt: true}
	if err := repo.AddCluster(rec); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	nss := cs.CoreV1().Namespaces()
	bindings := cs.RbacV1().RoleBindings("shop")
	ns := protectedNamespace("shop")
	delete(ns.Labels, psaEnforceLabel) // unprotected, like a pre-existing ns
	if _, err := nss.Create(ctx, ns, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	const user = "ops@example.com"
	if err := repo.SetUserNamespace(user, rec.Name, ns.Name, roleOps); err != nil {
		t.Fatal(err)
	}
	if err := sup.syncGrantBindings(rec); err != nil {
		t.Fatalf("exempt cluster still reported the gate: %v", err)
	}
	if b, err := bindings.Get(ctx, opsBindingName, metav1.GetOptions{}); err != nil || len(b.Subjects) != 1 || b.Subjects[0].Name != user {
		t.Fatalf("ops did not land on the unprotected namespace while exempt: %v, %v", b, err)
	}
	if _, err := bindings.Get(ctx, readonlyBindingName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("unexpected read-only fallback while exempt: %v", err)
	}
	if b, err := bindings.Get(ctx, ackOpsRBACName, metav1.GetOptions{}); err != nil || len(b.Subjects) != 1 || b.Subjects[0].Name != user {
		t.Fatalf("已有 PSA 豁免应同样适用于 ACK 补权: %v, %v", b, err)
	}
	grants, err := repo.EffectiveGrants(rec.Name)
	if err != nil || len(grants) != 1 {
		t.Fatalf("grants = %+v, err = %v", grants, err)
	}
	sup.annotateGatedOps(ctx, rec, grants)
	if grants[0].Gated {
		t.Fatalf("exempt cluster reported gated grant: %+v", grants[0])
	}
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
	if err := cleanupGrantBindings(context.Background(), cs, rec[0].Name); err != nil {
		t.Fatal(err)
	}
	list, err := cs.RbacV1().RoleBindings("").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Items) != 0 {
		t.Fatalf("bindings survived cleanup: %+v", list.Items)
	}
}

func TestIngressClassReaderScopeAndLifecycle(t *testing.T) {
	ctx := context.Background()
	repo := newMemRepo()
	sup := newSupervisor(testConfig(t), repo)
	cs := fakeKube(sup)
	rec := ClusterRecord{Name: "alpha"}
	const ops = "ops@example.com"
	const viewer = "viewer@example.com"
	for _, err := range []error{
		repo.AddCluster(rec),
		repo.AddCluster(ClusterRecord{Name: "beta"}),
		repo.SetUserNamespace(ops, "alpha", "shop", roleOps),
		repo.SetUserNamespace(ops, "alpha", "logs", roleReadonly),
		repo.SetUserNamespace(viewer, "alpha", "shop", roleReadonly),
		repo.SetUserNamespace("other-cluster@example.com", "beta", "shop", roleOps),
		repo.AddAdmin("root@example.com"),
		repo.SetUserNamespace("root@example.com", "alpha", "shop", roleOps),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	sync := func() {
		t.Helper()
		if err := sup.syncGrantBindings(rec); err != nil {
			t.Fatal(err)
		}
	}
	rbac := cs.RbacV1()
	assertReaders := func(users ...string) {
		t.Helper()
		binding, err := rbac.ClusterRoleBindings().Get(ctx, ingressClassReader, metav1.GetOptions{})
		if len(users) == 0 {
			if !apierrors.IsNotFound(err) {
				t.Fatalf("不应存在 IngressClass 读绑定: %v, %v", binding, err)
			}
			return
		}
		want := make([]rbacv1.Subject, 0, len(users))
		for _, name := range users {
			want = append(want, rbacv1.Subject{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: name})
		}
		ref := rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: ingressClassReader}
		if err != nil || binding.RoleRef != ref || !reflect.DeepEqual(binding.Subjects, want) {
			t.Fatalf("IngressClass 读绑定 = %v, %v; 预期主体 %v", binding, err, want)
		}
	}
	sync()
	assertReaders(ops, viewer)
	role, err := rbac.ClusterRoles().Get(ctx, ingressClassReader, metav1.GetOptions{})
	wantRules := []rbacv1.PolicyRule{{APIGroups: []string{"networking.k8s.io"}, Resources: []string{"ingressclasses"}, Verbs: []string{"list"}}}
	if err != nil || role.AggregationRule != nil || !reflect.DeepEqual(role.Rules, wantRules) {
		t.Fatalf("IngressClass 角色只能 list: %v, %v", role, err)
	}
	if err := repo.RemoveUserNamespace(ops, rec.Name, "shop"); err != nil {
		t.Fatal(err)
	}
	sync()
	assertReaders(ops, viewer)
	if err := repo.RemoveUserNamespace(ops, rec.Name, "logs"); err != nil {
		t.Fatal(err)
	}
	// 模拟角色被误删；重建时不得恢复绑定中的旧主体。
	if err := rbac.ClusterRoles().Delete(ctx, ingressClassReader, metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	sync()
	assertReaders(viewer)
	if err := repo.RemoveUserNamespace(viewer, rec.Name, "shop"); err != nil {
		t.Fatal(err)
	}
	sync()
	assertReaders()
	if err := repo.SetUserNamespace(viewer, rec.Name, "shop", roleReadonly); err != nil {
		t.Fatal(err)
	}
	sync()
	assertReaders(viewer)
	if err := sup.cleanupClusterRBAC(ctx, rec); err != nil {
		t.Fatal(err)
	}
	assertReaders()
	if _, err := rbac.ClusterRoles().Get(ctx, ingressClassReader, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("卸载集群后自有 IngressClass 角色未删除: %v", err)
	}
}

func TestIngressClassReaderDoesNotAdoptForeignRBAC(t *testing.T) {
	for _, variant := range []string{"foreign-role", "foreign-binding", "dangling-reference"} {
		t.Run(variant, func(t *testing.T) {
			ctx := context.Background()
			ref := rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: ingressClassReader}
			foreign := &rbacv1.ClusterRoleBinding{
				ObjectMeta: metav1.ObjectMeta{Name: ingressClassReader},
				RoleRef:    ref,
				Subjects:   []rbacv1.Subject{{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: "external"}},
			}
			var cs *fake.Clientset
			if variant == "foreign-role" {
				cs = fake.NewSimpleClientset(&rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: ingressClassReader}, Rules: ingressClassReaderRules()})
			} else {
				if variant == "dangling-reference" {
					foreign.Name = "external-readers"
				}
				cs = fake.NewSimpleClientset(foreign)
			}
			subjects := []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "viewer@example.com"}}
			if err := reconcileIngressClassReaders(ctx, cs, subjects); err == nil {
				t.Fatal("对账未拒绝外部对象")
			}
			if err := cleanupIngressClassReaderRBAC(ctx, cs, "alpha"); err != nil {
				t.Fatal(err)
			}
			for _, action := range cs.Actions() {
				if action.GetVerb() != "get" && action.GetVerb() != "list" {
					t.Fatalf("对账或卸载修改了外部 RBAC: %+v", action)
				}
			}
		})
	}
}

func TestACKOpsRBACScopeAndLifecycle(t *testing.T) {
	ctx := context.Background()
	repo := newMemRepo()
	sup := newSupervisor(testConfig(t), repo)
	cs := fakeKube(sup)
	rec := ClusterRecord{Name: "alpha"}
	if err := repo.AddCluster(rec); err != nil {
		t.Fatal(err)
	}
	const ops = "ops@example.com"
	const readonly = "readonly@example.com"
	setGrant := func(user, ns, role string) {
		t.Helper()
		if err := repo.SetUserNamespace(user, rec.Name, ns, role); err != nil {
			t.Fatal(err)
		}
	}
	setGrant(ops, "shop", roleOps)
	setGrant(readonly, "shop", roleReadonly)
	setGrant(ops, "logs", roleReadonly)
	setGrant(ops, "batch", roleOps)
	sync := func() {
		t.Helper()
		if err := sup.syncGrantBindings(rec); err != nil {
			t.Fatal(err)
		}
	}
	sync()
	rbac := cs.RbacV1()
	role, err := rbac.ClusterRoles().Get(ctx, ackOpsRBACName, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	wantRules := []rbacv1.PolicyRule{
		{APIGroups: []string{"scheduling.alibabacloud.com"}, Resources: []string{"resourcepolicies"}, Verbs: []string{"get", "list", "create", "patch"}},
		{APIGroups: []string{"autoscaling.alibabacloud.com"}, Resources: []string{"cronhorizontalpodautoscalers", "advancedhorizontalpodautoscalers"}, Verbs: []string{"get", "list", "create", "patch", "delete"}},
	}
	if role.AggregationRule != nil || !reflect.DeepEqual(role.Labels, map[string]string{managedByLabel: managedByValue}) || !reflect.DeepEqual(role.Rules, wantRules) {
		t.Fatalf("ACK 角色超出预期资源或权限范围: %+v", role)
	}
	clusterBindings, err := rbac.ClusterRoleBindings().List(ctx, metav1.ListOptions{})
	if err != nil || len(clusterBindings.Items) != 1 || clusterBindings.Items[0].RoleRef.Name != ingressClassReader {
		t.Fatalf("除 IngressClass 读权限外，ACK 扩展不应创建集群级绑定: %+v, %v", clusterBindings, err)
	}
	for _, action := range cs.Actions() {
		switch action.GetResource().Resource {
		case "clusterroles":
			if action.GetVerb() != "get" && action.GetVerb() != "create" {
				t.Fatalf("不应修改内置角色: %+v", action)
			}
		}
	}
	wantBinding := func(ns string, users ...string) {
		t.Helper()
		binding, err := rbac.RoleBindings(ns).Get(ctx, ackOpsRBACName, metav1.GetOptions{})
		if len(users) == 0 {
			if !apierrors.IsNotFound(err) {
				t.Fatalf("%s 不应存在 ACK 绑定: %v, %v", ns, binding, err)
			}
			return
		}
		wantRef := rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: ackOpsRBACName}
		wantSubjects := make([]rbacv1.Subject, 0, len(users))
		for _, user := range users {
			wantSubjects = append(wantSubjects, rbacv1.Subject{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: user})
		}
		if err != nil || binding.RoleRef != wantRef || !subjectsEqual(binding.Subjects, wantSubjects) {
			t.Fatalf("%s 的 ACK 绑定不匹配: %v, %v", ns, binding, err)
		}
	}
	wantBinding("shop", ops)
	wantBinding("batch", ops)
	wantBinding("logs")
	wantBinding("ungranted")

	const retained = "retained@example.com"
	setGrant(retained, "shop", roleOps)
	setGrant(ops, "shop", roleReadonly)
	if err := repo.RemoveUserNamespace(ops, rec.Name, "batch"); err != nil {
		t.Fatal(err)
	}
	sync()
	wantBinding("shop", retained)
	wantBinding("batch")
	if err := cleanupGrantBindings(ctx, cs, rec.Name); err != nil {
		t.Fatal(err)
	}
	wantBinding("shop")
	if _, err := rbac.ClusterRoles().Get(ctx, ackOpsRBACName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("卸载后 ACK 角色未删除: %v", err)
	}
}

func TestACKOpsRBACRejectsConflictingObjects(t *testing.T) {
	for _, variant := range []string{"foreign-role", "changed-rules", "aggregation-rule", "aggregate-to-edit", "foreign-edit-binding", "foreign-ack-binding"} {
		t.Run(variant, func(t *testing.T) {
			ctx := context.Background()
			repo := newMemRepo()
			sup := newSupervisor(testConfig(t), repo)
			cs := fakeKube(sup)
			rec := ClusterRecord{Name: "alpha"}
			if err := repo.AddCluster(rec); err != nil {
				t.Fatal(err)
			}
			if err := repo.SetUserNamespace("ops@example.com", rec.Name, "shop", roleOps); err != nil {
				t.Fatal(err)
			}
			roles := cs.RbacV1().ClusterRoles()
			bindings := cs.RbacV1().RoleBindings("shop")
			if variant == "foreign-edit-binding" || variant == "foreign-ack-binding" {
				name, role := opsBindingName, "edit"
				if variant == "foreign-ack-binding" {
					name, role = ackOpsRBACName, ackOpsRBACName
				}
				foreign, err := bindings.Create(ctx, &rbacv1.RoleBinding{
					ObjectMeta: metav1.ObjectMeta{Name: name},
					RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: role},
					Subjects:   []rbacv1.Subject{{Kind: rbacv1.UserKind, Name: "someone-else"}},
				}, metav1.CreateOptions{})
				if err != nil {
					t.Fatal(err)
				}
				if err := sup.syncGrantBindings(rec); err == nil {
					t.Fatal("未报告 RoleBinding 冲突")
				}
				if variant == "foreign-edit-binding" {
					if _, err := bindings.Get(ctx, ackOpsRBACName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
						t.Fatalf("正常 ops 绑定未落地时不应补权: %v", err)
					}
				}
				if _, err := roles.Get(ctx, ackOpsRBACName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
					t.Fatalf("不应创建 ACK 角色以激活外部绑定: %v", err)
				}
				if err := cleanupGrantBindings(ctx, cs, rec.Name); err != nil {
					t.Fatal(err)
				}
				if got, err := bindings.Get(ctx, name, metav1.GetOptions{}); err != nil || !reflect.DeepEqual(got, foreign) {
					t.Fatalf("同名外部绑定被修改或清理: %v, %v", got, err)
				}
				return
			}

			if err := sup.syncGrantBindings(rec); err != nil {
				t.Fatal(err)
			}
			role, err := roles.Get(ctx, ackOpsRBACName, metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			switch variant {
			case "foreign-role":
				delete(role.Labels, managedByLabel)
			case "changed-rules":
				role.Rules[0].Verbs = append(role.Rules[0].Verbs, "deletecollection")
			case "aggregation-rule":
				role.AggregationRule = &rbacv1.AggregationRule{}
			case "aggregate-to-edit":
				role.Labels["rbac.authorization.k8s.io/aggregate-to-edit"] = "true"
			}
			foreign, err := roles.Update(ctx, role, metav1.UpdateOptions{})
			if err != nil {
				t.Fatal(err)
			}
			if err := sup.syncGrantBindings(rec); err == nil {
				t.Fatal("未报告 ClusterRole 冲突")
			}
			if _, err := bindings.Get(ctx, ackOpsRBACName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
				t.Fatalf("不可信角色的存量 ACK 绑定未清理: %v", err)
			}
			if _, err := bindings.Get(ctx, opsBindingName, metav1.GetOptions{}); err != nil {
				t.Fatalf("ACK 失败不应破坏正常 ops 绑定: %v", err)
			}
			if err := cleanupGrantBindings(ctx, cs, rec.Name); err != nil {
				t.Fatal(err)
			}
			if got, err := roles.Get(ctx, ackOpsRBACName, metav1.GetOptions{}); err != nil || !reflect.DeepEqual(got, foreign) {
				t.Fatalf("同名外部角色被修改或清理: %v, %v", got, err)
			}
		})
	}
}

func TestACKOpsRBACDoesNotActivateDanglingClusterBinding(t *testing.T) {
	ctx := context.Background()
	repo := newMemRepo()
	sup := newSupervisor(testConfig(t), repo)
	cs := fakeKube(sup)
	rec := ClusterRecord{Name: "alpha"}
	if err := repo.AddCluster(rec); err != nil {
		t.Fatal(err)
	}
	if err := repo.SetUserNamespace("ops@example.com", rec.Name, "shop", roleOps); err != nil {
		t.Fatal(err)
	}
	rbac := cs.RbacV1()
	if _, err := rbac.ClusterRoleBindings().Create(ctx, &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "dangling-ack"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: ackOpsRBACName},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "someone-else"}},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := sup.syncGrantBindings(rec); err == nil || !strings.Contains(err.Error(), "dangling-ack") {
		t.Fatalf("应报告悬空集群绑定冲突: %v", err)
	}
	if _, err := rbac.ClusterRoles().Get(ctx, ackOpsRBACName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("不应创建 ACK 角色以激活集群级绑定: %v", err)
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
			if err := cleanupGrantBindings(context.Background(), cs, rec[0].Name); err != nil {
				t.Fatal(err)
			}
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
	if err := gw.recordSSOLogin(user); err != nil {
		t.Fatal(err)
	}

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
	if err := gw.recordSSOLogin(user); err != nil {
		t.Fatal(err)
	}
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
	if err := gw.recordSSOLogin(user); err != nil {
		t.Fatal(err)
	}
	if ms, _ := repo.ListProjectMembers("alpha", "team-c"); len(ms) != 0 {
		t.Fatalf("sso rows survived empty groups: %+v", ms)
	}
	if ms, _ := repo.ListProjectMembers("alpha", "team-a"); len(ms) != 1 {
		t.Fatalf("manual row removed: %+v", ms)
	}
}

func TestSSORequestsDoNotRestoreRevokedMembership(t *testing.T) {
	gw, sup, _ := testGateway(t)
	repo := sup.repo.(*memRepo)
	user := &pkgauth.User{Username: "bob@example.com", Groups: []string{"radar:alpha:team-a:ops"}}
	if err := gw.recordSSOLogin(user); err != nil {
		t.Fatal(err)
	}
	if err := repo.SetProjectNamespace("alpha", "team-a", "shop"); err != nil {
		t.Fatal(err)
	}
	_, token, err := repo.CreateToken(user.Username, "mcp", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	old := httptest.NewRequest("GET", "/c/alpha/api/pods", nil)
	for _, c := range pkgauth.CreateSessionCookie(user, newGatewaySessionID(time.Now()), "", gw.secret, time.Hour, false) {
		old.AddCookie(c)
	}
	call := func(req *http.Request, code int) {
		t.Helper()
		if got := doJSON(gw, req.Clone(req.Context())); got.Code != code {
			t.Fatalf("%s returned %d, want %d: %s", req.URL, got.Code, code, got.Body)
		}
	}
	pat := patRequest("GET", "/c/alpha/api/pods", token)
	call(old, 200)
	call(pat, 200)
	if err := repo.RemoveProjectMember("alpha", "team-a", user.Username); err != nil {
		t.Fatal(err)
	}
	call(sessionRequestAs("GET", "/api/admins/me", user.Username, ""), 200)
	call(old, 403)
	call(pat, 403)
	if members, _ := repo.ListProjectMembers("alpha", "team-a"); len(members) != 0 {
		t.Fatalf("old credentials restored membership: %+v", members)
	}
	if err := gw.recordSSOLogin(user); err != nil {
		t.Fatal(err)
	}
	call(old, 200)
	call(pat, 200)
	if err := gw.recordSSOLogin(&pkgauth.User{Username: user.Username}); err != nil {
		t.Fatal(err)
	}
	call(old, 403)
	call(pat, 403)
	if err := adminsCommand(repo, []string{"disable", user.Username}, io.Discard); err != nil {
		t.Fatal(err)
	}
	call(old, 401)
	call(pat, 401)
	if err := gw.recordSSOLogin(user); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("disabled account login returned %v", err)
	}
	if err := adminsCommand(repo, []string{"enable", user.Username}, io.Discard); err != nil {
		t.Fatal(err)
	}
	call(old, 403)
	call(pat, 403)
}

func TestDeleteUserAndSSOReregistration(t *testing.T) {
	gw, sup, _ := testGatewayWithAdmins(t, "alice@example.com", "bob@example.com")
	repo := sup.repo
	const username = "bob@example.com"
	const endpoint = "/api/users/bob%40example.com"
	user := &pkgauth.User{Username: username, Groups: []string{"radar:alpha:from-sso"}}
	if err := gw.recordSSOLogin(user); err != nil {
		t.Fatal(err)
	}
	for _, err := range []error{
		repo.CreateProject("alpha", "manual", ""),
		repo.SetProjectMember("alpha", "manual", username, roleOps, sourceManual),
		repo.SetUserNamespace(username, "alpha", "shop", roleOps),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	_, pat, err := repo.CreateToken(username, "old", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	oldCookie := sessionRequestAs("GET", "/api/admins/me", username, "")
	oldPAT := patRequest("GET", "/c/alpha/mcp", pat)
	call := func(req *http.Request, want int) {
		t.Helper()
		if res := doJSON(gw, req.Clone(req.Context())); res.Code != want {
			t.Fatalf("%s %s = %d, want %d: %s", req.Method, req.URL, res.Code, want, res.Body)
		}
	}
	call(oldCookie, 200)
	call(httptest.NewRequest("DELETE", endpoint, nil), 401)
	call(sessionRequestAs("DELETE", endpoint, "carol@example.com", ""), 403)
	call(sessionRequestAs("DELETE", "/api/users/alice@example.com", "alice@example.com", ""), 409)
	crossOrigin := sessionRequestAs("DELETE", endpoint, "alice@example.com", "")
	crossOrigin.Header.Set("Origin", "https://other.example.com")
	call(crossOrigin, 403)
	select {
	case <-sup.rbacReconcileReq:
	default:
	}
	call(sessionRequestAs("DELETE", endpoint, "alice@example.com", ""), 200)
	select {
	case <-sup.rbacReconcileReq:
	default:
		t.Fatal("deletion did not request background RBAC reconciliation")
	}
	call(sessionRequestAs("DELETE", endpoint, "alice@example.com", ""), 404)
	call(oldCookie, 401)
	call(oldPAT, 401)
	if _, err := repo.TokenByHash(hashAPIToken(pat)); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("old PAT still exists: %v", err)
	}
	if users, _ := repo.ListUsers(); slices.ContainsFunc(users, func(u KnownUser) bool { return u.Username == username }) {
		t.Fatalf("deleted account still listed: %v", users)
	}
	if err := gw.recordSSOLogin(user); err != nil {
		t.Fatalf("fresh SSO login: %v", err)
	}
	call(oldCookie, 200)
	call(oldPAT, 401)
	if admin, _ := repo.IsAdmin(username); admin {
		t.Fatal("fresh login restored the deleted admin role")
	}
	if members, _ := repo.ListProjectMembers("alpha", "manual"); len(members) != 0 {
		t.Fatalf("manual grants restored: %v", members)
	}
	if members, _ := repo.ListProjectMembers("alpha", "from-sso"); len(members) != 1 || members[0].Source != sourceSSO {
		t.Fatalf("fresh SSO group was not applied: %v", members)
	}
	if grants, _ := repo.ListUserNamespaces(username); len(grants) != 0 {
		t.Fatalf("direct grants restored: %v", grants)
	}
}

// TestSSOIdentityPostgres 仅在显式提供空的、可丢弃的数据库时运行。
func TestSSOIdentityPostgres(t *testing.T) {
	dsn := os.Getenv("RADAR_EMPTY_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("requires RADAR_EMPTY_TEST_POSTGRES_DSN pointing to a disposable empty database")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var count int
	if err := db.QueryRow(`SELECT count(*) FROM pg_catalog.pg_tables
		WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("expected a fresh disposable database, found %d tables (err=%v)", count, err)
	}
	repo, err := openClusterStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer repo.Close()
	id, err := newTimelineID()
	if err != nil {
		t.Fatal(err)
	}
	const user = "sso@example.com"
	for _, err := range []error{
		repo.AddCluster(ClusterRecord{Name: "alpha", TimelineID: id, Kubeconfig: minimalKubeconfig}),
		repo.CreateProject("alpha", "manual", ""),
		repo.SetProjectMember("alpha", "manual", user, roleOps, sourceManual),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	logIn := func(groups []string, sync bool, wantChanged bool) {
		t.Helper()
		var desired map[[2]string]string
		if sync {
			desired = parseSSOGroups(groups, "radar:")
		}
		if changed, err := repo.RecordLogin(user, groups, desired); err != nil || changed != wantChanged {
			t.Fatalf("RecordLogin changed=%v err=%v, want changed=%v", changed, err, wantChanged)
		}
		got, err := repo.IdentityGroups(user)
		if err != nil || strings.Join(got, ",") != strings.Join(groups, ",") {
			t.Fatalf("IdentityGroups = %v, %v, want %v", got, err, groups)
		}
	}
	logIn([]string{"radar:alpha:manual", "radar:alpha:sso:ops", "radar:ghost:ignored"}, true, true)
	logIn(nil, false, false)
	if members, err := repo.ListProjectMembers("alpha", "sso"); err != nil || len(members) != 1 || members[0].Role != roleOps {
		t.Fatalf("frozen membership = %v, %v", members, err)
	}
	_, token, err := repo.CreateToken(user, "integration", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	gw, err := newGateway(newSupervisor(testConfig(t), repo), "test-secret", 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	logIn([]string{"current"}, true, true)
	if u, _ := gw.authenticate(patRequest("GET", "/c/alpha/mcp", token), true); u == nil || len(u.Groups) != 1 || u.Groups[0] != "current" {
		t.Fatalf("PAT did not resolve to current identity: %+v", u)
	}
	if members, err := repo.ListProjectMembers("alpha", "manual"); err != nil || len(members) != 1 || members[0].Role != roleOps {
		t.Fatalf("manual grant = %v, %v", members, err)
	}
	if err := repo.SetUserDisabled(user, true); err != nil {
		t.Fatal(err)
	}
	if u, _ := gw.authenticate(patRequest("GET", "/c/alpha/mcp", token), true); u != nil {
		t.Fatal("disabled PAT authenticated")
	}
	if _, err := repo.RecordLogin(user, nil, nil); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("disabled login = %v", err)
	}
	if err := repo.AddAdmin(user); err != nil {
		t.Fatal(err)
	}
	const actor = "admin@example.com"
	if err := repo.DeleteUser(actor, user); !errors.Is(err, errLastAdmin) {
		t.Fatalf("last admin deletion: %v", err)
	}
	if err := repo.AddAdmin(actor); err != nil {
		t.Fatal(err)
	}
	for _, err := range []error{
		repo.SetUserDisabled(user, false),
		repo.SetUserNamespace(user, "alpha", "shop", roleOps),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	old := sessionRequestAs("GET", "/api/admins/me", user, "")
	if u, _ := gw.authenticate(old, false); u == nil || !slices.Equal(u.Groups, []string{"current"}) {
		t.Fatalf("Cookie did not resolve to current identity before deletion: %+v", u)
	}
	if err := repo.DeleteUser(actor, user); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.IdentityGroups(user); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("deleted identity lookup: %v", err)
	}
	if grants, err := repo.ListUserNamespaces(user); err != nil || len(grants) != 0 {
		t.Fatalf("direct grants after deletion: %v %v", grants, err)
	}
	if u, _ := gw.authenticate(old, false); u != nil {
		t.Fatal("old Cookie authenticated before SSO re-registration")
	}
	if _, _, err := repo.CreateToken(user, "stale", time.Now().Add(time.Hour)); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("deleted user issued a PAT: %v", err)
	}
	freshGroups := []string{"radar:alpha:sso:ops"}
	logIn(freshGroups, true, true)
	if u, _ := gw.authenticate(old, false); u == nil || !slices.Equal(u.Groups, freshGroups) {
		t.Fatalf("old Cookie did not resolve to current identity after SSO re-registration: %+v", u)
	}
	if user, _ := gw.authenticate(patRequest("GET", "/c/alpha/mcp", token), true); user != nil {
		t.Fatal("deleted PAT authenticated after fresh SSO login")
	}
	if members, err := repo.ListProjectMembers("alpha", "manual"); err != nil || len(members) != 0 {
		t.Fatalf("manual members after deletion and fresh login: %v %v", members, err)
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
	if err := gw.recordSSOLogin(user); err != nil {
		t.Fatal(err)
	}
	select {
	case <-sup.rbacReconcileReq:
	default:
	}

	sup.cfg.NoSSOSync = true
	// Groups change: the frozen sso row survives, nothing is auto-created.
	user.Groups = []string{"radar:alpha:team-b"}
	if err := gw.recordSSOLogin(user); err != nil {
		t.Fatal(err)
	}
	if ms, _ := repo.ListProjectMembers("alpha", "team-a"); len(ms) != 1 || ms[0].Role != roleOps || ms[0].Source != sourceSSO {
		t.Fatalf("frozen sso row changed: %+v", ms)
	}
	if ps, _ := repo.ListProjects(); len(ps) != 1 {
		t.Fatalf("project auto-created while sync disabled: %+v", ps)
	}
	// All groups gone: still frozen (no reconcile-to-empty).
	user.Groups = nil
	if err := gw.recordSSOLogin(user); err != nil {
		t.Fatal(err)
	}
	if ms, _ := repo.ListProjectMembers("alpha", "team-a"); len(ms) != 1 {
		t.Fatalf("frozen sso row removed: %+v", ms)
	}
	// A newcomer registers into the roster but receives no membership.
	newcomer := &pkgauth.User{Username: "carol@example.com", Groups: []string{"radar:alpha:team-a"}}
	if err := gw.recordSSOLogin(newcomer); err != nil {
		t.Fatal(err)
	}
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
