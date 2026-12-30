package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	mcpsdk "github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/skyhook-io/radar/internal/server"
	"github.com/skyhook-io/radar/pkg/capacityapi"
	"github.com/skyhook-io/radar/pkg/k8score"
	"github.com/skyhook-io/radar/pkg/resourceapi"
	authv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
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

func expireNodeInventory(t *testing.T, gw *gateway, cluster string) {
	t.Helper()
	gw.nodeCacheMu.Lock()
	entry := gw.nodeCache[cluster]
	gw.nodeCacheMu.Unlock()
	if entry == nil {
		t.Fatal("节点快照未建立")
	}
	entry.mu.Lock()
	entry.at = time.Now().Add(-nodeCacheTTL - time.Second)
	entry.mu.Unlock()
}

const assignedTopNodesPath = "/api/metrics/top/nodes?coverage=1"

func readAssignedTopNodes(t *testing.T, rec *httptest.ResponseRecorder) assignedTopNodesResponse {
	t.Helper()
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("节点指标响应：%d %s", rec.Code, rec.Body)
	}
	var result assignedTopNodesResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if err := result.PodCoverage.Validate(); err != nil || result.Nodes == nil || result.PodCoverage.Gaps == nil {
		t.Fatalf("节点指标响应不符合前端契约：%s（%v）", rec.Body, err)
	}
	return result
}

func TestAssignedTopNodes(t *testing.T) {
	gw, repo, cs := nodeVisGateway(t)
	const user = "bob@example.com"
	if err := repo.SetUserNamespace(user, "alpha", "shop", roleOps); err != nil {
		t.Fatal(err)
	}
	injectChild(t, gw.sup, "alpha", 1)
	for _, name := range []string{"node-a", "node-b"} {
		n, err := cs.CoreV1().Nodes().Get(t.Context(), name, metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		n.UID = types.UID(name + "-uid")
		n.Status.Allocatable = corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("8"), corev1.ResourceMemory: resource.MustParse("8Gi")}
		if _, err := cs.CoreV1().Nodes().Update(t.Context(), n, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	var pods []*corev1.Pod
	for _, item := range []struct {
		name, node string
		phase      corev1.PodPhase
	}{{"foreign-workload", "node-a", corev1.PodRunning}, {"finished-pod", "node-a", corev1.PodSucceeded}, {"hidden-workload", "node-b", corev1.PodRunning}} {
		pod := &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: item.name, Namespace: "other"},
			Spec: corev1.PodSpec{NodeName: item.node, Containers: []corev1.Container{{Name: "c", Resources: corev1.ResourceRequirements{
				Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("1500m"), corev1.ResourceMemory: resource.MustParse("256Mi")},
				Limits:   corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("2")},
			}}}},
			Status: corev1.PodStatus{Phase: item.phase},
		}
		if _, err := cs.CoreV1().Pods(pod.Namespace).Create(t.Context(), pod, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		pods = append(pods, pod)
	}
	metrics := func(name string, at time.Time) unstructured.Unstructured {
		return unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "metrics.k8s.io/v1beta1", "kind": "NodeMetrics", "metadata": map[string]any{"name": name},
			"timestamp": at.Format(time.RFC3339Nano), "usage": map[string]any{"cpu": "253n", "memory": "512Mi"},
		}}
	}
	now := time.Now().UTC()
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{k8score.NodeMetricsGVR: "NodeMetricsList"})
	dyn.PrependReactor("list", "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, &unstructured.UnstructuredList{Items: []unstructured.Unstructured{
			metrics("node-a", now), metrics("node-b", now),
		}}, nil
	})
	gw.sup.dynamicClient = func(ClusterRecord) (dynamic.Interface, error) { return dyn, nil }
	get := func() *httptest.ResponseRecorder {
		return doJSON(gw, sessionRequestAs(http.MethodGet, "/c/alpha"+assignedTopNodesPath, user, ""))
	}
	getOne := func(t *testing.T, certainty capacityapi.Certainty) assignedTopNode {
		t.Helper()
		rec := get()
		result := readAssignedTopNodes(t, rec)
		if result.Certainty != certainty || len(result.Nodes) != 1 || result.Nodes[0].Name != "node-a" ||
			strings.Contains(rec.Body.String(), "node-b") || strings.Contains(rec.Body.String(), "foreign-workload") {
			t.Fatalf("应只返回授权节点的匿名汇总：%s", rec.Body)
		}
		return result.Nodes[0]
	}
	checkLimits := func(t *testing.T, row assignedTopNode, certainty capacityapi.Certainty) {
		t.Helper()
		if certainty == capacityapi.CertaintyUnknown {
			if row.CPULimit != nil || row.MemoryLimit != nil || row.CPUUnlimitedPods != nil || row.MemoryUnlimitedPods != nil {
				t.Fatalf("未知 Pod 限额不应补零：%+v", row)
			}
		} else if row.CPULimit == nil || *row.CPULimit != 2_000_000_000 || row.MemoryLimit == nil || *row.MemoryLimit != 0 ||
			row.CPUUnlimitedPods == nil || *row.CPUUnlimitedPods != 0 || row.MemoryUnlimitedPods == nil || *row.MemoryUnlimitedPods != 1 {
			t.Fatalf("节点列表限额错误：%+v", row)
		}
	}
	t.Run("整机 requests、Pod 数和实时采样彼此独立", func(t *testing.T) {
		row := getOne(t, capacityapi.CertaintyExact)
		checkLimits(t, row, capacityapi.CertaintyExact)
		rec := doJSON(gw, sessionRequestAs(http.MethodGet, "/c/alpha/api/nodes/node-a/allocated", user, ""))
		var detail server.NodeAllocatedResponse
		if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "foreign-workload") ||
			json.Unmarshal(rec.Body.Bytes(), &detail) != nil || detail.Certainty != capacityapi.CertaintyExact ||
			detail.Limits == nil || (*detail.Limits)["cpu"] != "2" || detail.UnlimitedPods["memory"] != 1 || len(detail.UnlimitedPods) != 2 {
			t.Fatalf("节点详情限额错误：%d %s", rec.Code, rec.Body)
		}
		if row.PodCount == nil || *row.PodCount != 1 || row.CPURequest == nil || *row.CPURequest != 1_500_000_000 ||
			row.MemoryRequest == nil || *row.MemoryRequest != 256<<20 || row.CPU != 253 || row.Memory != 512<<20 ||
			row.CPUAllocatable != 8_000_000_000 || row.MemoryAllocatable != 8<<30 || !row.ObservedAt.Equal(now) {
			t.Fatalf("汇总数值错误：%+v", row)
		}
	})
	t.Run("采样不可用时仍显示 requests 和 Pod 数", func(t *testing.T) {
		getClient := gw.sup.dynamicClient
		t.Cleanup(func() { gw.sup.dynamicClient = getClient })
		gw.sup.dynamicClient = func(ClusterRecord) (dynamic.Interface, error) { return nil, errors.New("no metrics API") }
		row := getOne(t, capacityapi.CertaintyExact)
		if !row.ObservedAt.IsZero() || row.CPU != 0 || row.Memory != 0 || row.PodCount == nil || *row.PodCount != 1 {
			t.Fatalf("缺少采样不能影响 Pod 汇总：%+v", row)
		}
	})
	t.Run("Pod 分页失败标为下界或未知，不影响实时采样", func(t *testing.T) {
		chain := slices.Clone(cs.ReactionChain)
		t.Cleanup(func() { cs.ReactionChain = chain })
		partial := false
		cs.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
			if partial {
				partial = false
				return true, &corev1.PodList{ListMeta: metav1.ListMeta{Continue: "next"}, Items: []corev1.Pod{*pods[0]}}, nil
			}
			return true, nil, errors.New("Pod list unavailable")
		})
		row := getOne(t, capacityapi.CertaintyUnknown)
		checkLimits(t, row, capacityapi.CertaintyUnknown)
		if row.PodCount != nil || row.CPURequest != nil || row.MemoryRequest != nil || row.CPU != 253 {
			t.Fatalf("未知 Pod 汇总不应补零：%+v", row)
		}
		partial = true
		row = getOne(t, capacityapi.CertaintyLowerBound)
		checkLimits(t, row, capacityapi.CertaintyLowerBound)
		if row.PodCount == nil || *row.PodCount != 1 || row.CPURequest == nil || *row.CPURequest != 1_500_000_000 {
			t.Fatalf("已有数据应该作为下界：%+v", row)
		}
	})
	t.Run("读取期间节点改归属，即使库存缓存还没过期也不返回旧指标", func(t *testing.T) {
		getClient := gw.sup.dynamicClient
		t.Cleanup(func() { gw.sup.dynamicClient = getClient })
		gw.sup.dynamicClient = func(rec ClusterRecord) (dynamic.Interface, error) {
			n, err := cs.CoreV1().Nodes().Get(t.Context(), "node-a", metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			n.Labels[nodeNamespaceLabel] = "other"
			if _, err := cs.CoreV1().Nodes().Update(t.Context(), n, metav1.UpdateOptions{}); err != nil {
				t.Fatal(err)
			}
			return getClient(rec)
		}
		if got := readAssignedTopNodes(t, get()); len(got.Nodes) != 0 {
			t.Fatalf("节点已改归属，仍返回指标：%+v", got.Nodes)
		}
	})
}

func TestNodeVisibilityRefreshesScopeAndDoesNotServeExpiredData(t *testing.T) {
	gw, repo, cs := nodeVisGateway(t)
	injectChild(t, gw.sup, "alpha", 1)
	const user = "bob@example.com"
	assertScope := func(want map[string]bool, unavailable bool) {
		t.Helper()
		vis := gw.nodeVisibilityFor("alpha", user)
		if (vis.err != nil) != unavailable || !reflect.DeepEqual(vis.names, want) {
			t.Fatalf("节点范围 = %v, err = %v，预期 %v", vis.names, vis.err, want)
		}
	}
	assertScope(map[string]bool{"node-a": true}, false)
	n, err := cs.CoreV1().Nodes().Get(t.Context(), "node-a", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	n.Labels[nodeNamespaceLabel] = "other"
	if _, err := cs.CoreV1().Nodes().Update(t.Context(), n, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	assertScope(map[string]bool{"node-a": true}, false)
	expireNodeInventory(t, gw, "alpha")
	assertScope(map[string]bool{}, false)
	if err := repo.SetUserNamespace(user, "alpha", "other", roleReadonly); err != nil {
		t.Fatal(err)
	}
	assertScope(map[string]bool{"node-a": true, "node-b": true}, false)
	gw.sup.kubeClient = func(ClusterRecord) (kubernetes.Interface, error) { return nil, errors.New("unavailable") }
	expireNodeInventory(t, gw, "alpha")
	assertScope(map[string]bool{}, true)
}

func TestNodeVisibilityDiscardsResultsAfterClusterReplacement(t *testing.T) {
	gw, repo, cs := nodeVisGateway(t)
	injectChild(t, gw.sup, "alpha", 1)
	if vis := gw.nodeVisibilityFor("alpha", "bob@example.com"); vis.err != nil || !vis.names["node-a"] {
		t.Fatalf("替换前未获取到授权节点：%+v", vis)
	}
	expireNodeInventory(t, gw, "alpha")
	gw.sup.kubeClient = func(rec ClusterRecord) (kubernetes.Interface, error) {
		// 确定性地把同名重纳管安排在授权已读取、Node 请求尚未结束时。
		id, err := newTimelineID()
		if err != nil {
			t.Fatal(err)
		}
		if err := repo.DeleteCluster(rec.Name); err != nil {
			t.Fatal(err)
		}
		rec.TimelineID = id
		if err := repo.AddCluster(rec); err != nil {
			t.Fatal(err)
		}
		gw.sup.mu.Lock()
		gw.sup.children[rec.Name] = &child{name: rec.Name, base: "/c/alpha", timelineID: id}
		gw.sup.mu.Unlock()
		return cs, nil
	}
	if vis := gw.nodeVisibilityFor("alpha", "bob@example.com"); vis.err == nil || len(vis.nodes) != 0 {
		t.Fatalf("替换后仍返回了旧节点：%+v", vis)
	}
}

// 只对显式提供的隔离集群和空数据库运行。三个测试 Node 均不可调度。
func TestTenantNodesPostgresKubernetes(t *testing.T) {
	dsn, bin, kubeconfig := os.Getenv("RADAR_NODES_TEST_DSN"), os.Getenv("RADAR_TIMELINE_TEST_CHILD"), os.Getenv("RADAR_TIMELINE_TEST_KUBECONFIG")
	if dsn == "" || bin == "" || kubeconfig == "" {
		t.Skip("requires RADAR_NODES_TEST_DSN, RADAR_TIMELINE_TEST_CHILD and RADAR_TIMELINE_TEST_KUBECONFIG")
	}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	config, err := os.ReadFile(kubeconfig)
	check(err)
	db, err := sql.Open("pgx", dsn)
	check(err)
	defer db.Close()
	var tables int
	check(db.QueryRow(`SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')`).Scan(&tables))
	if tables != 0 {
		t.Fatal("expected a fresh disposable PostgreSQL database")
	}
	repo, err := openClusterStore(dsn)
	check(err)
	t.Cleanup(func() { _ = repo.Close() })
	cfg := testConfig(t)
	cfg.PostgresDSN, cfg.RadarBin = dsn, bin
	sup := runningSupervisor(t, cfg, repo)
	const admin, tenantA, tenantB = "spec-nodes-admin@example.com", "spec-nodes-a@example.com", "spec-nodes-b@example.com"
	for _, username := range []string{admin, tenantA, tenantB} {
		_, err := repo.RecordLogin(username, nil, nil)
		check(err)
	}
	check(repo.AddAdmin(admin))
	id, err := newTimelineID()
	check(err)
	prefix := "radar-nodes-" + id[:12]
	nsA, nsB := prefix+"-team-a", prefix+"-team-b"
	nodeA, nodeB, nodeUnlabeled := prefix+"-a", prefix+"-b", prefix+"-unlabeled"
	cluster := ClusterRecord{Name: "spec-nodes", Kubeconfig: string(config)}
	client, err := kubeClientFor(cluster)
	check(err)
	for _, node := range []*corev1.Node{
		mkTestNode(nodeA, nsA, false, true), mkTestNode(nodeB, nsB, false, true), mkTestNode(nodeUnlabeled, "", false, true),
	} {
		node.Labels["spec-private-label"] = "not-for-tenants"
		_, err := client.CoreV1().Nodes().Create(t.Context(), node, metav1.CreateOptions{})
		check(err)
		t.Cleanup(func() { _ = client.CoreV1().Nodes().Delete(context.Background(), node.Name, metav1.DeleteOptions{}) })
		_, err = client.CoreV1().Nodes().Patch(t.Context(), node.Name, types.MergePatchType,
			[]byte(`{"status":{"allocatable":{"cpu":"8","pods":"110"},"capacity":{"cpu":"8","pods":"110"}}}`), metav1.PatchOptions{}, "status")
		check(err)
	}
	check(sup.addCluster(t.Context(), cluster))
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	check(err)
	base := "/c/" + cluster.Name
	check(repo.SetUserNamespace(tenantA, cluster.Name, nsA, roleReadonly))
	const project = "spec-project-b"
	check(repo.CreateProject(cluster.Name, project, ""))
	check(repo.SetProjectNamespace(cluster.Name, project, nsB))
	check(repo.SetProjectMember(cluster.Name, project, tenantB, roleOps, sourceManual))
	sup.syncClusterRBAC(*gw.clusterRecord(cluster.Name))
	for _, ns := range []string{nsA, nsB} {
		namespace, err := client.CoreV1().Namespaces().Get(t.Context(), ns, metav1.GetOptions{})
		check(err)
		if namespace.Labels[psaEnforceLabel] != psaBaseline {
			t.Fatalf("namespace %s created by grant reconciliation did not enforce baseline", ns)
		}
		t.Cleanup(func() { _ = client.CoreV1().Namespaces().Delete(context.Background(), ns, metav1.DeleteOptions{}) })
	}
	for _, user := range []string{tenantA, tenantB} {
		for _, group := range []string{"", "metrics.k8s.io"} {
			for _, verb := range []string{"get", "list", "watch"} {
				attributes := &authv1.ResourceAttributes{Group: group, Resource: "nodes", Verb: verb}
				if verb == "get" {
					attributes.Name = nodeA
				}
				sar, err := client.AuthorizationV1().SubjectAccessReviews().Create(t.Context(), &authv1.SubjectAccessReview{
					Spec: authv1.SubjectAccessReviewSpec{User: user, Groups: []string{"system:authenticated"}, ResourceAttributes: attributes},
				}, metav1.CreateOptions{})
				check(err)
				if sar.Status.Allowed || sar.Status.EvaluationError != "" {
					t.Fatalf("%s: unexpected SAR for %s %s/nodes: %+v", user, verb, group, sar.Status)
				}
			}
		}
	}
	for _, user := range []string{tenantA, tenantB} {
		for _, attributes := range []authv1.ResourceAttributes{{Resource: "pods", Verb: "list"}, {Resource: "pods", Subresource: "eviction", Verb: "create"}} {
			sar, err := client.AuthorizationV1().SubjectAccessReviews().Create(t.Context(), &authv1.SubjectAccessReview{
				Spec: authv1.SubjectAccessReviewSpec{User: user, Groups: []string{"system:authenticated"}, ResourceAttributes: &attributes},
			}, metav1.CreateOptions{})
			check(err)
			if sar.Status.Allowed || sar.Status.EvaluationError != "" {
				t.Fatalf("%s has unexpected cluster-wide Pod permissions: %+v", user, sar.Status)
			}
		}
	}
	// 用另一命名空间的 Pod 验证整机 requests 真实、明细仍不可见；Pod 绑定在无 kubelet 的测试节点上。
	foreignPod := prefix + "-foreign-pod"
	_, err = client.CoreV1().Pods(nsB).Create(t.Context(), &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: foreignPod},
		Spec: corev1.PodSpec{NodeName: nodeA, Containers: []corev1.Container{{
			Name: "test", Image: "registry.invalid/radar-spec/unused", Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("1500m")}},
		}}},
	}, metav1.CreateOptions{})
	check(err)
	if _, err := client.RbacV1().ClusterRoleBindings().Get(t.Context(), nodeReaderBindingName, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("expected no gateway node-reader binding in the isolated cluster: %v", err)
	}
	get := func(user, path string) *httptest.ResponseRecorder {
		return doJSON(gw, sessionRequestAs("GET", path, user, ""))
	}
	verifyNodes := func(user string, code int, namespace string, want ...string) {
		t.Helper()
		rec := get(user, base+"/api/resources/nodes")
		if rec.Code != code || (code == http.StatusOK && rec.Header().Get("Cache-Control") != "no-store") {
			t.Fatalf("tenant Nodes %s: %d %s", user, rec.Code, rec.Body)
		}
		if code != 200 {
			if strings.Contains(rec.Body.String(), prefix) {
				t.Fatal("failed request included node data")
			}
			return
		}
		var doc struct {
			Items    []corev1.Node        `json:"items"`
			Kind     string               `json:"kind"`
			Coverage resourceapi.Coverage `json:"coverage"`
		}
		check(json.Unmarshal(rec.Body.Bytes(), &doc))
		if doc.Kind != "nodes" || doc.Items == nil || !slices.Contains(doc.Coverage.NarrowedBy, resourceapi.NarrowedByUserAccess) {
			t.Fatalf("unexpected tenant Node list envelope: %s", rec.Body)
		}
		seen := map[string]bool{}
		for _, row := range doc.Items {
			if row.UID == "" || !row.Spec.Unschedulable || row.Labels["namespace"] != namespace || row.Labels["spec-private-label"] != "" {
				t.Fatalf("unexpected tenant Node: %s", rec.Body)
			}
			seen[row.Name] = true
		}
		if len(doc.Items) != len(want) {
			t.Fatalf("wanted %v, got %s", want, rec.Body)
		}
		for _, name := range want {
			if !seen[name] {
				t.Fatalf("missing %s in %s", name, rec.Body)
			}
		}
	}
	deadline := time.Now().Add(20 * time.Second)
	for {
		connection := get(admin, base+"/api/connection")
		got := get(admin, base+"/api/resources/nodes")
		if connection.Code == 200 && strings.Contains(connection.Body.String(), `"state":"connected"`) &&
			got.Code == 200 && strings.Contains(got.Body.String(), nodeA) && strings.Contains(got.Body.String(), nodeB) && strings.Contains(got.Body.String(), nodeUnlabeled) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("admin native Nodes never became ready: %d %s", got.Code, got.Body)
		}
		time.Sleep(100 * time.Millisecond)
	}
	verifyNodes(tenantA, 200, nsA, nodeA)
	verifyNodes(tenantB, 200, nsB, nodeB)
	const topologyPath = "/api/topology"
	deadline = time.Now().Add(15 * time.Second)
	for {
		adminTopology, tenantTopology := get(admin, base+topologyPath), get(tenantB, base+topologyPath)
		if adminTopology.Code == http.StatusOK && strings.Contains(adminTopology.Body.String(), `"nodeName":"`+nodeA+`"`) &&
			tenantTopology.Code == http.StatusOK && strings.Contains(tenantTopology.Body.String(), `"name":"`+foreignPod+`"`) {
			if strings.Contains(tenantTopology.Body.String(), nodeA) {
				t.Fatalf("tenant topology exposed the node of an authorized Pod: %s", tenantTopology.Body)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("topology positive controls did not arrive: admin=%d %s; tenant=%d %s", adminTopology.Code, adminTopology.Body, tenantTopology.Code, tenantTopology.Body)
		}
		time.Sleep(100 * time.Millisecond)
	}
	for _, tc := range []struct{ user, visible, hidden string }{{tenantA, nodeA, nodeB}, {tenantB, nodeB, nodeA}} {
		user := tc.user
		detail := get(user, base+"/api/resources/nodes/_/"+tc.visible)
		if detail.Code != http.StatusOK || !strings.Contains(detail.Body.String(), tc.visible) || strings.Contains(detail.Body.String(), "not-for-tenants") {
			t.Fatalf("projected node detail: %s %d %s", user, detail.Code, detail.Body)
		}
		for _, path := range []string{"/api/resources/nodes/_/" + tc.hidden, "/api/metrics/nodes/" + tc.hidden} {
			if got := get(user, base+path); got.Code != http.StatusNotFound {
				t.Fatalf("invisible node: %s %s %d %s", user, path, got.Code, got.Body)
			}
		}
		for _, path := range []string{"/api/ai/resources/nodes?verbosity=detail", "/api/topology", "/api/vitals", "/api/dashboard", "/api/events", "/api/metrics/top/nodes"} {
			got := get(user, base+path)
			if got.Code != 200 && got.Code != 403 && got.Code != 404 {
				t.Fatalf("%s %s: %d %s", user, path, got.Code, got.Body)
			}
			if got.Code == 200 && (strings.Contains(got.Body.String(), tc.hidden) || strings.Contains(got.Body.String(), nodeUnlabeled) || strings.Contains(got.Body.String(), "not-for-tenants")) {
				t.Fatalf("%s %s leaked native node data: %s", user, path, got.Body)
			}
		}
	}
	readObject := func(user, path string) map[string]json.RawMessage {
		got := get(user, base+path)
		if got.Code != http.StatusOK {
			t.Fatalf("%s %s: %d %s", user, path, got.Code, got.Body)
		}
		var doc map[string]json.RawMessage
		check(json.Unmarshal(got.Body.Bytes(), &doc))
		return doc
	}
	hasData := func(doc map[string]json.RawMessage, key string) bool {
		return len(doc[key]) != 0 && string(doc[key]) != "null"
	}
	if !hasData(readObject(admin, "/api/vitals"), "cpu") || !hasData(readObject(admin, "/api/dashboard"), "metrics") {
		t.Fatal("admin positive control did not expose node-derived capacity")
	}
	for _, user := range []string{tenantA, tenantB} {
		vitals, dashboard := readObject(user, "/api/vitals"), readObject(user, "/api/dashboard")
		if hasData(vitals, "cpu") || hasData(vitals, "memory") || hasData(dashboard, "metrics") || hasData(dashboard, "nodePools") {
			t.Fatalf("%s has unscoped fleet metrics or node pools", user)
		}
		var summary capacityapi.OverviewSummary
		capacity := readObject(user, "/api/capacity")
		check(json.Unmarshal(capacity["summary"], &summary))
		if summary.NodeCount == nil || *summary.NodeCount != 1 || summary.ClusterScheduling == nil ||
			summary.ClusterScheduling.Allocatable == nil || summary.ClusterScheduling.Allocatable.Resources["cpu"] != "8" {
			t.Fatalf("%s: Capacity did not project its assigned node: %s", user, capacity["summary"])
		}
		requests := summary.ClusterScheduling.ScheduledRequests
		if requests == nil || requests.Certainty != capacityapi.CertaintyExact || requests.Resources == nil || strings.Contains(string(capacity["summary"]), foreignPod) {
			t.Fatalf("%s: unexpected scheduled requests: %s", user, capacity["summary"])
		}
		cpu := requests.Resources["cpu"]
		if (user == tenantA && cpu != "1500m") || (user == tenantB && cpu != "" && cpu != "0") {
			t.Fatalf("%s: scheduled CPU requests = %q", user, cpu)
		}
	}
	allocated := get(tenantA, base+"/api/nodes/"+nodeA+"/allocated")
	var nodeRequests server.NodeAllocatedResponse
	if allocated.Code != http.StatusOK || strings.Contains(allocated.Body.String(), foreignPod) {
		t.Fatalf("allocated leaked its Pod source or failed: %d %s", allocated.Code, allocated.Body)
	}
	check(json.Unmarshal(allocated.Body.Bytes(), &nodeRequests))
	if nodeRequests.Certainty != capacityapi.CertaintyExact || nodeRequests.Requests == nil || (*nodeRequests.Requests)["cpu"] != "1500m" || len(nodeRequests.RequestingPods) != 0 {
		t.Fatalf("allocated did not report the whole-node requests without Pod detail: %s", allocated.Body)
	}
	for _, tc := range []struct {
		user, node string
		pods       int
		cpu        int64
	}{{tenantA, nodeA, 1, 1_500_000_000}, {tenantB, nodeB, 0, 0}} {
		rec := get(tc.user, base+assignedTopNodesPath)
		summary := readAssignedTopNodes(t, rec)
		if summary.Certainty != capacityapi.CertaintyExact || len(summary.Nodes) != 1 || strings.Contains(rec.Body.String(), foreignPod) {
			t.Fatalf("%s 节点列表汇总错误：%s", tc.user, rec.Body)
		}
		row := summary.Nodes[0]
		if row.Name != tc.node || row.PodCount == nil || *row.PodCount != tc.pods || row.CPURequest == nil || *row.CPURequest != tc.cpu {
			t.Fatalf("%s 节点列表数值错误：%s", tc.user, rec.Body)
		}
	}
	if os.Getenv("RADAR_NODES_TEST_REQUIRE_METRICS") == "1" {
		const path = "/api/metrics/top/nodes"
		deadline = time.Now().Add(45 * time.Second)
		for {
			adminTop := get(admin, base+path)
			if adminTop.Code == http.StatusOK && strings.Contains(adminTop.Body.String(), `"observedAt":`) {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("expected actual metrics-server samples for the admin: %d %s", adminTop.Code, adminTop.Body)
			}
			time.Sleep(time.Second)
		}
		for _, user := range []string{tenantA, tenantB} {
			got := get(user, base+path)
			if got.Code != http.StatusOK || strings.TrimSpace(got.Body.String()) != "[]" {
				t.Fatalf("%s received live node metrics: %d %s", user, got.Code, got.Body)
			}
		}
		t.Log("真实 metrics-server 节点样本：超管有数据，两租户列表均为空")
	}

	// 两个 Event 都写入租户 A 可读的 namespace：先证明正常事件能送达，
	// 再确认跨租户的 Node 引用不会从同一列表透出。
	for _, event := range []*corev1.Event{
		{ObjectMeta: metav1.ObjectMeta{Name: prefix + "-workload-event"}, InvolvedObject: corev1.ObjectReference{Kind: "Pod", Namespace: nsA, Name: "spec-workload"}, Message: prefix + "-positive-event"},
		{ObjectMeta: metav1.ObjectMeta{Name: prefix + "-node-event"}, InvolvedObject: corev1.ObjectReference{Kind: "Node", Namespace: nsA, Name: nodeB}, Message: prefix + "-private-node-event"},
	} {
		event.Reason, event.Type, event.Source.Component = "SpecCheck", corev1.EventTypeNormal, "radar-acceptance"
		event.FirstTimestamp, event.LastTimestamp, event.Count = metav1.Now(), metav1.Now(), 1
		_, err := client.CoreV1().Events(nsA).Create(t.Context(), event, metav1.CreateOptions{})
		check(err)
	}
	eventsPath := base + "/api/events"
	deadline = time.Now().Add(15 * time.Second)
	for {
		adminEvents, tenantEvents := get(admin, eventsPath), get(tenantA, eventsPath)
		if adminEvents.Code == http.StatusOK && strings.Contains(adminEvents.Body.String(), prefix+"-private-node-event") &&
			tenantEvents.Code == http.StatusOK && strings.Contains(tenantEvents.Body.String(), prefix+"-positive-event") {
			if strings.Contains(tenantEvents.Body.String(), nodeB) || strings.Contains(tenantEvents.Body.String(), prefix+"-private-node-event") {
				t.Fatalf("tenant received another tenant's Node event: %s", tenantEvents.Body)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("Events positive controls did not arrive: admin=%d %s; tenant=%d %s", adminEvents.Code, adminEvents.Body, tenantEvents.Code, tenantEvents.Body)
		}
		time.Sleep(100 * time.Millisecond)
	}
	connectMCP := func(user string) *mcpsdk.ClientSession {
		_, pat, err := repo.CreateToken(user, "real-node-scope", time.Now().Add(time.Hour))
		check(err)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			r.Header.Set("Authorization", "Bearer "+pat)
			gw.ServeHTTP(w, r)
		}))
		t.Cleanup(server.Close)
		mcpClient := mcpsdk.NewClient(&mcpsdk.Implementation{Name: "tenant-node-spec", Version: "test"}, nil)
		session, err := mcpClient.Connect(t.Context(), &mcpsdk.StreamableClientTransport{Endpoint: server.URL + base + "/mcp"}, nil)
		check(err)
		t.Cleanup(func() { _ = session.Close() })
		return session
	}
	callNodeTool := func(session *mcpsdk.ClientSession, tool string, args map[string]any, wantError bool) string {
		t.Helper()
		args["kind"] = "nodes"
		result, err := session.CallTool(t.Context(), &mcpsdk.CallToolParams{Name: tool, Arguments: args})
		check(err)
		encoded, err := json.Marshal(result)
		check(err)
		if result.IsError != wantError || strings.Contains(string(encoded), "not-for-tenants") {
			t.Fatalf("unexpected MCP %s: %s", tool, encoded)
		}
		return string(encoded)
	}
	readonlyMCP := connectMCP(tenantA)
	callNodeTool(readonlyMCP, "list_resources", map[string]any{}, true)
	callNodeTool(readonlyMCP, "get_resource", map[string]any{"name": nodeA, "context": "none"}, true)
	callNodeTool(readonlyMCP, "get_resource", map[string]any{"name": nodeB, "context": "none"}, true)
	// 同一用户在 A 只有 readonly，在 B 有项目 ops；网页看两边，MCP 只看 B。
	check(repo.SetUserNamespace(tenantB, cluster.Name, nsA, roleReadonly))
	sup.syncClusterRBAC(*gw.clusterRecord(cluster.Name))
	web := get(tenantB, base+"/api/resources/nodes")
	if web.Code != http.StatusOK || !strings.Contains(web.Body.String(), nodeA) || !strings.Contains(web.Body.String(), nodeB) {
		t.Fatalf("mixed-role web Nodes: %d %s", web.Code, web.Body)
	}
	opsMCP := connectMCP(tenantB)
	verifyMCPList := func(wantA bool) {
		t.Helper()
		body := callNodeTool(opsMCP, "list_resources", map[string]any{"include_labels": true}, false)
		if !strings.Contains(body, nodeB) || strings.Contains(body, nodeA) != wantA || strings.Contains(body, nodeUnlabeled) {
			t.Fatalf("mixed-role MCP Nodes: %s", body)
		}
	}
	verifyMCPList(false)
	callNodeTool(opsMCP, "get_resource", map[string]any{"name": nodeA}, true)
	detail := callNodeTool(opsMCP, "get_resource", map[string]any{"name": nodeB, "include": "drain-plan,events,issues", "relationship": "runsOn"}, false)
	if !strings.Contains(detail, nodeB) || !strings.Contains(detail, "contextUnavailable") || strings.Contains(detail, "resourceContext") || strings.Contains(detail, "drainPlan") {
		t.Fatalf("unexpected scoped MCP detail: %s", detail)
	}
	check(repo.SetProjectMember(cluster.Name, project, tenantB, roleReadonly, sourceManual))
	callNodeTool(opsMCP, "list_resources", map[string]any{}, true)
	check(repo.SetProjectMember(cluster.Name, project, tenantB, roleOps, sourceManual))
	sup.syncClusterRBAC(*gw.clusterRecord(cluster.Name))
	verifyMCPList(false)
	labelsPath := "/api/clusters/" + cluster.Name + "/node-labels"
	change := fmt.Sprintf(`{"node":%q,"labels":{"namespace":%q}}`, nodeA, nsB)
	for user, code := range map[string]int{tenantA: 403, admin: 200} {
		if got := doJSON(gw, sessionRequestAs("PUT", labelsPath, user, change)); got.Code != code {
			t.Fatalf("%s label change: %d %s", user, got.Code, got.Body)
		}
	}
	verifyNodes(tenantA, 200, nsA)
	if summary := readAssignedTopNodes(t, get(tenantA, base+assignedTopNodesPath)); len(summary.Nodes) != 0 {
		t.Fatalf("节点改归属后旧租户仍然能读取指标：%+v", summary.Nodes)
	}
	deadline = time.Now().Add(15 * time.Second)
	for {
		got := get(tenantB, base+"/api/resources/nodes/_/"+nodeA)
		if got.Code == http.StatusOK && strings.Contains(got.Body.String(), strconv.Quote(nsB)) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("child informer did not observe the node reassignment: %d %s", got.Code, got.Body)
		}
		time.Sleep(100 * time.Millisecond)
	}
	verifyNodes(tenantB, 200, nsB, nodeA, nodeB)
	verifyMCPList(true)

	t.Run("Kubernetes rejects the live list", func(t *testing.T) {
		// 保留真实 API 地址与 CA，只在临时库的纳管配置中移除凭据。
		// API 必须实际拒绝列表；成功响应与任何网关缓存都不能掩盖故障。
		withoutCredentials, err := clientcmd.Load(config)
		check(err)
		withoutCredentials.AuthInfos[withoutCredentials.Contexts[withoutCredentials.CurrentContext].AuthInfo] = &clientcmdapi.AuthInfo{}
		raw, err := clientcmd.Write(*withoutCredentials)
		check(err)
		unprivileged := cluster
		unprivileged.Kubeconfig = string(raw)
		deniedClient, err := kubeClientFor(unprivileged)
		check(err)
		if _, err := deniedClient.CoreV1().Nodes().List(t.Context(), metav1.ListOptions{}); !apierrors.IsUnauthorized(err) && !apierrors.IsForbidden(err) {
			t.Fatalf("expected the real API server to reject Node LIST without credentials, got %v", err)
		}
		_, err = db.Exec(`UPDATE radar_mc_clusters SET kubeconfig = $1 WHERE name = $2`, unprivileged.Kubeconfig, cluster.Name)
		check(err)
		t.Cleanup(func() {
			if _, err := db.Exec(`UPDATE radar_mc_clusters SET kubeconfig = $1 WHERE name = $2`, cluster.Kubeconfig, cluster.Name); err != nil {
				t.Error(err)
			}
		})
		expireNodeInventory(t, gw, cluster.Name)
		verifyNodes(tenantB, http.StatusServiceUnavailable, "")
	})
	gw.invalidateNodeCache(cluster.Name)
	verifyNodes(tenantB, 200, nsB, nodeA, nodeB)
	t.Run("PostgreSQL grant query fails", func(t *testing.T) {
		_, err := db.Exec(`ALTER TABLE radar_mc_project_namespaces RENAME TO spec_unavailable_project_namespaces`)
		check(err)
		t.Cleanup(func() {
			if _, err := db.Exec(`ALTER TABLE spec_unavailable_project_namespaces RENAME TO radar_mc_project_namespaces`); err != nil {
				t.Error(err)
			}
		})
		if _, err := repo.UserClusters(tenantB); err == nil {
			t.Fatal("expected a real PostgreSQL grant query failure")
		}
		verifyNodes(tenantB, http.StatusForbidden, "")
	})
	verifyNodes(tenantB, 200, nsB, nodeA, nodeB)
	check(repo.RemoveProjectMember(cluster.Name, project, tenantB))
	check(repo.RemoveUserNamespace(tenantB, cluster.Name, nsA))
	verifyNodes(tenantB, 403, "")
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
			name: "topology strips invisible nodes, edges and pod placement", method: "GET", path: "/c/alpha/api/topology", user: bob,
			body:     `{"estimatedNodes":200,"warnings":["private-pod"],"nodes":[{"id":"n1","kind":"Node","name":"node-a","data":{"labels":{"internal":"private-pod"}}},{"id":"n2","kind":"Node","name":"node-b"},{"id":"p1","kind":"Pod","name":"pod-x","data":{"namespace":"shop","nodeName":"node-b"}},{"id":"p2","kind":"Pod","name":"pod-y","data":{"nodeName":"node-a"}},{"id":"p3","kind":"Pod","name":"pod-z","data":{"nodeName":"node-without-vertex"}}],"edges":[{"source":"n1","target":"p1"},{"source":"n2","target":"p1"}]}`,
			wantBody: `{"nodes":[{"id":"n1","kind":"Node","name":"node-a","data":{}},{"id":"p1","kind":"Pod","name":"pod-x","data":{"namespace":"shop"}},{"id":"p2","kind":"Pod","name":"pod-y","data":{"nodeName":"node-a"}},{"id":"p3","kind":"Pod","name":"pod-z","data":{}}],"edges":[{"source":"n1","target":"p1"}]}`,
		},
		{
			name: "admin topology retains pod placement without a node vertex", method: "GET", path: "/c/alpha/api/topology", user: "root@example.com",
			body:     `{"nodes":[{"id":"p1","kind":"Pod","name":"pod-x","data":{"nodeName":"node-b"}}],"edges":[]}`,
			wantBody: `{"nodes":[{"id":"p1","kind":"Pod","name":"pod-x","data":{"nodeName":"node-b"}}],"edges":[]}`,
		},
		{
			name: "vitals recounts the visible fleet", method: "GET", path: "/c/alpha/api/vitals", user: bob,
			body:     `{"nodes":{"total":3,"ready":2,"notReady":1,"cordoned":0,"removing":0,"removingUnhealthy":0},"pods":{"total":9}}`,
			wantBody: `{"nodes":{"total":1,"ready":1,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0},"pods":{"total":9}}`,
		},
		{
			name: "dashboard recounts and removes unscoped pools and node problems", method: "GET", path: "/c/alpha/api/dashboard", user: bob,
			body: `{"resourceCounts":{"nodes":{"total":3,"ready":2,"notReady":1,"cordoned":0,"removing":0,"removingUnhealthy":0}},` +
				`"nodePools":{"poolCount":3,"pools":[{"name":"p1","nodes":[{"name":"node-a"},{"name":"node-b"}]},{"name":"p2","nodes":[{"name":"node-b"}]},{"name":"big"}]},` +
				`"problems":[{"kind":"Node","name":"node-b"},{"kind":"Pod","name":"pod-x"}],` +
				`"recentChanges":[{"kind":"Node","name":"node-a"},{"kind":"Node","name":"node-c"}]}`,
			wantBody: `{"resourceCounts":{"nodes":{"total":1,"ready":1,"notReady":0,"cordoned":0,"removing":0,"removingUnhealthy":0}},` +
				`"problems":[{"kind":"Pod","name":"pod-x"}],` +
				`"recentChanges":[{"kind":"Node","name":"node-a"}]}`,
		},
		{
			name: "resource-counts replaces the Node denial with scoped coverage", method: "GET", path: "/c/alpha/api/resource-counts", user: bob,
			body:     `{"counts":{"Pod":9},"coverage":{},"forbidden":["Node","Secret"],"unavailable":["Node","Job"],"reasons":{"Node":"rbac_denied","Secret":"rbac_denied"}}`,
			wantBody: `{"counts":{"Node":1,"Pod":9},"coverage":{"Node":{"status":"complete","scope":{"type":"cluster"},"read":{"type":"cluster"},"narrowedBy":["user_access"],"gaps":[]}},"forbidden":["Secret"],"unavailable":["Job"],"reasons":{"Secret":"rbac_denied"}}`,
		},
		{
			name: "top nodes rows filtered", method: "GET", path: "/c/alpha/api/metrics/top/nodes", user: bob,
			body: `[{"name":"node-a","cpu":1},{"name":"node-b","cpu":2}]`, wantBody: `[{"name":"node-a","cpu":1}]`,
		},
		{
			name: "search removes hidden hits, raw Node snippets and unscoped totals", method: "GET", path: "/c/alpha/api/search", user: bob,
			body:     `{"hits":[{"kind":"Node","name":"node-b"},{"kind":"Node","name":"node-a","raw":{"annotation":"private-pod"},"snippets":["private-pod"]},{"kind":"Pod","name":"pod-x"}],"total":3,"total_matched":5,"searched":100,"filter_error_sample":"private-pod"}`,
			wantBody: `{"hits":[{"kind":"Node","name":"node-a","score":0},{"kind":"Pod","name":"pod-x"}],"total":2}`,
		},
		{
			name: "node events omit text even for a visible node", method: "GET", path: "/c/alpha/api/events", user: bob,
			body:     `[{"involvedObject":{"kind":"Node","name":"node-b"}},{"involvedObject":{"kind":"Node","name":"node-a"},"message":"private-pod"},{"involvedObject":{"kind":"Pod","name":"pod-x"}}]`,
			wantBody: `[{"involvedObject":{"kind":"Pod","name":"pod-x"}}]`,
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
			if err := gw.filterNodeVisibility(resp, nil); err != nil {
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
	for _, tc := range []struct{ body, encoding string }{
		{"<html>private-pod</html>", ""},
		{`{"hits":[{"kind":"Node","name":"private-pod"}]}`, "gzip"},
	} {
		resp := nodeVisResp("GET", "/c/alpha/api/search", "bob@example.com", tc.body)
		resp.Header.Set("Content-Encoding", tc.encoding)
		if err := gw.filterNodeVisibility(resp, nil); err != nil {
			t.Fatal(err)
		}
		if body, _ := io.ReadAll(resp.Body); resp.StatusCode != http.StatusServiceUnavailable || strings.Contains(string(body), "private-pod") {
			t.Fatalf("unprojectable node surface escaped: %d %s", resp.StatusCode, body)
		}
	}
	// 原身份的非成功响应不涉及管理员代办。
	resp := nodeVisResp("GET", "/c/alpha/api/resources/nodes", "bob@example.com", `{"error":"child says no"}`)
	resp.StatusCode = http.StatusForbidden
	if err := gw.filterNodeVisibility(resp, nil); err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status rewritten: %d", resp.StatusCode)
	}
	// Non-data-plane and unclassified paths pass through.
	for _, path := range []string{"/api/clusters", "/c/alpha/health", "/c/alpha/api/resources/pods"} {
		resp := nodeVisResp("GET", path, "bob@example.com", `{"x":1}`)
		if err := gw.filterNodeVisibility(resp, nil); err != nil {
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
		if err := gw.filterNodeVisibility(resp, nil); err != nil {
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
		if err := gw.filterNodeVisibility(resp, nil); err != nil {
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
		`{"kind":"Node","name":"node-a","diff":{"summary":"private-pod"},"labels":{"owner":"private-project"}}` + "\n" +
		`{"kind":"Node","name":"node-a","source":"k8s_event","message":"private-pod"}` + "\n" +
		`{"kind":"Pod","name":"pod-x"}` + "\n" +
		`{"type":"end","cursor":"c1","message":"private-pod"}` + "\n"
	resp := nodeVisResp("GET", "/c/alpha/api/timeline/events", "bob@example.com", body)
	if err := gw.filterNodeVisibility(resp, nil); err != nil {
		t.Fatal(err)
	}
	out, _ := io.ReadAll(resp.Body)
	want := `{"kind":"Node","name":"node-a"}` + "\n" +
		`{"kind":"Pod","name":"pod-x"}` + "\n" +
		`{"type":"end","cursor":"c1"}` + "\n"
	if string(out) != want {
		t.Fatalf("timeline = %q, want %q", out, want)
	}
	for _, bad := range []string{`{"kind":"Node","name":"private-pod"}`, "not-json: private-pod\n" + body} {
		resp := nodeVisResp("GET", "/c/alpha/api/timeline/events", "bob@example.com", bad)
		if err := gw.filterNodeVisibility(resp, nil); err != nil {
			t.Fatal(err)
		}
		if out, _ := io.ReadAll(resp.Body); resp.StatusCode != http.StatusServiceUnavailable || strings.Contains(string(out), "private-pod") {
			t.Fatalf("bad timeline = %d %q", resp.StatusCode, out)
		}
	}
}

func TestNodeVisibilitySSEFrames(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	const bob = "bob@example.com"
	topo := `{"nodes":[{"id":"n1","kind":"Node","name":"node-a"},{"id":"n2","kind":"Node","name":"node-b"},{"id":"p1","kind":"Pod","name":"pod-x","data":{"nodeName":"node-a"}},{"id":"p2","kind":"Pod","name":"pod-y","data":{"nodeName":"node-without-vertex"}}],"edges":[{"source":"n2","target":"n1"}]}`
	out, keep := gw.filterSSEFrame([]string{"event: topology", "data: " + topo}, "alpha", bob)
	if !keep || strings.Contains(out, "node-b") || strings.Contains(out, "node-without-vertex") || !strings.Contains(out, `"nodeName":"node-a"`) || !strings.Contains(out, `"name":"pod-y"`) || strings.Contains(out, `"edges":[{`) {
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
	visibleWithDiff := []string{"event: k8s_event", `data: {"kind":"Node","name":"node-a","operation":"update","diff":{"summary":"private-pod"}}`}
	if out, keep := gw.filterSSEFrame(visibleWithDiff, "alpha", bob); !keep || !strings.Contains(out, "node-a") || strings.Contains(out, "private-pod") {
		t.Fatalf("visible node frame did not project the change: %q keep=%v", out, keep)
	}
	pod := []string{"event: k8s_event", `data: {"kind":"Pod","name":"pod-x"}`}
	if out, keep := gw.filterSSEFrame(pod, "alpha", bob); !keep || out != strings.Join(pod, "\n")+"\n\n" {
		t.Fatalf("pod frame = %q keep=%v", out, keep)
	}
	// Admin sees the full topology frame.
	if out, keep := gw.filterSSEFrame([]string{"event: topology", "data: " + topo}, "alpha", "root@example.com"); !keep || out != "event: topology\ndata: "+topo+"\n\n" {
		t.Fatalf("admin topology frame = %q keep=%v", out, keep)
	}
	other := []string{"event: heartbeat", `data: {"time":1}`}
	if out, keep := gw.filterSSEFrame(other, "alpha", bob); !keep || out != strings.Join(other, "\n")+"\n\n" {
		t.Fatalf("heartbeat frame = %q keep=%v", out, keep)
	}
	if _, keep := gw.filterSSEFrame([]string{"event: vitals", `data: {"nodes":{"total":3}}`}, "alpha", bob); keep {
		t.Fatal("unclassified cluster summary escaped in a tenant stream")
	}
	status := []string{"event: topology_status", `data: {"requiresNamespaceFilter":true,"crdDiscoveryStatus":"ready","estimatedNodes":300}`}
	if out, keep := gw.filterSSEFrame(status, "alpha", bob); !keep || strings.Contains(out, "estimatedNodes") || !strings.Contains(out, `"requiresNamespaceFilter":true`) {
		t.Fatalf("topology status = %q keep=%v", out, keep)
	}
}

func TestNodeVisibilitySSEStream(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	stream := "event: topology\n" +
		`data: {"nodes":[{"id":"n1","kind":"Node","name":"node-a"},{"id":"n2","kind":"Node","name":"node-b"}],"edges":[{"source":"n2","target":"n1"}]}` + "\n\n" +
		"event: k8s_event\n" + `data: {"kind":"Node","name":"node-b"}` + "\n\n" +
		"event: k8s_event\n" + `data: {"kind":"Node","name":"node-a"}` + "\n\n" +
		"event: heartbeat\n" + `data: {"time":1}` + "\n\n" +
		// A trailing frame without its blank terminator is incomplete: dropped.
		"event: k8s_event\n" + `data: {"kind":"Node","name":"node-a"}`
	resp := nodeVisResp("GET", "/c/alpha/api/events/stream", "bob@example.com", stream)
	if err := gw.filterNodeVisibility(resp, nil); err != nil {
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
	if !strings.Contains(got, "event: heartbeat\n"+`data: {"time":1}`+"\n\n") {
		t.Fatalf("heartbeat frame not verbatim: %s", got)
	}
	if strings.Count(got, "event: k8s_event") != 1 {
		t.Fatalf("incomplete trailing frame not dropped: %s", got)
	}
}

func TestNodeVisibilitySSERefreshesInventoryOnOpenStream(t *testing.T) {
	gw, _, cs := nodeVisGateway(t)
	injectChild(t, gw.sup, "alpha", 1)
	instance := gw.sup.find("alpha")
	upstream, writer := io.Pipe()
	defer writer.Close()
	resp := nodeVisResp("GET", "/c/alpha/api/events/stream", "bob@example.com", "")
	resp.Body = upstream
	if err := gw.filterNodeVisibility(resp, instance); err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	reader := bufio.NewReader(resp.Body)
	const heartbeat = "event: heartbeat\ndata: {\"time\":1}\n\n"
	assertFrame := func(topology, visible bool) {
		t.Helper()
		go func() {
			_, _ = io.WriteString(writer, "event: topology\ndata: "+`{"nodes":[{"id":"p1","kind":"Pod","name":"pod-x","data":{"nodeName":"node-a","namespace":"shop"}}],"edges":[]}`+"\n\n"+heartbeat)
		}()
		var out strings.Builder
		for !strings.HasSuffix(out.String(), heartbeat) {
			line, err := reader.ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			out.WriteString(line)
		}
		frame := out.String()
		if !topology {
			if frame != heartbeat {
				t.Fatalf("归属刷新失败应丢弃拓扑帧：%s", frame)
			}
			return
		}
		if got := strings.Contains(frame, `"nodeName":"node-a"`); got != visible || !strings.Contains(frame, `"name":"pod-x"`) || !strings.Contains(frame, `"namespace":"shop"`) {
			t.Fatalf("Pod 的节点引用可见性 = %v，预期 %v；帧：%s", got, visible, frame)
		}
	}
	assertFrame(true, true)
	node, err := cs.CoreV1().Nodes().Get(t.Context(), "node-a", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	node.Labels[nodeNamespaceLabel] = "other"
	if _, err := cs.CoreV1().Nodes().Update(t.Context(), node, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	assertFrame(true, true)
	expireNodeInventory(t, gw, "alpha")
	assertFrame(true, false)
	node.Labels[nodeNamespaceLabel] = "shop"
	if _, err := cs.CoreV1().Nodes().Update(t.Context(), node, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	expireNodeInventory(t, gw, "alpha")
	assertFrame(true, true)
	cs.PrependReactor("list", "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("inventory unavailable")
	})
	expireNodeInventory(t, gw, "alpha")
	assertFrame(false, false)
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
	injectChild(t, gw.sup, "alpha", port)
	proxy := gw.proxyFor(gw.sup.find("alpha"))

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

func TestAssignedReadsWithoutChildOverlay(t *testing.T) {
	gw, _, client := nodeVisGateway(t)
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	node, err := client.CoreV1().Nodes().Get(ctx, "node-a", metav1.GetOptions{})
	check(err)
	node.UID = "ua"
	node.Annotations = map[string]string{"not-for-tenants": "hidden"}
	node.Status.Allocatable = corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("8"), "nvidia.com/gpu": resource.MustParse("4")}
	_, err = client.CoreV1().Nodes().Update(ctx, node, metav1.UpdateOptions{})
	check(err)
	vk := mkTestNode("node-virtual", "shop", true, false)
	vk.Labels[vkTypeLabel], vk.UID = vkTypeValue, "virtual"
	_, err = client.CoreV1().Nodes().Create(ctx, vk, metav1.CreateOptions{})
	check(err)
	_, err = client.CoreV1().Pods("foreign").Create(ctx, &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "private-pod"},
		Spec: corev1.PodSpec{NodeName: "node-a", Containers: []corev1.Container{{Name: "work", Resources: corev1.ResourceRequirements{
			Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("1500m"), "nvidia.com/gpu": resource.MustParse("1")},
		}}}},
	}, metav1.CreateOptions{})
	check(err)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/c/alpha/api/dashboard" {
			t.Errorf("assigned read unexpectedly reached Explorer: %s", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"resourceCounts":{"nodes":{"total":3}},"nodePools":{"pools":[{"name":"unscoped-pool"}]}}`)
	}))
	t.Cleanup(upstream.Close)
	u, _ := url.Parse(upstream.URL)
	port, _ := strconv.Atoi(u.Port())
	injectChild(t, gw.sup, "alpha", port)
	get := func(path string, status int, contains string) {
		t.Helper()
		r := sessionRequestAs(http.MethodGet, "/c/alpha"+path, "bob@example.com", "")
		r.Header.Set("X-Forwarded-User", "root@example.com")
		got := doJSON(gw, r)
		body := got.Body.String()
		if got.Code != status || !strings.Contains(body, contains) {
			t.Fatalf("%s: %d %s", path, got.Code, body)
		}
		for _, hidden := range []string{"not-for-tenants", "node-b", "node-virtual", "private-pod", "foreign", "unscoped-pool"} {
			if strings.Contains(body, hidden) {
				t.Fatalf("%s leaked %s: %s", path, hidden, body)
			}
		}
	}
	get("/api/resources/NoDe", 200, `"narrowedBy":["user_access"]`)
	get("/api/resources/nodes/_/node-a", 200, `"uid":"ua"`)
	get("/api/nodes/node-a/allocated", 200, `"cpu":"1500m"`)
	get("/api/capacity", 200, `"cpu":"1500m"`)
	get("/api/capacity/demand", 200, `assigned_subview_unavailable`)
	get("/api/gpus/workspace?view=sidebar", 200, `"discovered":true`)
	get("/api/gpus/workspace", 200, `nvidia.com/gpu`)
	get("/api/gpus/devices", 200, `"deviceInventory":{"state":"uncached"}`)
	get("/api/gpus/advisories", 503, "unavailable")
	get("/api/dashboard", 200, `"total":1`)
	get("/api/resources/nodes/_/node-b", 404, "Node not found")
	get("/api/nodes/node-virtual/allocated", 404, "Node not found")
	get("/api/gateway-internal/node-read", 404, "")
	client.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("private-pod: source unavailable")
	})
	get("/api/nodes/node-a/allocated", 200, `"certainty":"unknown"`)
	node.Labels[nodeNamespaceLabel] = "other"
	_, err = client.CoreV1().Nodes().Update(ctx, node, metav1.UpdateOptions{})
	check(err)
	get("/api/resources/nodes/_/node-a", 404, "Node not found")
}

func TestMCPNodeScopeTracksEffectiveProjectOps(t *testing.T) {
	gw, repo, cs := nodeVisGateway(t)
	const user = "bob@example.com"
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"node-a", "node-b"} {
		n, err := cs.CoreV1().Nodes().Get(ctx, name, metav1.GetOptions{})
		check(err)
		n.UID = types.UID(name + "-uid")
		_, err = cs.CoreV1().Nodes().Update(ctx, n, metav1.UpdateOptions{})
		check(err)
	}
	vk := mkTestNode("node-vk", "shop", true, false)
	vk.UID, vk.Labels[vkTypeLabel] = "vk-uid", vkTypeValue
	_, err := cs.CoreV1().Nodes().Create(ctx, vk, metav1.CreateOptions{})
	check(err)
	check(repo.CreateProject("alpha", "shop-project", ""))
	check(repo.SetProjectNamespace("alpha", "shop-project", "shop"))
	check(repo.SetUserNamespace(user, "alpha", "other", roleReadonly))
	_, err = cs.CoreV1().Namespaces().Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{
		Name: "shop", Labels: map[string]string{psaEnforceLabel: psaBaseline},
	}}, metav1.CreateOptions{})
	check(err)
	injectChild(t, gw.sup, "alpha", 1)
	_, pat, err := repo.CreateToken(user, "node scope", time.Now().Add(time.Hour))
	check(err)
	call := func(wantScope bool) {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, "/c/alpha/mcp-readonly", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_resources","arguments":{"kind":"nodes"}}}`))
		r.Header.Set("Authorization", "Bearer "+pat)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Accept", "application/json, text/event-stream")
		r.Header.Set("X-Forwarded-User", "root@example.com")
		got := doJSON(gw, r)
		value := got.Body.String()
		if got.Code != http.StatusOK || strings.Contains(value, `"isError":true`) == wantScope ||
			strings.Contains(value, "node-a") != wantScope || strings.Contains(value, "node-b") || strings.Contains(value, "node-vk") {
			t.Fatalf("MCP 状态 %d，授权预期 %t: %s", got.Code, wantScope, value)
		}
	}
	call(false)
	check(repo.SetProjectMember("alpha", "shop-project", user, roleOps, sourceManual))
	call(false)
	_, err = cs.RbacV1().RoleBindings("shop").Create(ctx, &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: opsBindingName, Labels: map[string]string{managedByLabel: managedByValue}},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "edit"},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: user}},
	}, metav1.CreateOptions{})
	check(err)
	call(true)
	check(repo.SetProjectMember("alpha", "shop-project", user, roleReadonly, sourceManual))
	call(false)
	check(repo.SetProjectMember("alpha", "shop-project", user, roleOps, sourceManual))
	call(true)
	ns, err := cs.CoreV1().Namespaces().Get(ctx, "shop", metav1.GetOptions{})
	check(err)
	delete(ns.Labels, psaEnforceLabel)
	_, err = cs.CoreV1().Namespaces().Update(ctx, ns, metav1.UpdateOptions{})
	check(err)
	call(false)
}

func TestProjectNodeActionsAuthorizeCurrentTarget(t *testing.T) {
	gw, repo, client := nodeVisGateway(t)
	const bob, eve = "bob@example.com", "eve@example.com"
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	n, err := client.CoreV1().Nodes().Get(ctx, "node-a", metav1.GetOptions{})
	check(err)
	n.UID = "ua"
	_, err = client.CoreV1().Nodes().Update(ctx, n, metav1.UpdateOptions{})
	check(err)
	_, err = client.CoreV1().Namespaces().Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{
		Name: "shop", Labels: map[string]string{psaEnforceLabel: psaBaseline},
	}}, metav1.CreateOptions{})
	check(err)
	check(repo.CreateProject("alpha", "first", ""))
	check(repo.SetProjectNamespace("alpha", "first", "shop"))
	check(repo.CreateProject("alpha", "second", ""))
	check(repo.SetProjectNamespace("alpha", "second", "shop"))
	check(repo.SetProjectMember("alpha", "second", eve, roleOps, sourceManual))
	_, err = repo.RecordLogin(eve, nil, nil)
	check(err)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/c/alpha/api/connection" {
			t.Errorf("project action unexpectedly proxied: %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
			return
		}
		_, _ = io.WriteString(w, `{"state":"connected","context":"ctx-alpha","connectionId":"fixture"}`)
	}))
	t.Cleanup(upstream.Close)
	u, _ := url.Parse(upstream.URL)
	port, _ := strconv.Atoi(u.Port())
	injectChild(t, gw.sup, "alpha", port)
	call := func(user, action, uid, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := sessionRequestAs(http.MethodPost, "/c/alpha/api/nodes/node-a/"+action, user, body)
		r.Header.Set(projectNodeUIDHeader, uid)
		r.Header.Set("X-Radar-Connection", "fixture")
		got := doJSON(gw, r)
		if got.Code != status {
			t.Fatalf("%s %s: got %d, want %d: %s", user, action, got.Code, status, got.Body)
		}
		return got
	}
	call(bob, "drain-plan", "ua", `{}`, http.StatusForbidden)
	check(repo.SetUserNamespace(bob, "alpha", "shop", roleOps))
	call(bob, "drain-plan", "ua", `{}`, http.StatusForbidden)
	check(repo.SetProjectMember("alpha", "first", bob, roleOps, sourceManual))
	call(bob, "drain-plan", "ua", `{}`, http.StatusForbidden)
	_, err = client.RbacV1().RoleBindings("shop").Create(ctx, &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: opsBindingName, Labels: map[string]string{managedByLabel: managedByValue}},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "edit"},
		Subjects: []rbacv1.Subject{
			{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: bob},
			{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: eve},
		},
	}, metav1.CreateOptions{})
	check(err)
	for _, user := range []string{bob, eve} {
		call(user, "drain-plan", "ua", `{}`, http.StatusOK)
	}
	call(bob, "cordon", "ua", ``, http.StatusOK)
	call(eve, "uncordon", "ua", ``, http.StatusOK)
	call(bob, "project-metadata", "ua", `{"labels":{"business.example/cost":"a"},"taints":[{"key":"work.example/dedicated","value":"shop","effect":"NoSchedule"}]}`, http.StatusOK)
	n, err = client.CoreV1().Nodes().Get(ctx, "node-a", metav1.GetOptions{})
	check(err)
	if len(n.Spec.Taints) != 1 || n.Spec.Taints[0].Value != "shop" {
		t.Fatalf("业务污点没有添加：%+v", n.Spec.Taints)
	}
	call(eve, "project-metadata", "ua", `{"taints":[{"key":"work.example/dedicated","value":"next","effect":"NoSchedule"}]}`, http.StatusOK)
	n, err = client.CoreV1().Nodes().Get(ctx, "node-a", metav1.GetOptions{})
	check(err)
	if len(n.Spec.Taints) != 1 || n.Spec.Taints[0].Value != "next" {
		t.Fatalf("业务污点没有覆盖：%+v", n.Spec.Taints)
	}
	call(bob, "project-metadata", "ua", `{"taints":[{"key":"work.example/dedicated","value":null,"effect":"NoSchedule"}]}`, http.StatusOK)
	for _, key := range []string{"namespace", "kubernetes.io/os", "node.kubernetes.io/not-ready", "agentpool", "eks.amazonaws.com/nodegroup", "karpenter.sh/nodepool", "type"} {
		for _, value := range []string{`"new"`, `"other"`, `null`} {
			call(bob, "project-metadata", "ua", fmt.Sprintf(`{"labels":{%q:%s}}`, key, value), http.StatusBadRequest)
			call(bob, "project-metadata", "ua", fmt.Sprintf(`{"taints":[{"key":%q,"value":%s,"effect":"NoExecute"}]}`, key, value), http.StatusBadRequest)
		}
	}
	for _, payload := range []string{
		`{"labels":{"namespace":"other"}}`, `{"labels":{"kubernetes.io/os":null}}`,
		`{"taints":[{"key":"node.kubernetes.io/not-ready","value":null,"effect":"NoExecute"}]}`,
		`{"labels":{"business.example/cost":"b"},"spec":{}}`,
	} {
		call(bob, "project-metadata", "ua", payload, http.StatusBadRequest)
	}
	n, err = client.CoreV1().Nodes().Get(ctx, "node-a", metav1.GetOptions{})
	check(err)
	if n.Spec.Unschedulable || n.Labels["business.example/cost"] != "a" || n.Labels[nodeNamespaceLabel] != "shop" || len(n.Spec.Taints) != 0 {
		t.Fatalf("unexpected node after project actions: %+v", n)
	}
	call(bob, "drain", "previous-uid", `{}`, http.StatusConflict)
	// Bob 和 Eve 属于不同项目，两人都能执行同一共享节点的 Drain。
	call(bob, "drain", "ua", `{}`, http.StatusOK)
	call(eve, "uncordon", "ua", ``, http.StatusOK)
	n, err = client.CoreV1().Nodes().Get(ctx, "node-a", metav1.GetOptions{})
	check(err)
	n.Labels[nodeNamespaceLabel] = "other"
	n, err = client.CoreV1().Nodes().Update(ctx, n, metav1.UpdateOptions{})
	check(err)
	call(bob, "drain", "ua", `{}`, http.StatusNotFound)
	call(bob, "project-metadata", "ua", `{"labels":{"business.example/cost":"b"}}`, http.StatusNotFound)
	n.Labels[nodeNamespaceLabel] = "shop"
	n.Labels[vkTypeLabel] = vkTypeValue
	n, err = client.CoreV1().Nodes().Update(ctx, n, metav1.UpdateOptions{})
	check(err)
	call(bob, "cordon", "ua", ``, http.StatusNotFound)
	delete(n.Labels, vkTypeLabel)
	_, err = client.CoreV1().Nodes().Update(ctx, n, metav1.UpdateOptions{})
	check(err)
	var bindingUnavailable atomic.Bool
	client.PrependReactor("get", "rolebindings", func(k8stesting.Action) (bool, runtime.Object, error) {
		if bindingUnavailable.Load() {
			return true, nil, errors.New("private binding credentials unavailable")
		}
		return false, nil, nil
	})
	bindingUnavailable.Store(true)
	if got := call(bob, "drain", "ua", `{}`, http.StatusServiceUnavailable); strings.Contains(got.Body.String(), "private binding credentials") {
		t.Fatalf("授权查询错误原文泄露：%s", got.Body)
	}
	bindingUnavailable.Store(false)
	check(repo.SetProjectMember("alpha", "first", bob, roleReadonly, sourceManual))
	call(bob, "drain", "ua", `{}`, http.StatusForbidden)
	ns, err := client.CoreV1().Namespaces().Get(ctx, "shop", metav1.GetOptions{})
	check(err)
	delete(ns.Labels, psaEnforceLabel)
	_, err = client.CoreV1().Namespaces().Update(ctx, ns, metav1.UpdateOptions{})
	check(err)
	call(eve, "drain", "ua", `{}`, http.StatusForbidden)

	// 显式豁免让已有有效绑定通过；生产集群仍沿用原生节点动作语义。
	rec := *gw.clusterRecord("alpha")
	rec.OpsPSAExempt, rec.Production, rec.ConfirmPolicy = true, true, "dual"
	check(repo.UpdateCluster(rec))
	for _, pod := range []corev1.Pod{
		{ObjectMeta: metav1.ObjectMeta{Namespace: "outside", Name: "private-work", UID: "private-uid"}, Spec: corev1.PodSpec{
			NodeName: "node-a", Volumes: []corev1.Volume{{Name: "scratch", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}},
		}, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
		{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "same-node", UID: "shop-uid"}, Spec: corev1.PodSpec{NodeName: "node-a"}, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
	} {
		_, err := client.CoreV1().Pods(pod.Namespace).Create(ctx, &pod, metav1.CreateOptions{})
		check(err)
	}
	client.PrependReactor("list", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
		if action.GetNamespace() != "" || action.(k8stesting.ListAction).GetListRestrictions().Fields.String() != "spec.nodeName=node-a" {
			t.Errorf("原生 Drain 的 Pod 列表范围错误：%+v", action)
		}
		return false, nil, nil
	})
	client.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, runtime.Object, error) {
		if action.GetSubresource() != "eviction" {
			return false, nil, nil
		}
		eviction := action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction)
		if eviction.DeleteOptions == nil || eviction.DeleteOptions.Preconditions == nil || eviction.DeleteOptions.Preconditions.UID == nil ||
			eviction.DeleteOptions.GracePeriodSeconds == nil || *eviction.DeleteOptions.GracePeriodSeconds != 7 {
			t.Errorf("Eviction 未保留 UID 和宽限期：%+v", eviction.DeleteOptions)
		}
		// 模拟 API 接受 Eviction、kubelet 使 Pod 离场；不调用 client 的 Pod DELETE。
		return true, &metav1.Status{Status: metav1.StatusSuccess}, client.Tracker().Delete(corev1.SchemeGroupVersion.WithResource("pods"), eviction.Namespace, eviction.Name)
	})
	for _, action := range []string{"drain-plan", "drain"} {
		got := call(eve, action, "ua", `{"force":true,"deleteEmptyDirData":true,"gracePeriodSeconds":7,"timeout":5}`, http.StatusOK)
		for _, hidden := range []string{"outside", "private-work", "private-uid", "same-node", "shop-uid"} {
			if strings.Contains(got.Body.String(), hidden) {
				t.Fatalf("%s 返回未授权 Pod 明细：%s", action, got.Body)
			}
		}
		var data struct {
			HiddenPods int `json:"hiddenPods"`
			Risk       int `json:"emptyDirAtRiskCount"`
			Summary    struct {
				Evict int `json:"evict"`
			} `json:"summary"`
			Counts  map[string]int `json:"counts"`
			Waited  bool           `json:"waitedForDeletion"`
			Outcome string         `json:"outcome"`
		}
		check(json.Unmarshal(got.Body.Bytes(), &data))
		if action == "drain-plan" && (data.HiddenPods != 2 || data.Risk != 1 || data.Summary.Evict != 2) {
			t.Fatalf("预览匿名汇总错误：%s", got.Body)
		}
		if action == "drain" && (!data.Waited || data.Outcome != "complete" || data.Counts["accepted"] != 2 || len(data.Counts) != 5) {
			t.Fatalf("执行匿名汇总错误：%s", got.Body)
		}
	}
	evicted := map[string]types.UID{}
	for _, action := range client.Actions() {
		if action.Matches("delete", "pods") {
			t.Fatal("Drain 不应直接删除 Pod")
		}
		if action.Matches("create", "pods") && action.GetSubresource() == "eviction" {
			eviction := action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction)
			if opts := eviction.DeleteOptions; opts != nil && opts.Preconditions != nil && opts.Preconditions.UID != nil {
				evicted[eviction.Namespace+"/"+eviction.Name] = *opts.Preconditions.UID
			}
		}
	}
	if !reflect.DeepEqual(evicted, map[string]types.UID{"outside/private-work": "private-uid", "shop/same-node": "shop-uid"}) {
		t.Fatalf("Eviction 对象错误：%+v", evicted)
	}
	requests, err := repo.ListApplyRequests("")
	check(err)
	if len(requests) != 0 {
		t.Fatalf("生产 dual 的 Drain 不应进入资源写入审批：%+v", requests)
	}
}

func TestProjectNodeDebugGateway(t *testing.T) {
	gw, repo, client := nodeVisGateway(t)
	const user, admin = "bob@example.com", "root@example.com"
	const nodePath = "/c/alpha/api/nodes/node-a/"
	const execPath = "/c/alpha/api/pods/shop/example/exec"
	const legacyKey, legacyBinding = "X-Radar-Mc-Node-Debug-Key", "X-Radar-Mc-Node-Debug-Binding"
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err := repo.RecordLogin(admin, nil, nil)
	check(err)
	check(repo.CreateProject("alpha", "store", ""))
	check(repo.SetProjectNamespace("alpha", "store", "shop"))
	check(repo.SetProjectMember("alpha", "store", user, roleOps, sourceManual))
	n, err := client.CoreV1().Nodes().Get(t.Context(), "node-a", metav1.GetOptions{})
	check(err)
	n.UID = "node-uid"
	_, err = client.CoreV1().Nodes().Update(t.Context(), n, metav1.UpdateOptions{})
	check(err)
	_, err = client.CoreV1().Namespaces().Create(t.Context(), &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{
		Name: "shop", Labels: map[string]string{psaEnforceLabel: psaBaseline},
	}}, metav1.CreateOptions{})
	check(err)
	_, err = client.RbacV1().RoleBindings("shop").Create(t.Context(), &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: opsBindingName, Labels: map[string]string{managedByLabel: managedByValue}},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "edit"},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: user}},
	}, metav1.CreateOptions{})
	check(err)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(r.Cookies()) != 0 || r.Header.Get(legacyKey) != "" || r.Header.Get(legacyBinding) != "" {
			t.Error("原版 Explorer 不应收到 Gateway 会话或旧代办头")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET " + execPath:
			if r.Header.Get("X-Forwarded-User") != user {
				t.Error("普通 Pod exec 未使用调用者身份")
			}
			http.Error(w, "ordinary Explorer response", http.StatusForbidden)
		case "POST " + nodePath + "debug":
			if r.Header.Get("X-Forwarded-User") != admin {
				t.Error("仅超管的原生 Node Debug 可到达 Explorer")
			}
			http.Error(w, "native admission response", http.StatusForbidden)
		default:
			t.Errorf("意外转发至 %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(upstream.Close)
	u, err := url.Parse(upstream.URL)
	check(err)
	port, err := strconv.Atoi(u.Port())
	check(err)
	injectChild(t, gw.sup, "alpha", port)
	call := func(method, path, username string, status int, contains string) string {
		t.Helper()
		r := sessionRequestAs(method, path, username, "")
		r.Header.Set(projectNodeUIDHeader, "node-uid")
		r.Header.Set(legacyKey, "fixture")
		r.Header.Set(legacyBinding, "fixture")
		got := doJSON(gw, r)
		body := got.Body.String()
		if got.Code != status || !strings.Contains(body, contains) {
			t.Fatalf("%s %s: %d %s", method, path, got.Code, body)
		}
		return body
	}
	caps := call(http.MethodGet, nodePath+"project-capabilities", user, http.StatusOK, `"drain":true`)
	if strings.Contains(caps, `"debug"`) {
		t.Fatalf("项目 ops 不应获得 Debug 能力：%s", caps)
	}
	call(http.MethodPost, nodePath+"debug", user, http.StatusForbidden, "Project node Debug is unavailable")
	for _, username := range []string{user, admin} {
		call(http.MethodGet, nodePath+"project-debug-exec", username, http.StatusNotFound, "")
	}
	call(http.MethodPost, nodePath+"debug", admin, http.StatusForbidden, "native admission response")
	call(http.MethodGet, execPath, user, http.StatusForbidden, "ordinary Explorer response")
}

func TestNodeSurfaceClassification(t *testing.T) {
	cases := []struct {
		path    string
		surface nodeSurface
	}{
		{"/c/alpha/api/resources/nodes", nodeSurfaceList},
		{"/c/alpha/api/resources/nodes/_/node-a", nodeSurfaceDetail},
		{"/c/alpha/api/resources/NoDe", nodeSurfaceList},
		{"/c/alpha/api/resources/NODES/_/node-a", nodeSurfaceDetail},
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
	if got := classifiedNodeSurface("/api/resources/Node", "example.com"); got != nodeSurfaceNone {
		t.Fatalf("CRD misidentified as core Node: %d", got)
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
