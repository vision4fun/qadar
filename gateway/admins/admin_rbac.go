package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"time"

	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// Super admins get their reach from the target cluster's own RBAC: one
// fixed-name ClusterRoleBinding per adopted cluster binds every registered
// admin (as a plain User subject) to cluster-admin. Children keep running
// impersonation unchanged — the SAR checks simply pass for admins, so they
// see every namespace and can act on cluster-scoped resources, while audit
// logs still attribute every call to the real user. Revoking an admin (or
// removing the cluster) deletes the grant immediately.
const adminBindingName = "radar-multicluster-admins"

// ownedAdminBinding reports whether b is the binding this gateway manages.
// Both the managed-by label and the exact cluster-admin roleRef must match:
// a same-name binding created by anyone else (or tampered with) is never
// modified or deleted — hijacking an existing grant would be destructive.
func ownedAdminBinding(b *rbacv1.ClusterRoleBinding) bool {
	return b.Labels["app.kubernetes.io/managed-by"] == "radar-multicluster" &&
		b.RoleRef.APIGroup == rbacv1.GroupName && b.RoleRef.Kind == "ClusterRole" && b.RoleRef.Name == "cluster-admin"
}

// kubeClientFor builds a clientset from the persisted record, honoring the
// same context override spawn uses for the pinned kubeconfig.
func kubeClientFor(rec ClusterRecord) (kubernetes.Interface, error) {
	restCfg, err := restConfigFor(rec)
	if err != nil {
		return nil, err
	}
	return kubernetes.NewForConfig(restCfg)
}

// syncClusterRBAC reconciles one cluster's gateway-managed RBAC: the super
// admin ClusterRoleBinding and the per-namespace grant RoleBindings.
// Any part failing marks the cluster pending for the watch
// loop's fast retry; the periodic reconcile converges regardless of process
// restarts.
func (s *supervisor) syncClusterRBAC(rec ClusterRecord) {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if rec.Removing {
		return
	}
	// The caller's snapshot may predate a removal or credential replacement.
	recs, err := s.repo.ListClusters()
	if err != nil {
		s.setAdminSyncPending(rec.Name, true)
		return
	}
	for _, current := range recs {
		if current.Name == rec.Name && current.TimelineID == rec.TimelineID {
			s.syncClusterRBACLocked(current)
			return
		}
	}
}

func (s *supervisor) syncClusterRBACLocked(rec ClusterRecord) {
	if rec.Removing {
		return
	}
	adminErr := s.syncAdminBinding(rec)
	grantErr := s.syncGrantBindings(rec)
	if adminErr != nil {
		log.Printf("[multicluster] admin RBAC sync for %s: %v (will retry)", rec.Name, adminErr)
	}
	if grantErr != nil && grantErr != errOpsPSAPending {
		log.Printf("[multicluster] grant RBAC sync for %s: %v (will retry)", rec.Name, grantErr)
	}
	s.setAdminSyncPending(rec.Name, adminErr != nil || grantErr != nil)
}

// syncAdminBinding reconciles the admin binding against the registered
// admins. Best-effort by design: adoption must not fail because a cluster
// is briefly unreachable. An empty roster has no admins to grant.
func (s *supervisor) syncAdminBinding(rec ClusterRecord) error {
	admins, err := s.repo.ListAdmins()
	if err != nil {
		return fmt.Errorf("list admins: %w", err)
	}
	if len(admins) == 0 {
		return nil
	}
	return s.applyAdminBinding(rec, admins)
}

// syncAllClusterRBAC reconciles every adopted cluster — used at boot,
// whenever the admin roster or any grant changes, and on the periodic
// reconcile tick.
func (s *supervisor) syncAllClusterRBAC() {
	recs, err := s.repo.ListClusters()
	if err != nil {
		log.Printf("[multicluster] list clusters for RBAC sync: %v", err)
		return
	}
	for _, rec := range recs {
		s.syncClusterRBAC(rec)
	}
}

const removalRBACTimeout = 5 * time.Second

// cleanupClusterRBAC 仅清理 Radar 自有对象，所有远端操作共用一个超时预算。
func (s *supervisor) cleanupClusterRBAC(ctx context.Context, rec ClusterRecord) error {
	client, err := s.kubeClient(rec)
	if err != nil {
		return err
	}
	var result error
	for _, cleanup := range []func(context.Context, kubernetes.Interface, string) error{
		cleanupAdminBinding, cleanupGrantBindings, cleanupNodeReaderRBAC, cleanupIngressClassReaderRBAC,
	} {
		if err := ctx.Err(); err != nil {
			return errors.Join(result, err)
		}
		result = errors.Join(result, cleanup(ctx, client, rec.Name))
	}
	return result
}

func cleanupAdminBinding(ctx context.Context, client kubernetes.Interface, name string) error {
	bindings := client.RbacV1().ClusterRoleBindings()
	existing, err := bindings.Get(ctx, adminBindingName, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read admin binding: %w", err)
	}
	if !ownedAdminBinding(existing) {
		log.Printf("[multicluster] cluster %s: clusterrolebinding %s is not managed by radar-multicluster; leaving it untouched", name, adminBindingName)
		return nil
	}
	err = bindings.Delete(ctx, adminBindingName, metav1.DeleteOptions{
		Preconditions: &metav1.Preconditions{UID: &existing.UID, ResourceVersion: &existing.ResourceVersion},
	})
	if err != nil && !apierrors.IsNotFound(err) {
		return fmt.Errorf("delete admin binding: %w", err)
	}
	return nil
}

// applyAdminBinding creates or updates the fixed-name binding so its subjects
// are exactly the current admin roster. A pre-existing same-name binding
// that this gateway does not own is a hard conflict: it is left untouched
// and surfaced in the log (admins get no grant on that cluster until the
// conflict is resolved; the next boot reconciles again).
func (s *supervisor) applyAdminBinding(rec ClusterRecord, admins []string) error {
	client, err := s.kubeClient(rec)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	subjects := make([]rbacv1.Subject, 0, len(admins))
	for _, name := range admins {
		subjects = append(subjects, rbacv1.Subject{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: name})
	}
	bindings := client.RbacV1().ClusterRoleBindings()
	existing, err := bindings.Get(ctx, adminBindingName, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		_, err = bindings.Create(ctx, &rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:   adminBindingName,
				Labels: map[string]string{"app.kubernetes.io/managed-by": "radar-multicluster"},
			},
			RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "cluster-admin"},
			Subjects: subjects,
		}, metav1.CreateOptions{})
		if apierrors.IsAlreadyExists(err) {
			// Lost a create race to a foreign binding — never overwrite it.
			return fmt.Errorf("clusterrolebinding %s was created concurrently by someone else; leaving it untouched", adminBindingName)
		}
		return err
	}
	if err != nil {
		return err
	}
	if !ownedAdminBinding(existing) {
		return fmt.Errorf("clusterrolebinding %s already exists and is not managed by radar-multicluster; leaving it untouched (rename or remove it to enable admin RBAC)", adminBindingName)
	}
	if subjectsEqual(existing.Subjects, subjects) {
		return nil // already converged; keep periodic reconciles read-only
	}
	existing.Subjects = subjects
	_, err = bindings.Update(ctx, existing, metav1.UpdateOptions{})
	return err
}

// subjectsEqual reports whether two subject lists carry the same principals
// (order-insensitive), so an unchanged roster never triggers a write.
func subjectsEqual(a, b []rbacv1.Subject) bool {
	if len(a) != len(b) {
		return false
	}
	key := func(s rbacv1.Subject) string { return s.Kind + "\x00" + s.APIGroup + "\x00" + s.Name }
	seen := make(map[string]int, len(a))
	for _, s := range a {
		seen[key(s)]++
	}
	for _, s := range b {
		k := key(s)
		if seen[k] == 0 {
			return false
		}
		seen[k]--
	}
	return true
}
