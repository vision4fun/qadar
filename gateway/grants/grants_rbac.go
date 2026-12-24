package main

import (
	"context"
	"fmt"
	"log"
	"sort"
	"time"

	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// Namespace-level grants land as two fixed-name RoleBindings per namespace,
// referencing the built-in ClusterRoles: readonly → view (no Secret reads),
// ops → edit (read-write incl. Secrets, no RBAC/quota changes). Children keep
// their unchanged SAR/impersonation model — DiscoverNamespaces only surfaces
// namespaces where a binding grants list, and writes pass or fail on the
// user's own impersonated identity. Super admins stay on cluster-admin and
// are excluded from these bindings.
const (
	readonlyBindingName = "radar-multicluster-readonly"
	opsBindingName      = "radar-multicluster-ops"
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
	default:
		return false
	}
	return b.RoleRef.APIGroup == rbacv1.GroupName && b.RoleRef.Kind == "ClusterRole" && b.RoleRef.Name == wantRole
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

// syncGrantBindings reconciles one cluster's namespace RoleBindings against
// the effective grants in PG. Best-effort like the admin sync: a failure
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

	// Existing owned bindings across every namespace, keyed ns/name.
	list, err := client.RbacV1().RoleBindings("").List(ctx, metav1.ListOptions{
		LabelSelector: managedByLabel + "=" + managedByValue,
	})
	if err != nil {
		return fmt.Errorf("list rolebindings: %w", err)
	}
	existing := map[string]*rbacv1.RoleBinding{}
	for i := range list.Items {
		b := &list.Items[i]
		if b.Name != readonlyBindingName && b.Name != opsBindingName {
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
	fail := func(err error) {
		log.Printf("[multicluster] grant RBAC sync for %s: %v (will retry)", rec.Name, err)
		if firstErr == nil {
			firstErr = err
		}
	}
	seen := map[string]bool{}
	ensured := map[string]bool{}
	for ns, byRole := range desired {
		for _, role := range []string{roleReadonly, roleOps} {
			subjects := byRole[role]
			if len(subjects) == 0 {
				continue
			}
			name := grantBindingName(role)
			key := ns + "/" + name
			seen[key] = true
			if b, ok := existing[key]; ok {
				if subjectsEqual(b.Subjects, subjects) {
					continue // converged; keep reconciles read-only
				}
				b.Subjects = subjects
				if _, err := client.RbacV1().RoleBindings(ns).Update(ctx, b, metav1.UpdateOptions{}); err != nil {
					fail(fmt.Errorf("update %s: %w", key, err))
				}
				continue
			}
			// Namespace existence is part of the desired state: a grant may
			// arrive (API/CLI/SSO) before anyone created the namespace, and a
			// binding cannot land in a missing one. Only on the create path —
			// a converged sync stays read-only.
			if !ensured[ns] {
				if _, err := s.ensureNamespace(rec, ns); err != nil {
					fail(fmt.Errorf("ensure namespace %s: %w", ns, err))
					continue
				}
				ensured[ns] = true
			}
			_, err := client.RbacV1().RoleBindings(ns).Create(ctx, &rbacv1.RoleBinding{
				ObjectMeta: metav1.ObjectMeta{
					Name:   name,
					Labels: map[string]string{managedByLabel: managedByValue},
				},
				RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: grantRoleRef(role)},
				Subjects: subjects,
			}, metav1.CreateOptions{})
			if apierrors.IsAlreadyExists(err) {
				// Lost a create race to a foreign binding — never overwrite it.
				fail(fmt.Errorf("rolebinding %s was created concurrently by someone else; leaving it untouched", key))
				continue
			}
			if err != nil {
				fail(fmt.Errorf("create %s: %w", key, err))
			}
		}
	}
	// Owned bindings no longer desired (grant revoked, namespace dropped).
	for key, b := range existing {
		if seen[key] {
			continue
		}
		if err := client.RbacV1().RoleBindings(b.Namespace).Delete(ctx, b.Name, metav1.DeleteOptions{}); err != nil && !apierrors.IsNotFound(err) {
			fail(fmt.Errorf("delete %s: %w", key, err))
		}
	}
	return firstErr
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
	if _, err := client.CoreV1().Namespaces().Create(ctx, &corev1.Namespace{
		ObjectMeta: metav1.ObjectMeta{Name: name},
	}, metav1.CreateOptions{}); err != nil {
		if apierrors.IsAlreadyExists(err) {
			return false, nil // lost a create race — the namespace is there
		}
		return false, err
	}
	return true, nil
}

// cleanupGrantBindings removes every owned namespace binding from a cluster
// being unmanaged. Best-effort: an unreachable cluster must not block
// removal; the bindings only ever grant access through this gateway's
// children, which are gone once the cluster is removed.
func (s *supervisor) cleanupGrantBindings(rec ClusterRecord) {
	client, err := s.kubeClient(rec)
	if err != nil {
		log.Printf("[multicluster] grant RBAC cleanup for %s: %v", rec.Name, err)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	list, err := client.RbacV1().RoleBindings("").List(ctx, metav1.ListOptions{
		LabelSelector: managedByLabel + "=" + managedByValue,
	})
	if err != nil {
		log.Printf("[multicluster] grant RBAC cleanup for %s: %v", rec.Name, err)
		return
	}
	for i := range list.Items {
		b := &list.Items[i]
		if !ownedGrantBinding(b) {
			continue
		}
		if err := client.RbacV1().RoleBindings(b.Namespace).Delete(ctx, b.Name, metav1.DeleteOptions{}); err != nil && !apierrors.IsNotFound(err) {
			log.Printf("[multicluster] grant RBAC cleanup for %s: %v", rec.Name, err)
		}
	}
}
