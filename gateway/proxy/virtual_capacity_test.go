package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
)

// vkTestNode builds a node with allocatable and a Ready condition; labels
// carry the virtual-kubelet marker or any pool identity under test.
func vkTestNode(name string, labels map[string]string, cpu, mem, pods string, ready bool) *corev1.Node {
	n := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: name, Labels: map[string]string{}},
		Status: corev1.NodeStatus{
			Allocatable: corev1.ResourceList{
				corev1.ResourceCPU:    resource.MustParse(cpu),
				corev1.ResourceMemory: resource.MustParse(mem),
				corev1.ResourcePods:   resource.MustParse(pods),
			},
		},
	}
	for k, v := range labels {
		n.Labels[k] = v
	}
	status := corev1.ConditionFalse
	if ready {
		status = corev1.ConditionTrue
	}
	n.Status.Conditions = []corev1.NodeCondition{{Type: corev1.NodeReady, Status: status}}
	return n
}

// vkGateway builds cluster alpha with two real nodes (4 cpu / 8Gi / 110 pods
// each) and one virtual-kubelet node reporting fabricated 1000 cpu / 2Ti /
// 10000 pods. Child-side aggregates in the fixtures below sum all three.
func vkGateway(t *testing.T, extra ...*corev1.Node) (*gateway, *fake.Clientset) {
	t.Helper()
	cfg := testConfig(t)
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	_ = repo.AddAdmin("root@example.com")
	sup := newSupervisor(cfg, repo)
	cs := fakeKube(sup)
	nodes := []*corev1.Node{
		vkTestNode("real-a", nil, "4", "8Gi", "110", true),
		vkTestNode("real-b", nil, "4", "8Gi", "110", true),
		vkTestNode("vk-x", map[string]string{"type": "virtual-kubelet"}, "1000", "2Ti", "10000", true),
	}
	nodes = append(nodes, extra...)
	for _, n := range nodes {
		if _, err := cs.CoreV1().Nodes().Create(context.Background(), n, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	return gw, cs
}

// vkRun drives one response through the correction and returns the body.
func vkRun(t *testing.T, gw *gateway, method, path, user, body string) string {
	t.Helper()
	resp := nodeVisResp(method, path, user, body)
	if err := gw.correctVirtualCapacity(resp); err != nil {
		t.Fatal(err)
	}
	out, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.ContentLength != int64(len(out)) {
		t.Fatalf("Content-Length = %d, body = %d bytes", resp.ContentLength, len(out))
	}
	return string(out)
}

const vkVitalsBody = `{"nodes":{"total":3,"ready":3,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0},` +
	`"cpu":{"usageMillis":2000,"requestsMillis":4000,"capacityMillis":1008000,"usagePercent":0,"requestPercent":0},` +
	`"memory":{"usageMillis":4096,"requestsMillis":8192,"capacityMillis":2113536,"usagePercent":0,"requestPercent":0},` +
	`"usageMissingNodes":3}`

func TestVirtualCapacityVitals(t *testing.T) {
	gw, _ := vkGateway(t)
	// Super admin: the correction is data correctness, not visibility.
	got := vkRun(t, gw, "GET", "/c/alpha/api/vitals", "root@example.com", vkVitalsBody)
	wantJSON(t, got, `{"nodes":{"total":3,"ready":3,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0},`+
		`"cpu":{"usageMillis":2000,"requestsMillis":4000,"capacityMillis":8000,"usagePercent":25,"requestPercent":50},`+
		`"memory":{"usageMillis":4096,"requestsMillis":8192,"capacityMillis":16384,"usagePercent":25,"requestPercent":50},`+
		`"usageMissingNodes":2}`)
}

func TestVirtualCapacityVitalsAllVirtual(t *testing.T) {
	cfg := testConfig(t)
	repo := newMemRepo()
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	_ = repo.AddAdmin("root@example.com")
	sup := newSupervisor(cfg, repo)
	cs := fakeKube(sup)
	if _, err := cs.CoreV1().Nodes().Create(context.Background(),
		vkTestNode("vk-x", map[string]string{"type": "virtual-kubelet"}, "1000", "2Ti", "10000", true),
		metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	body := `{"cpu":{"usageMillis":0,"requestsMillis":0,"capacityMillis":1000000,"usagePercent":0,"requestPercent":0},` +
		`"memory":{"usageMillis":0,"requestsMillis":0,"capacityMillis":2097152,"usagePercent":0,"requestPercent":0},"usageMissingNodes":1}`
	got := vkRun(t, gw, "GET", "/c/alpha/api/vitals", "root@example.com", body)
	// Zero real capacity: the summaries go absent, matching the child's shape.
	wantJSON(t, got, `{"usageMissingNodes":0}`)
}

func TestVirtualCapacityDashboard(t *testing.T) {
	gw, _ := vkGateway(t)
	body := `{"metrics":{"cpu":{"usageMillis":2000,"requestsMillis":4000,"capacityMillis":1008000,"usagePercent":0,"requestPercent":0},` +
		`"memory":{"usageMillis":4096,"requestsMillis":8192,"capacityMillis":2113536,"usagePercent":0,"requestPercent":0},"usageMissingNodes":3},` +
		`"nodePools":{"poolCount":1,"podsAllocatable":10220,"unhealthy":0,"pools":[` +
		`{"id":"other","name":"Other nodes","source":"none","counts":{"total":3,"ready":3,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0},` +
		`"pressure":0,"unhealthy":0,"cpuAllocatableMillis":1008000,"memoryAllocatableMiB":2113536,` +
		`"cpuUsageMillis":2000,"memoryUsageMiB":4096,"cpuUsagePercent":0.2,"memoryUsagePercent":0.2,"usageMissingNodes":3,` +
		`"nodes":[{"name":"real-a","bucket":"ready"},{"name":"real-b","bucket":"ready"},{"name":"vk-x","bucket":"ready"}]}]},` +
		`"resourceCounts":{"nodes":{"total":3,"ready":3,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0}}}`
	got := vkRun(t, gw, "GET", "/c/alpha/api/dashboard", "root@example.com", body)
	wantJSON(t, got, `{"metrics":{"cpu":{"usageMillis":2000,"requestsMillis":4000,"capacityMillis":8000,"usagePercent":25,"requestPercent":50},`+
		`"memory":{"usageMillis":4096,"requestsMillis":8192,"capacityMillis":16384,"usagePercent":25,"requestPercent":50},"usageMissingNodes":2},`+
		`"nodePools":{"poolCount":1,"podsAllocatable":220,"unhealthy":0,"pools":[`+
		`{"id":"other","name":"Other nodes","source":"none","counts":{"total":2,"ready":2,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0},`+
		`"pressure":0,"unhealthy":0,"cpuAllocatableMillis":8000,"memoryAllocatableMiB":16384,`+
		`"cpuUsageMillis":2000,"memoryUsageMiB":4096,"cpuUsagePercent":25,"memoryUsagePercent":25,"usageMissingNodes":2,`+
		`"nodes":[{"name":"real-a","bucket":"ready"},{"name":"real-b","bucket":"ready"}]}]},`+
		// Inventory counts keep virtual nodes: they exist, they are not capacity.
		`"resourceCounts":{"nodes":{"total":3,"ready":3,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0}}}`)
}

func TestVirtualCapacityDashboardVirtualOnlyPoolGoes(t *testing.T) {
	// vk-y carries an extra pool label, so it forms its own tile upstream.
	gw, _ := vkGateway(t, vkTestNode("vk-y", map[string]string{"type": "virtual-kubelet", "agentpool": "vkpool"}, "2", "4Gi", "500", true))
	body := `{"nodePools":{"poolCount":2,"podsAllocatable":10720,"unhealthy":0,"pools":[` +
		`{"id":"other","name":"Other nodes","counts":{"total":3,"ready":3,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0},` +
		`"cpuAllocatableMillis":1008000,"memoryAllocatableMiB":2113536,"nodes":[{"name":"real-a","bucket":"ready"},{"name":"real-b","bucket":"ready"},{"name":"vk-x","bucket":"ready"}]},` +
		`{"id":"agentpool=vkpool","name":"vkpool","counts":{"total":1,"ready":1,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0},` +
		`"cpuAllocatableMillis":2000,"memoryAllocatableMiB":4096,"nodes":[{"name":"vk-y","bucket":"ready"}]}]}}`
	got := vkRun(t, gw, "GET", "/c/alpha/api/dashboard", "root@example.com", body)
	wantJSON(t, got, `{"nodePools":{"poolCount":1,"podsAllocatable":220,"unhealthy":0,"pools":[`+
		`{"id":"other","name":"Other nodes","counts":{"total":2,"ready":2,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0},`+
		`"cpuAllocatableMillis":8000,"memoryAllocatableMiB":16384,"nodes":[{"name":"real-a","bucket":"ready"},{"name":"real-b","bucket":"ready"}]}]}}`)
}

const vkOverviewBody = `{"summary":{"nodeCount":3,"unpooledNodeCount":3,"unattributedNodeCount":3,` +
	`"clusterScheduling":{"allocatable":{"resources":{"cpu":"1008","memory":"2064Gi","pods":"10220"},"certainty":"exact","granularity":"aggregate","sources":["nodes.status.allocatable"],"asOf":"2026-12-24T00:00:00Z"},` +
	`"scheduledRequests":{"resources":{"cpu":"4","memory":"8Gi","pods":"2"},"certainty":"exact","granularity":"aggregate","sources":["pods.spec.resources"],"asOf":"2026-12-24T00:00:00Z"}}},"groups":[]}`

func TestVirtualCapacityOverview(t *testing.T) {
	gw, _ := vkGateway(t)
	got := vkRun(t, gw, "GET", "/c/alpha/api/capacity", "root@example.com", vkOverviewBody)
	wantJSON(t, got, `{"summary":{"nodeCount":2,"unpooledNodeCount":2,"unattributedNodeCount":2,`+
		`"clusterScheduling":{"allocatable":{"resources":{"cpu":"8","memory":"16Gi","pods":"220"},"certainty":"exact","granularity":"aggregate","sources":["nodes.status.allocatable"],"asOf":"2026-12-24T00:00:00Z"},`+
		// Requests keep ECI pods: capacity-only correction, conservative side.
		`"scheduledRequests":{"resources":{"cpu":"4","memory":"8Gi","pods":"2"},"certainty":"exact","granularity":"aggregate","sources":["pods.spec.resources"],"asOf":"2026-12-24T00:00:00Z"}}},"groups":[]}`)
}

func TestVirtualCapacityOverviewGroupedVirtualNode(t *testing.T) {
	// Rare edge: a virtual node carrying an ACK nodepool identity joins a
	// group; its ledger and counts must be corrected there too.
	gw, _ := vkGateway(t, vkTestNode("vk-z", map[string]string{"type": "virtual-kubelet", "alibabacloud.com/nodepool-id": "np-1"}, "1000", "2Ti", "10000", true))
	body := `{"summary":{"nodeCount":4,"unpooledNodeCount":4,"unattributedNodeCount":3,` +
		`"clusterScheduling":{"allocatable":{"resources":{"cpu":"2008","memory":"4112Gi","pods":"20220"},"certainty":"exact","granularity":"aggregate","sources":["nodes.status.allocatable"],"asOf":"2026-12-24T00:00:00Z"}}},` +
		`"groups":[{"id":"ack-nodepool/np-1","name":"np-1","nodeCount":1,"readyNodeCount":1,` +
		`"allocatable":{"resources":{"cpu":"1000","memory":"2Ti","pods":"10000"},"certainty":"exact","granularity":"aggregate","sources":["nodes.status.allocatable"],"asOf":"2026-12-24T00:00:00Z"}}]}`
	got := vkRun(t, gw, "GET", "/c/alpha/api/capacity", "root@example.com", body)
	wantJSON(t, got, `{"summary":{"nodeCount":2,"unpooledNodeCount":2,"unattributedNodeCount":2,`+
		`"clusterScheduling":{"allocatable":{"resources":{"cpu":"8","memory":"16Gi","pods":"220"},"certainty":"exact","granularity":"aggregate","sources":["nodes.status.allocatable"],"asOf":"2026-12-24T00:00:00Z"}}},`+
		`"groups":[{"id":"ack-nodepool/np-1","name":"np-1","nodeCount":0,"readyNodeCount":0,`+
		`"allocatable":{"resources":{"cpu":"0","memory":"0","pods":"0"},"certainty":"exact","granularity":"aggregate","sources":["nodes.status.allocatable"],"asOf":"2026-12-24T00:00:00Z"}}]}`)
}

func TestVirtualCapacityTopNodes(t *testing.T) {
	gw, _ := vkGateway(t)
	body := `[{"kind":"Node","name":"real-a","cpuMilli":100},{"kind":"Node","name":"vk-x","cpuMilli":0},{"kind":"Node","name":"real-b","cpuMilli":200}]`
	got := vkRun(t, gw, "GET", "/c/alpha/api/metrics/top/nodes", "root@example.com", body)
	wantJSON(t, got, `[{"kind":"Node","name":"real-a","cpuMilli":100},{"kind":"Node","name":"real-b","cpuMilli":200}]`)
}

func TestVirtualCapacityPassthrough(t *testing.T) {
	const body = `{"cpu":{"usageMillis":1,"requestsMillis":2,"capacityMillis":1008000,"usagePercent":0,"requestPercent":0}}`
	t.Run("no virtual nodes", func(t *testing.T) {
		cfg := testConfig(t)
		repo := newMemRepo()
		_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
		sup := newSupervisor(cfg, repo)
		cs := fakeKube(sup)
		if _, err := cs.CoreV1().Nodes().Create(context.Background(), vkTestNode("real-a", nil, "4", "8Gi", "110", true), metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
		if err != nil {
			t.Fatal(err)
		}
		if got := vkRun(t, gw, "GET", "/c/alpha/api/vitals", "root@example.com", body); got != body {
			t.Fatalf("rewritten without virtual nodes: %s", got)
		}
	})
	t.Run("node cache failure keeps the child answer", func(t *testing.T) {
		gw, _ := vkGateway(t)
		gw.sup.kubeClient = func(rec ClusterRecord) (kubernetes.Interface, error) {
			return nil, errors.New("cluster unreachable")
		}
		if got := vkRun(t, gw, "GET", "/c/alpha/api/vitals", "root@example.com", body); got != body {
			t.Fatalf("rewritten despite cache failure: %s", got)
		}
	})
	t.Run("non-JSON, encoded, non-200, non-GET, unclassified", func(t *testing.T) {
		gw, _ := vkGateway(t)
		resp := nodeVisResp("GET", "/c/alpha/api/vitals", "root@example.com", "<html>nope</html>")
		if err := gw.correctVirtualCapacity(resp); err != nil {
			t.Fatal(err)
		}
		if out, _ := io.ReadAll(resp.Body); string(out) != "<html>nope</html>" {
			t.Fatalf("non-JSON rewritten: %s", out)
		}
		resp = nodeVisResp("GET", "/c/alpha/api/vitals", "root@example.com", "binary-ish")
		resp.Header.Set("Content-Encoding", "gzip")
		if err := gw.correctVirtualCapacity(resp); err != nil {
			t.Fatal(err)
		}
		if out, _ := io.ReadAll(resp.Body); string(out) != "binary-ish" {
			t.Fatalf("encoded body rewritten: %s", out)
		}
		resp = nodeVisResp("GET", "/c/alpha/api/vitals", "root@example.com", body)
		resp.StatusCode = http.StatusForbidden
		if err := gw.correctVirtualCapacity(resp); err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("status rewritten: %d", resp.StatusCode)
		}
		for _, tc := range []struct{ method, path string }{
			{"POST", "/c/alpha/api/vitals"},
			{"GET", "/c/alpha/api/capacity/pools"},
			{"GET", "/c/alpha/api/capacity/demand"},
			{"GET", "/c/alpha/api/resources/nodes"},
			{"GET", "/api/clusters"},
		} {
			if got := vkRun(t, gw, tc.method, tc.path, "root@example.com", body); got != body {
				t.Fatalf("%s %s rewritten: %s", tc.method, tc.path, got)
			}
		}
	})
}

// 完整反代链必须强制 identity 编码；租户不取全局汇总，超管仍保留虚拟节点校正。
func TestVirtualCapacityProxyChain(t *testing.T) {
	gw, _ := vkGateway(t)
	_ = gw.sup.repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleReadonly)
	var gotEncoding string
	childSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotEncoding = r.Header.Get("Accept-Encoding")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(vkVitalsBody))
	}))
	t.Cleanup(childSrv.Close)
	u, _ := url.Parse(childSrv.URL)
	port, _ := strconv.Atoi(u.Port())
	injectChild(t, gw.sup, "alpha", port)
	proxy := gw.proxyFor(gw.sup.find("alpha"))

	readVitals := func(user string) map[string]any {
		t.Helper()
		req := httptest.NewRequest("GET", "/c/alpha/api/vitals", nil)
		req.Header.Set("X-Forwarded-User", user)
		req.Header.Set("Accept-Encoding", "gzip, br")
		rec := httptest.NewRecorder()
		proxy.ServeHTTP(rec, req)
		if gotEncoding != "identity" {
			t.Fatalf("vitals must arrive uncompressed, got Accept-Encoding=%q", gotEncoding)
		}
		if rec.Code != http.StatusOK {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		var doc map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
			t.Fatal(err)
		}
		return doc
	}

	tenant := readVitals("bob@example.com")
	nodes, _ := tenant["nodes"].(map[string]any)
	if nodes["total"] != float64(0) {
		t.Fatalf("tenant fleet is not scoped: nodes = %v", nodes)
	}
	if _, ok := tenant["cpu"]; ok {
		t.Fatalf("tenant received unscoped CPU: %v", tenant["cpu"])
	}

	admin := readVitals("root@example.com")
	cpu, _ := admin["cpu"].(map[string]any)
	if cpu["capacityMillis"] != float64(8000) || cpu["usagePercent"] != float64(25) || cpu["requestPercent"] != float64(50) {
		t.Fatalf("admin virtual capacity not corrected: cpu = %v", cpu)
	}
}
