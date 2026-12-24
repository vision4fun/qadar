package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/skyhook-io/radar/pkg/health"
)

// Node visibility is label-gated here, at the only data-plane exit tenants
// have. The RBAC sync (nodes_rbac.go) grants every grantee read-only nodes
// access so the child's SAR checks pass; this filter then narrows every node
// read surface to the nodes carrying namespace=<a namespace
// the user holds a grant on>. Super admins bypass everything. Fail-closed
// throughout: a missing identity, a failed grant lookup or a failed node
// cache refresh means a non-admin sees no nodes at all.
//
// Writes need no gateway handling: node-reader is read-only, so the child's
// impersonated SAR already denies cordon/drain/label writes by tenants.

// --- per-cluster node cache -------------------------------------------------

// nodeCacheEntry holds one cluster's last node list. The full objects are
// kept so fleet counts can be recomputed with the child's own bucket logic
// (health.CountNodeFleet) instead of a second, drifting implementation.
type nodeCacheEntry struct {
	mu    sync.Mutex
	at    time.Time
	nodes []*corev1.Node
	err   error
}

const (
	nodeCacheTTL    = 30 * time.Second
	nodeCacheErrTTL = 5 * time.Second
)

// cachedNodes returns the cluster's nodes, refreshing through the managed
// kubeconfig when stale. Errors are cached briefly so an unreachable cluster
// is not hammered once per request; callers treat any error as "no nodes".
func (g *gateway) cachedNodes(cluster string) ([]*corev1.Node, error) {
	g.nodeCacheMu.Lock()
	if g.nodeCache == nil {
		g.nodeCache = map[string]*nodeCacheEntry{}
	}
	e := g.nodeCache[cluster]
	if e == nil {
		e = &nodeCacheEntry{}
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
		return e.nodes, e.err
	}
	nodes, err := g.listClusterNodes(cluster)
	e.at, e.nodes, e.err = time.Now(), nodes, err
	return nodes, err
}

func (g *gateway) listClusterNodes(cluster string) ([]*corev1.Node, error) {
	recs, err := g.sup.repo.ListClusters()
	if err != nil {
		return nil, err
	}
	var rec *ClusterRecord
	for i := range recs {
		if recs[i].Name == cluster {
			rec = &recs[i]
			break
		}
	}
	if rec == nil {
		return nil, fmt.Errorf("unknown cluster: %s", cluster)
	}
	client, err := g.sup.kubeClient(*rec)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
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
}

func (g *gateway) nodeVisibilityFor(cluster, username string) nodeVisibility {
	vis := nodeVisibility{names: map[string]bool{}}
	if username != "" {
		if admin, err := g.sup.repo.IsAdmin(username); err == nil && admin {
			vis.admin = true
			return vis
		}
	}
	grants, err := g.sup.repo.EffectiveGrants(cluster)
	if err != nil {
		return vis // fail closed: no grants resolvable, no nodes visible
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
		return vis // fail closed: cache refresh failed
	}
	for _, n := range nodes {
		if ns := n.Labels[nodeNamespaceLabel]; ns != "" && nsSet[ns] {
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

func nodeSurfaceFor(apiPath string) nodeSurface {
	switch {
	case apiPath == "/api/resources/nodes" || apiPath == "/api/resources/nodes/":
		return nodeSurfaceList
	case strings.HasPrefix(apiPath, "/api/resources/nodes/"),
		strings.HasPrefix(apiPath, "/api/audit/resource/nodes/"),
		strings.HasPrefix(apiPath, "/api/policy/resource/nodes/"):
		return nodeSurfaceDetail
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
	var rest string
	switch {
	case strings.HasPrefix(apiPath, "/api/resources/nodes/"):
		rest = strings.TrimPrefix(apiPath, "/api/resources/nodes/")
	case strings.HasPrefix(apiPath, "/api/audit/resource/nodes/"):
		rest = strings.TrimPrefix(apiPath, "/api/audit/resource/nodes/")
	case strings.HasPrefix(apiPath, "/api/policy/resource/nodes/"):
		rest = strings.TrimPrefix(apiPath, "/api/policy/resource/nodes/")
	default:
		return ""
	}
	segs := strings.Split(rest, "/")
	if len(segs) < 2 {
		return ""
	}
	return segs[1]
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
// after redactChildResponse; the director forced identity encoding for these
// paths. Anything unexpected (encoding, non-JSON) passes through untouched
// rather than broken — except identity/authorization failures, which fail
// closed to an empty visible set.
func (g *gateway) filterNodeVisibility(resp *http.Response) error {
	if resp.Request == nil || resp.StatusCode != http.StatusOK {
		return nil
	}
	cluster, apiPath, ok := splitClusterAPIPath(resp.Request.URL.Path)
	if !ok {
		return nil
	}
	surface := nodeSurfaceFor(apiPath)
	if surface == nodeSurfaceNone {
		return nil
	}
	// Everything here is a read except drain-plan, a POST preview.
	if resp.Request.Method != http.MethodGet &&
		!(surface == nodeSurfaceNamedNode && resp.Request.Method == http.MethodPost) {
		return nil
	}
	if enc := resp.Header.Get("Content-Encoding"); enc != "" && enc != "identity" {
		return nil
	}
	username := resp.Request.Header.Get("X-Forwarded-User")
	vis := g.nodeVisibilityFor(cluster, username)
	if vis.admin {
		return nil
	}

	switch surface {
	case nodeSurfaceStream:
		return g.filterNodeEventStream(resp, cluster, username)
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

	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		return err
	}
	restore := func() {
		resp.Body = io.NopCloser(bytes.NewReader(body))
		resp.ContentLength = int64(len(body))
		resp.Header.Set("Content-Length", strconv.Itoa(len(body)))
	}
	if surface == nodeSurfaceTimeline {
		out := filterTimelineNDJSON(body, vis.names)
		resp.Body = io.NopCloser(bytes.NewReader(out))
		resp.ContentLength = int64(len(out))
		resp.Header.Set("Content-Length", strconv.Itoa(len(out)))
		return nil
	}
	var doc any
	if err := json.Unmarshal(body, &doc); err != nil {
		restore() // not JSON (or HEAD's empty body): forward unchanged
		return nil
	}
	switch surface {
	case nodeSurfaceList:
		filterNodeList(doc, vis.names)
	case nodeSurfaceTopology:
		filterNodeTopology(doc, vis.names)
	case nodeSurfaceVitals:
		recountVitalsNodes(doc, vis.nodes)
	case nodeSurfaceDashboard:
		filterDashboardNodes(doc, vis)
	case nodeSurfaceResourceCounts:
		if m, ok := doc.(map[string]any); ok {
			if counts, ok := m["counts"].(map[string]any); ok {
				counts["Node"] = len(vis.nodes)
			}
		}
	case nodeSurfaceTopNodes:
		doc = filterNamedArray(doc, vis.names, func(item map[string]any) (string, bool) {
			name, _ := item["name"].(string)
			return name, true
		})
	case nodeSurfaceSearch:
		filterSearchHits(doc, vis.names)
	case nodeSurfaceEvents:
		doc = filterNamedArray(doc, vis.names, func(item map[string]any) (string, bool) {
			ref, _ := item["involvedObject"].(map[string]any)
			if ref == nil {
				return "", false
			}
			kind, _ := ref["kind"].(string)
			name, _ := ref["name"].(string)
			return name, kind == "Node"
		})
	case nodeSurfaceChanges:
		doc = filterNamedArray(doc, vis.names, kindNameOf)
	case nodeSurfaceIssues:
		filterIssues(doc, vis.names)
	}
	out, err := json.Marshal(doc)
	if err != nil {
		restore()
		return nil
	}
	resp.Body = io.NopCloser(bytes.NewReader(out))
	resp.ContentLength = int64(len(out))
	resp.Header.Set("Content-Length", strconv.Itoa(len(out)))
	return nil
}

// rewriteNodeResponse replaces a child answer with a gateway error JSON,
// the same {"error": ...} shape the child itself emits.
func rewriteNodeResponse(resp *http.Response, code int, msg string) error {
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

// kindNameOf reads the {kind, name} identity shared by TimelineEvent,
// DashboardChange and issue rows; nodeRow=false for non-Node kinds.
func kindNameOf(item map[string]any) (name string, nodeRow bool) {
	kind, _ := item["kind"].(string)
	name, _ = item["name"].(string)
	return name, kind == "Node"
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
		kind, _ := nm["kind"].(string)
		name, _ := nm["name"].(string)
		if kind == "Node" && !names[name] {
			if id, _ := nm["id"].(string); id != "" {
				removed[id] = true
			}
			continue
		}
		kept = append(kept, item)
	}
	m["nodes"] = kept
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
	}
}

// filterDashboardNodes recounts resourceCounts.nodes, narrows nodePools to
// visible members (pools left empty go), and drops Node rows from problems
// and recentChanges. CPU/memory aggregates carry no node names and stay.
func filterDashboardNodes(doc any, vis nodeVisibility) {
	m, ok := doc.(map[string]any)
	if !ok {
		return
	}
	if rc, ok := m["resourceCounts"].(map[string]any); ok {
		rc["nodes"] = fleetCountsMap(vis.nodes)
	}
	if pools, ok := m["nodePools"].(map[string]any); ok {
		if arr, ok := pools["pools"].([]any); ok {
			kept := make([]any, 0, len(arr))
			removed := 0
			for _, item := range arr {
				pm, ok := item.(map[string]any)
				if !ok {
					continue
				}
				if members, ok := pm["nodes"].([]any); ok {
					keptMembers := make([]any, 0, len(members))
					for _, mem := range members {
						mm, ok := mem.(map[string]any)
						if !ok {
							continue
						}
						name, _ := mm["name"].(string)
						if vis.names[name] {
							keptMembers = append(keptMembers, mem)
						}
					}
					if len(keptMembers) == 0 {
						removed++
						continue
					}
					pm["nodes"] = keptMembers
				}
				kept = append(kept, item)
			}
			pools["pools"] = kept
			if n, ok := pools["poolCount"].(float64); ok {
				pools["poolCount"] = max(0, int(n)-removed)
			}
		}
	}
	if problems, ok := m["problems"].([]any); ok {
		m["problems"] = filterNamedArray(problems, vis.names, kindNameOf)
	}
	if changes, ok := m["recentChanges"].([]any); ok {
		m["recentChanges"] = filterNamedArray(changes, vis.names, kindNameOf)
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
	removed := len(hits) - len(kept)
	m["hits"] = kept
	for _, key := range []string{"total", "total_matched"} {
		if n, ok := m[key].(float64); ok {
			m[key] = max(0, int(n)-removed)
		}
	}
}

func filterIssues(doc any, names map[string]bool) {
	m, ok := doc.(map[string]any)
	if !ok {
		return
	}
	if issues, ok := m["issues"].([]any); ok {
		kept := filterNamedArray(issues, names, kindNameOf).([]any)
		removed := len(issues) - len(kept)
		m["issues"] = kept
		for _, key := range []string{"total", "total_matched"} {
			if n, ok := m[key].(float64); ok {
				m[key] = max(0, int(n)-removed)
			}
		}
	}
	if changes, ok := m["recent_changes"].([]any); ok {
		m["recent_changes"] = filterNamedArray(changes, names, kindNameOf)
	}
}

// filterTimelineNDJSON drops invisible Node rows from the timeline stream,
// keeping the terminal end record (its cursor must keep advancing).
func filterTimelineNDJSON(body []byte, names map[string]bool) []byte {
	var out bytes.Buffer
	for _, line := range bytes.Split(body, []byte("\n")) {
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			continue
		}
		var row map[string]any
		if err := json.Unmarshal(trimmed, &row); err == nil {
			if name, nodeRow := kindNameOf(row); nodeRow && !names[name] {
				continue
			}
		}
		out.Write(trimmed)
		out.WriteByte('\n')
	}
	return out.Bytes()
}

// --- SSE stream filter ------------------------------------------------------

// filterNodeEventStream wraps the SSE body in a frame-at-a-time filter:
// topology frames lose invisible Node vertices/edges, Node resource-change
// frames drop whole when invisible, everything else passes through. Frames
// are buffered whole (event line + data lines + blank terminator) so a frame
// is never half-forwarded; the pipe keeps the proxy's immediate-flush
// streaming semantics. Visibility is re-resolved per filtered frame — a
// long-lived stream must observe grant and label changes mid-flight.
func (g *gateway) filterNodeEventStream(resp *http.Response, cluster, username string) error {
	src := resp.Body
	pr, pw := io.Pipe()
	resp.Body = pr
	resp.ContentLength = -1
	resp.Header.Del("Content-Length")
	go func() {
		defer src.Close()
		scanner := bufio.NewScanner(src)
		// Topology frames on large clusters run to megabytes.
		scanner.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
		var frame []string
		emit := func() bool {
			if len(frame) == 0 {
				return true
			}
			out, keep := g.filterSSEFrame(frame, cluster, username)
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

// filterSSEFrame decides one complete frame's fate. Unparseable topology or
// Node change frames drop (fail closed); other event types pass verbatim.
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
		var doc any
		if err := json.Unmarshal([]byte(strings.Join(data, "\n")), &doc); err != nil {
			return "", false
		}
		vis := g.nodeVisibilityFor(cluster, username)
		if vis.admin {
			return raw, true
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
		kind, _ := row["kind"].(string)
		if kind != "Node" {
			return raw, true
		}
		name, _ := row["name"].(string)
		vis := g.nodeVisibilityFor(cluster, username)
		if vis.admin || vis.names[name] {
			return raw, true
		}
		return "", false
	default:
		return raw, true
	}
}
