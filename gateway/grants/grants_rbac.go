package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"reflect"
	"sort"
	"time"

	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/client-go/kubernetes"
)

// Namespace-level grants land as two fixed-name RoleBindings per namespace,
// referencing the built-in ClusterRoles: readonly → view (no Secret reads),
// ops → edit (read-write incl. Secrets, no RBAC/quota changes). Children keep
// their unchanged SAR/impersonation model — DiscoverNamespaces only surfaces
// namespaces where a binding grants list, and writes pass or fail on the
// user's own impersonated identity. Super admins stay on cluster-admin and
// are excluded from these bindings.
// ACK 扩展权限另用一个命名空间级 RoleBinding，不聚合到内置 edit。
const (
	readonlyBindingName = "radar-multicluster-readonly"
	opsBindingName      = "radar-multicluster-ops"
	ackOpsRBACName      = "radar-multicluster-ops-ack"
	ingressClassReader  = "radar-multicluster-ingressclass-reader"
	managedByLabel      = "app.kubernetes.io/managed-by"
	managedByValue      = "radar-multicluster"
)

// grantBindingName maps a role to its fixed binding name.
func grantBindingName(role string) string {
	if role == roleOps {
		return opsBindingName
	}
	return readonlyBindingName
}

// grantRoleRef maps a role to the built-in ClusterRole it references.
func grantRoleRef(role string) string {
	if role == roleOps {
		return "edit"
	}
	return "view"
}

// ownedGrantBinding reports whether b is a namespace binding this gateway
// manages: the managed-by label AND the exact roleRef for its name must
// match. A same-name binding created by anyone else (or tampered with) is
// never modified or deleted — same ownership rule as the admin binding.
func ownedGrantBinding(b *rbacv1.RoleBinding) bool {
	if b.Labels[managedByLabel] != managedByValue {
		return false
	}
	var wantRole string
	switch b.Name {
	case readonlyBindingName:
		wantRole = "view"
	case opsBindingName:
		wantRole = "edit"
	case ackOpsRBACName:
		wantRole = ackOpsRBACName
	default:
		return false
	}
	return b.RoleRef.APIGroup == rbacv1.GroupName && b.RoleRef.Kind == "ClusterRole" && b.RoleRef.Name == wantRole
}

// ackOpsRules 只覆盖现有引导式表单用到的操作，不包含子资源或集合删除。
func ackOpsRules() []rbacv1.PolicyRule {
	return []rbacv1.PolicyRule{
		{
			APIGroups: []string{"scheduling.alibabacloud.com"},
			Resources: []string{"resourcepolicies"},
			Verbs:     []string{"get", "list", "create", "patch"},
		},
		{
			APIGroups: []string{"autoscaling.alibabacloud.com"},
			Resources: []string{"cronhorizontalpodautoscalers", "advancedhorizontalpodautoscalers"},
			Verbs:     []string{"get", "list", "create", "patch", "delete"},
		},
	}
}

func ownedACKOpsRole(role *rbacv1.ClusterRole) bool {
	return ownedGrantClusterRole(role, ackOpsRules())
}

func ownedGrantClusterRole(role *rbacv1.ClusterRole, rules []rbacv1.PolicyRule) bool {
	return len(role.Labels) == 1 && role.Labels[managedByLabel] == managedByValue &&
		role.AggregationRule == nil && reflect.DeepEqual(role.Rules, rules)
}

func ensureACKOpsRole(ctx context.Context, client kubernetes.Interface) error {
	roles := client.RbacV1().ClusterRoles()
	role, err := roles.Get(ctx, ackOpsRBACName, metav1.GetOptions{})
	if err == nil {
		if !ownedACKOpsRole(role) {
			return fmt.Errorf("clusterrole %s is not managed by radar-multicluster or has unexpected rules or labels; leaving it untouched", ackOpsRBACName)
		}
		return nil
	}
	if !apierrors.IsNotFound(err) {
		return fmt.Errorf("get clusterrole %s: %w", ackOpsRBACName, err)
	}
	if err := checkGrantRoleReferences(ctx, client, ackOpsRBACName); err != nil {
		return err
	}
	role, err = roles.Create(ctx, &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{
			Name:   ackOpsRBACName,
			Labels: map[string]string{managedByLabel: managedByValue},
		},
		Rules: ackOpsRules(),
	}, metav1.CreateOptions{})
	if err != nil {
		return fmt.Errorf("create clusterrole %s: %w", ackOpsRBACName, err)
	}
	if !ownedACKOpsRole(role) {
		return fmt.Errorf("created clusterrole %s has unexpected rules or labels", ackOpsRBACName)
	}
	return nil
}

// 新建角色前检查悬空引用，避免激活同名外部绑定或本轮尚未清理的旧授权。
func checkGrantRoleReferences(ctx context.Context, client kubernetes.Interface, name string) error {
	ref := rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: name}
	rbac := client.RbacV1()
	clusterBindings, err := rbac.ClusterRoleBindings().List(ctx, metav1.ListOptions{})
	if err != nil {
		return fmt.Errorf("check clusterrolebinding references to %s: %w", name, err)
	}
	for _, b := range clusterBindings.Items {
		if b.RoleRef == ref {
			return fmt.Errorf("clusterrolebinding %s already references missing clusterrole %s", b.Name, name)
		}
	}
	bindings, err := rbac.RoleBindings("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return fmt.Errorf("check rolebinding references to %s: %w", name, err)
	}
	for _, b := range bindings.Items {
		if b.RoleRef == ref {
			return fmt.Errorf("rolebinding %s/%s already references missing clusterrole %s", b.Namespace, b.Name, name)
		}
	}
	return nil
}

// mergeGrantSubjects unions two subject lists, de-duplicating by name and
// keeping the canonical name order. All grant subjects are User kind, so the
// name is the identity. Used to fold ops subjects refused by the PSA gate
// into the namespace's readonly binding.
func mergeGrantSubjects(a, b []rbacv1.Subject) []rbacv1.Subject {
	seen := map[string]bool{}
	out := make([]rbacv1.Subject, 0, len(a)+len(b))
	for _, s := range a {
		if !seen[s.Name] {
			seen[s.Name] = true
			out = append(out, s)
		}
	}
	for _, s := range b {
		if !seen[s.Name] {
			seen[s.Name] = true
			out = append(out, s)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// desiredGrantBindings groups effective grants into namespace → role →
// subjects. Ops users only join the ops binding: edit already carries every
// view read verb, so a second readonly binding would be redundant.
func desiredGrantBindings(grants []EffectiveGrant) map[string]map[string][]rbacv1.Subject {
	out := map[string]map[string][]rbacv1.Subject{}
	for _, g := range grants {
		byRole, ok := out[g.Namespace]
		if !ok {
			byRole = map[string][]rbacv1.Subject{}
			out[g.Namespace] = byRole
		}
		byRole[g.Role] = append(byRole[g.Role], rbacv1.Subject{
			Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: g.Username,
		})
	}
	for _, byRole := range out {
		for _, subjects := range byRole {
			sort.Slice(subjects, func(i, j int) bool { return subjects[i].Name < subjects[j].Name })
		}
	}
	return out
}

// ingressClassReaderSubjects 为当前集群已有命名空间授权的用户去重，不使用集群通用组。
func ingressClassReaderSubjects(grants []EffectiveGrant) []rbacv1.Subject {
	users := make(map[string]bool, len(grants))
	subjects := make([]rbacv1.Subject, 0, len(grants))
	for _, grant := range grants {
		if (grant.Role != roleReadonly && grant.Role != roleOps) || users[grant.Username] {
			continue
		}
		users[grant.Username] = true
		subjects = append(subjects, rbacv1.Subject{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: grant.Username})
	}
	sort.Slice(subjects, func(i, j int) bool { return subjects[i].Name < subjects[j].Name })
	return subjects
}

func ingressClassReaderRules() []rbacv1.PolicyRule {
	return []rbacv1.PolicyRule{{APIGroups: []string{"networking.k8s.io"}, Resources: []string{"ingressclasses"}, Verbs: []string{"list"}}}
}

func reconcileIngressClassReaders(ctx context.Context, client kubernetes.Interface, subjects []rbacv1.Subject) error {
	rbac := client.RbacV1()
	bindings := rbac.ClusterRoleBindings()
	ref := rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: ingressClassReader}
	binding, err := bindings.Get(ctx, ingressClassReader, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		binding = nil
	} else if err != nil {
		return fmt.Errorf("get clusterrolebinding %s: %w", ingressClassReader, err)
	} else if binding.Labels[managedByLabel] != managedByValue || binding.RoleRef != ref {
		if len(subjects) == 0 {
			return nil
		}
		return fmt.Errorf("clusterrolebinding %s is not managed by radar-multicluster; leaving it untouched", ingressClassReader)
	}
	removeBinding := func() error {
		if binding == nil {
			return nil
		}
		err := bindings.Delete(ctx, ingressClassReader, metav1.DeleteOptions{
			Preconditions: &metav1.Preconditions{UID: &binding.UID, ResourceVersion: &binding.ResourceVersion},
		})
		if err != nil && !apierrors.IsNotFound(err) {
			return fmt.Errorf("delete clusterrolebinding %s: %w", ingressClassReader, err)
		}
		binding = nil
		return nil
	}
	if len(subjects) == 0 {
		return removeBinding()
	}

	rules := ingressClassReaderRules()
	roles := rbac.ClusterRoles()
	role, err := roles.Get(ctx, ingressClassReader, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		// 重建角色前先移除悬空的自有绑定，避免旧主体的授权在重建时恢复。
		if err := removeBinding(); err != nil {
			return err
		}
		if err := checkGrantRoleReferences(ctx, client, ingressClassReader); err != nil {
			return err
		}
		role, err = roles.Create(ctx, &rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{Name: ingressClassReader, Labels: map[string]string{managedByLabel: managedByValue}},
			Rules:      rules,
		}, metav1.CreateOptions{})
	}
	if err != nil {
		return fmt.Errorf("ensure clusterrole %s: %w", ingressClassReader, err)
	}
	if !ownedGrantClusterRole(role, rules) {
		return errors.Join(fmt.Errorf("clusterrole %s is not managed by radar-multicluster or has unexpected rules or labels; leaving it untouched", ingressClassReader), removeBinding())
	}
	if binding != nil {
		if subjectsEqual(binding.Subjects, subjects) {
			return nil
		}
		updated := binding.DeepCopy()
		updated.Subjects = subjects
		if _, err := bindings.Update(ctx, updated, metav1.UpdateOptions{}); err != nil {
			return fmt.Errorf("update clusterrolebinding %s: %w", ingressClassReader, err)
		}
		return nil
	}
	if _, err := bindings.Create(ctx, &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: ingressClassReader, Labels: map[string]string{managedByLabel: managedByValue}},
		RoleRef:    ref,
		Subjects:   subjects,
	}, metav1.CreateOptions{}); err != nil {
		return fmt.Errorf("create clusterrolebinding %s: %w", ingressClassReader, err)
	}
	return nil
}

// errOpsPSAPending 仅表示门控正常拦截，保留后台复查，不作为故障记录。
var errOpsPSAPending = errors.New("ops grants pending PodSecurity enforcement")

// syncGrantBindings reconciles one cluster's RBAC against the effective
// grants in PG. Best-effort like the admin sync: a failure
// marks the cluster pending and the watch loop retries; the periodic
// reconcile converges regardless of restarts.
func (s *supervisor) syncGrantBindings(rec ClusterRecord) error {
	grants, err := s.repo.EffectiveGrants(rec.Name)
	if err != nil {
		return fmt.Errorf("effective grants: %w", err)
	}
	client, err := s.kubeClient(rec)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// 独立对账，避免命名空间 RoleBinding 查询失败阻挡集群级只读权限的撤销。
	readerErr := reconcileIngressClassReaders(ctx, client, ingressClassReaderSubjects(grants))
	// Existing owned bindings across every namespace, keyed ns/name.
	list, err := client.RbacV1().RoleBindings("").List(ctx, metav1.ListOptions{
		LabelSelector: managedByLabel + "=" + managedByValue,
	})
	if err != nil {
		return errors.Join(readerErr, fmt.Errorf("list rolebindings: %w", err))
	}
	existing := map[string]*rbacv1.RoleBinding{}
	for i := range list.Items {
		b := &list.Items[i]
		if b.Name != readonlyBindingName && b.Name != opsBindingName && b.Name != ackOpsRBACName {
			continue // some other tooling sharing our label — not ours to touch
		}
		if !ownedGrantBinding(b) {
			log.Printf("[multicluster] cluster %s: rolebinding %s/%s is not managed by radar-multicluster; leaving it untouched", rec.Name, b.Namespace, b.Name)
			continue
		}
		existing[b.Namespace+"/"+b.Name] = b
	}

	desired := desiredGrantBindings(grants)
	var firstErr error
	var psaPending bool
	fail := func(err error) {
		log.Printf("[multicluster] grant RBAC sync for %s: %v (will retry)", rec.Name, err)
		if firstErr == nil {
			firstErr = err
		}
	}
	seen := map[string]bool{}
	ensured := map[string]bool{}
	ackSubjects := map[string][]rbacv1.Subject{}
	for ns, byRole := range desired {
		// Ops first: when the PSA gate refuses a namespace, the refused
		// subjects fold into the readonly binding processed right after, so
		// an ops upgrade never silently reduces a user's reach to nothing.
		// A cluster opted out of the gate (OpsPSAExempt) skips the check
		// entirely and ops lands in any namespace.
		for _, role := range []string{roleOps, roleReadonly} {
			subjects := byRole[role]
			if len(subjects) == 0 {
				continue
			}
			name := grantBindingName(role)
			key := ns + "/" + name
			seen[key] = true
			allowACKOps := role == roleOps
			if role == roleOps && !rec.OpsPSAExempt {
				if existing[key] == nil && !ensured[ns] {
					if _, err := s.ensureNamespace(rec, ns); err != nil {
						fail(fmt.Errorf("ensure namespace %s: %w", ns, err))
						continue
					}
					ensured[ns] = true
				}
				namespace, err := client.CoreV1().Namespaces().Get(ctx, ns, metav1.GetOptions{})
				if err != nil || (namespace.Labels[psaEnforceLabel] != psaBaseline && namespace.Labels[psaEnforceLabel] != "restricted") {
					// 存量 edit 可以按原策略保留，但不因此获得新增 ACK 权限。
					allowACKOps = false
					if err != nil {
						fail(fmt.Errorf("read namespace %s PodSecurity enforcement: %w", ns, err))
					} else {
						psaPending = true
					}
					allowed := map[string]bool{}
					if b := existing[key]; b != nil {
						for _, subject := range b.Subjects {
							if subject.Kind == rbacv1.UserKind && subject.APIGroup == rbacv1.GroupName {
								allowed[subject.Name] = true
							}
						}
					}
					kept := make([]rbacv1.Subject, 0, len(subjects))
					dropped := make([]rbacv1.Subject, 0, len(subjects))
					for _, subject := range subjects {
						if allowed[subject.Name] {
							kept = append(kept, subject)
						} else {
							dropped = append(dropped, subject)
						}
					}
					// Refused ops subjects keep read access via the readonly
					// (view) binding instead of losing the namespace entirely.
					if len(dropped) > 0 {
						byRole[roleReadonly] = mergeGrantSubjects(byRole[roleReadonly], dropped)
					}
					subjects = kept
					if len(subjects) == 0 {
						delete(seen, key)
						continue
					}
				}
			}
			// Namespace existence is part of the desired state: a grant may
			// arrive (API/CLI/SSO) before anyone created the namespace, and a
			// binding cannot land in a missing one. Only on the create path —
			// a converged sync stays read-only.
			if existing[key] == nil && !ensured[ns] {
				if _, err := s.ensureNamespace(rec, ns); err != nil {
					fail(fmt.Errorf("ensure namespace %s: %w", ns, err))
					continue
				}
				ensured[ns] = true
			}
			if err := reconcileGrantBinding(ctx, client, ns, name, grantRoleRef(role), subjects, existing[key]); err != nil {
				fail(err)
				continue
			}
			if allowACKOps {
				ackSubjects[ns] = subjects
			}
		}
	}
	if len(ackSubjects) > 0 {
		if err := ensureACKOpsRole(ctx, client); err != nil {
			fail(err)
		} else {
			for ns, subjects := range ackSubjects {
				key := ns + "/" + ackOpsRBACName
				if err := reconcileGrantBinding(ctx, client, ns, ackOpsRBACName, ackOpsRBACName, subjects, existing[key]); err != nil {
					fail(err)
					continue
				}
				seen[key] = true
			}
		}
	}
	// Owned bindings no longer desired (grant revoked, namespace dropped).
	for key, b := range existing {
		if seen[key] {
			continue
		}
		if err := deleteGrantBinding(ctx, client, b); err != nil && !apierrors.IsNotFound(err) {
			fail(fmt.Errorf("delete %s: %w", key, err))
		}
	}
	if err := errors.Join(firstErr, readerErr); err != nil {
		return err
	}
	if psaPending {
		return errOpsPSAPending
	}
	return nil
}

func reconcileGrantBinding(ctx context.Context, client kubernetes.Interface, ns, name, roleRef string, subjects []rbacv1.Subject, existing *rbacv1.RoleBinding) error {
	bindings := client.RbacV1().RoleBindings(ns)
	if existing != nil {
		if subjectsEqual(existing.Subjects, subjects) {
			return nil
		}
		updated := existing.DeepCopy()
		updated.Subjects = subjects
		if _, err := bindings.Update(ctx, updated, metav1.UpdateOptions{}); err != nil {
			return fmt.Errorf("update %s/%s: %w", ns, name, err)
		}
		return nil
	}
	_, err := bindings.Create(ctx, &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name:   name,
			Labels: map[string]string{managedByLabel: managedByValue},
		},
		RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: roleRef},
		Subjects: subjects,
	}, metav1.CreateOptions{})
	if apierrors.IsAlreadyExists(err) {
		return fmt.Errorf("rolebinding %s/%s already exists but is not in the managed set; leaving it untouched", ns, name)
	}
	if err != nil {
		return fmt.Errorf("create %s/%s: %w", ns, name, err)
	}
	return nil
}

func deleteGrantBinding(ctx context.Context, client kubernetes.Interface, binding *rbacv1.RoleBinding) error {
	return client.RbacV1().RoleBindings(binding.Namespace).Delete(ctx, binding.Name, metav1.DeleteOptions{
		Preconditions: &metav1.Preconditions{UID: &binding.UID, ResourceVersion: &binding.ResourceVersion},
	})
}

// ensureNamespace returns the named namespace, creating it when missing.
// Used by the create-project "auto-link same-name namespace" option (the
// created flag lets the API report what happened) and by the binding sync,
// which treats namespace existence as part of the desired grant state.
func (s *supervisor) ensureNamespace(rec ClusterRecord, name string) (created bool, err error) {
	client, err := s.kubeClient(rec)
	if err != nil {
		return false, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_, err = client.CoreV1().Namespaces().Get(ctx, name, metav1.GetOptions{})
	if err == nil {
		return false, nil
	}
	if !apierrors.IsNotFound(err) {
		return false, err
	}
	if _, err := client.CoreV1().Namespaces().Create(ctx, protectedNamespace(name), metav1.CreateOptions{}); err != nil {
		if apierrors.IsAlreadyExists(err) {
			return false, nil // lost a create race — the namespace is there
		}
		return false, err
	}
	return true, nil
}

func protectedNamespace(name string) *corev1.Namespace {
	return &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{
		Name:   name,
		Labels: map[string]string{managedByLabel: managedByValue, psaEnforceLabel: psaBaseline},
	}}
}

// annotateGatedOps 只标记确实受 PSA 门控阻挡的新增运维授权；现有运维绑定中的成员不受影响。
// 集群读失败时不猜测状态，这个标记只用于展示，不参与权限判定。
func (s *supervisor) annotateGatedOps(ctx context.Context, rec ClusterRecord, grants []EffectiveGrant) {
	if rec.OpsPSAExempt || rec.Removing {
		return
	}
	candidates := map[string][]int{}
	for i, grant := range grants {
		if grant.Role == roleOps {
			candidates[grant.Namespace] = append(candidates[grant.Namespace], i)
		}
	}
	if len(candidates) == 0 {
		return
	}
	client, err := s.kubeClient(rec)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	namespaces, err := client.CoreV1().Namespaces().List(ctx, metav1.ListOptions{})
	if err != nil {
		return
	}
	gated := map[string][]int{}
	for _, ns := range namespaces.Items {
		level := ns.Labels[psaEnforceLabel]
		if indexes := candidates[ns.Name]; len(indexes) > 0 && level != psaBaseline && level != "restricted" {
			gated[ns.Name] = indexes
		}
	}
	if len(gated) == 0 {
		return
	}
	bindings, err := client.RbacV1().RoleBindings("").List(ctx, metav1.ListOptions{
		LabelSelector: managedByLabel + "=" + managedByValue,
		FieldSelector: fields.OneTermEqualSelector("metadata.name", opsBindingName).String(),
	})
	if err != nil {
		return
	}
	active := map[string]map[string]bool{}
	for i := range bindings.Items {
		binding := &bindings.Items[i]
		if len(gated[binding.Namespace]) == 0 || binding.Name != opsBindingName || !ownedGrantBinding(binding) {
			continue
		}
		users := map[string]bool{}
		for _, subject := range binding.Subjects {
			if subject.Kind == rbacv1.UserKind && subject.APIGroup == rbacv1.GroupName {
				users[subject.Name] = true
			}
		}
		active[binding.Namespace] = users
	}
	for namespace, indexes := range gated {
		for _, i := range indexes {
			grants[i].Gated = !active[namespace][grants[i].Username]
		}
	}
}

// cleanupGrantBindings 清理 Radar 自有的命名空间授权和 ACK 扩展角色。
func cleanupGrantBindings(ctx context.Context, client kubernetes.Interface, name string) (result error) {
	defer func() {
		if ctx.Err() == nil {
			result = errors.Join(result, cleanupACKOpsRole(ctx, name, client))
		} else {
			result = errors.Join(result, ctx.Err())
		}
	}()
	list, err := client.RbacV1().RoleBindings("").List(ctx, metav1.ListOptions{
		LabelSelector: managedByLabel + "=" + managedByValue,
	})
	if err != nil {
		return errors.Join(result, fmt.Errorf("list grant bindings: %w", err))
	}
	for i := range list.Items {
		if ctx.Err() != nil {
			break
		}
		b := &list.Items[i]
		if !ownedGrantBinding(b) {
			continue
		}
		if err := deleteGrantBinding(ctx, client, b); err != nil && !apierrors.IsNotFound(err) {
			result = errors.Join(result, fmt.Errorf("delete grant binding %s/%s: %w", b.Namespace, b.Name, err))
		}
	}
	return result
}

func cleanupIngressClassReaderRBAC(ctx context.Context, client kubernetes.Interface, cluster string) error {
	if err := reconcileIngressClassReaders(ctx, client, nil); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return cleanupGrantClusterRole(ctx, cluster, client, ingressClassReader, ingressClassReaderRules())
}

func cleanupACKOpsRole(ctx context.Context, cluster string, client kubernetes.Interface) error {
	return cleanupGrantClusterRole(ctx, cluster, client, ackOpsRBACName, ackOpsRules())
}

func cleanupGrantClusterRole(ctx context.Context, cluster string, client kubernetes.Interface, name string, rules []rbacv1.PolicyRule) error {
	roles := client.RbacV1().ClusterRoles()
	role, err := roles.Get(ctx, name, metav1.GetOptions{})
	if err == nil {
		if !ownedGrantClusterRole(role, rules) {
			log.Printf("[multicluster] grant RBAC cleanup for %s: leaving foreign or changed clusterrole %s untouched", cluster, name)
			return nil
		}
		err = roles.Delete(ctx, role.Name, metav1.DeleteOptions{
			Preconditions: &metav1.Preconditions{UID: &role.UID, ResourceVersion: &role.ResourceVersion},
		})
	}
	if err != nil && !apierrors.IsNotFound(err) {
		return fmt.Errorf("cleanup clusterrole %s: %w", name, err)
	}
	return nil
}
