package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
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
