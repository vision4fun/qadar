package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/chartutil"
	"helm.sh/helm/v3/pkg/engine"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/storage"
	"helm.sh/helm/v3/pkg/storage/driver"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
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

const ackPrometheusTestManifest = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ack-alibaba-cloud-metrics-adapter
  namespace: kube-system
spec:
  template:
    spec:
      containers:
      - name: adapter
        image: adapter:stable
        args:
        - --prometheus-url=https://old.example/prometheus
        - --cost-weights=unchanged
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: adapter-config
  namespace: kube-system
data:
  rules: from-helm
`

func TestACKPrometheusDiagnosis(t *testing.T) {
	for _, tc := range []struct {
		name, status, next, header, existingAuth string
		urlOverride                              any
		renderedURL, liveURL                     string
		production, dual, drift, headerDrift     bool
		noRelease, denied, releaseFailed         bool
		manualAuth, canSync, writeBlocked        bool
		globalAK                                 bool
	}{
		{name: "全局凭据必须手动配置，即使 URL 相同", status: "mismatch", next: "https://old.example/prometheus", globalAK: true, manualAuth: true},
		{name: "URL 可以同步", status: "mismatch", next: "https://new.example/prometheus", canSync: true},
		{name: "ACK 空对象 URL 可以同步", status: "mismatch", next: "https://new.example/prometheus", urlOverride: map[string]any{}, renderedURL: "map[]", canSync: true},
		{name: "空对象但模板渲染并非占位", status: "mismatch", next: "https://new.example/prometheus", urlOverride: map[string]any{}, canSync: true, writeBlocked: true},
		{name: "空对象但实时 URL 已变更", status: "mismatch", next: "https://new.example/prometheus", urlOverride: map[string]any{}, renderedURL: "map[]", liveURL: "https://drift.example/prometheus", canSync: true, writeBlocked: true},
		{name: "非空 URL 对象无法核实", status: "unverified", next: "https://new.example/prometheus", urlOverride: map[string]any{"unknown": true}, renderedURL: "map[]"},
		{name: "空对象可同时注入 URL 和鉴权", status: "mismatch", next: "https://new.example/prometheus", urlOverride: map[string]any{}, renderedURL: "map[]", header: "Basic cluster-test", canSync: true},
		{name: "空对象仍遵循双人审批", status: "mismatch", next: "https://new.example/prometheus", urlOverride: map[string]any{}, renderedURL: "map[]", production: true, dual: true},
		{name: "生产单人确认", status: "mismatch", next: "https://new.example/prometheus", production: true, canSync: true},
		{name: "双人审批不直写", status: "mismatch", next: "https://new.example/prometheus", production: true, dual: true},
		{name: "提交时不能覆盖当前权重", status: "mismatch", next: "https://new.example/prometheus", drift: true, canSync: true, writeBlocked: true},
		{name: "可只同步鉴权差异", status: "mismatch", next: "https://old.example/prometheus", header: "Basic cluster-test", canSync: true},
		{name: "配置变更时同步纳管凭据", status: "mismatch", next: "https://new.example/prometheus", existingAuth: "Bearer adapter-test", header: "Bearer cluster-test", canSync: true},
		{name: "目标免密时清除旧鉴权", status: "mismatch", next: "https://new.example/prometheus", existingAuth: "Bearer adapter-test", canSync: true},
		{name: "不覆盖实时鉴权参数漂移", status: "mismatch", next: "https://new.example/prometheus", existingAuth: "Bearer adapter-test", header: "Bearer cluster-test", headerDrift: true, canSync: true, writeBlocked: true},
		{name: "带凭据也不绕过双人审批", status: "mismatch", next: "https://new.example/prometheus", header: "Bearer cluster-test", production: true, dual: true},
		{name: "拒绝鉴权里的环境变量展开", status: "mismatch", next: "https://new.example/prometheus", header: "Bearer $(PASSWORD)", manualAuth: true},
		{name: "拒绝可能改变 YAML 含义的鉴权", status: "mismatch", next: "https://new.example/prometheus", header: "Bearer token: bad", manualAuth: true},
		{name: "URL 内的凭据不写入", status: "mismatch", next: "https://user:pass@new.example/prometheus"},
		{name: "模板参数不能展开环境变量", status: "mismatch", next: "https://new.example/$(PASSWORD)"},
		{name: "配置相同", status: "match", next: "https://old.example/prometheus"},
		{name: "未配置集群 URL", status: "no_cluster_config"},
		{name: "没有 Helm Release 才提示未安装", status: "not_installed", noRelease: true},
		{name: "无权列出 Helm Release 不等于未安装", status: "check_failed", next: "https://new.example/prometheus", denied: true},
		{name: "最新 Helm Release 未部署不提示重装", status: "unverified", next: "https://new.example/prometheus", releaseFailed: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			manifest := ackPrometheusTestManifest
			if tc.renderedURL != "" {
				manifest = strings.Replace(manifest, "https://old.example/prometheus", tc.renderedURL, 1)
			}
			if tc.existingAuth != "" {
				manifest = strings.Replace(manifest, "        - --cost-weights", "        - --prometheus-header=authorization="+tc.existingAuth+"\n        - --cost-weights", 1)
			}
			deployment, err := ackManifestDeployment(manifest)
			if err != nil {
				t.Fatal(err)
			}
			deployment.UID = "adapter-uid"
			deployment.Annotations = map[string]string{"meta.helm.sh/release-name": ackAdapterName, "meta.helm.sh/release-namespace": ackCostNamespace}
			if tc.drift {
				deployment.Spec.Template.Spec.Containers[0].Args[1] = "--cost-weights=changed"
			}
			if tc.liveURL != "" {
				deployment.Spec.Template.Spec.Containers[0].Args[0] = "--prometheus-url=" + tc.liveURL
			}
			if tc.headerDrift {
				deployment.Spec.Template.Spec.Containers[0].Args[1] = "--prometheus-header=authorization=Bearer drift"
			}
			client := fake.NewSimpleClientset()
			if tc.denied {
				client.PrependReactor("list", "secrets", func(a ktesting.Action) (bool, runtime.Object, error) {
					return true, nil, apierrors.NewForbidden(a.GetResource().GroupResource(), "", errors.New("test RBAC denial"))
				})
			}
			cfg := &action.Configuration{Releases: storage.Init(driver.NewSecrets(client.CoreV1().Secrets(ackCostNamespace)))}
			config := map[string]any{"enabled": true, "url": "https://old.example/prometheus"}
			if tc.existingAuth != "" {
				config["prometheusHeader"] = []any{map[string]any{"authorization": tc.existingAuth}}
			}
			if !tc.noRelease {
				rel := &release.Release{Name: ackAdapterName, Namespace: ackCostNamespace, Version: 2,
					Info: &release.Info{Status: release.StatusDeployed}, Manifest: manifest,
					Chart: &chart.Chart{Metadata: &chart.Metadata{Name: ackAdapterName, Version: "1.2.3"}, Values: map[string]any{
						ackPrometheusValuesKey: map[string]any{"prometheus": config},
					}},
				}
				if tc.urlOverride != nil {
					rel.Config = map[string]any{ackPrometheusValuesKey: map[string]any{"prometheus": map[string]any{"url": tc.urlOverride}}}
				}
				if tc.releaseFailed {
					rel.Info.Status = release.StatusFailed
				}
				if err := cfg.Releases.Create(rel); err != nil {
					t.Fatal(err)
				}
			}
			rec := ClusterRecord{PrometheusURL: tc.next, PrometheusHeader: tc.header, PrometheusUseGlobalAK: tc.globalAK, Production: tc.production}
			if tc.dual {
				rec.ConfirmPolicy = "dual"
			}
			client.ClearActions()
			plan := inspectACKPrometheus(cfg, rec)
			if plan.view.Status != tc.status || plan.view.RequiresManualAuth != tc.manualAuth || plan.view.RequiresApproval != tc.dual || plan.view.CanSync != tc.canSync || (plan.rel != nil) != tc.canSync {
				t.Fatalf("诊断 = %+v, 可以发起同步 = %v", plan.view, plan.rel != nil)
			}
			if actions := client.Actions(); len(actions) != 1 || !actions[0].Matches("list", "secrets") {
				t.Fatal("诊断应只查询 Helm Release，不应读取或写入运行中的资源")
			}
			if plan.rel != nil && plan.canUpdateDeployment(deployment) == tc.writeBlocked {
				t.Fatalf("提交阶段的 Deployment 校验应拦截 = %v", tc.writeBlocked)
			}
			body, err := json.Marshal(plan.view)
			if err != nil || (tc.header != "" && strings.Contains(string(body), tc.header)) || (tc.next != "" && strings.Contains(string(body), tc.next)) {
				t.Fatal("诊断响应不能返回原始 URL 或凭据")
			}
			if tc.canSync && !tc.writeBlocked && tc.renderedURL != "" && (!plan.view.URLMismatch || plan.before.url != tc.renderedURL) {
				t.Fatal("预期将空 URL 识别为待同步差异")
			}
		})
	}
}

func TestACKPrometheusRenderGuard(t *testing.T) {
	oldArgs := ackPrometheusArgs{url: "https://old.example/prometheus"}
	newArgs := ackPrometheusArgs{url: "https://new.example/prometheus", header: "Authorization=Bearer new-test-token"}
	header := "        - --prometheus-header=" + newArgs.header + "\n"
	plainNext := strings.Replace(ackPrometheusTestManifest, oldArgs.url, newArgs.url, 1)
	next := strings.Replace(plainNext, "        - --cost-weights", header+"        - --cost-weights", 1)
	if err := guardACKPrometheusRender(ackPrometheusTestManifest, next, oldArgs, newArgs); err != nil {
		t.Fatal(err)
	}
	noURL := strings.Replace(ackPrometheusTestManifest, "        - --prometheus-url="+oldArgs.url+"\n", "", 1)
	if err := guardACKPrometheusRender(noURL, next, ackPrometheusArgs{}, newArgs); err != nil {
		t.Fatal(err)
	}
	if err := guardACKPrometheusRender(next, plainNext, newArgs, ackPrometheusArgs{url: newArgs.url}); err != nil {
		t.Fatal("应允许仅移除旧鉴权")
	}
	for _, manifest := range []string{
		ackPrometheusTestManifest,
		plainNext,
		strings.Replace(next, header, header+header, 1),
		strings.Replace(next, newArgs.header, "Authorization=Bearer wrong-token", 1),
		strings.Replace(next, "from-helm", "rules-changed", 1),
		strings.Replace(next, "--cost-weights=unchanged", "--cost-weights=reset", 1),
		strings.SplitN(next, "---", 2)[0],
	} {
		if err := guardACKPrometheusRender(ackPrometheusTestManifest, manifest, oldArgs, newArgs); err == nil {
			t.Fatal("未拦截缺失、错误或重复鉴权，或 URL 与鉴权之外的变更")
		}
	}
}

func TestACKPrometheusChartRendering(t *testing.T) {
	const path = ackAdapterName + "/templates/deployment.yaml"
	// 用 ACK 1.3.8 的参数模板校验 {} 占位、鉴权拼接及 URL 以外的 overrides。
	deployment := strings.Replace(ackPrometheusTestManifest, "--prometheus-url=https://old.example/prometheus", `--prometheus-url={{ .Values.AlibabaCloudMetricsAdapter.prometheus.url }}
        {{- if .Values.AlibabaCloudMetricsAdapter.prometheus.prometheusHeader }}
        - --prometheus-header={{- range .Values.AlibabaCloudMetricsAdapter.prometheus.prometheusHeader }}{{- range $key,$value := . }}{{ $key }}={{ $value }}{{- end }}{{- end }}
        {{- end }}`, 1)
	deployment = strings.Replace(deployment, "--cost-weights=unchanged", "--cost-weights={{ .Values.weights }}", 1)
	ch := &chart.Chart{
		Metadata:  &chart.Metadata{Name: ackAdapterName},
		Templates: []*chart.File{{Name: "templates/deployment.yaml", Data: []byte(deployment)}},
	}
	render := func(values map[string]any) string {
		t.Helper()
		renderValues, err := chartutil.ToRenderValues(ch, values, chartutil.ReleaseOptions{}, nil)
		if err != nil {
			t.Fatal(err)
		}
		rendered, err := engine.Render(ch, renderValues)
		if err != nil {
			t.Fatal(err)
		}
		return rendered[path]
	}
	original := map[string]any{"weights": "unchanged", ackPrometheusValuesKey: map[string]any{"prometheus": map[string]any{"url": map[string]any{}}}}
	before := render(original)
	rec := ClusterRecord{PrometheusURL: "https://cluster.example/prometheus", PrometheusHeader: "Bearer rendered-test-token"}
	values, err := ackPrometheusUpgradeValues(original, rec)
	if err != nil {
		t.Fatal(err)
	}
	after := render(values)
	if err := guardACKPrometheusRender(before, after, ackPrometheusArgs{url: "map[]"}, ackPrometheusTarget(rec)); err != nil {
		t.Fatal(err)
	}
	if render(original) != before {
		t.Fatal("修改了原有 Helm overrides")
	}
}

func TestACKPrometheusManifestCommentOnlyDocuments(t *testing.T) {
	const comments = "---\n# Source: adapter/templates/disabled-resource.yaml\n\n  # Resource disabled\n"
	original := comments + "---\n" + ackPrometheusTestManifest
	if _, err := ackManifestDeployment(original); err != nil {
		t.Fatal("仅含注释的文档不应阻止读取 Deployment:", err)
	}
	old := ackPrometheusArgs{url: "https://old.example/prometheus"}
	next := ackPrometheusArgs{url: "https://new.example/prometheus"}
	rendered := strings.Replace(ackPrometheusTestManifest, old.url, next.url, 1) + comments
	if err := guardACKPrometheusRender(original, rendered, old, next); err != nil {
		t.Fatal("仅含注释的文档不应阻止同步:", err)
	}
	for _, doc := range []string{"{}", "null", "kind: ConfigMap", "broken: ["} {
		if err := guardACKPrometheusRender(original, rendered+doc+"\n", old, next); err == nil {
			t.Errorf("不应把 %q 当成注释跳过", doc)
		}
	}
}

func TestACKPrometheusRejectsChangesDuringWrite(t *testing.T) {
	rec := ClusterRecord{Name: "alpha", TimelineID: "a", PrometheusURL: "https://new.example/prometheus", Production: true}
	if !sameACKPrometheusTarget(&rec, &rec) {
		t.Fatal("未变更的集群配置应通过检查")
	}
	for _, change := range []func(*ClusterRecord){
		func(c *ClusterRecord) { c.PrometheusHeader = "Bearer changed-token" },
		func(c *ClusterRecord) { c.ConfirmPolicy = "dual" },
		func(c *ClusterRecord) { c.TimelineID = "replacement" },
		func(c *ClusterRecord) { c.Removing = true },
	} {
		updated := rec
		change(&updated)
		if sameACKPrometheusTarget(&updated, &rec) {
			t.Fatal("提交期间的集群配置变化应拦截写入")
		}
	}
	rel := release.Release{Version: 2, Info: &release.Info{Status: release.StatusDeployed}, Manifest: ackPrometheusTestManifest}
	if !sameACKPrometheusRelease(&rel, &rel) {
		t.Fatal("未变更的 Helm Release 应通过检查")
	}
	for _, change := range []func(*release.Release){
		func(r *release.Release) { r.Version++ },
		func(r *release.Release) { r.Manifest += "\n# changed" },
		func(r *release.Release) { r.Config = map[string]any{"other": true} },
		func(r *release.Release) { r.Info = &release.Info{Status: release.StatusPendingUpgrade} },
	} {
		updated := rel
		change(&updated)
		if sameACKPrometheusRelease(&updated, &rel) {
			t.Fatal("提交期间的 Helm 变化应拦截写入")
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

func TestACKPrometheusAPIAuth(t *testing.T) {
	gw, sup, repo := grantsAPITest(t)
	sup.kubeClient = func(ClusterRecord) (kubernetes.Interface, error) {
		t.Fatal("未通过授权或 Helm 检查的请求不应查询 Deployment")
		return nil, nil
	}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/api/v1/namespaces/kube-system/secrets" {
			t.Errorf("unexpected Kubernetes request: %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"SecretList","items":[]}`))
	}))
	defer api.Close()
	cluster := gw.clusterRecord("alpha")
	cluster.Kubeconfig = strings.Replace(minimalKubeconfig, "https://one.example.com", api.URL, 1)
	if err := repo.UpdateCluster(*cluster); err != nil {
		t.Fatal(err)
	}
	const path = "/api/clusters/alpha/cost-prometheus"
	for _, method := range []string{"GET", "POST"} {
		if r := doJSON(gw, httptest.NewRequest(method, path, nil)); r.Code != 401 {
			t.Fatalf("anonymous %s status = %d", method, r.Code)
		}
		if r := doJSON(gw, sessionRequestAs(method, path, "bob@example.com", "")); r.Code != 403 {
			t.Fatalf("non-admin %s status = %d", method, r.Code)
		}
	}
	r := sessionRequestAs("POST", path, "alice@example.com", "")
	r.Header.Set("Origin", "http://cross-origin.example")
	if resp := doJSON(gw, r); resp.Code != 403 {
		t.Fatalf("cross-origin status = %d", resp.Code)
	}
	// 不依赖先验 GET 或请求体；现在未安装 Release，空 POST 应到达 Helm 检查。
	if resp := doJSON(gw, sessionRequestAs("POST", path, "alice@example.com", "")); resp.Code != 409 {
		t.Fatalf("release missing on empty POST: %d (%s)", resp.Code, resp.Body.String())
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
