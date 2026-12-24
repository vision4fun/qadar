package main

import (
	"context"
	"reflect"
	"testing"

	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestNodeReaderRBACSync(t *testing.T) {
	sup, repo, cs := grantTestSetup(t)
	rec, _ := repo.ListClusters()
	ctx := context.Background()

	// No grantees: neither object is created.
	if err := sup.syncNodeReaderBinding(rec[0]); err != nil {
		t.Fatalf("empty sync: %v", err)
	}
	if _, err := cs.RbacV1().ClusterRoles().Get(ctx, nodeReaderRoleName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("role created without grantees: %v", err)
	}
	if _, err := cs.RbacV1().ClusterRoleBindings().Get(ctx, nodeReaderBindingName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("binding created without grantees: %v", err)
	}

	// bob holds two namespaces (one subject), carol one; root is a super
	// admin and must never join the binding.
	_ = repo.AddAdmin("root@example.com")
	_ = repo.SetUserNamespace("root@example.com", "alpha", "shop", roleOps)
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleReadonly)
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "logs", roleReadonly)
	_ = repo.SetUserNamespace("carol@example.com", "alpha", "shop", roleOps)
	if err := sup.syncNodeReaderBinding(rec[0]); err != nil {
		t.Fatalf("sync: %v", err)
	}
	cr, err := cs.RbacV1().ClusterRoles().Get(ctx, nodeReaderRoleName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("role missing: %v", err)
	}
	if cr.Labels[managedByLabel] != managedByValue || !reflect.DeepEqual(cr.Rules, nodeReaderRules()) {
		t.Fatalf("role = %+v", cr)
	}
	b, err := cs.RbacV1().ClusterRoleBindings().Get(ctx, nodeReaderBindingName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("binding missing: %v", err)
	}
	if b.Labels[managedByLabel] != managedByValue ||
		b.RoleRef.APIGroup != rbacv1.GroupName || b.RoleRef.Kind != "ClusterRole" || b.RoleRef.Name != nodeReaderRoleName {
		t.Fatalf("binding = %+v", b)
	}
	want := []rbacv1.Subject{
		{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "bob@example.com"},
		{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "carol@example.com"},
	}
	if !reflect.DeepEqual(b.Subjects, want) {
		t.Fatalf("subjects = %+v, want %+v (deduped, sorted, admin excluded)", b.Subjects, want)
	}

	// Converged sync must not write.
	before := len(cs.Actions())
	if err := sup.syncNodeReaderBinding(rec[0]); err != nil {
		t.Fatal(err)
	}
	for _, a := range cs.Actions()[before:] {
		if v := a.GetVerb(); v == "create" || v == "update" || v == "delete" || v == "patch" {
			t.Fatalf("converged sync wrote: %v", a)
		}
	}

	// A new grantee lands in the binding.
	_ = repo.SetUserNamespace("dave@example.com", "alpha", "logs", roleReadonly)
	if err := sup.syncNodeReaderBinding(rec[0]); err != nil {
		t.Fatal(err)
	}
	b, _ = cs.RbacV1().ClusterRoleBindings().Get(ctx, nodeReaderBindingName, metav1.GetOptions{})
	if len(b.Subjects) != 3 || b.Subjects[2].Name != "dave@example.com" {
		t.Fatalf("subjects after grant = %+v", b.Subjects)
	}

	// Every grant revoked: the binding goes, the role may stay.
	_ = repo.RemoveUserNamespace("bob@example.com", "alpha", "shop")
	_ = repo.RemoveUserNamespace("bob@example.com", "alpha", "logs")
	_ = repo.RemoveUserNamespace("carol@example.com", "alpha", "shop")
	_ = repo.RemoveUserNamespace("dave@example.com", "alpha", "logs")
	_ = repo.RemoveUserNamespace("root@example.com", "alpha", "shop")
	if err := sup.syncNodeReaderBinding(rec[0]); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.RbacV1().ClusterRoleBindings().Get(ctx, nodeReaderBindingName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("binding survived full revocation: %v", err)
	}

	// Cluster removal cleans the role too.
	sup.cleanupNodeReaderRBAC(rec[0])
	if _, err := cs.RbacV1().ClusterRoles().Get(ctx, nodeReaderRoleName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("role survived cleanup: %v", err)
	}
}

func TestNodeReaderRBACForeignUntouched(t *testing.T) {
	for _, variant := range []string{"foreign-binding", "tampered-binding-roleRef", "foreign-role", "tampered-role-rules"} {
		t.Run(variant, func(t *testing.T) {
			sup, repo, cs := grantTestSetup(t)
			_ = repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleReadonly)
			rec, _ := repo.ListClusters()
			ctx := context.Background()

			switch variant {
			case "foreign-binding", "tampered-binding-roleRef":
				foreign := &rbacv1.ClusterRoleBinding{
					ObjectMeta: metav1.ObjectMeta{Name: nodeReaderBindingName},
					RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "cluster-admin"},
					Subjects:   []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "someone-else"}},
				}
				if variant == "tampered-binding-roleRef" {
					foreign.Labels = map[string]string{managedByLabel: managedByValue}
				}
				if _, err := cs.RbacV1().ClusterRoleBindings().Create(ctx, foreign, metav1.CreateOptions{}); err != nil {
					t.Fatal(err)
				}
			default:
				foreign := &rbacv1.ClusterRole{
					ObjectMeta: metav1.ObjectMeta{Name: nodeReaderRoleName},
					Rules: []rbacv1.PolicyRule{{
						APIGroups: []string{""}, Resources: []string{"nodes"}, Verbs: []string{"*"},
					}},
				}
				if variant == "tampered-role-rules" {
					foreign.Labels = map[string]string{managedByLabel: managedByValue}
				}
				if _, err := cs.RbacV1().ClusterRoles().Create(ctx, foreign, metav1.CreateOptions{}); err != nil {
					t.Fatal(err)
				}
			}

			// Sync reports the conflict but never touches the foreign object.
			if err := sup.syncNodeReaderBinding(rec[0]); err == nil {
				t.Fatal("sync accepted a foreign object")
			}
			if b, err := cs.RbacV1().ClusterRoleBindings().Get(ctx, nodeReaderBindingName, metav1.GetOptions{}); err == nil {
				if b.RoleRef.Name != "cluster-admin" || len(b.Subjects) != 1 || b.Subjects[0].Name != "someone-else" {
					t.Fatalf("foreign binding modified: %+v", b)
				}
			}
			if cr, err := cs.RbacV1().ClusterRoles().Get(ctx, nodeReaderRoleName, metav1.GetOptions{}); err == nil &&
				(variant == "foreign-role" || variant == "tampered-role-rules") {
				if len(cr.Rules) != 1 || cr.Rules[0].Verbs[0] != "*" {
					t.Fatalf("foreign role modified: %+v", cr)
				}
			}

			// Cleanup must not delete foreign objects either.
			sup.cleanupNodeReaderRBAC(rec[0])
			if variant == "foreign-binding" || variant == "tampered-binding-roleRef" {
				if _, err := cs.RbacV1().ClusterRoleBindings().Get(ctx, nodeReaderBindingName, metav1.GetOptions{}); err != nil {
					t.Fatalf("cleanup deleted foreign binding: %v", err)
				}
			} else {
				if _, err := cs.RbacV1().ClusterRoles().Get(ctx, nodeReaderRoleName, metav1.GetOptions{}); err != nil {
					t.Fatalf("cleanup deleted foreign role: %v", err)
				}
			}
		})
	}
}
