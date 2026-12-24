package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
)

// nodeVisGateway builds a gateway over cluster alpha with three nodes:
// node-a labeled shop (bob's grant), node-b labeled other, node-c unlabeled.
// bob sees exactly node-a; root is a super admin and sees everything.
func nodeVisGateway(t *testing.T) (*gateway, *memRepo, *fake.Clientset) {
	t.Helper()
	cfg := testConfig(t)
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	_ = repo.AddAdmin("root@example.com")
	_ = repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleReadonly)
	sup := newSupervisor(cfg, repo)
	cs := fakeKube(sup)
	for _, n := range []struct {
		name, ns string
		ready    bool
	}{
		{"node-a", "shop", true},
		{"node-b", "other", true},
		{"node-c", "", false},
	} {
		if _, err := cs.CoreV1().Nodes().Create(context.Background(), mkTestNode(n.name, n.ns, n.ready, false), metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	return gw, repo, cs
}

func nodeVisResp(method, path, user, body string) *http.Response {
	req := httptest.NewRequest(method, path, nil)
	if user != "" {
		req.Header.Set("X-Forwarded-User", user)
	}
	return &http.Response{
		StatusCode:    http.StatusOK,
		Header:        http.Header{"Content-Length": []string{strconv.Itoa(len(body))}},
		ContentLength: int64(len(body)),
		Body:          io.NopCloser(strings.NewReader(body)),
		Request:       req,
	}
}

// wantJSON compares two JSON documents structurally (key order irrelevant).
func wantJSON(t *testing.T, got, want string) {
	t.Helper()
	var g, w any
	if err := json.Unmarshal([]byte(got), &g); err != nil {
		t.Fatalf("response is not JSON: %v (%s)", err, got)
	}
	if err := json.Unmarshal([]byte(want), &w); err != nil {
		t.Fatalf("bad want fixture: %v (%s)", err, want)
	}
	if !reflect.DeepEqual(g, w) {
		t.Fatalf("body = %s\nwant = %s", got, want)
	}
}

func TestNodeVisibilityJSONSurfaces(t *testing.T) {
	const bob = "bob@example.com"
	const forbidden = `{"error":"capacity and GPU views aggregate the whole cluster and are available to gateway super admins only"}`
	const notFound = `{"error":"node not found"}`
	const noNode = `{"error":"this node is not visible to your account"}`
	cases := []struct {
		name, method, path, user, body, wantBody string
		wantCode                                 int
	}{
		{
			name: "list drops invisible items and their cells", method: "GET", path: "/c/alpha/api/resources/nodes", user: bob,
			body:     `{"items":[{"metadata":{"name":"node-a","uid":"ua"}},{"metadata":{"name":"node-b","uid":"ub"}},{"metadata":{"name":"node-c","uid":"uc"}}],"cells":{"ua":["a"],"ub":["b"],"uc":["c"]},"kind":"NodeList"}`,
			wantBody: `{"items":[{"metadata":{"name":"node-a","uid":"ua"}}],"cells":{"ua":["a"]},"kind":"NodeList"}`,
		},
		{
			name: "detail invisible is 404", method: "GET", path: "/c/alpha/api/resources/nodes/_/node-b", user: bob,
			body: `{"metadata":{"name":"node-b"}}`, wantCode: 404, wantBody: notFound,
		},
		{
			name: "detail visible passes", method: "GET", path: "/c/alpha/api/resources/nodes/_/node-a", user: bob,
			body: `{"metadata":{"name":"node-a"}}`, wantBody: `{"metadata":{"name":"node-a"}}`,
		},
		{
			name: "detail empty namespace segment", method: "GET", path: "/c/alpha/api/resources/nodes//node-b", user: bob,
			body: `{}`, wantCode: 404, wantBody: notFound,
		},
		{
			name: "audit detail invisible is 404", method: "GET", path: "/c/alpha/api/audit/resource/nodes/_/node-b", user: bob,
			body: `{}`, wantCode: 404, wantBody: notFound,
		},
		{
			name: "policy detail visible passes", method: "GET", path: "/c/alpha/api/policy/resource/nodes/_/node-a", user: bob,
			body: `{"ok":true}`, wantBody: `{"ok":true}`,
		},
		{
			name: "detail unparseable fails closed", method: "GET", path: "/c/alpha/api/resources/nodes/onlyone", user: bob,
			body: `{}`, wantCode: 404, wantBody: notFound,
		},
		{
			name: "named node invisible is 403", method: "GET", path: "/c/alpha/api/nodes/node-b/allocated", user: bob,
			body: `{}`, wantCode: 403, wantBody: noNode,
		},
		{
			name: "named node visible passes", method: "GET", path: "/c/alpha/api/metrics/nodes/node-a/history", user: bob,
			body: `[]`, wantBody: `[]`,
		},
		{
			name: "drain-plan POST invisible is 403", method: "POST", path: "/c/alpha/api/nodes/node-b/drain-plan", user: bob,
			body: `{}`, wantCode: 403, wantBody: noNode,
		},
		{
			name: "drain-plan POST visible passes", method: "POST", path: "/c/alpha/api/nodes/node-a/drain-plan", user: bob,
			body: `{"pods":[]}`, wantBody: `{"pods":[]}`,
		},
		{
			name: "node writes stay with the child SAR", method: "PUT", path: "/c/alpha/api/nodes/node-b/label", user: bob,
			body: `{"x":1}`, wantBody: `{"x":1}`,
		},
		{
			name: "topology strips invisible nodes and their edges", method: "GET", path: "/c/alpha/api/topology", user: bob,
			body:     `{"nodes":[{"id":"n1","kind":"Node","name":"node-a"},{"id":"n2","kind":"Node","name":"node-b"},{"id":"p1","kind":"Pod","name":"pod-x"}],"edges":[{"source":"n1","target":"p1"},{"source":"n2","target":"p1"}]}`,
			wantBody: `{"nodes":[{"id":"n1","kind":"Node","name":"node-a"},{"id":"p1","kind":"Pod","name":"pod-x"}],"edges":[{"source":"n1","target":"p1"}]}`,
		},
		{
			name: "vitals recounts the visible fleet", method: "GET", path: "/c/alpha/api/vitals", user: bob,
			body:     `{"nodes":{"total":3,"ready":2,"notReady":1,"cordoned":0,"removing":0,"removingUnhealthy":0},"pods":{"total":9}}`,
			wantBody: `{"nodes":{"total":1,"ready":1,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0},"pods":{"total":9}}`,
		},
		{
			name: "dashboard recounts, narrows pools and drops node rows", method: "GET", path: "/c/alpha/api/dashboard", user: bob,
			body: `{"resourceCounts":{"nodes":{"total":3,"ready":2,"notReady":1,"cordoned":0,"removing":0,"removingUnhealthy":0}},` +
				`"nodePools":{"poolCount":3,"pools":[{"name":"p1","nodes":[{"name":"node-a"},{"name":"node-b"}]},{"name":"p2","nodes":[{"name":"node-b"}]},{"name":"big"}]},` +
				`"problems":[{"kind":"Node","name":"node-b"},{"kind":"Pod","name":"pod-x"}],` +
				`"recentChanges":[{"kind":"Node","name":"node-a"},{"kind":"Node","name":"node-c"}]}`,
			wantBody: `{"resourceCounts":{"nodes":{"total":1,"ready":1,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0}},` +
				`"nodePools":{"poolCount":2,"pools":[{"name":"p1","nodes":[{"name":"node-a"}]},{"name":"big"}]},` +
				`"problems":[{"kind":"Pod","name":"pod-x"}],` +
				`"recentChanges":[{"kind":"Node","name":"node-a"}]}`,
		},
		{
			name: "resource-counts uses the Kind key", method: "GET", path: "/c/alpha/api/resource-counts", user: bob,
			body: `{"counts":{"Node":3,"Pod":9}}`, wantBody: `{"counts":{"Node":1,"Pod":9}}`,
		},
		{
			name: "top nodes rows filtered", method: "GET", path: "/c/alpha/api/metrics/top/nodes", user: bob,
			body: `[{"name":"node-a","cpu":1},{"name":"node-b","cpu":2}]`, wantBody: `[{"name":"node-a","cpu":1}]`,
		},
		{
			name: "search hits and totals shrink", method: "GET", path: "/c/alpha/api/search", user: bob,
			body:     `{"hits":[{"kind":"Node","name":"node-b"},{"kind":"Node","name":"node-a"},{"kind":"Pod","name":"pod-x"}],"total":3,"total_matched":5}`,
			wantBody: `{"hits":[{"kind":"Node","name":"node-a"},{"kind":"Pod","name":"pod-x"}],"total":2,"total_matched":4}`,
		},
		{
			name: "events keep only visible node refs", method: "GET", path: "/c/alpha/api/events", user: bob,
			body:     `[{"involvedObject":{"kind":"Node","name":"node-b"}},{"involvedObject":{"kind":"Node","name":"node-a"}},{"involvedObject":{"kind":"Pod","name":"pod-x"}}]`,
			wantBody: `[{"involvedObject":{"kind":"Node","name":"node-a"}},{"involvedObject":{"kind":"Pod","name":"pod-x"}}]`,
		},
		{
			name: "changes drop invisible node rows", method: "GET", path: "/c/alpha/api/changes", user: bob,
			body: `[{"kind":"Node","name":"node-b"},{"kind":"Pod","name":"pod-x"}]`, wantBody: `[{"kind":"Pod","name":"pod-x"}]`,
		},
		{
			name: "issues rows and totals shrink", method: "GET", path: "/c/alpha/api/issues", user: bob,
			body:     `{"issues":[{"kind":"Node","name":"node-b"},{"kind":"Pod","name":"pod-x"}],"total":2,"total_matched":2,"recent_changes":[{"kind":"Node","name":"node-b"}]}`,
			wantBody: `{"issues":[{"kind":"Pod","name":"pod-x"}],"total":1,"total_matched":1,"recent_changes":[]}`,
		},
		{
			name: "capacity is admin-only", method: "GET", path: "/c/alpha/api/capacity", user: bob,
			body: `{}`, wantCode: 403, wantBody: forbidden,
		},
		{
			name: "gpu views are admin-only", method: "GET", path: "/c/alpha/api/gpus/devices", user: bob,
			body: `{}`, wantCode: 403, wantBody: forbidden,
		},
		{
			name: "admin list passes untouched", method: "GET", path: "/c/alpha/api/resources/nodes", user: "root@example.com",
			body:     `{"items":[{"metadata":{"name":"node-b","uid":"ub"}}],"cells":{"ub":["b"]}}`,
			wantBody: `{"items":[{"metadata":{"name":"node-b","uid":"ub"}}],"cells":{"ub":["b"]}}`,
		},
		{
			name: "admin capacity passes", method: "GET", path: "/c/alpha/api/capacity", user: "root@example.com",
			body: `{"total":1}`, wantBody: `{"total":1}`,
		},
		{
			name: "user without grants sees an empty list", method: "GET", path: "/c/alpha/api/resources/nodes", user: "mallory@example.com",
			body: `{"items":[{"metadata":{"name":"node-a","uid":"ua"}}],"cells":{"ua":["a"]}}`, wantBody: `{"items":[],"cells":{}}`,
		},
		{
			name: "missing identity fails closed", method: "GET", path: "/c/alpha/api/resources/nodes", user: "",
			body: `{"items":[{"metadata":{"name":"node-a","uid":"ua"}}],"cells":{"ua":["a"]}}`, wantBody: `{"items":[],"cells":{}}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gw, _, _ := nodeVisGateway(t)
			resp := nodeVisResp(tc.method, tc.path, tc.user, tc.body)
			if err := gw.filterNodeVisibility(resp); err != nil {
				t.Fatal(err)
			}
			code := tc.wantCode
			if code == 0 {
				code = http.StatusOK
			}
			if resp.StatusCode != code {
				t.Fatalf("code = %d, want %d", resp.StatusCode, code)
			}
			body, _ := io.ReadAll(resp.Body)
			wantJSON(t, string(body), tc.wantBody)
			if resp.Header.Get("Content-Length") != strconv.Itoa(len(body)) {
				t.Fatalf("Content-Length %q != body length %d", resp.Header.Get("Content-Length"), len(body))
			}
		})
	}
}

func TestNodeVisibilityPassthrough(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	// Non-JSON body (a child error page): forwarded unchanged.
	resp := nodeVisResp("GET", "/c/alpha/api/resources/nodes", "bob@example.com", "<html>nope</html>")
	if err := gw.filterNodeVisibility(resp); err != nil {
		t.Fatal(err)
	}
	if body, _ := io.ReadAll(resp.Body); string(body) != "<html>nope</html>" {
		t.Fatalf("non-JSON rewritten: %s", body)
	}
	// Compressed despite the director (unexpected): untouched.
	resp = nodeVisResp("GET", "/c/alpha/api/resources/nodes", "bob@example.com", "binary-ish")
	resp.Header.Set("Content-Encoding", "gzip")
	if err := gw.filterNodeVisibility(resp); err != nil {
		t.Fatal(err)
	}
	if body, _ := io.ReadAll(resp.Body); string(body) != "binary-ish" {
		t.Fatalf("encoded body rewritten: %s", body)
	}
	// Non-200 answers are the child's own errors: untouched.
	resp = nodeVisResp("GET", "/c/alpha/api/resources/nodes", "bob@example.com", `{"error":"child says no"}`)
	resp.StatusCode = http.StatusForbidden
	if err := gw.filterNodeVisibility(resp); err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status rewritten: %d", resp.StatusCode)
	}
	// Non-data-plane and unclassified paths pass through.
	for _, path := range []string{"/api/clusters", "/c/alpha/health", "/c/alpha/api/resources/pods"} {
		resp := nodeVisResp("GET", path, "bob@example.com", `{"x":1}`)
		if err := gw.filterNodeVisibility(resp); err != nil {
			t.Fatal(err)
		}
		if body, _ := io.ReadAll(resp.Body); string(body) != `{"x":1}` {
			t.Fatalf("%s rewritten: %s", path, body)
		}
	}
}

func TestNodeVisibilityFailClosed(t *testing.T) {
	const listBody = `{"items":[{"metadata":{"name":"node-a","uid":"ua"}}],"cells":{"ua":["a"]}}`
	t.Run("grants lookup failure", func(t *testing.T) {
		gw, repo, _ := nodeVisGateway(t)
		gw.sup.repo = nodeVisGrantsFailRepo{clusterRepo: repo}
		resp := nodeVisResp("GET", "/c/alpha/api/resources/nodes", "bob@example.com", listBody)
		if err := gw.filterNodeVisibility(resp); err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		wantJSON(t, string(body), `{"items":[],"cells":{}}`)
	})
	t.Run("node cache refresh failure", func(t *testing.T) {
		gw, _, _ := nodeVisGateway(t)
		gw.sup.kubeClient = func(rec ClusterRecord) (kubernetes.Interface, error) {
			return nil, errors.New("cluster unreachable")
		}
		resp := nodeVisResp("GET", "/c/alpha/api/resources/nodes", "bob@example.com", listBody)
		if err := gw.filterNodeVisibility(resp); err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		wantJSON(t, string(body), `{"items":[],"cells":{}}`)
	})
	t.Run("visibility decision", func(t *testing.T) {
		gw, _, _ := nodeVisGateway(t)
		if vis := gw.nodeVisibilityFor("alpha", "root@example.com"); !vis.admin {
			t.Fatal("root is not admin")
		}
		vis := gw.nodeVisibilityFor("alpha", "bob@example.com")
		if vis.admin || len(vis.names) != 1 || !vis.names["node-a"] || len(vis.nodes) != 1 {
			t.Fatalf("bob visibility = %+v", vis)
		}
		if vis := gw.nodeVisibilityFor("alpha", "mallory@example.com"); len(vis.names) != 0 {
			t.Fatalf("mallory visibility = %+v", vis)
		}
	})
}

// nodeVisGrantsFailRepo simulates a store outage on the grants read.
type nodeVisGrantsFailRepo struct{ clusterRepo }

func (r nodeVisGrantsFailRepo) EffectiveGrants(string) ([]EffectiveGrant, error) {
	return nil, errors.New("db down")
}

func TestNodeVisibilityTimelineNDJSON(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	body := `{"kind":"Node","name":"node-b"}` + "\n" +
		`{"kind":"Node","name":"node-a"}` + "\n" +
		`{"kind":"Pod","name":"pod-x"}` + "\n" +
		`{"type":"end","cursor":"c1"}` + "\n"
	resp := nodeVisResp("GET", "/c/alpha/api/timeline/events", "bob@example.com", body)
	if err := gw.filterNodeVisibility(resp); err != nil {
		t.Fatal(err)
	}
	out, _ := io.ReadAll(resp.Body)
	want := `{"kind":"Node","name":"node-a"}` + "\n" +
		`{"kind":"Pod","name":"pod-x"}` + "\n" +
		`{"type":"end","cursor":"c1"}` + "\n"
	if string(out) != want {
		t.Fatalf("timeline = %q, want %q", out, want)
	}
}

func TestNodeVisibilitySSEFrames(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	const bob = "bob@example.com"
	topo := `{"nodes":[{"id":"n1","kind":"Node","name":"node-a"},{"id":"n2","kind":"Node","name":"node-b"}],"edges":[{"source":"n2","target":"n1"}]}`
	out, keep := gw.filterSSEFrame([]string{"event: topology", "data: " + topo}, "alpha", bob)
	if !keep || strings.Contains(out, "node-b") || !strings.Contains(out, "node-a") || strings.Contains(out, `"edges":[{`) {
		t.Fatalf("topology frame = %q keep=%v", out, keep)
	}
	// Unparseable topology drops (fail closed).
	if _, keep := gw.filterSSEFrame([]string{"event: topology", "data: not-json"}, "alpha", bob); keep {
		t.Fatal("broken topology frame kept")
	}
	// Node change frames: invisible drops, visible and non-Node pass verbatim.
	if _, keep := gw.filterSSEFrame([]string{"event: k8s_event", `data: {"kind":"Node","name":"node-b"}`}, "alpha", bob); keep {
		t.Fatal("invisible node frame kept")
	}
	visible := []string{"event: k8s_event", `data: {"kind":"Node","name":"node-a"}`}
	if out, keep := gw.filterSSEFrame(visible, "alpha", bob); !keep || out != strings.Join(visible, "\n")+"\n\n" {
		t.Fatalf("visible node frame = %q keep=%v", out, keep)
	}
	pod := []string{"event: k8s_event", `data: {"kind":"Pod","name":"pod-x"}`}
	if out, keep := gw.filterSSEFrame(pod, "alpha", bob); !keep || out != strings.Join(pod, "\n")+"\n\n" {
		t.Fatalf("pod frame = %q keep=%v", out, keep)
	}
	// Admin sees the full topology frame.
	if out, keep := gw.filterSSEFrame([]string{"event: topology", "data: " + topo}, "alpha", "root@example.com"); !keep || !strings.Contains(out, "node-b") {
		t.Fatalf("admin topology frame = %q keep=%v", out, keep)
	}
	// Other event types pass verbatim.
	other := []string{"event: vitals", `data: {"nodes":{"total":3}}`}
	if out, keep := gw.filterSSEFrame(other, "alpha", bob); !keep || out != strings.Join(other, "\n")+"\n\n" {
		t.Fatalf("vitals frame = %q keep=%v", out, keep)
	}
}

func TestNodeVisibilitySSEStream(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	stream := "event: topology\n" +
		`data: {"nodes":[{"id":"n1","kind":"Node","name":"node-a"},{"id":"n2","kind":"Node","name":"node-b"}],"edges":[{"source":"n2","target":"n1"}]}` + "\n\n" +
		"event: k8s_event\n" + `data: {"kind":"Node","name":"node-b"}` + "\n\n" +
		"event: k8s_event\n" + `data: {"kind":"Node","name":"node-a"}` + "\n\n" +
		"event: vitals\n" + `data: {"nodes":{"total":3}}` + "\n\n" +
		// A trailing frame without its blank terminator is incomplete: dropped.
		"event: k8s_event\n" + `data: {"kind":"Node","name":"node-a"}`
	resp := nodeVisResp("GET", "/c/alpha/api/events/stream", "bob@example.com", stream)
	if err := gw.filterNodeVisibility(resp); err != nil {
		t.Fatal(err)
	}
	if resp.ContentLength != -1 {
		t.Fatalf("stream Content-Length = %d, want -1", resp.ContentLength)
	}
	out, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	got := string(out)
	if strings.Contains(got, "node-b") {
		t.Fatalf("invisible node leaked into stream: %s", got)
	}
	if !strings.Contains(got, `data: {"kind":"Node","name":"node-a"}`+"\n\n") {
		t.Fatalf("visible node frame missing: %s", got)
	}
	if !strings.Contains(got, "event: vitals\n"+`data: {"nodes":{"total":3}}`+"\n\n") {
		t.Fatalf("vitals frame not verbatim: %s", got)
	}
	if strings.Count(got, "event: k8s_event") != 1 {
		t.Fatalf("incomplete trailing frame not dropped: %s", got)
	}
}

// The director must force identity encoding on node surfaces, and the full
// proxy chain must filter the child's answer end to end.
func TestNodeVisibilityProxyChain(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	var gotEncoding string
	childSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotEncoding = r.Header.Get("Accept-Encoding")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[{"metadata":{"name":"node-a","uid":"ua"}},{"metadata":{"name":"node-b","uid":"ub"}}],"cells":{"ua":["a"],"ub":["b"]}}`))
	}))
	t.Cleanup(childSrv.Close)
	u, _ := url.Parse(childSrv.URL)
	port, _ := strconv.Atoi(u.Port())
	proxy := gw.proxyFor(&child{name: "alpha", port: port})

	req := httptest.NewRequest("GET", "/c/alpha/api/resources/nodes", nil)
	req.Header.Set("X-Forwarded-User", "bob@example.com")
	req.Header.Set("Accept-Encoding", "gzip, br")
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)

	if gotEncoding != "identity" {
		t.Fatalf("node list must arrive uncompressed, got Accept-Encoding=%q", gotEncoding)
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
	}
	wantJSON(t, rec.Body.String(), `{"items":[{"metadata":{"name":"node-a","uid":"ua"}}],"cells":{"ua":["a"]}}`)
}

func TestNodeSurfaceClassification(t *testing.T) {
	cases := []struct {
		path    string
		surface nodeSurface
	}{
		{"/c/alpha/api/resources/nodes", nodeSurfaceList},
		{"/c/alpha/api/resources/nodes/_/node-a", nodeSurfaceDetail},
		{"/c/alpha/api/topology", nodeSurfaceTopology},
		{"/c/alpha/api/events/stream", nodeSurfaceStream},
		{"/c/alpha/api/vitals", nodeSurfaceVitals},
		{"/c/alpha/api/dashboard", nodeSurfaceDashboard},
		{"/c/alpha/api/resource-counts", nodeSurfaceResourceCounts},
		{"/c/alpha/api/nodes/node-a/allocated", nodeSurfaceNamedNode},
		{"/c/alpha/api/metrics/nodes/node-a", nodeSurfaceNamedNode},
		{"/c/alpha/api/metrics/top/nodes", nodeSurfaceTopNodes},
		{"/c/alpha/api/search", nodeSurfaceSearch},
		{"/c/alpha/api/events", nodeSurfaceEvents},
		{"/c/alpha/api/changes", nodeSurfaceChanges},
		{"/c/alpha/api/timeline/events", nodeSurfaceTimeline},
		{"/c/alpha/api/issues", nodeSurfaceIssues},
		{"/c/alpha/api/capacity", nodeSurfaceForbidden},
		{"/c/alpha/api/capacity/by-namespace", nodeSurfaceForbidden},
		{"/c/alpha/api/gpus/workloads", nodeSurfaceForbidden},
		{"/c/alpha/api/resources/pods", nodeSurfaceNone},
		{"/c/alpha/health", nodeSurfaceNone},
		{"/api/clusters", nodeSurfaceNone},
	}
	for _, tc := range cases {
		cluster, apiPath, ok := splitClusterAPIPath(tc.path)
		var surface nodeSurface
		if ok {
			surface = nodeSurfaceFor(apiPath)
			if cluster != "alpha" && strings.HasPrefix(tc.path, "/c/") {
				t.Fatalf("%s: cluster = %q", tc.path, cluster)
			}
		}
		if surface != tc.surface {
			t.Fatalf("%s: surface = %d, want %d", tc.path, surface, tc.surface)
		}
		if got := isNodeFilteredPath(tc.path); got != (tc.surface != nodeSurfaceNone) {
			t.Fatalf("%s: isNodeFilteredPath = %v", tc.path, got)
		}
	}
	if name := nodeDetailName("/api/resources/nodes//node-a"); name != "node-a" {
		t.Fatalf("empty-segment detail name = %q", name)
	}
	if name := nodeDetailName("/api/resources/nodes/onlyone"); name != "" {
		t.Fatalf("unparseable detail name = %q", name)
	}
	if name := namedNodeName("/api/metrics/nodes/node-a/history"); name != "node-a" {
		t.Fatalf("named node name = %q", name)
	}
}
