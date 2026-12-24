package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

// mkTestNode builds a Node fixture: ns labels it with the ownership marker
// ("" = unlabeled), ready drives the Ready condition, cordoned the spec.
func mkTestNode(name, ns string, ready, cordoned bool) *corev1.Node {
	n := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: name, Labels: map[string]string{}},
		Spec:       corev1.NodeSpec{Unschedulable: cordoned},
	}
	if ns != "" {
		n.Labels[nodeNamespaceLabel] = ns
	}
	status := corev1.ConditionFalse
	if ready {
		status = corev1.ConditionTrue
	}
	n.Status.Conditions = []corev1.NodeCondition{{Type: corev1.NodeReady, Status: status}}
	return n
}

func nodeLabelsClient(t *testing.T, sup *supervisor) *fake.Clientset {
	t.Helper()
	iface, err := sup.kubeClient(ClusterRecord{})
	if err != nil {
		t.Fatal(err)
	}
	return iface.(*fake.Clientset)
}

func TestNodeLabelsAPIAuth(t *testing.T) {
	gw, sup, _ := grantsAPITest(t)

	if rec := doJSON(gw, httptest.NewRequest("GET", "/api/clusters/alpha/node-labels", nil)); rec.Code != 401 {
		t.Fatalf("anonymous code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/node-labels", "bob@example.com", "")); rec.Code != 403 {
		t.Fatalf("non-admin list code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/node-labels", "bob@example.com",
		`{"node":"node-a","labels":{"namespace":"shop"}}`)); rec.Code != 403 {
		t.Fatalf("non-admin put code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/node-labels", "alice@example.com", "")); rec.Code != 405 {
		t.Fatalf("post code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/ghost/node-labels", "alice@example.com", "")); rec.Code != 404 {
		t.Fatalf("unknown cluster code = %d", rec.Code)
	}
	// Cross-origin admin write is refused (CSRF).
	r := sessionRequestAs("PUT", "/api/clusters/alpha/node-labels", "alice@example.com", `{"node":"node-a","labels":{"namespace":"shop"}}`)
	r.Header.Set("Origin", "http://evil.example.com")
	if rec := doJSON(gw, r); rec.Code != 403 {
		t.Fatalf("cross-origin code = %d", rec.Code)
	}
	// An unreachable cluster is a 502 for both reads and writes.
	sup.kubeClient = func(rec ClusterRecord) (kubernetes.Interface, error) {
		return nil, errors.New("cluster unreachable")
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/node-labels", "alice@example.com", "")); rec.Code != 502 {
		t.Fatalf("unreachable list code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/node-labels", "alice@example.com",
		`{"node":"node-a","labels":{"namespace":"shop"}}`)); rec.Code != 502 {
		t.Fatalf("unreachable put code = %d", rec.Code)
	}
}

func TestNodeLabelsAPIList(t *testing.T) {
	gw, sup, _ := grantsAPITest(t)
	cs := nodeLabelsClient(t, sup)
	// Created out of order — the response must be sorted by name.
	b := mkTestNode("node-b", "", false, true)
	a := mkTestNode("node-a", "shop", true, false)
	a.Labels[corev1.LabelInstanceTypeStable] = "m5.large"
	for _, n := range []*corev1.Node{b, a} {
		if _, err := cs.CoreV1().Nodes().Create(context.Background(), n, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
	}

	rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/node-labels", "alice@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("list code = %d body = %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Nodes []nodeLabelEntry `json:"nodes"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Nodes) != 2 {
		t.Fatalf("nodes = %+v", body.Nodes)
	}
	if !reflect.DeepEqual(body.Nodes[0], nodeLabelEntry{Name: "node-a", Namespace: "shop", Labels: map[string]string{nodeNamespaceLabel: "shop", corev1.LabelInstanceTypeStable: "m5.large"}, Ready: true, InstanceType: "m5.large"}) {
		t.Fatalf("node-a = %+v", body.Nodes[0])
	}
	if !reflect.DeepEqual(body.Nodes[1], nodeLabelEntry{Name: "node-b", Namespace: "", Labels: map[string]string{}, Ready: false, Cordoned: true}) {
		t.Fatalf("node-b = %+v", body.Nodes[1])
	}
}

func TestNodeLabelsAPIPut(t *testing.T) {
	gw, sup, _ := grantsAPITest(t)
	cs := nodeLabelsClient(t, sup)
	ctx := context.Background()
	if _, err := cs.CoreV1().Nodes().Create(ctx, mkTestNode("node-a", "", true, false), metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}

	// Prime the visibility cache; a successful write must drop it.
	if _, err := gw.cachedNodes("alpha"); err != nil {
		t.Fatal(err)
	}
	gw.nodeCacheMu.Lock()
	primed := gw.nodeCache["alpha"] != nil
	gw.nodeCacheMu.Unlock()
	if !primed {
		t.Fatal("cache not primed")
	}

	rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/node-labels", "alice@example.com",
		`{"node":"node-a","labels":{"namespace":"team-b","pool":"gpu","tier":""}}`))
	if rec.Code != 200 {
		t.Fatalf("put code = %d body = %s", rec.Code, rec.Body.String())
	}
	var echo struct {
		Node   string             `json:"node"`
		Labels map[string]*string `json:"labels"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &echo)
	if echo.Node != "node-a" || echo.Labels["namespace"] == nil || *echo.Labels["namespace"] != "team-b" {
		t.Fatalf("echo = %+v", echo)
	}
	n, err := cs.CoreV1().Nodes().Get(ctx, "node-a", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if n.Labels[nodeNamespaceLabel] != "team-b" || n.Labels["pool"] != "gpu" {
		t.Fatalf("labels not applied: %+v", n.Labels)
	}
	if v, ok := n.Labels["tier"]; !ok || v != "" {
		t.Fatalf("empty label value must be settable: %+v", n.Labels)
	}
	// The write went out as a merge patch.
	var patched bool
	for _, a := range cs.Actions() {
		if pa, ok := a.(ktesting.PatchAction); ok && pa.GetVerb() == "patch" && pa.GetName() == "node-a" {
			patched = true
			if pa.GetPatchType() != types.MergePatchType {
				t.Fatalf("patch type = %s", pa.GetPatchType())
			}
		}
	}
	if !patched {
		t.Fatal("no patch action recorded")
	}
	gw.nodeCacheMu.Lock()
	_, cached := gw.nodeCache["alpha"]
	gw.nodeCacheMu.Unlock()
	if cached {
		t.Fatal("node cache survived a label write")
	}

	// A null value removes the key via the merge patch; other keys survive.
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/node-labels", "alice@example.com",
		`{"node":"node-a","labels":{"namespace":null,"pool":null}}`)); rec.Code != 200 {
		t.Fatalf("clear code = %d body = %s", rec.Code, rec.Body.String())
	}
	n, _ = cs.CoreV1().Nodes().Get(ctx, "node-a", metav1.GetOptions{})
	if _, ok := n.Labels[nodeNamespaceLabel]; ok {
		t.Fatalf("label survived clear: %+v", n.Labels)
	}
	if _, ok := n.Labels["pool"]; ok {
		t.Fatalf("pool survived clear: %+v", n.Labels)
	}
	if _, ok := n.Labels["tier"]; !ok {
		t.Fatalf("unrelated label must survive a partial patch: %+v", n.Labels)
	}

	// Validation and unknown-node paths.
	for _, body := range []string{
		`{"node":"Bad_Node","labels":{"pool":"gpu"}}`,       // node name not DNS-1123
		`{"node":"node-a","labels":{"namespace":"Bad_NS"}}`, // namespace not a DNS-1123 label
		`{"node":"node-a","labels":{"namespace":""}}`,       // ownership label cannot be empty
		`{"node":"node-a","labels":{"bad key":"gpu"}}`,      // key not a qualified name
		`{"node":"node-a","labels":{"pool":"bad value!"}}`,  // value not a label value
		`{"node":"node-a","labels":{}}`,                     // nothing to apply
		`{"node":"node-a"}`,                                 // missing labels
		`{"node":"","labels":{"pool":"gpu"}}`,               // missing node
		`not json`,
	} {
		if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/node-labels", "alice@example.com", body)); rec.Code != 400 {
			t.Fatalf("validation %s: code = %d", body, rec.Code)
		}
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/node-labels", "alice@example.com",
		`{"node":"ghost","labels":{"pool":"gpu"}}`)); rec.Code != 404 {
		t.Fatalf("unknown node code = %d", rec.Code)
	}
	// A patch failure that is not NotFound is a 502.
	cs.PrependReactor("patch", "nodes", func(action ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("boom")
	})
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/node-labels", "alice@example.com",
		`{"node":"node-a","labels":{"pool":"gpu"}}`)); rec.Code != 502 || !strings.Contains(rec.Body.String(), "boom") {
		t.Fatalf("patch failure code = %d body = %s", rec.Code, rec.Body.String())
	}
}
