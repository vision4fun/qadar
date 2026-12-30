package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	pathpkg "path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/skyhook-io/radar/internal/capacity"
	"github.com/skyhook-io/radar/internal/gpus"
	"github.com/skyhook-io/radar/internal/integration"
	"github.com/skyhook-io/radar/internal/server"
	"github.com/skyhook-io/radar/pkg/accelerators"
	aicontext "github.com/skyhook-io/radar/pkg/ai/context"
	"github.com/skyhook-io/radar/pkg/auth"
	"github.com/skyhook-io/radar/pkg/capacityapi"
	"github.com/skyhook-io/radar/pkg/k8score"
	"github.com/skyhook-io/radar/pkg/readreason"
	"github.com/skyhook-io/radar/pkg/resourceapi"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
)

func privateNodeAPI(apiPath string) bool {
	clean := pathpkg.Clean(apiPath)
	return clean == "/api/gateway-internal" || strings.HasPrefix(clean, "/api/gateway-internal/")
}

func stripPrivateNodeHeaders(h http.Header) {
	for k := range h {
		if strings.HasPrefix(strings.ToLower(k), "x-radar-mc-") {
			delete(h, k)
		}
	}
}

func assignedNodeRoute(apiPath string) (operation, name string) {
	p := strings.Split(apiPath, "/")
	switch {
	case len(p) >= 4 && p[1] == "api" && p[2] == "resources" && coreNodeKind(p[3]) && (len(p) == 4 || len(p) == 5 && p[4] == ""):
		return "list", ""
	case len(p) == 6 && p[1] == "api" && p[2] == "resources" && coreNodeKind(p[3]) && (p[4] == "_" || p[4] == "") && p[5] != "":
		return "detail", p[5]
	case len(p) == 5 && p[2] == "nodes" && p[4] == "allocated" && p[3] != "":
		return "allocated", p[3]
	case len(p) == 5 && p[2] == "metrics" && p[3] == "nodes" && p[4] != "":
		return "metrics", p[4]
	case len(p) == 6 && p[2] == "metrics" && p[3] == "nodes" && p[5] == "history" && p[4] != "":
		return "history", p[4]
	case apiPath == "/api/metrics/top/nodes":
		return "top-nodes", ""
	case apiPath == "/api/capacity":
		return "capacity", ""
	case apiPath == "/api/capacity/pools":
		return "capacity-pools", ""
	case apiPath == "/api/capacity/demand":
		return "capacity-demand", ""
	case apiPath == "/api/capacity/activity":
		return "capacity-activity", ""
	case apiPath == "/api/gpus/workspace":
		return "gpu-workspace", ""
	case apiPath == "/api/gpus/devices":
		return "gpu-devices", ""
	case apiPath == "/api/gpus/workloads":
		return "gpu-workloads", ""
	case apiPath == "/api/gpus/advisories":
		return "gpu-advisories", ""
	default:
		return "", ""
	}
}

func (g *gateway) interceptAssignedNodeRead(w http.ResponseWriter, r *http.Request, c *child, user *auth.User) bool {
	apiPath := strings.TrimPrefix(r.URL.Path, c.base)
	surface := classifiedNodeSurface(apiPath, r.URL.Query().Get("group"))
	// 不带 coverage 的旧接口不参与 Nodes 列表汇总，保持原路径。
	nodesTableMetrics := surface == nodeSurfaceTopNodes && r.URL.Query().Get("coverage") == "1"
	if surface != nodeSurfaceList && surface != nodeSurfaceDetail && surface != nodeSurfaceNamedNode && surface != nodeSurfaceForbidden && !nodesTableMetrics {
		return false
	}
	admin, err := g.sup.repo.IsAdmin(user.Username)
	if err == nil && admin {
		return false // 超管保持原生入口和 ECI 校正。
	}
	if err != nil {
		projectNodeError(w, http.StatusServiceUnavailable, "Node authorization unavailable")
		return true
	}
	if r.Method != http.MethodGet && !(surface == nodeSurfaceDetail && r.Method == http.MethodHead) {
		projectNodeError(w, http.StatusForbidden, "This node operation is unavailable")
		return true
	}
	operation, name := assignedNodeRoute(apiPath)
	if operation == "" {
		if surface == nodeSurfaceForbidden {
			projectNodeError(w, http.StatusServiceUnavailable, "Scoped capacity data is unavailable")
		} else {
			projectNodeError(w, http.StatusNotFound, "Node endpoint not found")
		}
		return true
	}
	if operation == "gpu-workspace" && r.URL.Query().Get("view") == "sidebar" {
		operation = "gpu-sidebar"
	}
	g.serveAssignedNodeRead(w, r, c, user, operation, name)
	return true
}

func assignedNodeMatches(want, current *corev1.Node) bool {
	return want != nil && current != nil && want.UID != "" && want.UID == current.UID &&
		projectNodeNamespace(want) != "" && projectNodeNamespace(want) == projectNodeNamespace(current)
}

func assignedNodeCoverage() resourceapi.Coverage {
	scope := resourceapi.Scope{Type: resourceapi.ScopeCluster}
	return resourceapi.Coverage{Status: resourceapi.CoverageComplete, Scope: scope, Read: &scope,
		NarrowedBy: []resourceapi.Narrowing{resourceapi.NarrowedByUserAccess}}
}

// 网页和 MCP 共用同一份对象字段白名单，不返回原始 Node。
func projectAssignedNode(n *corev1.Node) *corev1.Node {
	out := &corev1.Node{
		TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Node"},
		ObjectMeta: metav1.ObjectMeta{Name: n.Name, UID: n.UID, CreationTimestamp: n.CreationTimestamp,
			DeletionTimestamp: n.DeletionTimestamp, Labels: map[string]string{}},
		Spec: corev1.NodeSpec{Unschedulable: n.Spec.Unschedulable, Taints: n.Spec.Taints},
		Status: corev1.NodeStatus{Capacity: n.Status.Capacity, Allocatable: n.Status.Allocatable, Addresses: n.Status.Addresses,
			NodeInfo: n.Status.NodeInfo},
	}
	out.Status.NodeInfo.MachineID, out.Status.NodeInfo.SystemUUID, out.Status.NodeInfo.BootID = "", "", ""
	for _, key := range []string{
		"namespace", "kubernetes.io/os", "kubernetes.io/arch", "node.kubernetes.io/instance-type",
		"topology.kubernetes.io/zone", "topology.kubernetes.io/region", "cloud.google.com/gke-nodepool",
		"eks.amazonaws.com/nodegroup", "cloud.google.com/machine-family", "karpenter.sh/nodepool",
	} {
		if value, ok := n.Labels[key]; ok {
			out.Labels[key] = value
		}
	}
	for _, role := range []string{"control-plane", "master", "worker", "infra"} {
		key := "node-role.kubernetes.io/" + role
		if _, ok := n.Labels[key]; ok {
			out.Labels[key] = ""
		}
	}
	for _, cond := range n.Status.Conditions {
		cond.Message = ""
		if cond.Reason != "KubectlDrainFailed" {
			cond.Reason = ""
		}
		out.Status.Conditions = append(out.Status.Conditions, cond)
	}
	return out.DeepCopy()
}

func (g *gateway) serveAssignedNodeRead(w http.ResponseWriter, r *http.Request, c *child, user *auth.User, operation, name string) {
	unavailable := func() { projectNodeError(w, http.StatusServiceUnavailable, "Assigned node data is unavailable") }
	rec := g.currentNodeCluster(c)
	if rec == nil {
		unavailable()
		return
	}
	vis := g.nodeVisibilityFor(c.name, user.Username)
	if vis.err != nil || vis.admin {
		unavailable()
		return
	}
	nodes := slices.Clone(vis.nodes)
	if name != "" {
		nodes = slices.DeleteFunc(nodes, func(n *corev1.Node) bool { return n.Name != name })
		if len(nodes) == 0 {
			projectNodeError(w, http.StatusNotFound, "Node not found")
			return
		}
	}
	for _, n := range nodes {
		if n.UID == "" {
			unavailable()
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	now := time.Now().UTC()
	var answer any
	if name != "" {
		client, err := g.sup.kubeClient(*rec)
		if err != nil {
			unavailable()
			return
		}
		n, err := client.CoreV1().Nodes().Get(ctx, name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) || err == nil && !assignedNodeMatches(nodes[0], n) {
			projectNodeError(w, http.StatusNotFound, "Node not found")
			return
		}
		if err != nil {
			unavailable()
			return
		}
		switch operation {
		case "detail":
			answer = map[string]any{"resource": projectAssignedNode(n)}
		case "allocated":
			pods, certainty := readAssignedPods(ctx, client, []*corev1.Node{n})
			answer = assignedNodeAllocated(n, pods, certainty, now)
		case "metrics":
			if dc, err := g.sup.dynamicClient(*rec); err == nil {
				m, err := k8score.GetNodeMetrics(ctx, dc, name)
				if err == nil && m != nil && m.Metadata.Name == name {
					if _, ok := assignedUsageSample(m.Timestamp, m.Usage.CPU, m.Usage.Memory, n, now); ok {
						answer = m
					}
				}
			}
		case "history":
			answer = &k8score.NodeMetricsHistory{Name: name, DataPoints: []k8score.MetricsDataPoint{}, MetricsUnavailable: true}
		}
		if operation == "allocated" || operation == "metrics" {
			current, err := client.CoreV1().Nodes().Get(ctx, name, metav1.GetOptions{})
			if err != nil || !assignedNodeMatches(n, current) {
				unavailable()
				return
			}
		}
	} else {
		switch operation {
		case "list":
			slices.SortFunc(nodes, func(a, b *corev1.Node) int { return strings.Compare(a.Name, b.Name) })
			items := make([]*corev1.Node, 0, len(nodes))
			for _, n := range nodes {
				items = append(items, projectAssignedNode(n))
			}
			answer = map[string]any{"items": items, "kind": "nodes", "coverage": assignedNodeCoverage(), "columns": nil, "cells": nil}
		case "top-nodes":
			pods, certainty := g.assignedPods(ctx, *rec, nodes)
			usage := g.assignedUsage(ctx, *rec, nodes, now)
			if len(nodes) > 0 {
				// 取数可能跨越撤权、节点改归属或同名重建；只返回前后均获授权的同一节点。
				current, err := g.listNodesForRecord(ctx, *rec)
				latest := g.nodeVisibilityFor(c.name, user.Username)
				if err != nil || latest.err != nil || latest.admin {
					unavailable()
					return
				}
				byName := make(map[string]*corev1.Node, len(current))
				for _, n := range current {
					byName[n.Name] = n
				}
				nodes = slices.DeleteFunc(nodes, func(n *corev1.Node) bool {
					return !latest.names[n.Name] || !assignedNodeMatches(n, byName[n.Name])
				})
			}
			answer = assignedTopNodes(nodes, pods, usage, certainty)
		case "capacity":
			pods, certainty := g.assignedPods(ctx, *rec, nodes)
			answer = assignedCapacity(c.name, nodes, pods, certainty, g.assignedUsage(ctx, *rec, nodes, now), now)
		case "capacity-pools", "capacity-demand", "capacity-activity":
			answer = assignedCapacityPage(c.name, operation, now)
		case "gpu-sidebar", "gpu-workspace", "gpu-devices":
			answer = g.assignedGPU(ctx, *rec, c.name, operation, r.URL.Query(), nodes, now)
		case "gpu-workloads", "gpu-advisories":
			projectNodeError(w, http.StatusServiceUnavailable, "Scoped GPU subview is unavailable")
			return
		}
	}
	if g.currentNodeCluster(c) == nil || ctx.Err() != nil {
		unavailable()
		return
	}
	if answer == nil {
		projectNodeError(w, http.StatusNotFound, "Node data not found")
		return
	}
	if r.Method == http.MethodHead {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Radar-Resource-Read", "true")
		w.WriteHeader(http.StatusOK)
		return
	}
	projectNodeJSON(w, http.StatusOK, answer)
}

type assignedTopNode struct {
	k8score.TopNodeMetrics
	PodCount            *int   `json:"podCount,omitempty"`
	CPURequest          *int64 `json:"cpuRequest,omitempty"`
	MemoryRequest       *int64 `json:"memoryRequest,omitempty"`
	CPULimit            *int64 `json:"cpuLimit,omitempty"`
	MemoryLimit         *int64 `json:"memoryLimit,omitempty"`
	CPUUnlimitedPods    *int   `json:"cpuUnlimitedPods,omitempty"`
	MemoryUnlimitedPods *int   `json:"memoryUnlimitedPods,omitempty"`
}

type assignedTopNodesResponse struct {
	Nodes       []assignedTopNode     `json:"nodes"`
	Certainty   capacityapi.Certainty `json:"certainty"`
	PodCoverage resourceapi.Coverage  `json:"podCoverage"`
}

// 与上游 coverage=1 的响应兼容；只返回已分配节点的匿名整机汇总。
func assignedTopNodes(nodes []*corev1.Node, pods []*corev1.Pod, usage map[string]capacity.NodeUsageSample, certainty capacityapi.Certainty) assignedTopNodesResponse {
	scope := resourceapi.Scope{Type: resourceapi.ScopeAllNamespaces}
	coverage := resourceapi.Coverage{Status: resourceapi.CoverageComplete, Scope: scope, Read: &scope, Gaps: []resourceapi.Gap{}}
	if certainty != capacityapi.CertaintyExact {
		gap := resourceapi.AllNames()
		if certainty == capacityapi.CertaintyLowerBound {
			gap = resourceapi.UnknownNames()
		}
		coverage.Status, coverage.Read = resourceapi.CoveragePartial, nil
		coverage.Gaps = []resourceapi.Gap{{Code: readreason.ReadError, Namespaces: gap}}
	}
	var scheduled map[string]*capacity.NodeScheduled
	if certainty != capacityapi.CertaintyUnknown {
		scheduled = capacity.AccountScheduledByNode(pods)
	}
	rows := make([]assignedTopNode, 0, len(nodes))
	for _, n := range nodes {
		row := assignedTopNode{TopNodeMetrics: k8score.TopNodeMetrics{
			Name: n.Name, CPUAllocatable: n.Status.Allocatable.Cpu().MilliValue() * 1_000_000,
			MemoryAllocatable: n.Status.Allocatable.Memory().Value(),
		}}
		if sample, ok := usage[n.Name]; ok {
			row.CPU = sample.Resources.Cpu().ScaledValue(resource.Nano)
			row.Memory = sample.Resources.Memory().Value()
			row.ObservedAt = sample.ObservedAt
		}
		if scheduled != nil {
			on := scheduled[n.Name]
			if on == nil {
				on = &capacity.NodeScheduled{}
			}
			cpu, memory := on.CPU.MilliValue()*1_000_000, on.Memory.Value()
			row.PodCount, row.CPURequest, row.MemoryRequest = &on.Pods, &cpu, &memory
			cpuLimit, memoryLimit := on.CPULimit.MilliValue()*1_000_000, on.MemoryLimit.Value()
			row.CPULimit, row.MemoryLimit = &cpuLimit, &memoryLimit
			row.CPUUnlimitedPods, row.MemoryUnlimitedPods = &on.CPUUnlimited, &on.MemoryUnlimited
		}
		rows = append(rows, row)
	}
	slices.SortFunc(rows, func(a, b assignedTopNode) int { return strings.Compare(a.Name, b.Name) })
	return assignedTopNodesResponse{Nodes: rows, Certainty: certainty, PodCoverage: coverage}
}

func (g *gateway) assignedPods(ctx context.Context, rec ClusterRecord, nodes []*corev1.Node) ([]*corev1.Pod, capacityapi.Certainty) {
	if len(nodes) == 0 {
		return nil, capacityapi.CertaintyExact
	}
	client, err := g.sup.kubeClient(rec)
	if err != nil {
		return nil, capacityapi.CertaintyUnknown
	}
	return readAssignedPods(ctx, client, nodes)
}

// 纳管凭据只用于整机匿名计算。分页被中断时最多得到下界，不补零。
func readAssignedPods(ctx context.Context, client kubernetes.Interface, nodes []*corev1.Node) ([]*corev1.Pod, capacityapi.Certainty) {
	visible := make(map[string]*corev1.Node, len(nodes))
	for _, n := range nodes {
		visible[n.Name] = n
	}
	opts := metav1.ListOptions{Limit: 500}
	if len(nodes) == 1 {
		opts.FieldSelector = fields.OneTermEqualSelector("spec.nodeName", nodes[0].Name).String()
	}
	var pods []*corev1.Pod
	incomplete := false
	for range 32 {
		list, err := client.CoreV1().Pods(metav1.NamespaceAll).List(ctx, opts)
		if err != nil {
			break
		}
		for i := range list.Items {
			p := &list.Items[i]
			if n := visible[p.Spec.NodeName]; n != nil {
				if p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed {
					continue
				}
				if p.CreationTimestamp.Before(&n.CreationTimestamp) {
					incomplete = true
					continue
				}
				pods = append(pods, p)
			}
		}
		if list.Continue == "" && !incomplete {
			return pods, capacityapi.CertaintyExact
		}
		if list.Continue == "" || list.Continue == opts.Continue {
			break
		}
		opts.Continue = list.Continue
	}
	if len(pods) > 0 {
		return pods, capacityapi.CertaintyLowerBound
	}
	return nil, capacityapi.CertaintyUnknown
}

func assignedNodeAllocated(n *corev1.Node, pods []*corev1.Pod, certainty capacityapi.Certainty, now time.Time) any {
	scope := resourceapi.Scope{Type: resourceapi.ScopeAllNamespaces}
	resp := struct {
		server.NodeAllocatedResponse
		AssignedNode bool `json:"assignedNode"`
	}{server.NodeAllocatedResponse{Node: n.Name, NodeUID: string(n.UID), GeneratedAt: now, Certainty: certainty,
		PodCoverage: resourceapi.Coverage{Status: resourceapi.CoveragePartial, Scope: scope}}, true}
	if certainty != capacityapi.CertaintyUnknown {
		requests, _ := capacity.AccountNodeScheduledRequests(n.Name, pods)
		vector := capacity.ResourceVector(requests)
		on := capacity.AccountScheduledByNode(pods)[n.Name]
		if on == nil {
			on = &capacity.NodeScheduled{}
		}
		limits := capacity.ResourceVector(corev1.ResourceList{
			corev1.ResourceCPU: on.CPULimit, corev1.ResourceMemory: on.MemoryLimit,
		})
		resp.Requests = &vector
		resp.Limits = &limits
		resp.UnlimitedPods = map[string]int{
			string(corev1.ResourceCPU): on.CPUUnlimited, string(corev1.ResourceMemory): on.MemoryUnlimited,
		}
	}
	if certainty == capacityapi.CertaintyExact {
		resp.PodCoverage.Status, resp.PodCoverage.Read = resourceapi.CoverageComplete, &scope
	}
	return resp
}

func assignedUsageSample(timestamp, cpu, memory string, n *corev1.Node, now time.Time) (capacity.NodeUsageSample, bool) {
	at, err := time.Parse(time.RFC3339Nano, timestamp)
	cpuQ, cpuErr := resource.ParseQuantity(cpu)
	memQ, memErr := resource.ParseQuantity(memory)
	if err != nil || at.Before(n.CreationTimestamp.Time) || at.After(now) || now.Sub(at) > 5*time.Minute ||
		cpuErr != nil || memErr != nil || cpuQ.Sign() < 0 || memQ.Sign() < 0 {
		return capacity.NodeUsageSample{}, false
	}
	return capacity.NodeUsageSample{ObservedAt: at, Resources: corev1.ResourceList{corev1.ResourceCPU: cpuQ, corev1.ResourceMemory: memQ}}, true
}

func (g *gateway) assignedUsage(ctx context.Context, rec ClusterRecord, nodes []*corev1.Node, now time.Time) map[string]capacity.NodeUsageSample {
	if len(nodes) == 0 {
		return nil
	}
	dc, err := g.sup.dynamicClient(rec)
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	items, err := dc.Resource(k8score.NodeMetricsGVR).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil
	}
	byName := make(map[string]*corev1.Node, len(nodes))
	for _, node := range nodes {
		byName[node.Name] = node
	}
	out := make(map[string]capacity.NodeUsageSample)
	for _, item := range items.Items {
		if n := byName[item.GetName()]; n != nil && item.GetNamespace() == "" {
			at, _, _ := unstructured.NestedString(item.Object, "timestamp")
			cpu, _, _ := unstructured.NestedString(item.Object, "usage", "cpu")
			memory, _, _ := unstructured.NestedString(item.Object, "usage", "memory")
			if sample, ok := assignedUsageSample(at, cpu, memory, n, now); ok {
				out[n.Name] = sample
			}
		}
	}
	return out
}

func assignedCapacity(name string, nodes []*corev1.Node, pods []*corev1.Pod, certainty capacityapi.Certainty, usage map[string]capacity.NodeUsageSample, now time.Time) capacityapi.OverviewResponse {
	resp := capacityapi.NewOverviewResponse(now)
	resp.State = capacityapi.IntegrationDenied
	resp.ClusterContext.ContextName = name
	count := len(nodes)
	resp.Summary.NodeCount = &count
	source := func(status capacityapi.CoverageStatus, itemCount *int, fields ...string) capacityapi.SourceCoverage {
		cov := capacityapi.NewSourceCoverage(status, capacityapi.CoverageScopeCluster)
		cov.ObservedAt, cov.ItemCount, cov.ImpactFields = &now, itemCount, fields
		return cov
	}
	resp.Coverage[capacityapi.CoverageNodePools] = source(capacityapi.CoverageUnavailable, nil, "pools")
	resp.Coverage[capacityapi.CoverageNodes] = source(capacityapi.CoverageAvailable, &count, "nodes", "allocatable")
	podStatus, podCount := capacityapi.CoverageUnavailable, (*int)(nil)
	if certainty != capacityapi.CertaintyUnknown {
		podStatus = capacityapi.CoverageAvailable
		if certainty == capacityapi.CertaintyLowerBound {
			podStatus = capacityapi.CoveragePartial
		}
		n := len(pods)
		podCount = &n // 仅供模型识别真实观测，响应不公开 Pod 数。
	}
	resp.Coverage[capacityapi.CoveragePods] = source(podStatus, podCount, "scheduledRequests")
	usageStatus, usageCount := capacityapi.CoverageUnavailable, (*int)(nil)
	if n := len(usage); n > 0 {
		usageStatus, usageCount = capacityapi.CoverageAvailable, &n
		if n < len(nodes) {
			usageStatus = capacityapi.CoveragePartial
		}
	}
	resp.Coverage[capacityapi.CoverageNodeMetrics] = source(usageStatus, usageCount, "actualUsage")
	projected := make([]*corev1.Node, 0, len(nodes))
	for _, n := range nodes {
		projected = append(projected, projectAssignedNode(n))
	}
	snapshot := capacity.Snapshot{GeneratedAt: now, Nodes: projected, Pods: pods, NodeUsage: usage, Coverage: resp.Coverage}
	model := capacity.Build(snapshot)
	groups := capacity.BuildGroupsModel(snapshot, nil, capacity.AutoscalerUnavailable, &model, now)
	resp.Summary.ClusterScheduling = groups.ClusterScheduling
	if resp.Summary.ClusterScheduling != nil {
		resp.Summary.ClusterScheduling.NegativePriorityRequests = nil
	}
	if groups.Groups != nil {
		resp.Groups = groups.Groups
	}
	resp.Summary.UnattributedNodeCount = &groups.UnattributedNodeCount
	for key, cov := range resp.Coverage {
		cov.Scope = capacityapi.CoverageScopeAllAuthorizedNamespaces
		cov.ReasonCode = "assigned_nodes_only"
		if key == capacityapi.CoveragePods {
			cov.ItemCount = nil
		}
		if cov.Status == capacityapi.CoverageUnavailable {
			cov.ObservedAt = nil
			if key == capacityapi.CoverageNodeMetrics {
				cov.ReasonCode = "node_metrics_unavailable"
			}
		}
		resp.Coverage[key] = cov
	}
	return resp
}

func assignedCapacityPage(name, operation string, now time.Time) any {
	meta := capacityapi.NewResponseMeta(now)
	meta.ClusterContext.ContextName = name
	mark := func(source capacityapi.CoverageSource, field string) {
		cov := capacityapi.NewSourceCoverage(capacityapi.CoverageUnavailable, capacityapi.CoverageScopeAllAuthorizedNamespaces)
		cov.ReasonCode, cov.ImpactFields = "assigned_subview_unavailable", []string{field}
		meta.Coverage[source] = cov
	}
	mark(capacityapi.CoverageNodePools, "pools")
	switch operation {
	case "capacity-pools":
		resp := capacityapi.NewPoolListResponse(now)
		resp.ResponseMeta, resp.State = meta, capacityapi.IntegrationDenied
		return resp
	case "capacity-demand":
		mark(capacityapi.CoveragePods, "demand")
		resp := capacityapi.NewDemandResponse(now)
		resp.ResponseMeta, resp.State = meta, capacityapi.IntegrationDenied
		return resp
	default:
		mark(capacityapi.CoverageTimeline, "activity")
		resp := capacityapi.NewActivityResponse(now)
		resp.ResponseMeta, resp.State = meta, capacityapi.IntegrationDenied
		return resp
	}
}

// 使用完整发布代次解析 DRA，但只保留可关联到当前归属节点的设备。
func assignedDRA(ctx context.Context, dc dynamic.Interface, nodes []*corev1.Node) (*gpus.DRAInventory, gpus.SourceState) {
	byName := make(map[string]*corev1.Node, len(nodes))
	for _, n := range nodes {
		byName[n.Name] = n
	}
	for _, version := range []string{"v1", "v1beta2", "v1beta1"} {
		gvr := schema.GroupVersionResource{Group: "resource.k8s.io", Version: version, Resource: "resourceslices"}
		opts := metav1.ListOptions{Limit: 500}
		var items []*unstructured.Unstructured
		for range 16 {
			page, err := dc.Resource(gvr).List(ctx, opts)
			if apierrors.IsNotFound(err) && opts.Continue == "" {
				break
			}
			if err != nil {
				return nil, gpus.SourceUncached
			}
			for i := range page.Items {
				items = append(items, &page.Items[i])
			}
			next := page.GetContinue()
			if next == "" {
				created := make(map[string]time.Time, len(items))
				for _, item := range items {
					created[item.GetName()] = item.GetCreationTimestamp().Time
				}
				parsed := gpus.ParseDRASlices(items)
				filter := func(rows []gpus.DRASliceInfo) []gpus.DRASliceInfo {
					return slices.DeleteFunc(rows, func(row gpus.DRASliceInfo) bool {
						n := byName[row.NodeName]
						at := created[row.Name]
						return n == nil || at.IsZero() || at.Before(n.CreationTimestamp.Time)
					})
				}
				return &gpus.DRAInventory{WholeGPUSlices: filter(parsed.WholeGPUSlices), MIGSlices: filter(parsed.MIGSlices)}, gpus.SourcePartial
			}
			if next == opts.Continue {
				break
			}
			opts.Continue = next
		}
		if opts.Continue != "" {
			return nil, gpus.SourceUncached
		}
	}
	return nil, gpus.SourceNotInstalled
}

func (g *gateway) assignedGPU(ctx context.Context, rec ClusterRecord, name, operation string, query url.Values, nodes []*corev1.Node, now time.Time) any {
	input := gpus.WorkspaceInput{Nodes: nodes, NodesState: gpus.SourceFull, PodsState: gpus.SourceUncached,
		ResourceSlicesState: gpus.SourceUncached, ResourceClaimsState: gpus.SourceUncached,
		SkipAttention: true, SkipDevices: operation != "gpu-devices"}
	if operation == "gpu-sidebar" && gpus.HasGPUEvidence(input) {
		return server.GPUWorkspaceSidebarResponse{Context: name, Discovered: true}
	}
	if len(nodes) > 0 {
		if dc, err := g.sup.dynamicClient(rec); err == nil {
			draCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
			input.ParsedDRA, input.ResourceSlicesState = assignedDRA(draCtx, dc, nodes)
			cancel()
		}
		pods, certainty := g.assignedPods(ctx, rec, nodes)
		input.Pods = pods
		switch certainty {
		case capacityapi.CertaintyExact:
			input.PodsState = gpus.SourceFull
		case capacityapi.CertaintyLowerBound:
			input.PodsState = gpus.SourcePartial
		}
	}
	if operation == "gpu-sidebar" {
		return server.GPUWorkspaceSidebarResponse{Context: name, Discovered: gpus.HasGPUEvidence(input)}
	}
	model := gpus.BuildWorkspace(input)
	if model.Classes == nil {
		model.Classes = []gpus.AcceleratorClass{}
	}
	coverage := map[string]integration.KindCoverage{
		"nodes": {State: string(gpus.SourceFull)}, "assignedNodes": {State: string(gpus.SourceFull)},
		"attention": {State: string(gpus.SourceUncached)}, "pods": {State: string(gpus.SourceUncached)},
		"wholeNodeRequests": {State: string(input.PodsState)}, "resourceSlices": {State: string(input.ResourceSlicesState)},
		"resourceClaims": {State: string(gpus.SourceUncached)},
	}
	if operation == "gpu-workspace" {
		return server.GPUWorkspaceResponse{Context: name, GeneratedAt: now, Discovered: model.Discovered,
			DiscoverySources: model.DiscoverySources, Coverage: coverage, Classes: model.Classes, PhysicalInventory: model.PhysicalInventory,
			Attention: []gpus.AttentionItem{}, AttentionLowerBound: true, NodeReadOnly: true,
			Waiting: gpus.WaitingSummary{UnscheduledGPUPods: accelerators.UnknownCount()}}
	}
	items := make([]gpus.DeviceRow, 0)
	class, search := strings.TrimSpace(query.Get("class")), strings.ToLower(strings.TrimSpace(query.Get("q")))
	deviceEvidence := false
	for _, row := range model.Devices {
		if row.SliceName == "" || row.NodeName == "" {
			continue // 扩展资源只证明调度供给，不是设备清单。
		}
		deviceEvidence = true
		if (class != "" && row.ClassID != class) || (search != "" && !strings.Contains(strings.ToLower(row.NodeName+" "+row.SliceName+" "+row.Product+" "+row.ResourceKey), search)) {
			continue
		}
		row.Pods = accelerators.UnknownCount()
		items = append(items, row)
	}
	coverage["deviceInventory"] = integration.KindCoverage{State: string(gpus.SourceUncached)}
	if deviceEvidence {
		coverage["deviceInventory"] = integration.KindCoverage{State: string(gpus.SourcePartial)}
	}
	limit, _ := strconv.Atoi(query.Get("limit"))
	if limit <= 0 {
		limit = 50
	}
	limit = min(limit, 200)
	offset, _ := strconv.Atoi(query.Get("offset"))
	offset = max(0, offset)
	start := min(offset, len(items))
	end := min(start+limit, len(items))
	return server.GPUDevicesResponse{Context: name, GeneratedAt: now, Discovered: model.Discovered,
		Items: items[start:end], Total: len(items), Limit: limit, Offset: offset, HasMore: end < len(items), Classes: model.Classes,
		Coverage: coverage, NodeReadOnly: true, SliceReadOnly: true}
}

type assignedMCPListInput struct {
	Kind          string `json:"kind"`
	Group         string `json:"group,omitempty"`
	Namespace     string `json:"namespace,omitempty"`
	LabelSelector string `json:"label_selector,omitempty"`
	IncludeLabels bool   `json:"include_labels,omitempty"`
	Context       string `json:"context,omitempty"`
}

type assignedMCPGetInput struct {
	Kind         string `json:"kind"`
	Group        string `json:"group,omitempty"`
	Namespace    string `json:"namespace,omitempty"`
	Name         string `json:"name"`
	Include      string `json:"include,omitempty"`
	Relationship string `json:"relationship,omitempty"`
	Context      string `json:"context,omitempty"`
}

type assignedMCPContextKey struct{}

type assignedMCPCaller struct {
	g    *gateway
	c    *child
	user string
}

var assignedMCPHandler = newAssignedMCPHandler()

// SDK 负责协议版本、媒体类型、请求 ID 与 SSE；仅替换选中的两种工具调用，
// initialize、工具目录、通知以及其他调用仍由原版 Radar 处理。
func newAssignedMCPHandler() http.Handler {
	s := mcp.NewServer(&mcp.Implementation{Name: "radar-gateway", Version: "1"}, nil)
	mcp.AddTool(s, &mcp.Tool{Name: "list_resources"}, func(ctx context.Context, _ *mcp.CallToolRequest, in assignedMCPListInput) (*mcp.CallToolResult, any, error) {
		caller, _ := ctx.Value(assignedMCPContextKey{}).(assignedMCPCaller)
		nodes, err := caller.nodes(ctx, in.Kind, in.Group, in.Namespace, "")
		if err != nil {
			return nil, nil, err
		}
		selector, err := labels.Parse(strings.TrimSpace(in.LabelSelector))
		if err != nil {
			return nil, nil, errors.New("Invalid Node label selector")
		}
		objs := make([]runtime.Object, 0, len(nodes))
		for _, n := range nodes {
			projected := projectAssignedNode(n)
			if selector.Matches(labels.Set(projected.Labels)) {
				objs = append(objs, projected)
			}
		}
		rows, err := aicontext.MinifyList(objs, aicontext.LevelSummary)
		if err != nil {
			return nil, nil, errors.New("Assigned node data is unavailable")
		}
		if rows == nil {
			rows = []any{}
		}
		if in.IncludeLabels {
			aicontext.AttachLabelsToList(rows, objs)
		}
		return assignedMCPResult(map[string]any{"summary": "Nodes in the assigned project ops scope", "coverage": assignedNodeCoverage(), "items": rows})
	})
	mcp.AddTool(s, &mcp.Tool{Name: "get_resource"}, func(ctx context.Context, _ *mcp.CallToolRequest, in assignedMCPGetInput) (*mcp.CallToolResult, any, error) {
		if in.Name == "" {
			return nil, nil, errors.New("Node name is required")
		}
		caller, _ := ctx.Value(assignedMCPContextKey{}).(assignedMCPCaller)
		nodes, err := caller.nodes(ctx, in.Kind, in.Group, in.Namespace, in.Name)
		if err != nil {
			return nil, nil, err
		}
		row, err := aicontext.Minify(projectAssignedNode(nodes[0]), aicontext.LevelDetail)
		if err != nil {
			return nil, nil, errors.New("Assigned node data is unavailable")
		}
		if in.Include != "" || in.Relationship != "" || !strings.EqualFold(strings.TrimSpace(in.Context), "none") {
			return assignedMCPResult(map[string]any{"resource": row, "contextUnavailable": "Only the assigned Node object is authorized"})
		}
		return assignedMCPResult(row)
	})
	return http.NewCrossOriginProtection().Handler(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return s },
		&mcp.StreamableHTTPOptions{Stateless: true, MaxRequestBodyBytes: assignedMCPMaxBody}))
}

func assignedMCPResult(data any) (*mcp.CallToolResult, any, error) {
	body, err := json.Marshal(data)
	if err != nil {
		return nil, nil, errors.New("Assigned node data is unavailable")
	}
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(body)}}}, nil, nil
}

const assignedMCPMaxBody = 1 << 20

func (g *gateway) interceptAssignedMCP(w http.ResponseWriter, r *http.Request, c *child, user *auth.User) bool {
	if r.Method != http.MethodPost || r.Body == nil {
		return false
	}
	switch strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, c.base), "/") {
	case "/mcp", "/mcp-readonly":
	default:
		return false
	}
	admin, err := g.sup.repo.IsAdmin(user.Username)
	if err != nil || admin {
		return false // 上游仍以原身份鉴权。
	}
	original := r.Body
	body, err := io.ReadAll(io.LimitReader(original, assignedMCPMaxBody+1))
	if err != nil {
		projectNodeError(w, http.StatusBadRequest, "Invalid MCP request body")
		return true
	}
	if len(body) > assignedMCPMaxBody {
		// 不改写非目标工具的大小限制或正文。
		r.Body = &replayMCPBody{Reader: io.MultiReader(bytes.NewReader(body), original), Closer: original}
		return false
	}
	_ = original.Close()
	r.Body = io.NopCloser(bytes.NewReader(body))
	var call struct {
		Method string `json:"method"`
		Params struct {
			Name      string `json:"name"`
			Arguments struct {
				Kind  string `json:"kind"`
				Group string `json:"group"`
			} `json:"arguments"`
		} `json:"params"`
	}
	if json.Unmarshal(body, &call) != nil || call.Method != "tools/call" ||
		(call.Params.Name != "list_resources" && call.Params.Name != "get_resource") ||
		call.Params.Arguments.Group != "" || !coreNodeKind(call.Params.Arguments.Kind) {
		return false
	}
	ctx := context.WithValue(r.Context(), assignedMCPContextKey{}, assignedMCPCaller{g: g, c: c, user: user.Username})
	w.Header().Set("Cache-Control", "no-store")
	assignedMCPHandler.ServeHTTP(w, r.WithContext(ctx))
	return true
}

type replayMCPBody struct {
	io.Reader
	io.Closer
}

func (caller assignedMCPCaller) nodes(ctx context.Context, kind, group, namespace, name string) ([]*corev1.Node, error) {
	unavailable := errors.New("Assigned node data is unavailable")
	denied := errors.New("Current project ops permission is required")
	if caller.g == nil || group != "" || !coreNodeKind(kind) || namespace != "" {
		return nil, errors.New("Nodes are cluster-scoped; omit namespace and group")
	}
	g, c := caller.g, caller.c
	rec := g.currentNodeCluster(c)
	if rec == nil {
		return nil, unavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	projectNS, err := g.sup.repo.ProjectOpsNamespaces(ctx, c.name, caller.user)
	if err != nil {
		return nil, unavailable
	}
	if len(projectNS) == 0 {
		return nil, denied
	}
	vis := g.nodeVisibilityFor(c.name, caller.user)
	if vis.admin || vis.err != nil {
		return nil, unavailable
	}
	client, err := g.sup.kubeClient(*rec)
	if err != nil {
		return nil, unavailable
	}
	checked := map[string]bool{}
	nodes := []*corev1.Node{}
	for _, want := range vis.nodes {
		ns := projectNodeNamespace(want)
		if !projectNS[ns] || (name != "" && want.Name != name) {
			continue
		}
		allowed, checkedBefore := checked[ns]
		if !checkedBefore {
			allowed, err = effectiveProjectNodeOps(ctx, client, rec, ns, caller.user)
			if err != nil {
				return nil, unavailable
			}
			checked[ns] = allowed
		}
		if !allowed {
			continue
		}
		current, err := client.CoreV1().Nodes().Get(ctx, want.Name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) || err == nil && !assignedNodeMatches(want, current) {
			continue
		}
		if err != nil {
			return nil, unavailable
		}
		nodes = append(nodes, current)
	}
	if ctx.Err() != nil || g.currentNodeCluster(c) == nil {
		return nil, unavailable
	}
	if len(nodes) == 0 {
		if name != "" {
			return nil, errors.New("Node not found in the assigned scope")
		}
		return nil, denied
	}
	slices.SortFunc(nodes, func(a, b *corev1.Node) int { return strings.Compare(a.Name, b.Name) })
	return nodes, nil
}
