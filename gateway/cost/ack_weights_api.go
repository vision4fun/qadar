package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"

	"helm.sh/helm/v3/pkg/action"
	helmKube "helm.sh/helm/v3/pkg/kube"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/releaseutil"
	"helm.sh/helm/v3/pkg/storage/driver"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"sigs.k8s.io/yaml"
)

// Quick cost-weight adjustment for the ACK cost suite, per adopted cluster:
// GET reads the adapter's effective costWeights, PUT patches the adapter
// Deployment's --cost-weights arg (super admin only — this writes a
// kube-system workload and restarts it). The weights are the pricing model
// behind every injected cost figure, so the write invalidates the probe
// cache and the next cost read re-detects immediately.
//
// The patch does NOT rewrite the Helm release values: a later Helm upgrade
// from the ACK console restores whatever its YAML declares. The dialog says
// so; the console remains the durable configuration path.

// isClusterCostWeightsPath reports whether the tail of an /api/clusters/
// path is "<cluster>/cost-weights" — this route wins over cluster
// DELETE/PATCH, same contract as child-params.
func isClusterCostWeightsPath(rest string) bool {
	i := strings.Index(rest, "/")
	return i > 0 && rest[i+1:] == "cost-weights"
}

// ackWeightsView is the endpoint's answer shape: whether the adapter is
// installed (the UI entry's visibility gate, independent of injection
// success) plus the effective weights and where they were read from.
// Recommend carries the scheduling-watermark weight suggestion when it
// could be computed (nil = not enough cluster data).
type ackWeightsView struct {
	Adapter   bool               `json:"adapter"`
	CPU       float64            `json:"cpu"`
	Memory    float64            `json:"memory"`
	Source    string             `json:"source"`
	Recommend *ackRecommendation `json:"recommend,omitempty"`
}

// ackRecommendation is the ACK documentation's recommended mixed weights:
// each resource's share of the cluster scheduling watermark (Σ pod requests
// ÷ Σ node capacity). Levels are the raw watermarks (0..1); CPU/Memory are
// the normalized weights summing to 1.
type ackRecommendation struct {
	CPULevel    float64 `json:"cpuLevel"`
	MemoryLevel float64 `json:"memoryLevel"`
	CPU         float64 `json:"cpu"`
	Memory      float64 `json:"memory"`
	Nodes       int     `json:"nodes"`
	Pods        int     `json:"pods"`
	// Raw sums behind the watermarks so the dialog can show its basis:
	// CPU in cores, memory in bytes. VirtualNodes counts the inventory
	// nodes excluded from the capacity side (fabricated VK capacity).
	CPURequest     float64 `json:"cpuRequest"`
	CPUCapacity    float64 `json:"cpuCapacity"`
	MemoryRequest  float64 `json:"memoryRequest"`
	MemoryCapacity float64 `json:"memoryCapacity"`
	VirtualNodes   int     `json:"virtualNodes"`
}

// ackRecommendEntry caches one cluster's recommendation; a nil rec is
// cached too so an uncomputable answer is not retried on every refetch.
type ackRecommendEntry struct {
	at  time.Time
	rec *ackRecommendation
}

const ackRecommendTTL = 60 * time.Second

func (g *gateway) handleClusterCostWeights(w http.ResponseWriter, r *http.Request, rawCluster string) {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodPut:
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !g.authorizedWrite(w, r) {
		return
	}
	cluster, err := url.PathUnescape(rawCluster)
	if err != nil || !clusterNameRE.MatchString(cluster) {
		http.Error(w, "invalid cluster name", http.StatusBadRequest)
		return
	}
	rec := g.clusterRecord(cluster)
	if rec == nil {
		http.Error(w, "unknown cluster: "+cluster, http.StatusNotFound)
		return
	}
	client, err := g.sup.kubeClient(*rec)
	if err != nil {
		http.Error(w, "cluster connection: "+err.Error(), http.StatusBadGateway)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	if r.Method == http.MethodPut {
		var req struct {
			CPU    float64 `json:"cpu"`
			Memory float64 `json:"memory"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<12)).Decode(&req); err != nil {
			http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
			return
		}
		if err := validateACKWeights(req.CPU, req.Memory); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := patchACKCostWeights(ctx, client, req.CPU, req.Memory); err != nil {
			msg := err.Error()
			code := http.StatusBadGateway
			if strings.Contains(msg, "not installed") {
				code = http.StatusNotFound
			}
			http.Error(w, msg, code)
			return
		}
		// The adapter rolls out with the new weights; drop the cached probe
		// so the next cost read re-detects instead of serving stale pricing.
		g.invalidateACKCostCache(cluster)
	}

	_, deployErr := client.AppsV1().Deployments(ackCostNamespace).Get(ctx, ackAdapterName, metav1.GetOptions{})
	view := ackWeightsView{Adapter: deployErr == nil}
	if view.Adapter {
		view.CPU, view.Memory, view.Source = detectACKCostWeightsSource(ctx, client)
		view.Recommend = g.ackRecommendFor(ctx, cluster, client)
	}
	writeJSON(w, http.StatusOK, view)
}

// ackRecommendFor serves the cached recommendation, recomputing past the
// TTL. A failed list degrades to nil (the dialog simply hides the block)
// rather than failing the weights read.
func (g *gateway) ackRecommendFor(ctx context.Context, cluster string, client kubernetes.Interface) *ackRecommendation {
	g.ackRecommendMu.Lock()
	entry := g.ackRecommendCache[cluster]
	if entry != nil && time.Since(entry.at) < ackRecommendTTL {
		g.ackRecommendMu.Unlock()
		return entry.rec
	}
	g.ackRecommendMu.Unlock()
	rec := ackRecommendWeights(ctx, client)
	g.ackRecommendMu.Lock()
	if g.ackRecommendCache == nil {
		g.ackRecommendCache = map[string]*ackRecommendEntry{}
	}
	g.ackRecommendCache[cluster] = &ackRecommendEntry{at: time.Now(), rec: rec}
	g.ackRecommendMu.Unlock()
	return rec
}

// ackRecommendWeights computes the documentation's recommended weights from
// live cluster state: watermark = Σ pod requests ÷ Σ node capacity, weight =
// own watermark ÷ (CPU watermark + memory watermark). Pod requests use the
// scheduler's effective request: max(Σ containers, max init containers).
// Terminal pods are excluded. Virtual-kubelet nodes are excluded from the
// capacity side (their fabricated capacity would dilute every watermark to
// ~0), same boundary as correctVirtualCapacity: ECI pod requests still
// count and the node inventory keeps them. Nil when capacity or total
// requests are zero.
func ackRecommendWeights(ctx context.Context, client kubernetes.Interface) *ackRecommendation {
	nodes, err := client.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil
	}
	var cpuCap, memCap float64
	virtual := 0
	for _, node := range nodes.Items {
		if node.Labels[vkTypeLabel] == vkTypeValue {
			virtual++
			continue
		}
		if q, ok := node.Status.Capacity[corev1.ResourceCPU]; ok {
			cpuCap += q.AsApproximateFloat64()
		}
		if q, ok := node.Status.Capacity[corev1.ResourceMemory]; ok {
			memCap += q.AsApproximateFloat64()
		}
	}
	if cpuCap <= 0 || memCap <= 0 {
		return nil
	}
	pods, err := client.CoreV1().Pods("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil
	}
	var cpuReq, memReq float64
	counted := 0
	for _, pod := range pods.Items {
		if pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed {
			continue
		}
		cpu, mem := podEffectiveRequest(&pod)
		cpuReq += cpu
		memReq += mem
		counted++
	}
	cpuLevel := cpuReq / cpuCap
	memLevel := memReq / memCap
	if cpuLevel+memLevel <= 0 {
		return nil
	}
	return &ackRecommendation{
		CPULevel:       ackRoundTo(cpuLevel, 4),
		MemoryLevel:    ackRoundTo(memLevel, 4),
		CPU:            ackRoundTo(cpuLevel/(cpuLevel+memLevel), 4),
		Memory:         ackRoundTo(memLevel/(cpuLevel+memLevel), 4),
		Nodes:          len(nodes.Items),
		Pods:           counted,
		CPURequest:     ackRoundTo(cpuReq, 4),
		CPUCapacity:    ackRoundTo(cpuCap, 4),
		MemoryRequest:  ackRoundTo(memReq, 2),
		MemoryCapacity: ackRoundTo(memCap, 2),
		VirtualNodes:   virtual,
	}
}

// podEffectiveRequest mirrors the scheduler's pod request: the larger of the
// container sum and the biggest init container, per resource.
func podEffectiveRequest(pod *corev1.Pod) (cpu, memory float64) {
	var sumCPU, sumMem, initCPU, initMem float64
	for _, c := range pod.Spec.Containers {
		if q, ok := c.Resources.Requests[corev1.ResourceCPU]; ok {
			sumCPU += q.AsApproximateFloat64()
		}
		if q, ok := c.Resources.Requests[corev1.ResourceMemory]; ok {
			sumMem += q.AsApproximateFloat64()
		}
	}
	for _, c := range pod.Spec.InitContainers {
		if q, ok := c.Resources.Requests[corev1.ResourceCPU]; ok {
			initCPU = math.Max(initCPU, q.AsApproximateFloat64())
		}
		if q, ok := c.Resources.Requests[corev1.ResourceMemory]; ok {
			initMem = math.Max(initMem, q.AsApproximateFloat64())
		}
	}
	return math.Max(sumCPU, initCPU), math.Max(sumMem, initMem)
}

// validateACKWeights accepts the slider's contract: two shares in [0,1]
// summing to 1, at least one positive.
func validateACKWeights(cpu, memory float64) error {
	if math.IsNaN(cpu) || math.IsNaN(memory) || math.IsInf(cpu, 0) || math.IsInf(memory, 0) {
		return fmt.Errorf("weights must be finite numbers")
	}
	if cpu < 0 || memory < 0 || cpu > 1 || memory > 1 {
		return fmt.Errorf("weights must each be between 0 and 1")
	}
	if math.Abs(cpu+memory-1) > 1e-6 {
		return fmt.Errorf("CPU and memory weights must sum to 1")
	}
	if cpu == 0 && memory == 0 {
		return fmt.Errorf("at least one weight must be positive")
	}
	return nil
}

// patchACKCostWeights rewrites the adapter container's --cost-weights arg
// via a strategic merge patch (containers merge by name; args is an atomic
// list, so the container's full arg list is supplied). Changing the pod
// template triggers the adapter's rolling restart.
func patchACKCostWeights(ctx context.Context, client kubernetes.Interface, cpu, memory float64) error {
	deploy, err := client.AppsV1().Deployments(ackCostNamespace).Get(ctx, ackAdapterName, metav1.GetOptions{})
	if err != nil {
		return fmt.Errorf("ACK cost adapter is not installed in %s: %w", ackCostNamespace, err)
	}
	target := -1
	for i, container := range deploy.Spec.Template.Spec.Containers {
		for _, arg := range container.Args {
			if strings.HasPrefix(arg, "--cost-weights=") {
				target = i
				break
			}
		}
		if target >= 0 {
			break
		}
	}
	if target < 0 {
		for i, container := range deploy.Spec.Template.Spec.Containers {
			if container.Name == ackAdapterName {
				target = i
				break
			}
		}
	}
	if target < 0 {
		return fmt.Errorf("adapter container not found in deployment %s", ackAdapterName)
	}
	container := deploy.Spec.Template.Spec.Containers[target]
	weightsArg := fmt.Sprintf("--cost-weights={\"cpu\":\"%s\",\"memory\":\"%s\"}",
		strconv.FormatFloat(cpu, 'f', 2, 64), strconv.FormatFloat(memory, 'f', 2, 64))
	args := make([]string, 0, len(container.Args)+1)
	replaced := false
	for _, arg := range container.Args {
		if strings.HasPrefix(arg, "--cost-weights=") {
			args = append(args, weightsArg)
			replaced = true
			continue
		}
		args = append(args, arg)
	}
	if !replaced {
		args = append(args, weightsArg)
	}
	patch, err := json.Marshal(map[string]any{
		"spec": map[string]any{"template": map[string]any{"spec": map[string]any{
			"containers": []map[string]any{{"name": container.Name, "args": args}},
		}}},
	})
	if err != nil {
		return err
	}
	_, err = client.AppsV1().Deployments(ackCostNamespace).Patch(ctx, ackAdapterName, types.StrategicMergePatchType, patch, metav1.PatchOptions{})
	return err
}

const ackPrometheusValuesKey = "AlibabaCloudMetricsAdapter"

func isClusterCostPrometheusPath(rest string) bool {
	i := strings.IndexByte(rest, '/')
	return i > 0 && rest[i+1:] == "cost-prometheus"
}

// 只返回比对结果。URL 也可能包含租户标识或凭据，不返回原值。
type ackPrometheusView struct {
	Status             string `json:"status"`
	URLMismatch        bool   `json:"urlMismatch"`
	AuthMismatch       bool   `json:"authMismatch"`
	RequiresManualAuth bool   `json:"requiresManualAuth"`
	RequiresApproval   bool   `json:"requiresApproval"`
	CanSync            bool   `json:"canSync"`
}

type ackPrometheusArgs struct {
	url, header string
}

const (
	ackPrometheusURLFlag    = "--prometheus-url"
	ackPrometheusHeaderFlag = "--prometheus-header"
)

type ackPrometheusPlan struct {
	view   ackPrometheusView
	rel    *release.Release
	before ackPrometheusArgs
}

// 使用纳管 kubeconfig 的固定上下文，不读取网关宿主机的默认上下文。
type ackHelmGetter struct {
	config *rest.Config
	loader clientcmd.ClientConfig
}

func (g ackHelmGetter) ToRESTConfig() (*rest.Config, error)           { return rest.CopyConfig(g.config), nil }
func (g ackHelmGetter) ToRawKubeConfigLoader() clientcmd.ClientConfig { return g.loader }
func (g ackHelmGetter) ToDiscoveryClient() (discovery.CachedDiscoveryInterface, error) {
	client, err := discovery.NewDiscoveryClientForConfig(g.config)
	if err != nil {
		return nil, err
	}
	return memory.NewMemCacheClient(client), nil
}
func (g ackHelmGetter) ToRESTMapper() (meta.RESTMapper, error) {
	client, err := g.ToDiscoveryClient()
	if err != nil {
		return nil, err
	}
	return restmapper.NewDeferredDiscoveryRESTMapper(client), nil
}

func ackHelmConfig(rec ClusterRecord) (*action.Configuration, error) {
	config, err := restConfigFor(rec)
	if err != nil {
		return nil, err
	}
	raw, err := loadKubeconfigContent(rec.Kubeconfig)
	if err != nil {
		return nil, err
	}
	loader := clientcmd.NewNonInteractiveClientConfig(*raw, rec.Context, &clientcmd.ConfigOverrides{
		Context: clientcmdapi.Context{Namespace: ackCostNamespace},
	}, nil)
	cfg := new(action.Configuration)
	// Helm 的诊断可能带有 Chart 内容，不转发到网关日志。
	return cfg, cfg.Init(ackHelmGetter{config, loader}, ackCostNamespace, "secrets", func(string, ...interface{}) {})
}

// ACK Chart 将列表中的键值直接拼进一个启动参数。只管理单个 Authorization，
// 不覆写其他 Header，也不把旧集群凭据随 URL 转发给新地址。
func ackPrometheusAuthorization(raw any) (key, auth string, ok bool) {
	if raw == nil {
		return "", "", true
	}
	entries, ok := raw.([]any)
	if !ok {
		return "", "", false
	}
	if len(entries) == 0 {
		return "", "", true
	}
	fields, ok := entries[0].(map[string]any)
	if !ok || len(entries) != 1 || len(fields) != 1 {
		return "", "", false
	}
	for key, value := range fields {
		if auth, ok := value.(string); ok && strings.EqualFold(key, "Authorization") {
			return key, auth, true
		}
	}
	return "", "", false
}

// 当前 Chart 把 Authorization 写进未引用的 YAML 参数；拒绝改变 YAML 含义
// 或触发 Kubernetes 环境变量展开的值，渲染后仍核对实际参数是否逐字匹配。
func ackPrometheusSyncAuthorization(value string) bool {
	if value != strings.TrimSpace(value) || strings.Contains(value, "$(") ||
		strings.Contains(value, ": ") || strings.Contains(value, " #") {
		return false
	}
	for _, c := range value {
		if c < 0x20 || c > 0x7e {
			return false
		}
	}
	return true
}

func ackPrometheusUpgradeValues(config map[string]any, rec ClusterRecord) (map[string]any, error) {
	values := runtime.DeepCopyJSON(config)
	if values == nil {
		values = map[string]any{}
	}
	if err := unstructured.SetNestedField(values, rec.PrometheusURL, ackPrometheusValuesKey, "prometheus", "url"); err != nil {
		return nil, err
	}
	// 显式空列表覆盖 Chart 的默认值，也可移除不再需要的旧鉴权。
	headers := []any{}
	if rec.PrometheusHeader != "" {
		headers = append(headers, map[string]any{"Authorization": rec.PrometheusHeader})
	}
	if err := unstructured.SetNestedSlice(values, headers, ackPrometheusValuesKey, "prometheus", "prometheusHeader"); err != nil {
		return nil, err
	}
	return values, nil
}

func ackPrometheusTarget(rec ClusterRecord) ackPrometheusArgs {
	args := ackPrometheusArgs{url: rec.PrometheusURL}
	if rec.PrometheusHeader != "" {
		args.header = "Authorization=" + rec.PrometheusHeader
	}
	return args
}

// 仅合并需要比对的路径，不运行 Helm 的全量 Values 合并（其类型告警可能输出值）。
func ackPrometheusSettings(rel *release.Release) (map[string]any, bool) {
	defaults, overrides := rel.Chart.Values, rel.Config
	for _, key := range []string{ackPrometheusValuesKey, "prometheus"} {
		defaults, _ = defaults[key].(map[string]any)
		value, found := overrides[key]
		overrides, _ = value.(map[string]any)
		if found && overrides == nil {
			return nil, false
		}
	}
	if defaults == nil && overrides == nil {
		return nil, false
	}
	settings := map[string]any{}
	for _, key := range []string{"enabled", "url", "prometheusHeader"} {
		if value, found := overrides[key]; found {
			settings[key] = value
		} else {
			settings[key] = defaults[key]
		}
	}
	return settings, true
}

func ackPrometheusSyncURL(address string) bool {
	u, err := url.Parse(address)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Hostname() != "" &&
		u.User == nil && u.RawQuery == "" && !u.ForceQuery && u.Fragment == "" && !strings.Contains(address, "$(")
}

// 空态只查询 Helm Release，不读 Deployment，也不预检写权限。
func inspectACKPrometheus(cfg *action.Configuration, rec ClusterRecord) ackPrometheusPlan {
	p := ackPrometheusPlan{view: ackPrometheusView{Status: "check_failed"}}
	rel, err := cfg.Releases.Last(ackAdapterName)
	if errors.Is(err, driver.ErrReleaseNotFound) {
		p.view.Status = "not_installed"
	}
	if err != nil {
		return p
	}
	p.view.Status = "unverified"
	if rel.Info == nil || rel.Info.Status != release.StatusDeployed || rel.Namespace != ackCostNamespace ||
		rel.Chart == nil || rel.Chart.Metadata == nil || rel.Chart.Metadata.Name != ackAdapterName {
		return p
	}
	if rec.PrometheusURL == "" {
		p.view.Status = "no_cluster_config"
		return p
	}
	config, found := ackPrometheusSettings(rel)
	if !found {
		return p
	}
	oldURL, urlIsString := config["url"].(string)
	urlObject, urlIsObject := config["url"].(map[string]any)
	emptyURLObject := urlIsObject && len(urlObject) == 0
	authKey, actualAuth, validHeaders := ackPrometheusAuthorization(config["prometheusHeader"])
	if (config["url"] != nil && !urlIsString && !emptyURLObject) || !validHeaders {
		return p
	}
	p.view.Status = "match"
	p.view.URLMismatch = oldURL != rec.PrometheusURL
	p.view.AuthMismatch = rec.PrometheusUseGlobalAK || actualAuth != rec.PrometheusHeader || (authKey != "" && rec.PrometheusHeader == "")
	if !p.view.URLMismatch && !p.view.AuthMismatch {
		return p
	}
	p.view.Status = "mismatch"
	p.view.RequiresManualAuth = rec.PrometheusUseGlobalAK || !ackPrometheusSyncAuthorization(rec.PrometheusHeader)
	p.view.RequiresApproval = rec.Production && normalizeConfirmPolicy(true, rec.ConfirmPolicy) != "confirm"
	enabled, _ := config["enabled"].(bool)
	if !p.view.RequiresManualAuth && !p.view.RequiresApproval && enabled &&
		ackPrometheusSyncURL(rec.PrometheusURL) && (oldURL == "" || ackPrometheusSyncURL(oldURL)) {
		p.rel, p.before.url = rel, oldURL
		if emptyURLObject {
			// 实测 ACK Chart 1.3.8 将空对象 {} 渲染为 map[]。
			p.before.url = "map[]"
		}
		if authKey != "" {
			p.before.header = authKey + "=" + actualAuth
		}
		p.view.CanSync = true
	}
	return p
}

func (p ackPrometheusPlan) canUpdateDeployment(dep *appsv1.Deployment) bool {
	if len(p.rel.Chart.Metadata.Dependencies) != 0 || len(p.rel.Hooks) != 0 ||
		dep.Annotations["meta.helm.sh/release-name"] != ackAdapterName || dep.Annotations["meta.helm.sh/release-namespace"] != ackCostNamespace {
		return false
	}
	stored, err := ackManifestDeployment(p.rel.Manifest)
	return err == nil && ackLivePrometheusMatches(dep, stored, p.before)
}

func ackManifestObjects(manifest string) (map[string]map[string]any, error) {
	objects := map[string]map[string]any{}
	for _, doc := range releaseutil.SplitManifests(manifest) {
		// ACK Chart 会为未启用的资源留下仅有注释的文档，没有 Kubernetes 对象。
		if ackManifestCommentOnly(doc) {
			continue
		}
		u := &unstructured.Unstructured{}
		if err := yaml.Unmarshal([]byte(doc), &u.Object); err != nil {
			return nil, err
		}
		if u.GetAPIVersion() == "" || u.GetKind() == "" || u.GetName() == "" || u.IsList() {
			return nil, errors.New("unsupported Helm manifest")
		}
		ns := u.GetNamespace()
		if ns == "" {
			ns = ackCostNamespace
		}
		key := strings.Join([]string{u.GetAPIVersion(), u.GetKind(), ns, u.GetName()}, "/")
		if objects[key] != nil {
			return nil, errors.New("duplicate Helm manifest resource")
		}
		objects[key] = u.Object
	}
	return objects, nil
}

func ackManifestCommentOnly(doc string) bool {
	for line := range strings.SplitSeq(doc, "\n") {
		line = strings.TrimSpace(line)
		if line != "" && !strings.HasPrefix(line, "#") {
			return false
		}
	}
	return true
}

const ackDeploymentManifestKey = "apps/v1/Deployment/" + ackCostNamespace + "/" + ackAdapterName

func ackManifestDeployment(manifest string) (*appsv1.Deployment, error) {
	objects, err := ackManifestObjects(manifest)
	if err != nil || objects[ackDeploymentManifestKey] == nil {
		return nil, errors.New("adapter Deployment is missing from Helm manifest")
	}
	dep := new(appsv1.Deployment)
	return dep, runtime.DefaultUnstructuredConverter.FromUnstructured(objects[ackDeploymentManifestKey], dep)
}

// 拒绝 Helm 与实时 Deployment 的参数漂移，包括成本权重快捷操作。
func ackLivePrometheusMatches(live, stored *appsv1.Deployment, expected ackPrometheusArgs) bool {
	if live.UID == "" || len(live.Spec.Template.Spec.Containers) != len(stored.Spec.Template.Spec.Containers) {
		return false
	}
	args := make([][]string, 0, len(stored.Spec.Template.Spec.Containers))
	for i, c := range stored.Spec.Template.Spec.Containers {
		actual := live.Spec.Template.Spec.Containers[i]
		if actual.Name != c.Name || actual.Image != c.Image || !slices.Equal(actual.Args, c.Args) ||
			!slices.Equal(actual.Command, c.Command) || !slices.EqualFunc(actual.Env, c.Env, func(a, b corev1.EnvVar) bool { return reflect.DeepEqual(a, b) }) ||
			!slices.EqualFunc(actual.EnvFrom, c.EnvFrom, func(a, b corev1.EnvFromSource) bool { return reflect.DeepEqual(a, b) }) {
			return false
		}
		args = append(args, c.Args)
	}
	_, ok := ackPrometheusArgContainer(args, expected)
	return ok
}

func ackPrometheusArgContainer(containers [][]string, expected ackPrometheusArgs) (int, bool) {
	urlContainer, headerContainer := -1, -1
	for i, args := range containers {
		for _, arg := range args {
			flag, value, hasValue := strings.Cut(arg, "=")
			switch flag {
			case ackPrometheusURLFlag:
				if !hasValue || urlContainer >= 0 || value != expected.url {
					return -1, false
				}
				urlContainer = i
			case ackPrometheusHeaderFlag:
				if !hasValue || headerContainer >= 0 || expected.header == "" || value != expected.header {
					return -1, false
				}
				headerContainer = i
			}
		}
	}
	if (urlContainer < 0 && expected.url != "") || (headerContainer < 0 && expected.header != "") ||
		(urlContainer >= 0 && headerContainer >= 0 && urlContainer != headerContainer) {
		return -1, false
	}
	return max(urlContainer, headerContainer), true
}

type ackPostRenderer func(*bytes.Buffer) (*bytes.Buffer, error)

func (f ackPostRenderer) Run(input *bytes.Buffer) (*bytes.Buffer, error) { return f(input) }

// 同版本渲染仅可改目标容器的 URL 和 Authorization；其余对象及字段必须一致。
func guardACKPrometheusRender(previous, next string, oldArgs, newArgs ackPrometheusArgs) error {
	before, err := ackManifestObjects(previous)
	if err != nil {
		return errors.New("cannot read previous adapter manifest")
	}
	after, err := ackManifestObjects(next)
	if err != nil {
		return errors.New("cannot read updated adapter manifest")
	}
	oldContainer, oldOK := stripACKPrometheusArgs(before[ackDeploymentManifestKey], oldArgs)
	newContainer, newOK := stripACKPrometheusArgs(after[ackDeploymentManifestKey], newArgs)
	if !oldOK || !newOK || newContainer < 0 || oldArgs == newArgs || (oldContainer >= 0 && oldContainer != newContainer) {
		return errors.New("cannot isolate the adapter Prometheus change")
	}
	if !reflect.DeepEqual(before, after) {
		return errors.New("Helm would change resources other than the adapter Prometheus arguments")
	}
	return nil
}

func stripACKPrometheusArgs(dep map[string]any, expected ackPrometheusArgs) (int, bool) {
	containers, _, err := unstructured.NestedSlice(dep, "spec", "template", "spec", "containers")
	if err != nil || len(containers) == 0 {
		return -1, false
	}
	args := make([][]string, len(containers))
	for i, raw := range containers {
		c, ok := raw.(map[string]any)
		if !ok {
			return -1, false
		}
		args[i], _, err = unstructured.NestedStringSlice(c, "args")
		if err != nil {
			return -1, false
		}
	}
	index, ok := ackPrometheusArgContainer(args, expected)
	if !ok || index < 0 {
		return index, ok
	}
	updated := slices.DeleteFunc(args[index], func(arg string) bool {
		flag, _, _ := strings.Cut(arg, "=")
		return flag == ackPrometheusURLFlag || flag == ackPrometheusHeaderFlag
	})
	c := containers[index].(map[string]any)
	if len(updated) == 0 {
		unstructured.RemoveNestedField(c, "args")
	} else if err := unstructured.SetNestedStringSlice(c, updated, "args"); err != nil {
		return -1, false
	}
	return index, unstructured.SetNestedSlice(dep, containers, "spec", "template", "spec", "containers") == nil
}

// Helm 的默认 Update 可能重建未修改、但已被删除的资源。这里只允许更新 adapter。
type ackHelmUpdateScope struct {
	helmKube.Interface
	resourceVersion func() (string, error)
}

func (s ackHelmUpdateScope) Update(original, target helmKube.ResourceList, force bool) (*helmKube.Result, error) {
	adapter := func(list helmKube.ResourceList) helmKube.ResourceList {
		var result helmKube.ResourceList
		for _, item := range list {
			if item.Mapping.GroupVersionKind.GroupKind() == appsv1.SchemeGroupVersion.WithKind("Deployment").GroupKind() &&
				item.Name == ackAdapterName && item.Namespace == ackCostNamespace {
				result = append(result, item)
			}
		}
		return result
	}
	from, to := adapter(original), adapter(target)
	if len(from) != 1 || len(to) != 1 || force {
		return new(helmKube.Result), errors.New("unsupported adapter update")
	}
	version, err := s.resourceVersion()
	if err != nil || version == "" {
		return new(helmKube.Result), errors.New("adapter changed during synchronization")
	}
	accessor, err := meta.Accessor(to[0].Object)
	if err != nil {
		return new(helmKube.Result), err
	}
	// 基于 Kubernetes resourceVersion 的条件写保护并发修改；若资源消失，也不能重建。
	accessor.SetResourceVersion(version)
	result, err := s.Interface.Update(from, to, false)
	if result == nil {
		result = new(helmKube.Result)
	}
	return result, err
}

// 提交按最新配置开始；只拦截同一次写入尝试期间的并发变化。
func sameACKPrometheusTarget(current, original *ClusterRecord) bool {
	return current != nil && !current.Removing && current.Name == original.Name && current.TimelineID == original.TimelineID &&
		current.Kubeconfig == original.Kubeconfig && current.Context == original.Context &&
		current.PrometheusURL == original.PrometheusURL && current.PrometheusHeader == original.PrometheusHeader &&
		current.PrometheusUseGlobalAK == original.PrometheusUseGlobalAK &&
		current.Production == original.Production && current.ConfirmPolicy == original.ConfirmPolicy
}

func sameACKPrometheusRelease(current, original *release.Release) bool {
	return current != nil && current.Info != nil && current.Info.Status == release.StatusDeployed &&
		current.Version == original.Version && current.Info.LastDeployed.Equal(original.Info.LastDeployed) &&
		current.Manifest == original.Manifest && reflect.DeepEqual(current.Config, original.Config)
}

func (g *gateway) handleClusterCostPrometheus(w http.ResponseWriter, r *http.Request, rawCluster string) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	user := g.authorizedAdmin(w, r)
	if user == "" {
		return
	}
	cluster, err := url.PathUnescape(rawCluster)
	if err != nil || !clusterNameRE.MatchString(cluster) {
		http.Error(w, "invalid cluster name", http.StatusBadRequest)
		return
	}
	rec := g.clusterRecord(cluster)
	if rec == nil || rec.Removing {
		http.NotFound(w, r)
		return
	}
	cfg, err := ackHelmConfig(*rec)
	if err != nil {
		http.Error(w, "cannot read ACK adapter release", http.StatusBadGateway)
		return
	}
	plan := inspectACKPrometheus(cfg, *rec)
	if r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, plan.view)
		return
	}
	if !plan.view.CanSync {
		http.Error(w, "adapter configuration changed or cannot be synchronized", http.StatusConflict)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	client, err := g.sup.kubeClient(*rec)
	if err != nil {
		http.Error(w, "cannot read ACK adapter", http.StatusBadGateway)
		return
	}
	deployment, err := client.AppsV1().Deployments(ackCostNamespace).Get(ctx, ackAdapterName, metav1.GetOptions{})
	if err != nil {
		status := http.StatusBadGateway
		if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
			status = http.StatusForbidden
		} else if apierrors.IsNotFound(err) {
			status = http.StatusConflict
		}
		http.Error(w, "cannot read ACK adapter", status)
		return
	}
	if !plan.canUpdateDeployment(deployment) {
		http.Error(w, "adapter deployment cannot be synchronized safely", http.StatusConflict)
		return
	}
	values, err := ackPrometheusUpgradeValues(plan.rel.Config, *rec)
	if err != nil {
		http.Error(w, "cannot update ACK adapter release values", http.StatusConflict)
		return
	}
	liveVersion := func() (string, error) {
		dep, err := client.AppsV1().Deployments(ackCostNamespace).Get(ctx, ackAdapterName, metav1.GetOptions{})
		current := g.clusterRecord(cluster)
		isAdmin, adminErr := g.sup.repo.IsAdmin(user)
		if err != nil || dep.UID != deployment.UID || dep.Generation != deployment.Generation ||
			adminErr != nil || !isAdmin || !sameACKPrometheusTarget(current, rec) {
			return "", errors.New("adapter configuration changed")
		}
		return dep.ResourceVersion, nil
	}
	cfg.KubeClient = ackHelmUpdateScope{cfg.KubeClient, liveVersion}
	upgrade := action.NewUpgrade(cfg)
	upgrade.Namespace, upgrade.ResetValues, upgrade.DisableHooks = ackCostNamespace, true, true
	upgrade.Timeout = 25 * time.Second
	guardRejected := false
	upgrade.PostRenderer = ackPostRenderer(func(rendered *bytes.Buffer) (*bytes.Buffer, error) {
		guardRejected = true
		latest, err := cfg.Releases.Last(ackAdapterName)
		_, liveErr := liveVersion()
		if err != nil || liveErr != nil || !sameACKPrometheusRelease(latest, plan.rel) {
			return nil, errors.New("adapter configuration changed")
		}
		if err := guardACKPrometheusRender(plan.rel.Manifest, rendered.String(), plan.before, ackPrometheusTarget(*rec)); err != nil {
			return nil, err
		}
		guardRejected = false
		return rendered, nil
	})
	if _, err := upgrade.RunWithContext(ctx, ackAdapterName, plan.rel.Chart, values); err != nil {
		status := http.StatusBadGateway
		if guardRejected || errors.Is(err, driver.ErrReleaseExists) {
			status = http.StatusConflict
		} else if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
			status = http.StatusForbidden
		}
		http.Error(w, "ACK adapter Helm update could not be confirmed", status)
		return
	}
	g.invalidateACKCostCache(cluster)
	probeCtx, stop := context.WithTimeout(ctx, 5*time.Second)
	defer stop()
	ready := ackPrometheusCostReady(probeCtx, client, deployment.Generation)
	writeJSON(w, http.StatusOK, map[string]bool{"synced": true, "costReady": ready})
}

func ackPrometheusCostReady(ctx context.Context, client kubernetes.Interface, previousGeneration int64) bool {
	dep, err := client.AppsV1().Deployments(ackCostNamespace).Get(ctx, ackAdapterName, metav1.GetOptions{})
	if err != nil || dep.Generation <= previousGeneration || dep.Status.ObservedGeneration < dep.Generation ||
		dep.Status.UpdatedReplicas == 0 || dep.Status.Replicas != dep.Status.UpdatedReplicas || dep.Status.AvailableReplicas != dep.Status.UpdatedReplicas {
		return false
	}
	raw, err := client.CoreV1().Services(ackCostNamespace).ProxyGet("http", ackCostServiceName, ackCostServicePort, "v2/cost",
		map[string]string{"window": "today", "aggregate": "namespace"}).DoRaw(ctx)
	var result ackCostResponse
	return err == nil && json.Unmarshal(raw, &result) == nil && len(result.Data) > 0
}
