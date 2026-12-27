package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"reflect"

	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// 旧节点读权限对象仅保留卸载清理逻辑，不再创建或更新。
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

// cleanupNodeReaderRBAC 移除 Radar 自有的旧节点读取权限。
func cleanupNodeReaderRBAC(ctx context.Context, client kubernetes.Interface, name string) error {
	var result error
	bindings := client.RbacV1().ClusterRoleBindings()
	if b, err := bindings.Get(ctx, nodeReaderBindingName, metav1.GetOptions{}); err == nil {
		if ownedNodeReaderBinding(b) {
			if err := bindings.Delete(ctx, nodeReaderBindingName, metav1.DeleteOptions{
				Preconditions: &metav1.Preconditions{UID: &b.UID, ResourceVersion: &b.ResourceVersion},
			}); err != nil && !apierrors.IsNotFound(err) {
				result = errors.Join(result, fmt.Errorf("delete node-reader RBAC: %w", err))
			}
		} else {
			log.Printf("[multicluster] cluster %s: clusterrolebinding %s is not managed by radar-multicluster; leaving it untouched", name, nodeReaderBindingName)
		}
	} else if !apierrors.IsNotFound(err) {
		result = errors.Join(result, fmt.Errorf("read node-reader RBAC: %w", err))
	}
	if ctx.Err() != nil {
		return errors.Join(result, ctx.Err())
	}
	roles := client.RbacV1().ClusterRoles()
	if cr, err := roles.Get(ctx, nodeReaderRoleName, metav1.GetOptions{}); err == nil {
		if ownedNodeReaderRole(cr) {
			if err := roles.Delete(ctx, nodeReaderRoleName, metav1.DeleteOptions{
				Preconditions: &metav1.Preconditions{UID: &cr.UID, ResourceVersion: &cr.ResourceVersion},
			}); err != nil && !apierrors.IsNotFound(err) {
				result = errors.Join(result, fmt.Errorf("delete node-reader RBAC: %w", err))
			}
		} else {
			log.Printf("[multicluster] cluster %s: clusterrole %s is not managed by radar-multicluster; leaving it untouched", name, nodeReaderRoleName)
		}
	} else if !apierrors.IsNotFound(err) {
		result = errors.Join(result, fmt.Errorf("read node-reader RBAC: %w", err))
	}
	return result
}
