package main

import (
	"net/http"
	"strings"
	"testing"

	"github.com/skyhook-io/radar/internal/k8s"
	"sigs.k8s.io/yaml"
)

// applyRequest posts a YAML bundle to the child's apply route as alice.
func applyRequest(path, body string) *http.Request {
	return sessionRequestAs(http.MethodPost, path, "alice@example.com", body)
}

func forwardedNamespaceLabels(t *testing.T, body string) map[string]any {
	t.Helper()
	var obj map[string]any
	if err := yaml.Unmarshal([]byte(body), &obj); err != nil {
		t.Fatalf("forwarded body is not parseable YAML: %v\n%s", err, body)
	}
	meta, _ := obj["metadata"].(map[string]any)
	labels, _ := meta["labels"].(map[string]any)
	return labels
}

func TestApplyInjectsNamespaceBaseline(t *testing.T) {
	gw, _, echoes := testGatewayWithAdmins(t, "alice@example.com")

	// A bare Namespace manifest (the CreateResourceDialog shape) arrives at
	// the child already carrying the enforce label.
	body := "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: team-a\n"
	rec := doJSON(gw, applyRequest("/c/alpha/api/resources/apply", body))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	labels := forwardedNamespaceLabels(t, echoes["alpha"].body)
	if labels[psaEnforceLabel] != psaBaseline {
		t.Fatalf("enforce label = %v, want baseline; forwarded=%s", labels[psaEnforceLabel], echoes["alpha"].body)
	}

	// Dry-run previews reflect the same protection.
	rec = doJSON(gw, applyRequest("/c/alpha/api/resources/apply?dryRun=true", body))
	if rec.Code != http.StatusOK {
		t.Fatalf("dry-run status = %d, want 200", rec.Code)
	}
	if labels := forwardedNamespaceLabels(t, echoes["alpha"].body); labels[psaEnforceLabel] != psaBaseline {
		t.Fatalf("dry-run enforce label = %v, want baseline", labels[psaEnforceLabel])
	}
}

func TestApplyBaselineRespectsExplicitAndOtherKinds(t *testing.T) {
	gw, _, echoes := testGatewayWithAdmins(t, "alice@example.com")

	// An explicit enforce value is a deliberate choice — never overridden.
	explicit := "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: team-a\n  labels:\n    pod-security.kubernetes.io/enforce: restricted\n"
	if rec := doJSON(gw, applyRequest("/c/alpha/api/resources/apply", explicit)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if echoes["alpha"].body != explicit {
		t.Fatalf("explicit manifest rewritten:\n%s", echoes["alpha"].body)
	}

	// Non-Namespace bundles pass through byte-identical.
	deploy := "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n  namespace: shop\nspec:\n  replicas: 1\n"
	if rec := doJSON(gw, applyRequest("/c/alpha/api/resources/apply", deploy)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if echoes["alpha"].body != deploy {
		t.Fatalf("deployment bundle rewritten:\n%s", echoes["alpha"].body)
	}

	// Malformed YAML is the child's to reject, not the gateway's to fix.
	broken := "kind: Namespace\nmetadata: [oops\n"
	if rec := doJSON(gw, applyRequest("/c/alpha/api/resources/apply", broken)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if echoes["alpha"].body != broken {
		t.Fatalf("malformed bundle rewritten:\n%s", echoes["alpha"].body)
	}

	// Other POST routes (preview takes JSON) are untouched.
	preview := `{"yaml":"apiVersion: v1\nkind: Namespace\nmetadata:\n  name: team-a\n"}`
	if rec := doJSON(gw, applyRequest("/c/alpha/api/resources/preview", preview)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if echoes["alpha"].body != preview {
		t.Fatalf("preview body rewritten:\n%s", echoes["alpha"].body)
	}
}

func TestApplyBaselineMultiDocBundle(t *testing.T) {
	gw, _, echoes := testGatewayWithAdmins(t, "alice@example.com")
	cm := "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cfg\n  namespace: team-a\ndata:\n  k: v\n"
	bundle := "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: team-a\n---\n" + cm
	rec := doJSON(gw, applyRequest("/c/alpha/api/resources/apply", bundle))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	forwarded := echoes["alpha"].body
	// ConfigMap 的文档内容不变；Namespace 获得 baseline 标签。
	if !strings.Contains(forwarded, strings.TrimSpace(cm)) {
		t.Fatalf("ConfigMap document altered:\n%s", forwarded)
	}
	docs := k8s.SplitYAMLDocuments(forwarded)
	var nsLabels map[string]any
	for _, doc := range docs {
		if strings.Contains(doc, "kind: Namespace") {
			nsLabels = forwardedNamespaceLabels(t, doc)
		}
	}
	if nsLabels[psaEnforceLabel] != psaBaseline {
		t.Fatalf("namespace enforce label = %v, want baseline; forwarded=%s", nsLabels[psaEnforceLabel], forwarded)
	}
}
