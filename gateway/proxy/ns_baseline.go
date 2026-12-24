package main

import (
	"bytes"
	"io"
	"net/http"
	"strconv"
	"strings"

	"sigs.k8s.io/yaml"
)

// Default PodSecurity protection for namespaces born through the resource
// view (CreateResourceDialog, YAML apply, GitOps namespace bootstrap — all
// POST <base>/api/resources/apply). Every Namespace manifest in the bundle
// that does not already carry pod-security.kubernetes.io/enforce gets
// baseline injected before forwarding, matching what the quota panel's
// Create namespace does. Explicit values are respected: an operator who
// writes enforce: restricted keeps it, and the panel's PSA toggle remains
// the sanctioned way to change or clear the label afterwards.
//
// Runs in serveCluster BEFORE interceptProductionWrite so a write held for
// two-person approval is recorded (and later replayed) with the label it
// will actually carry. Dry-run previews are injected too, so the preview
// reflects the protection the real create will have.
//
// Returns true when the request was answered here and must not be
// forwarded. Fail-closed on unreadable bodies, like the approval seam;
// oversized bodies are refused with the same 413 the child would emit
// (radar caps apply at maxYAMLContentBytes = 6 MiB).
const nsApplyBodyLimit = 6 << 20

func injectNamespaceBaseline(w http.ResponseWriter, r *http.Request, base string) bool {
	if r.Method != http.MethodPost || r.URL.Path != base+"/api/resources/apply" || r.Body == nil {
		return false
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, nsApplyBodyLimit+1))
	if err != nil {
		http.Error(w, "read request body: "+err.Error(), http.StatusBadRequest)
		return true
	}
	if len(body) > nsApplyBodyLimit {
		http.Error(w, "YAML is too large to apply", http.StatusRequestEntityTooLarge)
		return true
	}
	rewritten, changed := baselineNamespaceDocs(body)
	if changed {
		body = rewritten
	}
	// Restore the (possibly rewritten) body for the proxy and any downstream
	// reader (approval recording), keeping Content-Length consistent.
	r.Body = io.NopCloser(bytes.NewReader(body))
	r.ContentLength = int64(len(body))
	r.Header.Set("Content-Length", strconv.Itoa(len(body)))
	r.GetBody = func() (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(body)), nil
	}
	return false
}

// baselineNamespaceDocs injects the enforce label into every Namespace
// document missing it. Non-Namespace and unparseable documents pass through
// byte-identical — malformed YAML is the child's to reject, and a document
// that cannot parse cannot create a namespace either. Only touched documents
// are re-marshalled; the bundle is rejoined with standard separators, which
// the child's splitter treats identically.
func baselineNamespaceDocs(body []byte) ([]byte, bool) {
	docs := yamlDocSeparator.Split(string(body), -1)
	out := make([]string, 0, len(docs))
	changed := false
	for _, doc := range docs {
		if strings.TrimSpace(doc) == "" {
			out = append(out, doc)
			continue
		}
		var obj map[string]any
		if err := yaml.Unmarshal([]byte(doc), &obj); err != nil || obj["kind"] != "Namespace" {
			out = append(out, doc)
			continue
		}
		meta, _ := obj["metadata"].(map[string]any)
		if meta == nil {
			meta = map[string]any{}
			obj["metadata"] = meta
		}
		labels, _ := meta["labels"].(map[string]any)
		if labels == nil {
			labels = map[string]any{}
			meta["labels"] = labels
		}
		if v, ok := labels[psaEnforceLabel]; ok && v != "" {
			out = append(out, doc) // explicit choice — default never overrides
			continue
		}
		labels[psaEnforceLabel] = psaBaseline
		rewritten, err := yaml.Marshal(obj)
		if err != nil {
			out = append(out, doc)
			continue
		}
		out = append(out, string(rewritten))
		changed = true
	}
	if !changed {
		return body, false
	}
	return []byte(strings.Join(out, "\n---\n")), true
}
