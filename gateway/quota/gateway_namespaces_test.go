package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// The namespace-management surface shares the quota fixture: alice is a
// super admin, bob holds ops on alpha/shop, and the fake clientset stands in
// for the cluster the gateway's kubeconfig would reach.

func TestNamespaceCreateRequiresSuperAdmin(t *testing.T) {
	gw, _, _, cs := quotaAPITest(t)
	body := `{"name":"team-a","hard":{"requests.cpu":"4","pods":"20"}}`

	if rec := doJSON(gw, httptest.NewRequest("POST", "/api/clusters/alpha/namespaces", strings.NewReader(body))); rec.Code != 401 {
		t.Fatalf("anonymous create code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/namespaces", "bob@example.com", body)); rec.Code != 403 {
		t.Fatalf("non-admin create code = %d", rec.Code)
	}
	// Validation: name shape, quantity shape, unknown cluster.
	for _, tc := range []struct{ path, body string }{
		{"/api/clusters/alpha/namespaces", `{"name":"Bad_NS"}`},
		{"/api/clusters/alpha/namespaces", `{"name":"team-a","hard":{"pods":"ten"}}`},
		{"/api/clusters/ghost/namespaces", `{"name":"team-a"}`},
	} {
		if rec := doJSON(gw, sessionRequestAs("POST", tc.path, "alice@example.com", tc.body)); rec.Code != 400 && rec.Code != 404 {
			t.Fatalf("validation %s %s: code = %d", tc.path, tc.body, rec.Code)
		}
	}

	rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/namespaces", "alice@example.com", body))
	if rec.Code != 201 {
		t.Fatalf("create code = %d body = %s", rec.Code, rec.Body.String())
	}
	// The namespace is baseline-enforced from birth and carries ownership.
	ns, err := cs.CoreV1().Namespaces().Get(context.Background(), "team-a", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if ns.Labels[psaEnforceLabel] != psaBaseline || ns.Labels["app.kubernetes.io/managed-by"] != "radar-multicluster" {
		t.Fatalf("namespace labels = %v", ns.Labels)
	}
	// The optional quota landed as radar-quota with the requested hard map.
	q, err := cs.CoreV1().ResourceQuotas("team-a").Get(context.Background(), "radar-quota", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	cpu, pods := q.Spec.Hard["requests.cpu"], q.Spec.Hard["pods"]
	if cpu.String() != "4" || pods.String() != "20" {
		t.Fatalf("quota hard = %v", q.Spec.Hard)
	}
	// A second create of the same name is a conflict, not a silent merge.
	if dup := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/namespaces", "alice@example.com", body)); dup.Code != 409 {
		t.Fatalf("duplicate code = %d", dup.Code)
	}
	// No hard map: namespace only, no quota object.
	rec = doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/namespaces", "alice@example.com", `{"name":"team-b"}`))
	if rec.Code != 201 {
		t.Fatalf("bare create code = %d body = %s", rec.Code, rec.Body.String())
	}
	if _, err := cs.CoreV1().ResourceQuotas("team-b").Get(context.Background(), "radar-quota", metav1.GetOptions{}); err == nil {
		t.Fatal("bare create must not seed a quota")
	}
}

func TestNamespacePSAToggle(t *testing.T) {
	gw, _, _, cs := quotaAPITest(t)
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/namespaces", "alice@example.com", `{"name":"team-a"}`)); rec.Code != 201 {
		t.Fatalf("seed create code = %d", rec.Code)
	}
	psaPath := "/api/clusters/alpha/namespaces/team-a/psa"

	if rec := doJSON(gw, sessionRequestAs("PUT", psaPath, "bob@example.com", `{"enforce":""}`)); rec.Code != 403 {
		t.Fatalf("non-admin toggle code = %d", rec.Code)
	}
	// Only baseline or clear — "privileged" would hand out the escape hatch.
	if rec := doJSON(gw, sessionRequestAs("PUT", psaPath, "alice@example.com", `{"enforce":"privileged"}`)); rec.Code != 400 {
		t.Fatalf("privileged level code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/namespaces/ghost/psa", "alice@example.com", `{"enforce":""}`)); rec.Code != 404 {
		t.Fatalf("unknown namespace code = %d", rec.Code)
	}

	// Clear: the enforce label disappears, ownership stays.
	if rec := doJSON(gw, sessionRequestAs("PUT", psaPath, "alice@example.com", `{"enforce":""}`)); rec.Code != 200 {
		t.Fatalf("clear code = %d body = %s", rec.Code, rec.Body.String())
	}
	ns, err := cs.CoreV1().Namespaces().Get(context.Background(), "team-a", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := ns.Labels[psaEnforceLabel]; ok {
		t.Fatalf("enforce label survived clear: %v", ns.Labels)
	}
	if ns.Labels["app.kubernetes.io/managed-by"] != "radar-multicluster" {
		t.Fatalf("ownership label lost: %v", ns.Labels)
	}
	// Re-enable: one click back to baseline.
	if rec := doJSON(gw, sessionRequestAs("PUT", psaPath, "alice@example.com", `{"enforce":"baseline"}`)); rec.Code != 200 {
		t.Fatalf("enable code = %d", rec.Code)
	}
	ns, err = cs.CoreV1().Namespaces().Get(context.Background(), "team-a", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if ns.Labels[psaEnforceLabel] != psaBaseline {
		t.Fatalf("enforce label = %q", ns.Labels[psaEnforceLabel])
	}
}

func TestNamespaceListIncludesPSA(t *testing.T) {
	gw, _, _, _ := quotaAPITest(t)
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/namespaces", "alice@example.com", `{"name":"team-a"}`)); rec.Code != 201 {
		t.Fatalf("seed create code = %d", rec.Code)
	}
	// The grant dropdowns' list is super-admin-only and now carries levels.
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/namespaces", "bob@example.com", "")); rec.Code != 403 {
		t.Fatalf("non-admin list code = %d", rec.Code)
	}
	rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/namespaces", "alice@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("list code = %d", rec.Code)
	}
	var list struct {
		Namespaces []string          `json:"namespaces"`
		PSA        map[string]string `json:"psa"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, ns := range list.Namespaces {
		if ns == "team-a" {
			found = true
		}
	}
	if !found || list.PSA["team-a"] != psaBaseline {
		t.Fatalf("list = %+v", list)
	}
}
