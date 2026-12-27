package main

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"

	capacitymodel "github.com/skyhook-io/radar/internal/capacity"
	"github.com/skyhook-io/radar/pkg/health"
)

// Virtual-kubelet nodes (ACK ack-virtual-node / ECI) report a fabricated
// status.allocatable — effectively unbounded elastic capacity, not real
// schedulable resources. The child sums every node's allocatable into its
// cluster capacity views, so one virtual node dwarfs the real fleet and
// dilutes every usage/request share. This correction subtracts the virtual
// nodes' contribution at the proxy exit, for EVERY caller (super admins
// included): it is data correctness, not visibility narrowing, and runs
// after filterNodeVisibility so tenant-narrowed payloads stay narrowed.
//
// Boundaries (deliberate):
//   - Capacity side only. Requests still include pods bound to virtual nodes
//     (ECI workload demand stays counted — conservative direction); usage is
//     untouched because virtual nodes owe metrics-server no node sample.
//   - Inventory views (Nodes list/detail, resource-counts, vitals fleet
//     counts, topology) keep virtual nodes: they exist, they just are not
//     capacity. Only the capacity-oriented aggregates are corrected.
//   - Best-effort: a failed node cache, non-JSON body or unexpected encoding
//     passes the child's answer through unchanged rather than breaking it.
//     The 30s node-cache TTL can lag the child's informer briefly, the same
//     drift the tenant fleet-count recomputation already accepts.

const (
	vkTypeLabel   = "type"
	vkTypeValue   = "virtual-kubelet"
	vkBytesPerMiB = 1024 * 1024
)

func vkNodesOf(nodes []*corev1.Node) []*corev1.Node {
	var virtual []*corev1.Node
	for _, n := range nodes {
		if n != nil && n.Labels[vkTypeLabel] == vkTypeValue {
			virtual = append(virtual, n)
		}
	}
	return virtual
}

func vkNameSet(virtual []*corev1.Node) map[string]bool {
	names := make(map[string]bool, len(virtual))
	for _, n := range virtual {
		names[n.Name] = true
	}
	return names
}

func vkInt(v any) int64 {
	switch n := v.(type) {
	case float64: // fresh JSON numbers
		return int64(n)
	case int64: // values this correction already wrote back
		return n
	case int:
		return int64(n)
	}
	return 0
}

func vkCPUMillis(virtual []*corev1.Node) int64 {
	var total int64
	for _, n := range virtual {
		total += n.Status.Allocatable.Cpu().MilliValue()
	}
	return total
}

// vkMemMiBTotal mirrors the cluster summaries: one truncation after summing
// bytes (buildMetricSummaries divides the total).
func vkMemMiBTotal(virtual []*corev1.Node) int64 {
	var total int64
	for _, n := range virtual {
		total += n.Status.Allocatable.Memory().Value()
	}
	return total / vkBytesPerMiB
}

// vkMemMiBPerNode mirrors the pool tiles: each node truncates to MiB before
// the sum (summarizeNodePools adds mem.Value()/bytesPerMiB per node).
func vkMemMiBPerNode(virtual []*corev1.Node) int64 {
	var total int64
	for _, n := range virtual {
		total += n.Status.Allocatable.Memory().Value() / vkBytesPerMiB
	}
	return total
}

func vkPodsAllocatable(virtual []*corev1.Node) int64 {
	var total int64
	for _, n := range virtual {
		total += n.Status.Allocatable.Pods().Value()
	}
	return total
}

// vkPercentOf mirrors the child's percentOf (node_metrics.go) so corrected
// shares read exactly like the ones the child computes.
func vkPercentOf(part, total int64) int {
	if total <= 0 || part <= 0 {
		return 0
	}
	if part <= math.MaxInt64/100 {
		return int(part * 100 / total)
	}
	return int(float64(part) * 100 / float64(total))
}

func vkNodeReady(n *corev1.Node) bool {
	for _, c := range n.Status.Conditions {
		if c.Type == corev1.NodeReady {
			return c.Status == corev1.ConditionTrue
		}
	}
	return false
}

// vkUsageCounters classifies virtual nodes the way the child's usage
// accounting would have: Ready/Cordoned nodes owed metrics-server a sample
// and never report one (missing), the rest owed none (unreported). A
// heuristic stand-in for nodeOwesUsageSample's join-time rule; both
// directions only relax the "lower bound" caveat, never inflate usage.
func vkUsageCounters(virtual []*corev1.Node, now time.Time) (unreported, missing int) {
	for _, n := range virtual {
		switch health.NodeFleetBucketOf(n, now).Bucket {
		case health.NodeBucketReady, health.NodeBucketCordoned:
			missing++
		default:
			unreported++
		}
	}
	return unreported, missing
}

// vkSubtractCount decrements a numeric JSON field, clamped at zero (cache
// drift can make the child's aggregate smaller than the cached virtual sum).
// Absent fields stay absent — omitempty pointers must not materialize.
func vkSubtractCount(m map[string]any, key string, n int) {
	if n <= 0 {
		return
	}
	v, ok := m[key].(float64)
	if !ok {
		return
	}
	m[key] = max(0, int64(v)-int64(n))
}

// --- ModifyResponse entry ---------------------------------------------------

// correctVirtualCapacity rewrites the four capacity-bearing read surfaces.
// The director already forces identity encoding for all of them
// (isNodeFilteredPath). Anything unexpected passes through untouched.
func (g *gateway) correctVirtualCapacity(resp *http.Response) error {
	if resp.Request == nil || resp.StatusCode != http.StatusOK || resp.Request.Method != http.MethodGet {
		return nil
	}
	cluster, apiPath, ok := splitClusterAPIPath(resp.Request.URL.Path)
	if !ok {
		return nil
	}
	var surface string
	switch {
	case apiPath == "/api/vitals":
		surface = "vitals"
	case apiPath == "/api/dashboard":
		surface = "dashboard"
	case apiPath == "/api/capacity":
		// Overview only: the /api/capacity/... sub-endpoints are
		// Karpenter-pool-scoped and virtual nodes never join a pool.
		surface = "overview"
	case apiPath == "/api/metrics/top/nodes":
		surface = "top"
	default:
		return nil
	}
	// 租户数据已按物理节点收窄，不能再扣全集群的虚拟节点。
	if admin, err := g.sup.repo.IsAdmin(resp.Request.Header.Get("X-Forwarded-User")); err != nil || !admin {
		return nil
	}
	if enc := resp.Header.Get("Content-Encoding"); enc != "" && enc != "identity" {
		return nil
	}
	nodes, err := g.cachedNodes(cluster)
	if err != nil {
		return nil // best-effort correction: keep the child's answer
	}
	virtual := vkNodesOf(nodes)
	if len(virtual) == 0 {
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
	var doc any
	if err := json.Unmarshal(body, &doc); err != nil {
		restore() // not JSON (or HEAD's empty body): forward unchanged
		return nil
	}
	switch surface {
	case "vitals":
		if m, ok := doc.(map[string]any); ok {
			vkCorrectMetricSummaries(m, virtual)
		}
	case "dashboard":
		if m, ok := doc.(map[string]any); ok {
			if metrics, ok := m["metrics"].(map[string]any); ok {
				vkCorrectMetricSummaries(metrics, virtual)
			}
			vkCorrectNodePools(m, virtual)
		}
	case "overview":
		vkCorrectCapacityOverview(doc, virtual)
	case "top":
		// Defensive: virtual nodes normally carry no metrics-server sample
		// and never reach this list; drop them by name if one ever does.
		names := vkNameSet(virtual)
		if arr, ok := doc.([]any); ok {
			kept := make([]any, 0, len(arr))
			for _, item := range arr {
				im, ok := item.(map[string]any)
				if !ok {
					continue
				}
				if name, _ := im["name"].(string); names[name] {
					continue
				}
				kept = append(kept, item)
			}
			doc = kept
		}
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

// --- MetricSummary surfaces (vitals top level, dashboard metrics) -----------

// vkCorrectMetricSummaries subtracts virtual allocatable from the cpu/memory
// summaries and recomputes their shares. Memory shares are recomputed from
// the wire MiB values (the child divides raw bytes) — sub-MiB skew only.
// A summary whose corrected capacity hits zero is dropped, matching the
// child's "absent when capacity is zero" shape.
func vkCorrectMetricSummaries(m map[string]any, virtual []*corev1.Node) {
	for _, c := range []struct {
		key string
		sub int64
	}{
		{"cpu", vkCPUMillis(virtual)},
		{"memory", vkMemMiBTotal(virtual)},
	} {
		sm, ok := m[c.key].(map[string]any)
		if !ok {
			continue
		}
		corrected := vkInt(sm["capacityMillis"]) - c.sub
		if corrected <= 0 {
			delete(m, c.key)
			continue
		}
		sm["capacityMillis"] = corrected
		sm["usagePercent"] = vkPercentOf(vkInt(sm["usageMillis"]), corrected)
		sm["requestPercent"] = vkPercentOf(vkInt(sm["requestsMillis"]), corrected)
	}
	unreported, missing := vkUsageCounters(virtual, time.Now())
	vkSubtractCount(m, "usageUnreportedNodes", unreported)
	vkSubtractCount(m, "usageMissingNodes", missing)
}

// --- dashboard nodePools ----------------------------------------------------

// vkDashboardPoolID replicates the child's dashboardPool precedence so a
// virtual node's contribution lands on the right tile: Capacity group →
// extra pool labels → role → machine type → "other". ACK virtual nodes
// carry none of these and land in "other".
func vkDashboardPoolID(node *corev1.Node) string {
	if id, _, ok := capacitymodel.NodeGroup(node); ok {
		return id
	}
	for _, label := range []string{"agentpool", "node.kubernetes.io/pool"} {
		if v := node.Labels[label]; v != "" {
			return label + "=" + v
		}
	}
	var roles []string
	for key := range node.Labels {
		role, ok := strings.CutPrefix(key, "node-role.kubernetes.io/")
		if !ok || role == "" {
			continue
		}
		switch role {
		case "control-plane", "controlplane", "master":
			return "role=control-plane"
		}
		roles = append(roles, role)
	}
	if len(roles) > 0 {
		sort.Strings(roles)
		return "role=" + strings.Join(roles, "+")
	}
	for _, key := range []string{"node.kubernetes.io/instance-type", "beta.kubernetes.io/instance-type"} {
		if t := node.Labels[key]; t != "" {
			return "machineType=" + t
		}
	}
	return "other"
}

// vkCorrectNodePools subtracts each virtual node from the tile it grouped
// into: capacity, fleet counts (the child's own health bucket logic),
// pressure/unhealthy, usage shares and member rows. A tile left with no
// nodes goes entirely, poolCount follows. Tile order and instance-type /
// kubelet-version facets are left as the child ranked them (cosmetic).
func vkCorrectNodePools(doc map[string]any, virtual []*corev1.Node) {
	pools, ok := doc["nodePools"].(map[string]any)
	if !ok {
		return
	}
	now := time.Now()
	byPool := map[string][]*corev1.Node{}
	for _, n := range virtual {
		id := vkDashboardPoolID(n)
		byPool[id] = append(byPool[id], n)
	}
	vkSubtractCount(pools, "podsAllocatable", int(vkPodsAllocatable(virtual)))
	arr, ok := pools["pools"].([]any)
	if !ok {
		return
	}
	kept := make([]any, 0, len(arr))
	removed := 0
	for _, item := range arr {
		pm, ok := item.(map[string]any)
		if !ok {
			kept = append(kept, item)
			continue
		}
		id, _ := pm["id"].(string)
		vns := byPool[id]
		if len(vns) == 0 {
			kept = append(kept, pm)
			continue
		}
		fleet := health.CountNodeFleet(vns, now)
		if counts, ok := pm["counts"].(map[string]any); ok {
			for key, n := range map[string]int{
				"total": fleet.Total, "ready": fleet.Ready, "notReady": fleet.NotReady,
				"cordoned": fleet.Cordoned, "removing": fleet.Removing, "removingUnhealthy": fleet.RemovingUnhealthy,
			} {
				vkSubtractCount(counts, key, n)
			}
		}
		pressure, unhealthy := 0, 0
		for _, n := range vns {
			p := len(health.Node(n).Pressures) > 0
			placement := health.NodeFleetBucketOf(n, now)
			if p {
				pressure++
			}
			if p || placement.Bucket == health.NodeBucketNotReady || placement.RemovingUnhealthy {
				unhealthy++
			}
		}
		vkSubtractCount(pm, "pressure", pressure)
		vkSubtractCount(pm, "unhealthy", unhealthy)
		vkSubtractCount(pools, "unhealthy", unhealthy)
		cpuAlloc := max(0, vkInt(pm["cpuAllocatableMillis"])-vkCPUMillis(vns))
		memAlloc := max(0, vkInt(pm["memoryAllocatableMiB"])-vkMemMiBPerNode(vns))
		pm["cpuAllocatableMillis"] = cpuAlloc
		pm["memoryAllocatableMiB"] = memAlloc
		if u, ok := pm["cpuUsageMillis"].(float64); ok {
			if cpuAlloc > 0 {
				pm["cpuUsagePercent"] = u / float64(cpuAlloc) * 100
			} else {
				delete(pm, "cpuUsagePercent")
			}
		}
		if u, ok := pm["memoryUsageMiB"].(float64); ok {
			if memAlloc > 0 {
				pm["memoryUsagePercent"] = u / float64(memAlloc) * 100
			} else {
				delete(pm, "memoryUsagePercent")
			}
		}
		unreported, missing := vkUsageCounters(vns, now)
		vkSubtractCount(pm, "usageUnreportedNodes", unreported)
		vkSubtractCount(pm, "usageMissingNodes", missing)
		if members, ok := pm["nodes"].([]any); ok {
			names := vkNameSet(vns)
			keptMembers := make([]any, 0, len(members))
			for _, mem := range members {
				mm, ok := mem.(map[string]any)
				if !ok {
					continue
				}
				if name, _ := mm["name"].(string); names[name] {
					continue
				}
				keptMembers = append(keptMembers, mem)
			}
			pm["nodes"] = keptMembers
		}
		if counts, ok := pm["counts"].(map[string]any); ok && vkInt(counts["total"]) <= 0 {
			removed++
			continue
		}
		kept = append(kept, pm)
	}
	pools["pools"] = kept
	vkSubtractCount(pools, "poolCount", removed)
}

// --- capacity overview ------------------------------------------------------

// vkSubtractAllocatable subtracts virtual allocatable from one
// QuantityObservation's resources vector, per resource name, with the same
// quantity arithmetic the child uses. Keys the virtual nodes do not report
// stay untouched; a negative result (cache drift) clamps to zero.
func vkSubtractAllocatable(obs map[string]any, virtual []*corev1.Node) {
	resources, ok := obs["resources"].(map[string]any)
	if !ok {
		return
	}
	sums := corev1.ResourceList{}
	for _, n := range virtual {
		for name, q := range n.Status.Allocatable {
			cur := sums[name]
			cur.Add(q)
			sums[name] = cur
		}
	}
	for key, val := range resources {
		s, _ := val.(string)
		q, err := resource.ParseQuantity(s)
		if err != nil {
			continue
		}
		v, ok := sums[corev1.ResourceName(key)]
		if !ok {
			continue
		}
		q.Sub(v)
		if q.Sign() < 0 {
			q = resource.Quantity{}
		}
		resources[key] = q.String()
	}
}

// vkCorrectCapacityOverview corrects the cluster scheduling ledger and the
// node counts. Virtual nodes have no group identity in practice (they land
// in the unattributed bucket); should one ever carry a platform or
// Karpenter label, its group's ledger and counts are corrected too.
func vkCorrectCapacityOverview(doc any, virtual []*corev1.Node) {
	m, ok := doc.(map[string]any)
	if !ok {
		return
	}
	summary, ok := m["summary"].(map[string]any)
	if !ok {
		return
	}
	if cs, ok := summary["clusterScheduling"].(map[string]any); ok {
		if alloc, ok := cs["allocatable"].(map[string]any); ok {
			vkSubtractAllocatable(alloc, virtual)
		}
	}
	pooled, unattributed := 0, 0
	for _, n := range virtual {
		id, _, ok := capacitymodel.NodeGroup(n)
		switch {
		case ok && strings.HasPrefix(id, "karpenter-nodepool/"):
			pooled++
		case !ok:
			unattributed++
		}
	}
	vkSubtractCount(summary, "nodeCount", len(virtual))
	vkSubtractCount(summary, "unpooledNodeCount", len(virtual)-pooled)
	vkSubtractCount(summary, "unattributedNodeCount", unattributed)
	groups, ok := m["groups"].([]any)
	if !ok {
		return
	}
	for _, item := range groups {
		gm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		id, _ := gm["id"].(string)
		var vns []*corev1.Node
		ready := 0
		for _, n := range virtual {
			if gid, _, ok := capacitymodel.NodeGroup(n); ok && gid == id {
				vns = append(vns, n)
				if vkNodeReady(n) {
					ready++
				}
			}
		}
		if len(vns) == 0 {
			continue
		}
		if alloc, ok := gm["allocatable"].(map[string]any); ok {
			vkSubtractAllocatable(alloc, vns)
		}
		vkSubtractCount(gm, "nodeCount", len(vns))
		vkSubtractCount(gm, "readyNodeCount", ready)
	}
}
