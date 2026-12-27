package main

import (
	"context"
	"testing"

	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestClusterReconcileDoesNotGrantTenantNodeReads(t *testing.T) {
	cfg := testConfig(t)
	repo := newMemRepo()
	rec := ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}
	if err := repo.AddCluster(rec); err != nil {
		t.Fatal(err)
	}
	if err := repo.AddAdmin("root@example.com"); err != nil {
		t.Fatal(err)
	}
	if err := repo.SetUserNamespace("tenant@example.com", rec.Name, "shop", roleOps); err != nil {
		t.Fatal(err)
	}
	sup := newSupervisor(cfg, repo)
	cs := fakeKube(sup)
	sup.syncClusterRBAC(rec)
	ctx := context.Background()
	bindings, err := cs.RbacV1().ClusterRoleBindings().List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{adminBindingName: "root@example.com", ingressClassReader: "tenant@example.com"}
	if len(bindings.Items) != len(want) {
		t.Fatalf("unexpected cluster-wide bindings: %+v", bindings.Items)
	}
	for _, binding := range bindings.Items {
		if name := want[binding.Name]; name == "" || len(binding.Subjects) != 1 || binding.Subjects[0].Name != name {
			t.Fatalf("unexpected cluster-wide binding: %+v", binding)
		}
	}
	if _, err := cs.RbacV1().ClusterRoles().Get(ctx, nodeReaderRoleName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("expected no tenant nodes/metrics role, got %v", err)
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

			sup.syncClusterRBAC(rec[0])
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
			if err := cleanupNodeReaderRBAC(ctx, cs, rec[0].Name); err != nil {
				t.Fatal(err)
			}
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
