package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// ACK cost-suite integration (Cost V2), gateway-side and zero-intrusion: the
// pristine Radar child knows nothing about ACK. When the child answers a cost
// read with "no source", the proxy (cost_inject.go) probes the cluster for the
// ACK cost suite and injects mapped data instead.
//
// Cost V2 is served by ack-metrics-adapter-api-service in kube-system and is
// queried through the apiserver's service proxy with the gateway's managed
// kubeconfig — the same credential the RBAC sync already uses, so no AK/SK or
// extra connection settings are needed. The caller's RBAC must allow
// services/proxy get in kube-system (cluster-admin kubeconfigs do).
//
// ACK prices a pod as weight×allocation per resource (resource unit price =
// weight × node price ÷ node capacity), and the API returns one blended
// `cost` scalar with no CPU/memory split. The weights (costWeights in the
// adapter's Helm values) therefore travel with the source: single-resource
// weights land the whole cost in one column, mixed weights are split by the
// pricing formula in ack_mapping.go (the node price cancels in the ratio).

const (
	ackCostNamespace   = "kube-system"
	ackCostServiceName = "ack-metrics-adapter-api-service"
	ackCostServicePort = "8080"
	ackAdapterName     = "ack-alibaba-cloud-metrics-adapter"
)

// errACKNoWeights marks an adapter whose costWeights are all zero or
// unparseable: there is no pricing model to attribute cost with.
var errACKNoWeights = errors.New("ACK cost weights carry no positive resource weight")

// ackNodeInfo is one node's pricing inputs, cached with the source: capacity
// feeds the mixed-weight split ratio, the labels feed the nodes view.
type ackNodeInfo struct {
	cpuCapacity    float64 // cores
	memoryCapacity float64 // bytes
	providerID     string
	instanceType   string
	region         string
}

// ackPricing carries the detected costWeights plus per-node capacity. The
// split ratio is scale-invariant, so weights need not sum to 1.
type ackPricing struct {
	cpuWeight    float64
	memoryWeight float64
	nodes        map[string]ackNodeInfo
}

// ackSource is one cluster's resolved ACK cost access: the detected pricing
// plus a fetch closure over the apiserver service proxy. The closure is the
// test seam — mapping and injection tests supply canned Cost V2 answers.
type ackSource struct {
	pricing ackPricing
	fetch   func(ctx context.Context, params map[string]string) (*ackCostResponse, error)
}

// newACKSource probes the cluster: the adapter service must exist and the
// cost weights must price at least one resource. Any failure means "do not
// inject".
func newACKSource(rec ClusterRecord) (*ackSource, error) {
	client, err := kubeClientFor(rec)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if _, err := client.CoreV1().Services(ackCostNamespace).Get(ctx, ackCostServiceName, metav1.GetOptions{}); err != nil {
		return nil, err
	}
	cpu, memory := detectACKCostWeights(ctx, client)
	if cpu <= 0 && memory <= 0 {
		return nil, errACKNoWeights
	}
	pricing := ackPricing{cpuWeight: cpu, memoryWeight: memory, nodes: map[string]ackNodeInfo{}}
	// Node capacity feeds the mixed-weight split; a failed list degrades to
	// the weight-only ratio rather than blocking injection.
	if list, err := client.CoreV1().Nodes().List(ctx, metav1.ListOptions{}); err == nil {
		for _, node := range list.Items {
			pricing.nodes[node.Name] = ackNodeInfoFromNode(&node)
		}
	}
	return &ackSource{
		pricing: pricing,
		fetch: func(ctx context.Context, params map[string]string) (*ackCostResponse, error) {
			raw, err := client.CoreV1().Services(ackCostNamespace).
				ProxyGet("http", ackCostServiceName, ackCostServicePort, "v2/cost", params).DoRaw(ctx)
			if err != nil {
				return nil, err
			}
			resp := &ackCostResponse{}
			if err := json.Unmarshal(raw, resp); err != nil {
				return nil, fmt.Errorf("ACK cost response is not JSON: %w", err)
			}
			if resp.Data == nil && resp.Message != "" {
				return nil, fmt.Errorf("ACK cost API error (code %d): %s", resp.Code, resp.Message)
			}
			return resp, nil
		},
	}, nil
}

// ackNodeInfoFromNode reads one node's pricing inputs. Capacity (not
// allocatable) matches the ACK pricing formula's "node resource total";
// instance type / region come from the standard topology labels.
func ackNodeInfoFromNode(node *corev1.Node) ackNodeInfo {
	info := ackNodeInfo{providerID: node.Spec.ProviderID}
	if quantity, ok := node.Status.Capacity[corev1.ResourceCPU]; ok {
		info.cpuCapacity = quantity.AsApproximateFloat64()
	}
	if quantity, ok := node.Status.Capacity[corev1.ResourceMemory]; ok {
		info.memoryCapacity = quantity.AsApproximateFloat64()
	}
	for _, key := range []string{"node.kubernetes.io/instance-type", "beta.kubernetes.io/instance-type"} {
		if info.instanceType == "" {
			info.instanceType = node.Labels[key]
		}
	}
	for _, key := range []string{"topology.kubernetes.io/region", "failure-domain.beta.kubernetes.io/region"} {
		if info.region == "" {
			info.region = node.Labels[key]
		}
	}
	return info
}

// detectACKCostWeights resolves the adapter's costWeights. The API never
// reports the weights, so they are read from the cluster, in order:
//  1. the adapter Deployment's args/env (the running configuration),
//  2. the adapter's Helm release secret (the documented values location),
//  3. the documented default {"cpu":"1.0","memory":"0.0"}.
//
// The --cost-weights= arg spelling is verified on a real ACK cluster; the
// env spelling is a best-effort extra channel, and the Helm values path is
// the one the cost-model documentation describes.
func detectACKCostWeights(ctx context.Context, client kubernetes.Interface) (float64, float64) {
	cpu, memory, _ := detectACKCostWeightsSource(ctx, client)
	return cpu, memory
}

// detectACKCostWeightsSource additionally reports where the weights were
// read from ("args" = running configuration, "helm" = release values,
// "default" = documented fallback), for the management endpoint's display.
func detectACKCostWeightsSource(ctx context.Context, client kubernetes.Interface) (float64, float64, string) {
	if deploy, err := client.AppsV1().Deployments(ackCostNamespace).Get(ctx, ackAdapterName, metav1.GetOptions{}); err == nil {
		for _, container := range deploy.Spec.Template.Spec.Containers {
			for _, arg := range container.Args {
				if value, ok := strings.CutPrefix(arg, "--cost-weights="); ok {
					if cpu, memory, ok := parseACKWeightsJSON(value); ok {
						return cpu, memory, "args"
					}
				}
			}
			for _, env := range container.Env {
				if env.Name == "COST_WEIGHTS" || env.Name == "costWeights" {
					if cpu, memory, ok := parseACKWeightsJSON(env.Value); ok {
						return cpu, memory, "args"
					}
				}
			}
		}
	}
	if cpu, memory, ok := ackWeightsFromHelmRelease(ctx, client); ok {
		return cpu, memory, "helm"
	}
	return 1.0, 0.0, "default" // documented default: CPU model
}

// ackWeightsFromHelmRelease reads costWeights out of the adapter's Helm
// release secret (owner=helm). User-supplied values (release.config) win over
// chart defaults (release.chart.values). The newest revision is used.
func ackWeightsFromHelmRelease(ctx context.Context, client kubernetes.Interface) (float64, float64, bool) {
	secrets, err := client.CoreV1().Secrets(ackCostNamespace).List(ctx, metav1.ListOptions{
		LabelSelector: "owner=helm,name=" + ackAdapterName,
	})
	if err != nil || len(secrets.Items) == 0 {
		return 0, 0, false
	}
	newest := &secrets.Items[0]
	newestVersion := helmReleaseVersion(newest.Name)
	for i := range secrets.Items {
		if v := helmReleaseVersion(secrets.Items[i].Name); v > newestVersion {
			newest, newestVersion = &secrets.Items[i], v
		}
	}
	release, err := decodeHelmRelease(newest.Data["release"])
	if err != nil {
		return 0, 0, false
	}
	if config, ok := release["config"].(map[string]any); ok {
		if cpu, memory, ok := parseACKWeights(config["costWeights"]); ok {
			return cpu, memory, true
		}
	}
	if chart, ok := release["chart"].(map[string]any); ok {
		if values, ok := chart["values"].(map[string]any); ok {
			if cpu, memory, ok := parseACKWeights(values["costWeights"]); ok {
				return cpu, memory, true
			}
		}
	}
	return 0, 0, false
}

// helmReleaseVersion extracts N from sh.helm.release.v1.<name>.vN.
func helmReleaseVersion(name string) int {
	idx := strings.LastIndex(name, ".v")
	if idx < 0 {
		return 0
	}
	v, err := strconv.Atoi(name[idx+2:])
	if err != nil {
		return 0
	}
	return v
}

// decodeHelmRelease unwraps a Helm release secret payload:
// base64(gzip(JSON)).
func decodeHelmRelease(raw []byte) (map[string]any, error) {
	if len(raw) == 0 {
		return nil, errors.New("empty release payload")
	}
	decoded, err := base64.StdEncoding.DecodeString(string(raw))
	if err != nil {
		return nil, err
	}
	zr, err := gzip.NewReader(bytes.NewReader(decoded))
	if err != nil {
		return nil, err
	}
	defer zr.Close()
	unzipped, err := io.ReadAll(zr)
	if err != nil {
		return nil, err
	}
	release := map[string]any{}
	if err := json.Unmarshal(unzipped, &release); err != nil {
		return nil, err
	}
	return release, nil
}

func parseACKWeightsJSON(value string) (float64, float64, bool) {
	var parsed any
	if err := json.Unmarshal([]byte(value), &parsed); err != nil {
		return 0, 0, false
	}
	return parseACKWeights(parsed)
}

// parseACKWeights accepts {"cpu":..., "memory":...} with numeric or string
// values (the documented default spells them as strings). Both keys must be
// present and parseable; anything else is "not found", not zero weights.
func parseACKWeights(value any) (float64, float64, bool) {
	weights, ok := value.(map[string]any)
	if !ok {
		return 0, 0, false
	}
	cpu, cpuOK := ackWeightNumber(weights["cpu"])
	memory, memOK := ackWeightNumber(weights["memory"])
	if !cpuOK || !memOK {
		return 0, 0, false
	}
	return cpu, memory, true
}

func ackWeightNumber(value any) (float64, bool) {
	switch v := value.(type) {
	case float64:
		return v, true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		return f, err == nil
	default:
		return 0, false
	}
}
