package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http/httptest"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
)

func TestValidateACKWeights(t *testing.T) {
	for _, c := range []struct{ cpu, memory float64 }{
		{1, 0}, {0, 1}, {0.6, 0.4}, {0.5, 0.5},
	} {
		if err := validateACKWeights(c.cpu, c.memory); err != nil {
			t.Errorf("validateACKWeights(%v,%v) = %v", c.cpu, c.memory, err)
		}
	}
	for _, c := range []struct{ cpu, memory float64 }{
		{math.NaN(), 0}, {0, math.Inf(1)},
		{-0.1, 1.1}, {1.2, -0.2},
		{0.6, 0.6}, {0.2, 0.2}, // sums ≠ 1
		{0, 0},
	} {
		if err := validateACKWeights(c.cpu, c.memory); err == nil {
			t.Errorf("validateACKWeights(%v,%v) accepted", c.cpu, c.memory)
		}
	}
}

func TestIsClusterCostWeightsPath(t *testing.T) {
	if !isClusterCostWeightsPath("alpha/cost-weights") {
		t.Fatal("cost-weights tail not recognized")
	}
	for _, rest := range []string{"alpha", "alpha/child-params", "alpha/cost-weights/extra", "/cost-weights"} {
		if isClusterCostWeightsPath(rest) {
			t.Errorf("isClusterCostWeightsPath(%q) accepted", rest)
		}
	}
}

// mkAdapterDeployment builds the adapter Deployment fixture with one
// container carrying the given args.
func mkAdapterDeployment(containerName string, args ...string) *appsv1.Deployment {
	return &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: ackAdapterName, Namespace: ackCostNamespace},
		Spec: appsv1.DeploymentSpec{Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{
			Name: containerName,
			Args: args,
		}}}}},
	}
}

func TestPatchACKCostWeights(t *testing.T) {
	ctx := context.Background()
	t.Run("replaces the arg, keeps the rest", func(t *testing.T) {
		cs := fake.NewSimpleClientset(mkAdapterDeployment(ackAdapterName,
			"--v=2", `--cost-weights={"cpu":"1.0","memory":"0.0"}`, "--leader-elect"))
		if err := patchACKCostWeights(ctx, cs, 0.6, 0.4); err != nil {
			t.Fatal(err)
		}
		deploy, err := cs.AppsV1().Deployments(ackCostNamespace).Get(ctx, ackAdapterName, metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		args := deploy.Spec.Template.Spec.Containers[0].Args
		want := []string{"--v=2", `--cost-weights={"cpu":"0.60","memory":"0.40"}`, "--leader-elect"}
		if len(args) != len(want) {
			t.Fatalf("args = %v", args)
		}
		for i := range want {
			if args[i] != want[i] {
				t.Fatalf("args = %v, want %v", args, want)
			}
		}
	})
	t.Run("appends when the arg is absent", func(t *testing.T) {
		cs := fake.NewSimpleClientset(mkAdapterDeployment(ackAdapterName, "--v=2"))
		if err := patchACKCostWeights(ctx, cs, 0, 1); err != nil {
			t.Fatal(err)
		}
		deploy, _ := cs.AppsV1().Deployments(ackCostNamespace).Get(ctx, ackAdapterName, metav1.GetOptions{})
		args := deploy.Spec.Template.Spec.Containers[0].Args
		if len(args) != 2 || args[1] != `--cost-weights={"cpu":"0.00","memory":"1.00"}` {
			t.Fatalf("args = %v", args)
		}
	})
	t.Run("finds the container by arg even under another name", func(t *testing.T) {
		cs := fake.NewSimpleClientset(mkAdapterDeployment("custom-name", `--cost-weights={"cpu":"1.0","memory":"0.0"}`))
		if err := patchACKCostWeights(ctx, cs, 0.5, 0.5); err != nil {
			t.Fatal(err)
		}
		deploy, _ := cs.AppsV1().Deployments(ackCostNamespace).Get(ctx, ackAdapterName, metav1.GetOptions{})
		if deploy.Spec.Template.Spec.Containers[0].Args[0] != `--cost-weights={"cpu":"0.50","memory":"0.50"}` {
			t.Fatalf("args = %v", deploy.Spec.Template.Spec.Containers[0].Args)
		}
	})
	t.Run("not installed", func(t *testing.T) {
		err := patchACKCostWeights(ctx, fake.NewSimpleClientset(), 1, 0)
		if err == nil || !strings.Contains(err.Error(), "not installed") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("no matching container", func(t *testing.T) {
		cs := fake.NewSimpleClientset(mkAdapterDeployment("sidecar", "--v=2"))
		err := patchACKCostWeights(ctx, cs, 1, 0)
		if err == nil || !strings.Contains(err.Error(), "container not found") {
			t.Fatalf("err = %v", err)
		}
	})
}

// ── 调度水位推荐（ACK 文档推荐权重公式）─────────────────────────

func mkNode(name, cpu, mem string) *corev1.Node {
	return &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Status: corev1.NodeStatus{Capacity: corev1.ResourceList{
			corev1.ResourceCPU:    resource.MustParse(cpu),
			corev1.ResourceMemory: resource.MustParse(mem),
		}},
	}
}

func mkPod(name, phase, cpu, mem string) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default"},
		Spec: corev1.PodSpec{Containers: []corev1.Container{{
			Name: "main",
			Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
				corev1.ResourceCPU:    resource.MustParse(cpu),
				corev1.ResourceMemory: resource.MustParse(mem),
			}},
		}}},
		Status: corev1.PodStatus{Phase: corev1.PodPhase(phase)},
	}
}

func TestACKRecommendWeights(t *testing.T) {
	ctx := context.Background()
	// 10 核 / 20Gi 容量；请求 4 核 / 16Gi → 水位 0.4 / 0.8 → 权重 1/3、2/3。
	cs := fake.NewSimpleClientset(
		mkNode("a", "5", "10Gi"), mkNode("b", "5", "10Gi"),
		mkPod("p1", "Running", "2", "8Gi"), mkPod("p2", "Pending", "2", "8Gi"),
		mkPod("done", "Succeeded", "4", "8Gi"), // 终态 Pod 不计
	)
	rec := ackRecommendWeights(ctx, cs)
	if rec == nil {
		t.Fatal("recommendation = nil")
	}
	if rec.CPULevel != 0.4 || rec.MemoryLevel != 0.8 || rec.Nodes != 2 || rec.Pods != 2 {
		t.Fatalf("levels/counts = %+v", rec)
	}
	if math.Abs(rec.CPU-1.0/3) > 1e-4 || math.Abs(rec.Memory-2.0/3) > 1e-4 {
		t.Fatalf("weights = %v/%v, want 1/3, 2/3", rec.CPU, rec.Memory)
	}

	// 单边请求：水位 0.4/0 → 推荐 100% CPU。
	cs = fake.NewSimpleClientset(mkNode("a", "10", "20Gi"), mkPod("p1", "Running", "4", "0"))
	rec = ackRecommendWeights(ctx, cs)
	if rec == nil || rec.CPU != 1 || rec.Memory != 0 {
		t.Fatalf("one-sided recommendation = %+v", rec)
	}

	// 无容量 / 无请求：不可算 → nil。
	if ackRecommendWeights(ctx, fake.NewSimpleClientset(mkPod("p1", "Running", "1", "1Gi"))) != nil {
		t.Fatal("no nodes must yield nil")
	}
	if ackRecommendWeights(ctx, fake.NewSimpleClientset(mkNode("a", "4", "8Gi"))) != nil {
		t.Fatal("no pods must yield nil")
	}

	// 虚拟节点虚假容量不进分母：库存计数保留，容量只算真实节点，
	// 与 correctVirtualCapacity 同边界（ECI Pod 请求仍计入）。
	vk := mkNode("vk", "1000", "2Ti")
	vk.Labels = map[string]string{"type": "virtual-kubelet"}
	cs = fake.NewSimpleClientset(mkNode("a", "10", "20Gi"), vk, mkPod("p1", "Running", "4", "16Gi"))
	rec = ackRecommendWeights(ctx, cs)
	if rec == nil || rec.CPULevel != 0.4 || rec.MemoryLevel != 0.8 || rec.Nodes != 2 || rec.VirtualNodes != 1 {
		t.Fatalf("virtual-node recommendation = %+v", rec)
	}
	if rec.CPUCapacity != 10 || rec.CPURequest != 4 || rec.MemoryCapacity != 20*1024*1024*1024 {
		t.Fatalf("totals = %+v", rec)
	}
}

func TestPodEffectiveRequest(t *testing.T) {
	pod := mkPod("p", "Running", "1", "2Gi")
	pod.Spec.Containers = append(pod.Spec.Containers, corev1.Container{
		Name: "sidecar",
		Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
			corev1.ResourceCPU:    resource.MustParse("500m"),
			corev1.ResourceMemory: resource.MustParse("1Gi"),
		}},
	})
	// init 容器大于容器和时取 init（调度器口径）。
	pod.Spec.InitContainers = []corev1.Container{{
		Name: "init",
		Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
			corev1.ResourceCPU:    resource.MustParse("3"),
			corev1.ResourceMemory: resource.MustParse("1Gi"),
		}},
	}}
	cpu, mem := podEffectiveRequest(pod)
	if cpu != 3 || mem != 3*1024*1024*1024 {
		t.Fatalf("effective request = %v/%v, want 3 cores / 3Gi", cpu, mem)
	}
}

func TestCostWeightsAPIAuth(t *testing.T) {
	gw, sup, _ := grantsAPITest(t)

	if rec := doJSON(gw, httptest.NewRequest("GET", "/api/clusters/alpha/cost-weights", nil)); rec.Code != 401 {
		t.Fatalf("anonymous code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/cost-weights", "bob@example.com", "")); rec.Code != 403 {
		t.Fatalf("non-admin get code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/cost-weights", "bob@example.com", `{"cpu":0.6,"memory":0.4}`)); rec.Code != 403 {
		t.Fatalf("non-admin put code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/cost-weights", "alice@example.com", "")); rec.Code != 405 {
		t.Fatalf("post code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/ghost/cost-weights", "alice@example.com", "")); rec.Code != 404 {
		t.Fatalf("unknown cluster code = %d", rec.Code)
	}
	// Cross-origin admin write is refused (CSRF).
	r := sessionRequestAs("PUT", "/api/clusters/alpha/cost-weights", "alice@example.com", `{"cpu":0.6,"memory":0.4}`)
	r.Header.Set("Origin", "http://evil.example.com")
	if rec := doJSON(gw, r); rec.Code != 403 {
		t.Fatalf("cross-origin code = %d", rec.Code)
	}
	// An unreachable cluster is a 502 for both reads and writes.
	sup.kubeClient = func(rec ClusterRecord) (kubernetes.Interface, error) {
		return nil, errors.New("cluster unreachable")
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/cost-weights", "alice@example.com", "")); rec.Code != 502 {
		t.Fatalf("unreachable get code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/cost-weights", "alice@example.com", `{"cpu":0.6,"memory":0.4}`)); rec.Code != 502 {
		t.Fatalf("unreachable put code = %d", rec.Code)
	}
}

func TestCostWeightsAPIGetPut(t *testing.T) {
	gw, sup, _ := grantsAPITest(t)
	iface, err := sup.kubeClient(ClusterRecord{})
	if err != nil {
		t.Fatal(err)
	}
	cs := iface.(*fake.Clientset)
	ctx := context.Background()

	decodeView := func(rec *httptest.ResponseRecorder) ackWeightsView {
		t.Helper()
		if rec.Code != 200 {
			t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
		}
		var view ackWeightsView
		if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		return view
	}

	// No adapter: the entry stays hidden and a write is a 404.
	view := decodeView(doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/cost-weights", "alice@example.com", "")))
	if view.Adapter {
		t.Fatalf("adapter flag = %+v", view)
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/cost-weights", "alice@example.com", `{"cpu":0.6,"memory":0.4}`)); rec.Code != 404 {
		t.Fatalf("put without adapter code = %d", rec.Code)
	}

	if _, err := cs.AppsV1().Deployments(ackCostNamespace).Create(ctx,
		mkAdapterDeployment(ackAdapterName, `--cost-weights={"cpu":"1.0","memory":"0.0"}`), metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	view = decodeView(doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/cost-weights", "alice@example.com", "")))
	if !view.Adapter || view.CPU != 1 || view.Memory != 0 || view.Source != "args" {
		t.Fatalf("get view = %+v", view)
	}

	// Seed the probe cache: a successful PUT must drop it so the next cost
	// read re-detects the new pricing instead of serving the stale source.
	gw.ackCostMu.Lock()
	gw.ackCostCache = map[string]*ackCostEntry{"alpha": {}}
	gw.ackCostMu.Unlock()

	view = decodeView(doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/cost-weights", "alice@example.com", `{"cpu":0.6,"memory":0.4}`)))
	if !view.Adapter || view.CPU != 0.6 || view.Memory != 0.4 || view.Source != "args" {
		t.Fatalf("put view = %+v", view)
	}
	deploy, err := cs.AppsV1().Deployments(ackCostNamespace).Get(ctx, ackAdapterName, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if deploy.Spec.Template.Spec.Containers[0].Args[0] != `--cost-weights={"cpu":"0.60","memory":"0.40"}` {
		t.Fatalf("patched args = %v", deploy.Spec.Template.Spec.Containers[0].Args)
	}
	gw.ackCostMu.Lock()
	_, cached := gw.ackCostCache["alpha"]
	gw.ackCostMu.Unlock()
	if cached {
		t.Fatal("probe cache not invalidated after PUT")
	}

	// GET 顺带调度水位推荐：10 核 / 20Gi 容量 + 4 核 / 16Gi 请求 → 1/3、2/3。
	// 前面的 GET 已缓存过「不可算」结果，先清推荐缓存再取。
	gw.ackRecommendMu.Lock()
	delete(gw.ackRecommendCache, "alpha")
	gw.ackRecommendMu.Unlock()
	if _, err := cs.CoreV1().Nodes().Create(ctx, mkNode("n1", "10", "20Gi"), metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.CoreV1().Pods("default").Create(ctx, mkPod("p1", "Running", "4", "16Gi"), metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	view = decodeView(doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/cost-weights", "alice@example.com", "")))
	if view.Recommend == nil || math.Abs(view.Recommend.CPU-1.0/3) > 1e-4 || math.Abs(view.Recommend.Memory-2.0/3) > 1e-4 {
		t.Fatalf("recommendation = %+v", view.Recommend)
	}

	// The slider contract is enforced server-side too.
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/cost-weights", "alice@example.com", `{"cpu":0.6,"memory":0.6}`)); rec.Code != 400 {
		t.Fatalf("invalid weights code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/cost-weights", "alice@example.com", `not json`)); rec.Code != 400 {
		t.Fatalf("bad body code = %d", rec.Code)
	}
}
