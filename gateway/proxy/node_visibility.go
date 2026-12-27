package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/skyhook-io/radar/pkg/health"
	"github.com/skyhook-io/radar/pkg/resourceapi"
	"github.com/skyhook-io/radar/pkg/timelineapi"
	"github.com/skyhook-io/radar/pkg/topology"
)

// --- per-cluster node cache -------------------------------------------------

// nodeCacheEntry holds one cluster's last node list. The full objects are
// kept so fleet counts can be recomputed with the child's own bucket logic
// (health.CountNodeFleet) instead of a second, drifting implementation.
type nodeCacheEntry struct {
	instance *child
	timeline string
	mu       sync.Mutex
	at       time.Time
	nodes    []*corev1.Node
	err      error
}

const (
	nodeCacheTTL           = 30 * time.Second
	nodeCacheErrTTL        = 5 * time.Second
	maxNodeProjectionBytes = 32 << 20
)

// cachedNodes returns the cluster's nodes, refreshing through the managed
// kubeconfig when stale. Errors are cached briefly so an unreachable cluster
// is not hammered once per request; callers treat any error as "no nodes".
func (g *gateway) cachedNodes(cluster string) ([]*corev1.Node, error) {
	instance := g.sup.find(cluster)
	rec := g.clusterRecord(cluster)
	if rec == nil || rec.Removing || (instance != nil && (instance.timelineID != rec.TimelineID || instance.removing.Load())) {
		return nil, fmt.Errorf("node inventory unavailable")
	}
	g.nodeCacheMu.Lock()
	if g.nodeCache == nil {
		g.nodeCache = map[string]*nodeCacheEntry{}
	}
	e := g.nodeCache[cluster]
	if e == nil || e.instance != instance || e.timeline != rec.TimelineID {
		e = &nodeCacheEntry{instance: instance, timeline: rec.TimelineID}
		g.nodeCache[cluster] = e
	}
	g.nodeCacheMu.Unlock()

	e.mu.Lock()
	defer e.mu.Unlock()
	ttl := nodeCacheTTL
	if e.err != nil {
		ttl = nodeCacheErrTTL
	}
	if !e.at.IsZero() && time.Since(e.at) < ttl {
		if g.sup.find(cluster) != instance || (instance != nil && instance.removing.Load()) {
			return nil, fmt.Errorf("node inventory instance changed")
		}
		return e.nodes, e.err
	}
	started := time.Now()
	nodes, err := g.listNodesForRecord(context.Background(), *rec)
	if g.sup.find(cluster) != instance || (instance != nil && instance.removing.Load()) {
		return nil, fmt.Errorf("node inventory instance changed")
	}
	e.at, e.nodes, e.err = started, nodes, err
	return nodes, err
}

func (g *gateway) listNodesForRecord(parent context.Context, rec ClusterRecord) ([]*corev1.Node, error) {
	client, err := g.sup.kubeClient(rec)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	list, err := client.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	nodes := make([]*corev1.Node, len(list.Items))
	for i := range list.Items {
		nodes[i] = &list.Items[i]
	}
	return nodes, nil
}

// invalidateNodeCache drops a cluster's cached list so the next read observes
// a label change immediately (called after a successful PUT node-labels).
func (g *gateway) invalidateNodeCache(cluster string) {
	g.nodeCacheMu.Lock()
	delete(g.nodeCache, cluster)
	g.nodeCacheMu.Unlock()
}

// --- visibility decision ----------------------------------------------------

// nodeVisibility is one caller's resolved node reach on one cluster. nodes
// is the visible subset of the cached list, for fleet-count recomputation.
type nodeVisibility struct {
	admin bool
	names map[string]bool
	nodes []*corev1.Node
	err   error
}

func (g *gateway) nodeVisibilityFor(cluster, username string) nodeVisibility {
	vis := nodeVisibility{names: map[string]bool{}}
	if username == "" {
		return vis
	}
	admin, err := g.sup.repo.IsAdmin(username)
	if err != nil || admin {
		vis.admin, vis.err = admin && err == nil, err
		return vis
	}
	grants, err := g.sup.repo.EffectiveGrants(cluster)
	if err != nil {
		vis.err = err
		return vis
	}
	nsSet := map[string]bool{}
	for _, gr := range grants {
		if gr.Username == username {
			nsSet[gr.Namespace] = true
		}
	}
	if len(nsSet) == 0 {
		return vis
	}
	nodes, err := g.cachedNodes(cluster)
	if err != nil {
		vis.err = err
		return vis
	}
	for _, n := range nodes {
		if ns := projectNodeNamespace(n); ns != "" && nsSet[ns] {
			vis.names[n.Name] = true
			vis.nodes = append(vis.nodes, n)
		}
	}
	return vis
}

// --- surface classification -------------------------------------------------

type nodeSurface int

const (
	nodeSurfaceNone           nodeSurface = iota
	nodeSurfaceList                       // /api/resources/nodes (raw, summary, table)
	nodeSurfaceDetail                     // node detail / cascade-preview / delete-access / audit / policy
	nodeSurfaceTopology                   // /api/topology
	nodeSurfaceStream                     // /api/events/stream (SSE)
	nodeSurfaceVitals                     // /api/vitals
	nodeSurfaceDashboard                  // /api/dashboard
	nodeSurfaceResourceCounts             // /api/resource-counts
	nodeSurfaceNamedNode                  // allocated / drain-plan / node metrics → 403
	nodeSurfaceTopNodes                   // /api/metrics/top/nodes
	nodeSurfaceSearch                     // /api/search
	nodeSurfaceEvents                     // /api/events (corev1.Event array)
	nodeSurfaceChanges                    // /api/changes (TimelineEvent array)
	nodeSurfaceTimeline                   // /api/timeline/events (NDJSON)
	nodeSurfaceIssues                     // /api/issues
	nodeSurfaceForbidden                  // capacity / GPU cluster-wide views → 403
)

// splitClusterAPIPath splits a gateway data-plane path into the cluster name
// and the child's own /api/... path. Non-data-plane paths return ok=false.
func splitClusterAPIPath(path string) (cluster, apiPath string, ok bool) {
	rest, found := strings.CutPrefix(path, "/c/")
	if !found {
		return "", "", false
	}
	i := strings.IndexByte(rest, '/')
	if i <= 0 {
		return "", "", false
	}
	cluster, apiPath = rest[:i], rest[i:]
	if !strings.HasPrefix(apiPath, "/api/") {
		return "", "", false
	}
	return cluster, apiPath, true
}

func coreNodeKind(kind string) bool {
	return strings.EqualFold(kind, "node") || strings.EqualFold(kind, "nodes")
}

func nodeResourcePath(apiPath string) (rest []string, list, match bool) {
	for _, prefix := range []string{"/api/resources/", "/api/audit/resource/", "/api/policy/resource/"} {
		if tail, ok := strings.CutPrefix(apiPath, prefix); ok {
			parts := strings.Split(tail, "/")
			if coreNodeKind(parts[0]) {
				return parts[1:], prefix == "/api/resources/" && (len(parts) == 1 || len(parts) == 2 && parts[1] == ""), true
			}
		}
	}
	return nil, false, false
}

func classifiedNodeSurface(apiPath, group string) nodeSurface {
	if group != "" && strings.HasPrefix(apiPath, "/api/resources/") {
		if _, _, match := nodeResourcePath(apiPath); match {
			return nodeSurfaceNone
		}
	}
	return nodeSurfaceFor(apiPath)
}

func nodeSurfaceFor(apiPath string) nodeSurface {
	if _, list, match := nodeResourcePath(apiPath); match {
		if list {
			return nodeSurfaceList
		}
		return nodeSurfaceDetail
	}
	switch {
	case apiPath == "/api/topology":
		return nodeSurfaceTopology
	case apiPath == "/api/events/stream":
		return nodeSurfaceStream
	case apiPath == "/api/vitals":
		return nodeSurfaceVitals
	case apiPath == "/api/dashboard":
		return nodeSurfaceDashboard
	case apiPath == "/api/resource-counts":
		return nodeSurfaceResourceCounts
	case strings.HasPrefix(apiPath, "/api/nodes/"), strings.HasPrefix(apiPath, "/api/metrics/nodes/"):
		return nodeSurfaceNamedNode
	case apiPath == "/api/metrics/top/nodes":
		return nodeSurfaceTopNodes
	case apiPath == "/api/search":
		return nodeSurfaceSearch
	case apiPath == "/api/events":
		return nodeSurfaceEvents
	case apiPath == "/api/changes":
		return nodeSurfaceChanges
	case apiPath == "/api/timeline/events":
		return nodeSurfaceTimeline
	case apiPath == "/api/issues":
		return nodeSurfaceIssues
	case apiPath == "/api/capacity" || strings.HasPrefix(apiPath, "/api/capacity/"),
		strings.HasPrefix(apiPath, "/api/gpus/"):
		return nodeSurfaceForbidden
	}
	return nodeSurfaceNone
}

// isNodeFilteredPath reports whether the director must force identity
// encoding so the response can be rewritten (same posture as redact.go).
func isNodeFilteredPath(path string) bool {
	_, apiPath, ok := splitClusterAPIPath(path)
	return ok && nodeSurfaceFor(apiPath) != nodeSurfaceNone
}

// nodeDetailName extracts the node name from a detail-shaped path. The
// frontend uses "_" for the cluster-scoped namespace segment; an empty
// segment ("//") is accepted too. "" means unparseable → fail closed.
func nodeDetailName(apiPath string) string {
	parts, _, match := nodeResourcePath(apiPath)
	if !match || len(parts) < 2 {
		return ""
	}
	return parts[1]
}

// namedNodeName extracts the node name from /api/nodes/<name>/... and
// /api/metrics/nodes/<name>[/history].
func namedNodeName(apiPath string) string {
	rest := strings.TrimPrefix(apiPath, "/api/")
	rest = strings.TrimPrefix(rest, "metrics/")
	rest = strings.TrimPrefix(rest, "nodes/")
	name, _, _ := strings.Cut(rest, "/")
	return name
}

// --- ModifyResponse entry ---------------------------------------------------

// filterNodeVisibility narrows every node read surface for non-admins. Runs
// after redactChildResponse; the director requests identity encoding so that
// tenant responses can be projected. Admin responses keep their native path.
func (g *gateway) filterNodeVisibility(resp *http.Response, instance *child) error {
	if resp.Request == nil || resp.StatusCode != http.StatusOK {
		return nil
	}
	cluster, apiPath, ok := splitClusterAPIPath(resp.Request.URL.Path)
	if !ok {
		return nil
	}
	surface := classifiedNodeSurface(apiPath, resp.Request.URL.Query().Get("group"))
	if surface == nodeSurfaceNone {
		return nil
	}
	// Everything here is a read except drain-plan, a POST preview.
	if resp.Request.Method != http.MethodGet &&
		!(surface == nodeSurfaceNamedNode && resp.Request.Method == http.MethodPost) {
		return nil
	}
	username := resp.Request.Header.Get("X-Forwarded-User")
	vis := g.nodeVisibilityFor(cluster, username)
	if vis.admin {
		return nil
	}
	if enc := resp.Header.Get("Content-Encoding"); enc != "" && enc != "identity" {
		return rewriteNodeResponse(resp, http.StatusServiceUnavailable, "Scoped node data is unavailable")
	}
	if !g.nodeProxyInstanceCurrent(cluster, instance) {
		return rewriteNodeResponse(resp, http.StatusServiceUnavailable, "Node inventory unavailable")
	}

	switch surface {
	case nodeSurfaceStream:
		return g.filterNodeEventStream(resp, cluster, username, instance)
	case nodeSurfaceForbidden:
		return rewriteNodeResponse(resp, http.StatusForbidden,
			"capacity and GPU views aggregate the whole cluster and are available to gateway super admins only")
	case nodeSurfaceNamedNode:
		if !vis.names[namedNodeName(apiPath)] {
			return rewriteNodeResponse(resp, http.StatusForbidden, "this node is not visible to your account")
		}
		return nil
	case nodeSurfaceDetail:
		name := nodeDetailName(apiPath)
		if name == "" || !vis.names[name] {
			return rewriteNodeResponse(resp, http.StatusNotFound, "node not found")
		}
		return nil
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxNodeProjectionBytes+1))
	if err != nil || len(body) > maxNodeProjectionBytes {
		return rewriteNodeResponse(resp, http.StatusServiceUnavailable, "Scoped node data is unavailable")
	}
	_ = resp.Body.Close()
	if surface == nodeSurfaceTimeline {
		out, complete := filterTimelineNDJSON(body, vis.names)
		if !complete || !g.nodeProxyInstanceCurrent(cluster, instance) {
			return rewriteNodeResponse(resp, http.StatusServiceUnavailable, "Scoped timeline data is unavailable")
		}
		resp.Body = io.NopCloser(bytes.NewReader(out))
		resp.ContentLength = int64(len(out))
		resp.Header.Set("Content-Length", strconv.Itoa(len(out)))
		return nil
	}
	var doc any
	if err := json.Unmarshal(body, &doc); err != nil {
		return rewriteNodeResponse(resp, http.StatusServiceUnavailable, "Scoped node data is unavailable")
	}
	switch surface {
	case nodeSurfaceTopNodes, nodeSurfaceEvents, nodeSurfaceChanges:
		if _, ok := doc.([]any); !ok && doc != nil {
			return rewriteNodeResponse(resp, http.StatusServiceUnavailable, "Scoped node data is unavailable")
		}
	default:
		if _, ok := doc.(map[string]any); !ok {
			return rewriteNodeResponse(resp, http.StatusServiceUnavailable, "Scoped node data is unavailable")
		}
	}
	switch surface {
	case nodeSurfaceList:
		filterNodeList(doc, vis.names)
	case nodeSurfaceTopology:
		filterNodeTopology(doc, vis.names)
	case nodeSurfaceVitals:
		if vis.err != nil {
			return rewriteNodeResponse(resp, http.StatusServiceUnavailable, "Node inventory unavailable")
		}
		recountVitalsNodes(doc, vis.nodes)
	case nodeSurfaceDashboard:
		if vis.err != nil {
			return rewriteNodeResponse(resp, http.StatusServiceUnavailable, "Node inventory unavailable")
		}
		filterDashboardNodes(doc, vis)
	case nodeSurfaceResourceCounts:
		projectResourceNodeCount(doc, vis)
	case nodeSurfaceTopNodes:
		doc = filterNamedArray(doc, vis.names, func(item map[string]any) (string, bool) {
			name, _ := item["name"].(string)
			return name, true
		})
	case nodeSurfaceSearch:
		filterSearchHits(doc, vis.names)
	case nodeSurfaceEvents:
		// 节点事件的正文和 related 可能包含无权读取的工作负载。
		doc = filterNamedArray(doc, nil, func(item map[string]any) (string, bool) {
			for _, key := range []string{"involvedObject", "regarding", "related"} {
				if ref, ok := item[key].(map[string]any); ok {
					if kind, _ := ref["kind"].(string); strings.EqualFold(kind, "Node") {
						return "", true
					}
				}
			}
			return "", false
		})
	case nodeSurfaceChanges:
		doc = filterNodeChanges(doc, vis.names)
	case nodeSurfaceIssues:
		filterIssues(doc, vis.names)
	}
	out, err := json.Marshal(doc)
	if err != nil || !g.nodeProxyInstanceCurrent(cluster, instance) {
		return rewriteNodeResponse(resp, http.StatusServiceUnavailable, "Scoped node data is unavailable")
	}
	resp.Body = io.NopCloser(bytes.NewReader(out))
	resp.ContentLength = int64(len(out))
	resp.Header.Set("Content-Length", strconv.Itoa(len(out)))
	return nil
}

// rewriteNodeResponse replaces a child answer with a gateway error JSON,
// the same {"error": ...} shape the child itself emits.
func rewriteNodeResponse(resp *http.Response, code int, msg string) error {
	if resp.Body != nil {
		_ = resp.Body.Close()
	}
	body, _ := json.Marshal(map[string]string{"error": msg})
	resp.StatusCode = code
	resp.Status = fmt.Sprintf("%d %s", code, http.StatusText(code))
	resp.Body = io.NopCloser(bytes.NewReader(body))
	resp.ContentLength = int64(len(body))
	resp.Header.Set("Content-Type", "application/json")
	resp.Header.Set("Content-Length", strconv.Itoa(len(body)))
	resp.Header.Del("Content-Encoding")
	return nil
}

// --- JSON surface filters ---------------------------------------------------

func projectResourceNodeCount(doc any, vis nodeVisibility) {
	m, ok := doc.(map[string]any)
	if !ok {
		return
	}
	counts, ok := m["counts"].(map[string]any)
	if !ok {
		return
	}
	updateMarker := func(key string, add bool) {
		items, _ := m[key].([]any)
		items = slices.DeleteFunc(items, func(item any) bool { value, _ := item.(string); return value == "Node" })
		if add {
			items = append(items, "Node")
		}
		if len(items) == 0 {
			delete(m, key)
		} else {
			m[key] = items
		}
	}
	updateMarker("forbidden", false)
	updateMarker("unavailable", vis.err != nil)
	if reasons, ok := m["reasons"].(map[string]any); ok {
		delete(reasons, "Node")
	}
	coverage, _ := m["coverage"].(map[string]any)
	if vis.err != nil {
		delete(counts, "Node")
		delete(coverage, "Node")
		return
	}
	if coverage == nil {
		coverage = map[string]any{}
		m["coverage"] = coverage
	}
	scope := resourceapi.Scope{Type: resourceapi.ScopeCluster}
	coverage["Node"] = resourceapi.Coverage{
		Status: resourceapi.CoverageComplete, Scope: scope, Read: &scope,
		NarrowedBy: []resourceapi.Narrowing{resourceapi.NarrowedByUserAccess},
	}
	counts["Node"] = len(vis.nodes)
}

// kindNameOf reads the {kind, name} identity shared by TimelineEvent,
// DashboardChange and issue rows; nodeRow=false for non-Node kinds.
func kindNameOf(item map[string]any) (name string, nodeRow bool) {
	kind, _ := item["kind"].(string)
	name, _ = item["name"].(string)
	return name, strings.EqualFold(kind, "Node")
}

// filterNamedArray keeps array entries unless identify marks them an
// invisible Node row. Non-array documents pass through untouched.
func filterNamedArray(doc any, names map[string]bool, identify func(map[string]any) (string, bool)) any {
	arr, ok := doc.([]any)
	if !ok {
		return doc
	}
	kept := make([]any, 0, len(arr))
	for _, item := range arr {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if name, nodeRow := identify(m); nodeRow && !names[name] {
			continue
		}
		kept = append(kept, item)
	}
	return kept
}

// filterNodeList narrows the resources list envelope's items and drops the
// table cells of removed rows (cells is keyed by metadata.uid).
func filterNodeList(doc any, names map[string]bool) {
	m, ok := doc.(map[string]any)
	if !ok {
		return
	}
	items, ok := m["items"].([]any)
	if !ok {
		return
	}
	cells, _ := m["cells"].(map[string]any)
	kept := make([]any, 0, len(items))
	for _, item := range items {
		im, ok := item.(map[string]any)
		if !ok {
			continue
		}
		meta, _ := im["metadata"].(map[string]any)
		name, _ := meta["name"].(string)
		if names[name] {
			kept = append(kept, item)
			continue
		}
		if uid, _ := meta["uid"].(string); uid != "" && cells != nil {
			delete(cells, uid)
		}
	}
	m["items"] = kept
}

// filterNodeTopology strips invisible Node vertices and every edge touching
// them. Only Karpenter/CAPI-managed nodes appear in the topology at all.
func filterNodeTopology(doc any, names map[string]bool) {
	m, ok := doc.(map[string]any)
	if !ok {
		return
	}
	nodes, ok := m["nodes"].([]any)
	if !ok {
		return
	}
	removed := map[string]bool{}
	kept := make([]any, 0, len(nodes))
	for _, item := range nodes {
		nm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if name, nodeRow := kindNameOf(nm); nodeRow {
			if !names[name] {
				if id, _ := nm["id"].(string); id != "" {
					removed[id] = true
				}
				continue
			}
			// Node 顶点只保留导航与状态；data 可能包含任意标签和原始对象。
			if _, ok := nm["data"]; ok {
				nm["data"] = map[string]any{}
			}
		} else if kind, _ := nm["kind"].(string); strings.EqualFold(kind, "Pod") {
			// Pod 的调度引用可能没有对应的 Node 顶点，仍须按同一归属范围裁剪。
			if data, ok := nm["data"].(map[string]any); ok {
				if nodeName, _ := data["nodeName"].(string); !names[nodeName] {
					delete(data, "nodeName")
				}
			}
		}
		kept = append(kept, item)
	}
	m["nodes"] = kept
	// 上游在按权限删顶点前计算估值和告警，不能将其当作收窄后的图数据。
	delete(m, "estimatedNodes")
	delete(m, "warnings")
	if edges, ok := m["edges"].([]any); ok {
		keptEdges := make([]any, 0, len(edges))
		for _, item := range edges {
			em, ok := item.(map[string]any)
			if !ok {
				continue
			}
			src, _ := em["source"].(string)
			dst, _ := em["target"].(string)
			if removed[src] || removed[dst] {
				continue
			}
			keptEdges = append(keptEdges, item)
		}
		m["edges"] = keptEdges
	}
}

// fleetCountsMap renders health.NodeFleetCounts with the child's own JSON
// field names (NodeCount is an alias of it).
func fleetCountsMap(nodes []*corev1.Node) map[string]any {
	c := health.CountNodeFleet(nodes, time.Now())
	return map[string]any{
		"total": c.Total, "ready": c.Ready, "notReady": c.NotReady,
		"cordoned": c.Cordoned, "removing": c.Removing, "removingUnhealthy": c.RemovingUnhealthy,
	}
}

func recountVitalsNodes(doc any, visible []*corev1.Node) {
	if m, ok := doc.(map[string]any); ok {
		m["nodes"] = fleetCountsMap(visible)
		// 汇总没有逐节点来源，不能混用全域指标与已分配节点的分母。
		for _, key := range []string{"cpu", "memory", "usageUnreportedNodes", "usageMissingNodes", "requestsNamespaces"} {
			delete(m, key)
		}
		if _, ok := m["metricsServerAvailable"]; ok {
			m["metricsServerAvailable"] = false
		}
		if coverage, ok := m["completeness"].(map[string]any); ok {
			complete := coverage["accessRestricted"] != true
			for _, key := range []string{"pending", "failed", "restricted"} {
				if rows, ok := coverage[key].([]any); ok {
					rows = slices.DeleteFunc(rows, func(v any) bool { return v == "Node" })
					coverage[key] = rows
					complete = complete && len(rows) == 0
				}
			}
			coverage["complete"] = complete
		}
	}
}

// filterDashboardNodes 不把全局池的截断列表冒充成租户库存。
func filterDashboardNodes(doc any, vis nodeVisibility) {
	m, ok := doc.(map[string]any)
	if !ok {
		return
	}
	if rc, ok := m["resourceCounts"].(map[string]any); ok {
		rc["nodes"] = fleetCountsMap(vis.nodes)
	}
	delete(m, "nodePools")
	delete(m, "nodeVersionSkew")
	if _, ok := m["metrics"]; ok {
		m["metrics"] = nil
	}
	if _, ok := m["metricsServerAvailable"]; ok {
		m["metricsServerAvailable"] = false
	}
	if problems, ok := m["problems"].([]any); ok {
		m["problems"] = filterNamedArray(problems, nil, kindNameOf)
	}
	if changes, ok := m["recentChanges"].([]any); ok {
		m["recentChanges"] = filterNodeChanges(changes, vis.names)
	}
}

func filterSearchHits(doc any, names map[string]bool) {
	m, ok := doc.(map[string]any)
	if !ok {
		return
	}
	hits, ok := m["hits"].([]any)
	if !ok {
		return
	}
	kept := filterNamedArray(hits, names, kindNameOf).([]any)
	for i, item := range kept {
		row := item.(map[string]any)
		if name, nodeRow := kindNameOf(row); nodeRow {
			kept[i] = map[string]any{"kind": "Node", "name": name, "score": 0}
		}
	}
	m["hits"] = kept
	// total_matched 和 searched 在分页前计算，无法从一页命中数反推。
	m["total"] = len(kept)
	if m["total_matched"] == float64(len(hits)) {
		m["total_matched"] = len(kept)
	} else {
		delete(m, "total_matched")
	}
	delete(m, "searched")
	delete(m, "filter_errors")
	delete(m, "filter_error_sample")
}

func filterIssues(doc any, names map[string]bool) {
	m, ok := doc.(map[string]any)
	if !ok {
		return
	}
	if issues, ok := m["issues"].([]any); ok {
		kept := filterNamedArray(issues, nil, kindNameOf).([]any)
		m["issues"] = kept
		if m["scheduling_blocker_view"] != true {
			m["total"] = len(kept)
			if m["total_matched"] == float64(len(issues)) {
				m["total_matched"] = len(kept)
			} else {
				delete(m, "total_matched")
			}
		}
	}
	delete(m, "filter_error_sample")
	if changes, ok := m["recent_changes"].([]any); ok {
		m["recent_changes"] = filterNodeChanges(changes, names)
	}
}

// 节点变更只暴露身份、时间和已知操作，不携带快照、diff 或自由文本。
func projectNodeChange(row map[string]any, names map[string]bool) (map[string]any, bool) {
	name, nodeRow := kindNameOf(row)
	if !nodeRow {
		return row, true
	}
	if !names[name] || row["source"] == "k8s_event" {
		return nil, false
	}
	out := map[string]any{"kind": "Node", "name": name}
	for _, key := range []string{"operation", "changeType", "eventType"} {
		if v, _ := row[key].(string); v == "add" || v == "update" || v == "delete" || v == "create" {
			out[key] = v
		}
	}
	for _, key := range []string{"timestamp", "createdAt"} {
		if raw, ok := row[key].(string); ok {
			if _, err := time.Parse(time.RFC3339Nano, raw); err == nil {
				out[key] = raw
			}
		}
	}
	if ns, ok := row["namespace"].(string); ok && ns == "" {
		out["namespace"] = ""
	}
	if source, _ := row["source"].(string); source == "informer" || source == "historical" {
		out["source"] = source
	}
	if seq, ok := row["seq"].(float64); ok && seq > 0 {
		out["seq"] = seq
	}
	if kind, _ := out["source"].(string); kind != "" {
		out["id"] = fmt.Sprintf("Node/%s/%v/%v", name, out["timestamp"], out["seq"])
	}
	return out, true
}

func filterNodeChanges(doc any, names map[string]bool) any {
	rows, ok := doc.([]any)
	if !ok {
		return []any{}
	}
	out := make([]any, 0, len(rows))
	for _, item := range rows {
		if row, ok := item.(map[string]any); ok {
			if projected, keep := projectNodeChange(row, names); keep {
				out = append(out, projected)
			}
		}
	}
	return out
}

// filterTimelineNDJSON drops invisible Node rows from the timeline stream,
// keeping the terminal end record (its cursor must keep advancing).
func filterTimelineNDJSON(body []byte, names map[string]bool) ([]byte, bool) {
	var out bytes.Buffer
	complete := false
	for _, line := range bytes.Split(body, []byte("\n")) {
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			continue
		}
		if complete {
			return nil, false
		}
		var row map[string]any
		if err := json.Unmarshal(trimmed, &row); err != nil || row == nil {
			return nil, false
		}
		if row["type"] == "end" {
			var end timelineapi.EndRecord
			if err := json.Unmarshal(trimmed, &end); err != nil {
				return nil, false
			}
			trimmed, _ = json.Marshal(end)
			complete = true
		} else if _, nodeRow := kindNameOf(row); nodeRow {
			projected, keep := projectNodeChange(row, names)
			if !keep {
				continue
			}
			trimmed, _ = json.Marshal(projected)
		} else if kind, _ := row["kind"].(string); kind == "" {
			return nil, false
		}
		out.Write(trimmed)
		out.WriteByte('\n')
	}
	return out.Bytes(), complete
}

// --- SSE stream filter ------------------------------------------------------

// filterNodeEventStream wraps the SSE body in a frame-at-a-time filter:
// topology frames lose invisible Node vertices/edges, Node resource-change
// frames drop whole when invisible, everything else passes through. Frames
// are buffered whole (event line + data lines + blank terminator) so a frame
// is never half-forwarded; the pipe keeps the proxy's immediate-flush
// streaming semantics. Visibility is re-resolved per filtered frame — a
// long-lived stream must observe grant and label changes mid-flight.
func (g *gateway) nodeProxyInstanceCurrent(cluster string, instance *child) bool {
	return g.sup.find(cluster) == instance && (instance == nil || !instance.removing.Load())
}

func (g *gateway) filterNodeEventStream(resp *http.Response, cluster, username string, instance *child) error {
	src := resp.Body
	pr, pw := io.Pipe()
	resp.Body = pr
	resp.ContentLength = -1
	resp.Header.Del("Content-Length")
	go func() {
		defer src.Close()
		defer pw.Close()
		scanner := bufio.NewScanner(src)
		// Topology frames on large clusters run to megabytes.
		scanner.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
		var frame []string
		emit := func() bool {
			if len(frame) == 0 {
				return true
			}
			if !g.nodeProxyInstanceCurrent(cluster, instance) {
				return false
			}
			out, keep := g.filterSSEFrame(frame, cluster, username)
			if !g.nodeProxyInstanceCurrent(cluster, instance) {
				return false
			}
			frame = frame[:0]
			if !keep {
				return true
			}
			if _, err := io.WriteString(pw, out); err != nil {
				pw.CloseWithError(err)
				return false
			}
			return true
		}
		for scanner.Scan() {
			line := scanner.Text()
			if line != "" {
				frame = append(frame, line)
				continue
			}
			if !emit() {
				return
			}
		}
		// A trailing frame without its blank terminator is incomplete; drop
		// it (fail closed) and end the stream with the scanner's outcome.
		pw.CloseWithError(scanner.Err())
	}()
	return nil
}

// 租户流只转发已知帧；携带节点数据的帧需要按当前范围重新投影。
func (g *gateway) filterSSEFrame(frame []string, cluster, username string) (string, bool) {
	var event string
	var data []string
	for _, line := range frame {
		switch {
		case strings.HasPrefix(line, "event:"):
			event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			data = append(data, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	raw := strings.Join(frame, "\n") + "\n\n"
	switch event {
	case "topology":
		var doc map[string]any
		if err := json.Unmarshal([]byte(strings.Join(data, "\n")), &doc); err != nil || doc == nil {
			return "", false
		}
		if _, ok := doc["nodes"].([]any); !ok {
			return "", false
		}
		vis := g.nodeVisibilityFor(cluster, username)
		if vis.admin {
			return raw, true
		}
		if vis.err != nil {
			return "", false
		}
		filterNodeTopology(doc, vis.names)
		out, err := json.Marshal(doc)
		if err != nil {
			return "", false
		}
		return "event: topology\ndata: " + string(out) + "\n\n", true
	case "k8s_event":
		var row map[string]any
		if err := json.Unmarshal([]byte(strings.Join(data, "\n")), &row); err != nil {
			return "", false
		}
		if _, nodeRow := kindNameOf(row); !nodeRow {
			return raw, row["kind"] != nil
		}
		vis := g.nodeVisibilityFor(cluster, username)
		if vis.admin {
			return raw, true
		}
		if vis.err != nil {
			return "", false
		}
		projected, keep := projectNodeChange(row, vis.names)
		if !keep {
			return "", false
		}
		out, err := json.Marshal(projected)
		return "event: k8s_event\ndata: " + string(out) + "\n\n", err == nil
	case "heartbeat", "deferred_ready", "context_switch_progress", "context_changed", "connection_state", "error":
		return raw, true
	case "topology_status":
		var status topology.Status
		if err := json.Unmarshal([]byte(strings.Join(data, "\n")), &status); err != nil {
			return "", false
		}
		out, err := json.Marshal(status)
		return "event: topology_status\ndata: " + string(out) + "\n\n", err == nil
	default:
		return "", false
	}
}
