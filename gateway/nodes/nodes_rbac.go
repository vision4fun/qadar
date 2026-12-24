package main

import (
	"context"
	"fmt"
	"log"
	"reflect"
	"sort"
	"time"

	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// Node visibility is label-gated at the proxy (node_visibility.go), but the
// child's SAR checks must pass first: namespace grants only bind view/edit,
// which carry no cluster-scoped node read. Every non-admin user holding any
// grant on a cluster therefore also joins one fixed-name ClusterRoleBinding
// to a read-only nodes ClusterRole; the gateway then filters every node read
// surface down to the nodes labeled with a namespace the user can reach.
// Super admins stay on cluster-admin and are excluded (EffectiveGrants
// already drops them).
const (
	nodeReaderRoleName    = "radar-multicluster-node-reader"
	nodeReaderBindingName = "radar-multicluster-node-readers"
)

// nodeReaderRules is the exact rule set the owned ClusterRole must carry:
// read-only core nodes plus the metrics.k8s.io samples the node metrics
// endpoints read. No write verb ever lands here — tenant node writes stay
// denied by the child's own impersonated SAR.
func nodeReaderRules() []rbacv1.PolicyRule {
	return []rbacv1.PolicyRule{
		{
			APIGroups: []string{""},
			Resources: []string{"nodes"},
			Verbs:     []string{"get", "list", "watch"},
		},
		{
			APIGroups: []string{"metrics.k8s.io"},
			Resources: []string{"nodes"},
			Verbs:     []string{"get", "list"},
		},
	}
}

// ownedNodeReaderRole reports whether cr is the ClusterRole this gateway
// manages: the managed-by label AND the exact rule set must match. A
// same-name role created by anyone else (or tampered with) is never modified
// or deleted — same ownership rule as the admin binding.
func ownedNodeReaderRole(cr *rbacv1.ClusterRole) bool {
	return cr.Labels[managedByLabel] == managedByValue && reflect.DeepEqual(cr.Rules, nodeReaderRules())
}

// ownedNodeReaderBinding reports whether b is the binding this gateway
// manages: managed-by label plus the exact node-reader roleRef.
func ownedNodeReaderBinding(b *rbacv1.ClusterRoleBinding) bool {
	return b.Labels[managedByLabel] == managedByValue &&
		b.RoleRef.APIGroup == rbacv1.GroupName && b.RoleRef.Kind == "ClusterRole" && b.RoleRef.Name == nodeReaderRoleName
}

// nodeReaderSubjects derives the binding's desired subjects from the
// effective grants: every distinct non-admin user with any grant on the
// cluster, sorted. Users whose namespaces label no node simply see an empty
// node list — the proxy filter, not the binding, decides reach.
func nodeReaderSubjects(grants []EffectiveGrant) []rbacv1.Subject {
	seen := map[string]bool{}
	var names []string
	for _, g := range grants {
		if !seen[g.Username] {
			seen[g.Username] = true
			names = append(names, g.Username)
		}
	}
	sort.Strings(names)
	subjects := make([]rbacv1.Subject, 0, len(names))
	for _, name := range names {
		subjects = append(subjects, rbacv1.Subject{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: name})
	}
	return subjects
}

// syncNodeReaderBinding reconciles the nodes-read ClusterRole and its
// binding against the effective grants. Best-effort like the admin/grant
// syncs: a failure marks the cluster pending and the watch loop retries;
// the periodic reconcile converges regardless of restarts.
func (s *supervisor) syncNodeReaderBinding(rec ClusterRecord) error {
	grants, err := s.repo.EffectiveGrants(rec.Name)
	if err != nil {
		return fmt.Errorf("effective grants: %w", err)
	}
	subjects := nodeReaderSubjects(grants)
	client, err := s.kubeClient(rec)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// The ClusterRole is desired whenever anyone holds a grant; with no
	// grantees the binding goes and the role may stay (it grants nothing
	// without a binding) — cluster removal deletes both.
	if len(subjects) > 0 {
		roles := client.RbacV1().ClusterRoles()
		existing, err := roles.Get(ctx, nodeReaderRoleName, metav1.GetOptions{})
		if apierrors.IsNotFound(err) {
			_, err = roles.Create(ctx, &rbacv1.ClusterRole{
				ObjectMeta: metav1.ObjectMeta{
					Name:   nodeReaderRoleName,
					Labels: map[string]string{managedByLabel: managedByValue},
				},
				Rules: nodeReaderRules(),
			}, metav1.CreateOptions{})
			if apierrors.IsAlreadyExists(err) {
				return fmt.Errorf("clusterrole %s was created concurrently by someone else; leaving it untouched", nodeReaderRoleName)
			}
			if err != nil {
				return fmt.Errorf("create clusterrole %s: %w", nodeReaderRoleName, err)
			}
		} else if err != nil {
			return err
		} else if !ownedNodeReaderRole(existing) {
			return fmt.Errorf("clusterrole %s already exists and is not managed by radar-multicluster; leaving it untouched (rename or remove it to enable node visibility)", nodeReaderRoleName)
		}
	}

	bindings := client.RbacV1().ClusterRoleBindings()
	existing, err := bindings.Get(ctx, nodeReaderBindingName, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		if len(subjects) == 0 {
			return nil
		}
		_, err = bindings.Create(ctx, &rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:   nodeReaderBindingName,
				Labels: map[string]string{managedByLabel: managedByValue},
			},
			RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: nodeReaderRoleName},
			Subjects: subjects,
		}, metav1.CreateOptions{})
		if apierrors.IsAlreadyExists(err) {
			return fmt.Errorf("clusterrolebinding %s was created concurrently by someone else; leaving it untouched", nodeReaderBindingName)
		}
		return err
	}
	if err != nil {
		return err
	}
	if !ownedNodeReaderBinding(existing) {
		return fmt.Errorf("clusterrolebinding %s already exists and is not managed by radar-multicluster; leaving it untouched", nodeReaderBindingName)
	}
	if len(subjects) == 0 {
		if err := bindings.Delete(ctx, nodeReaderBindingName, metav1.DeleteOptions{}); err != nil && !apierrors.IsNotFound(err) {
			return fmt.Errorf("delete %s: %w", nodeReaderBindingName, err)
		}
		return nil
	}
	if subjectsEqual(existing.Subjects, subjects) {
		return nil // already converged; keep periodic reconciles read-only
	}
	existing.Subjects = subjects
	_, err = bindings.Update(ctx, existing, metav1.UpdateOptions{})
	return err
}

// cleanupNodeReaderRBAC removes the owned nodes-read binding and role from a
// cluster being unmanaged. Best-effort: an unreachable cluster must not block
// removal; the grant only ever mattered through this gateway's children.
func (s *supervisor) cleanupNodeReaderRBAC(rec ClusterRecord) {
	client, err := s.kubeClient(rec)
	if err != nil {
		log.Printf("[multicluster] node-reader RBAC cleanup for %s: %v", rec.Name, err)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	bindings := client.RbacV1().ClusterRoleBindings()
	if b, err := bindings.Get(ctx, nodeReaderBindingName, metav1.GetOptions{}); err == nil {
		if ownedNodeReaderBinding(b) {
			if err := bindings.Delete(ctx, nodeReaderBindingName, metav1.DeleteOptions{}); err != nil && !apierrors.IsNotFound(err) {
				log.Printf("[multicluster] node-reader RBAC cleanup for %s: %v", rec.Name, err)
			}
		} else {
			log.Printf("[multicluster] cluster %s: clusterrolebinding %s is not managed by radar-multicluster; leaving it untouched", rec.Name, nodeReaderBindingName)
		}
	} else if !apierrors.IsNotFound(err) {
		log.Printf("[multicluster] node-reader RBAC cleanup for %s: %v", rec.Name, err)
	}
	roles := client.RbacV1().ClusterRoles()
	if cr, err := roles.Get(ctx, nodeReaderRoleName, metav1.GetOptions{}); err == nil {
		if ownedNodeReaderRole(cr) {
			if err := roles.Delete(ctx, nodeReaderRoleName, metav1.DeleteOptions{}); err != nil && !apierrors.IsNotFound(err) {
				log.Printf("[multicluster] node-reader RBAC cleanup for %s: %v", rec.Name, err)
			}
		} else {
			log.Printf("[multicluster] cluster %s: clusterrole %s is not managed by radar-multicluster; leaving it untouched", rec.Name, nodeReaderRoleName)
		}
	} else if !apierrors.IsNotFound(err) {
		log.Printf("[multicluster] node-reader RBAC cleanup for %s: %v", rec.Name, err)
	}
}
