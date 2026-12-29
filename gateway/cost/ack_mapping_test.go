package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"testing"
	"time"

	opencost "github.com/skyhook-io/radar/pkg/opencost"
)

// ackFixture parses a canned Cost V2 answer. Rows span 10:00–11:00 (1h) unless
// a test says otherwise, so window cost == hourly cost numerically.
func ackFixture(t *testing.T, body string) *ackCostResponse {
	t.Helper()
	resp := &ackCostResponse{}
	if err := json.Unmarshal([]byte(body), resp); err != nil {
		t.Fatal(err)
	}
	return resp
}

const ackSummaryFixture = `{"code":200,"data":[{
	"shop":{"name":"shop","properties":{"namespace":"shop"},"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z",
		"cpuCoreRequestAverage":2,"cpuCoreUsageAverage":1,"ramByteRequestAverage":1024,"ramByteUsageAverage":512,"cost":12},
	"other":{"name":"other","properties":{"namespace":"other"},"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":6},
	"__idle__":{"name":"__idle__","properties":{"namespace":"__idle__"},"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":3},
	"__unallocated__":{"name":"__unallocated__","properties":{"namespace":"__unallocated__"},"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":99}
}]}`

func TestACKMapSummaryCPUModel(t *testing.T) {
	out := ackMapSummary(ackFixture(t, ackSummaryFixture), ackPricing{cpuWeight: 1}, "1h", nil)
	if !out.Available || out.Source != "ack" || out.Currency != "CNY" || out.Window != "1h" {
		t.Fatalf("meta = %+v", out)
	}
	if out.TotalHourlyCost != 18 || out.TotalAllocatedCost != 18 || out.HourlyCostBasis != opencost.HourlyCostBasisAllocated {
		t.Fatalf("totals = %+v", out)
	}
	// shop: usage 1/2 of request → half the cost used, half idle.
	shop := out.Namespaces[0]
	if shop.Name != "shop" || shop.CPUCost != 12 || shop.MemoryCost != 0 || shop.StorageCost != nil {
		t.Fatalf("shop row = %+v", shop)
	}
	if shop.CPUUsageCost != 6 || shop.Efficiency != 50 || shop.IdleCost != 6 {
		t.Fatalf("shop usage = %+v", shop)
	}
	// other: no usage averages → unmeasured, not zero-efficiency.
	other := out.Namespaces[1]
	if other.Name != "other" || other.Efficiency != 0 || other.IdleCost != 0 {
		t.Fatalf("other row = %+v", other)
	}
	if out.TotalIdleCost != 9 || out.TotalUnusedRequestCost != 6 {
		t.Fatalf("idle totals = %+v", out)
	}
	if out.TotalUnallocatedCost == nil || *out.TotalUnallocatedCost != 3 {
		t.Fatalf("unallocated = %v", out.TotalUnallocatedCost)
	}
	if out.ClusterEfficiency != 50 {
		t.Fatalf("cluster efficiency = %v", out.ClusterEfficiency)
	}
	if out.DataThrough != "2026-12-23T11:00:00Z" {
		t.Fatalf("dataThrough = %q", out.DataThrough)
	}
}

func TestACKMapSummaryMemoryModelAndScope(t *testing.T) {
	out := ackMapSummary(ackFixture(t, ackSummaryFixture), ackPricing{memoryWeight: 1}, "1d", map[string]bool{"shop": true})
	if !out.Available || len(out.Namespaces) != 1 || out.Namespaces[0].Name != "shop" {
		t.Fatalf("scoped rows = %+v", out.Namespaces)
	}
	row := out.Namespaces[0]
	if row.CPUCost != 0 || row.MemoryCost != 12 || row.MemoryUsageCost != 6 || row.CPUUsageCost != 0 {
		t.Fatalf("memory-model row = %+v", row)
	}
	if out.TotalHourlyCost != 12 || out.TotalIdleCost != 6 || out.TotalUnallocatedCost != nil {
		t.Fatalf("scoped totals = %+v", out)
	}
	if len(out.NamespaceScope) != 1 || out.NamespaceScope[0] != "shop" {
		t.Fatalf("namespaceScope = %v", out.NamespaceScope)
	}
	// A grant on a namespace with no rows reads as no_metrics, not empty success.
	empty := ackMapSummary(ackFixture(t, ackSummaryFixture), ackPricing{cpuWeight: 1}, "1h", map[string]bool{"nowhere": true})
	if empty.Available || empty.Reason != opencost.ReasonNoMetrics {
		t.Fatalf("empty scope = %+v", empty)
	}
}

func TestACKCPUShare(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	row := &ackAllocation{
		Properties:            ackProperties{Node: "node-a"},
		CPUCoreRequestAverage: f(2),
		RAMByteRequestAverage: f(4 << 30),
	}
	priced := ackPricing{cpuWeight: 0.5, memoryWeight: 0.5, nodes: map[string]ackNodeInfo{
		"node-a": {cpuCapacity: 4, memoryCapacity: 8 << 30},
	}}
	cases := []struct {
		name    string
		pricing ackPricing
		row     *ackAllocation
		want    float64
	}{
		// Single-resource weights degenerate to exactly 1 / 0.
		{"cpu only", ackPricing{cpuWeight: 1}, row, 1},
		{"memory only", ackPricing{memoryWeight: 1}, row, 0},
		// Known node: requests at half of each capacity → equal terms.
		{"mixed on known node", priced, row, 0.5},
		// Memory request at a quarter of capacity → CPU term doubles it.
		{"mixed skewed requests", priced, &ackAllocation{
			Properties:            ackProperties{Node: "node-a"},
			CPUCoreRequestAverage: f(2),
			RAMByteRequestAverage: f(2 << 30),
		}, 2.0 / 3.0},
		// Unknown node: weight×request ratio, equal requests → 0.5.
		{"mixed without node", ackPricing{cpuWeight: 0.5, memoryWeight: 0.5}, &ackAllocation{
			CPUCoreRequestAverage: f(1),
			RAMByteRequestAverage: f(1),
		}, 0.5},
		// No requests at all: the weight ratio itself.
		{"mixed without requests", ackPricing{cpuWeight: 0.6, memoryWeight: 0.4}, &ackAllocation{}, 0.6},
		// Scale invariance: doubled weights keep the same share.
		{"scale invariant", ackPricing{cpuWeight: 2, memoryWeight: 2, nodes: priced.nodes}, row, 0.5},
		// Degenerate all-zero weights read as CPU (never divide by zero).
		{"zero weights", ackPricing{}, row, 1},
		// Negative requests clamp to zero.
		{"negative request", priced, &ackAllocation{
			Properties:            ackProperties{Node: "node-a"},
			CPUCoreRequestAverage: f(-1),
			RAMByteRequestAverage: f(4 << 30),
		}, 0},
	}
	for _, c := range cases {
		if got := ackCPUShare(c.pricing, c.row); math.Abs(got-c.want) > 1e-9 {
			t.Errorf("%s: ackCPUShare = %v, want %v", c.name, got, c.want)
		}
	}
}

// Mixed weights split pod-level rows by node capacity before the local
// namespace aggregation — two identical pods on the same node double every
// column, and per-column usage stays measured.
func TestACKMapSummaryMixedWeights(t *testing.T) {
	resp := ackFixture(t, `{"data":[{
		"web-abc-123":{"properties":{"namespace":"shop","pod":"web-abc-123","node":"node-a"},
			"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z",
			"cpuCoreRequestAverage":2,"cpuCoreUsageAverage":1,"ramByteRequestAverage":4294967296,"ramByteUsageAverage":2147483648,"cost":12},
		"web-abc-456":{"properties":{"namespace":"shop","pod":"web-abc-456","node":"node-a"},
			"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z",
			"cpuCoreRequestAverage":2,"cpuCoreUsageAverage":1,"ramByteRequestAverage":4294967296,"ramByteUsageAverage":2147483648,"cost":12},
		"__idle__":{"name":"__idle__","properties":{"namespace":"__idle__"},"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":3}
	}]}`)
	pricing := ackPricing{cpuWeight: 0.5, memoryWeight: 0.5, nodes: map[string]ackNodeInfo{
		"node-a": {cpuCapacity: 4, memoryCapacity: 8 << 30},
	}}
	out := ackMapSummary(resp, pricing, "1h", nil)
	if !out.Available || len(out.Namespaces) != 1 || out.TotalHourlyCost != 24 {
		t.Fatalf("mixed summary = %+v", out)
	}
	shop := out.Namespaces[0]
	if shop.CPUCost != 12 || shop.MemoryCost != 12 || shop.CPUUsageCost != 6 || shop.MemoryUsageCost != 6 {
		t.Fatalf("mixed split = %+v", shop)
	}
	if shop.Efficiency != 50 || shop.IdleCost != 12 || shop.UsageUnavailable {
		t.Fatalf("mixed usage = %+v", shop)
	}
	if out.TotalIdleCost != 15 || out.TotalUnallocatedCost == nil || *out.TotalUnallocatedCost != 3 {
		t.Fatalf("mixed idle = %+v", out)
	}
}

const ackWorkloadsFixture = `{"data":[{
	"web-abc-123":{"properties":{"namespace":"shop","pod":"web-abc-123","controller":"web-abc","controllerKind":"ReplicaSet"},
		"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cpuCoreRequestAverage":1,"cpuCoreUsageAverage":0.5,"cost":6},
	"web-abc-456":{"properties":{"namespace":"shop","pod":"web-abc-456","controller":"web-abc","controllerKind":"ReplicaSet"},
		"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cpuCoreRequestAverage":1,"cpuCoreUsageAverage":0.5,"cost":6},
	"db-0":{"properties":{"namespace":"shop","pod":"db-0","controller":"db","controllerKind":"StatefulSet"},
		"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":4},
	"solo-x-y":{"properties":{"namespace":"shop","pod":"solo-x-y"},
		"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":2},
	"__idle__":{"name":"__idle__","properties":{"namespace":"__idle__"},
		"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":3}
}]}`

func TestACKMapWorkloads(t *testing.T) {
	out := ackMapWorkloads(ackFixture(t, ackWorkloadsFixture), ackPricing{cpuWeight: 1}, "1h", "shop")
	if !out.Available || out.Namespace != "shop" || len(out.Workloads) != 3 {
		t.Fatalf("workloads = %+v", out)
	}
	web := out.Workloads[0] // sorted by hourly cost desc: 12 > 4 > 2
	if web.Kind != "Deployment" || web.Name != "web" || web.Replicas != 2 {
		t.Fatalf("web = %+v", web)
	}
	if web.HourlyCost != 12 || web.CPUCost != 12 || web.MemoryCost != 0 || web.CPUUsageCost != 6 {
		t.Fatalf("web costs = %+v", web)
	}
	if web.Efficiency != 50 || web.IdleCost != 6 || !web.CPUUsageAvailable || !web.MemoryUsageAvailable {
		t.Fatalf("web usage = %+v", web)
	}
	if out.Workloads[1].Kind != "StatefulSet" || out.Workloads[1].Name != "db" {
		t.Fatalf("db = %+v", out.Workloads[1])
	}
	if out.Workloads[2].Kind != "standalone" || out.Workloads[2].Name != "solo" {
		t.Fatalf("solo = %+v", out.Workloads[2])
	}
	focused := ackFocusWorkload(out, "Deployment", "web")
	if !focused.Available || focused.Current == nil || focused.Current.Name != "web" {
		t.Fatalf("focus = %+v", focused)
	}
	missing := ackFocusWorkload(out, "Deployment", "ghost")
	if missing.Available || missing.Reason != opencost.ReasonNoMetrics {
		t.Fatalf("missing focus = %+v", missing)
	}
}

func TestACKTrendConfig(t *testing.T) {
	for _, c := range []struct {
		name, input, label, window, step string
		surface                          costSurface
		duration                         time.Duration
	}{
		{"overview default", "", "6h", "6h", "3h", costSurfaceTrend, 6 * time.Hour},
		{"overview short", "6h", "6h", "6h", "3h", costSurfaceTrend, 6 * time.Hour},
		{"overview day", "24h", "24h", "24h", "12h", costSurfaceTrend, 24 * time.Hour},
		{"overview week", "7d", "7d", "7d", "24h", costSurfaceTrend, 7 * 24 * time.Hour},
		{"workload short", "6h", "6h", "12h", "1h", costSurfaceWorkloadTrend, 6 * time.Hour},
		{"workload day", "24h", "24h", "30h", "1h", costSurfaceWorkloadTrend, 24 * time.Hour},
		{"workload week", "7d", "7d", "8d", "24h", costSurfaceWorkloadTrend, 7 * 24 * time.Hour},
	} {
		t.Run(c.name, func(t *testing.T) {
			label, settings := ackTrendConfig(c.input, c.surface)
			if label != c.label || settings != (ackTrendRangeSettings{duration: c.duration, queryWindow: c.window, step: c.step}) {
				t.Fatalf("range = %q, settings = %+v", label, settings)
			}
		})
	}
}

func TestACKMapTrend(t *testing.T) {
	// Ten namespaces across two hourly buckets; equal costs rank by name, so
	// the top-8 cap keeps a..h and folds i+j into "other".
	bucket := func(start, end string) map[string]*ackAllocation {
		out := map[string]*ackAllocation{}
		for _, ns := range []string{"a", "b", "c", "d", "e", "f", "g", "h", "i", "j"} {
			out[ns] = &ackAllocation{
				Properties: ackProperties{Namespace: ns},
				Start:      start, End: end, Cost: 1,
			}
		}
		out["__idle__"] = &ackAllocation{Properties: ackProperties{Namespace: "__idle__"}, Start: start, End: end, Cost: 5}
		return out
	}
	resp := &ackCostResponse{Data: []map[string]*ackAllocation{
		bucket("2026-12-23T09:00:00Z", "2026-12-23T10:00:00Z"),
		bucket("2026-12-23T10:00:00Z", "2026-12-23T11:00:00Z"),
	}}
	label, settings := ackTrendConfig("24h", costSurfaceTrend)
	out := ackMapTrend(resp, label, settings, nil)
	if !out.Available || out.NamespaceCount != 10 || len(out.Series) != 9 {
		t.Fatalf("trend = available:%v count:%d series:%d", out.Available, out.NamespaceCount, len(out.Series))
	}
	last := out.Series[8]
	if last.Namespace != "other" || !last.Remainder || len(last.DataPoints) != 2 || last.DataPoints[1].Value != 2 {
		t.Fatalf("other = %+v", last)
	}
	first := out.Series[0]
	if first.Namespace != "a" || len(first.DataPoints) != 2 || first.DataPoints[0].Value != 1 {
		t.Fatalf("first = %+v", first)
	}
	end, _ := ackParseTime("2026-12-23T11:00:00Z")
	if out.WindowEnd != end.Unix() || out.WindowStart != end.Add(-24*time.Hour).Unix() {
		t.Fatalf("window = %d..%d", out.WindowStart, out.WindowEnd)
	}
	// 单桶仍可画出真实区间，其余时段不补值。
	single := ackMapTrend(&ackCostResponse{Data: resp.Data[1:]}, label, settings, nil)
	if !single.Available || len(single.BucketStarts) != 1 || single.BucketStarts[end.Unix()] != end.Add(-time.Hour).Unix() {
		t.Fatalf("single bucket = %+v", single)
	}
	empty := ackMapTrend(&ackCostResponse{}, label, settings, nil)
	if empty.Available || empty.Reason != opencost.ReasonNoMetrics {
		t.Fatalf("empty = %+v", empty)
	}
	// Scoped: only granted namespaces survive.
	scoped := ackMapTrend(resp, label, settings, map[string]bool{"a": true})
	if !scoped.Available || scoped.NamespaceCount != 1 || len(scoped.Series) != 1 || scoped.Series[0].Namespace != "a" {
		t.Fatalf("scoped = %+v", scoped)
	}
}

func TestACKMapWorkloadTrend(t *testing.T) {
	bucket := func(start, end string) map[string]*ackAllocation {
		return map[string]*ackAllocation{
			"web-abc-123": {Properties: ackProperties{Namespace: "shop", Pod: "web-abc-123", Controller: "web-abc", ControllerKind: "ReplicaSet"}, Start: start, End: end, Cost: 6},
			"db-0":        {Properties: ackProperties{Namespace: "shop", Pod: "db-0", Controller: "db", ControllerKind: "StatefulSet"}, Start: start, End: end, Cost: 4},
		}
	}
	resp := &ackCostResponse{Data: []map[string]*ackAllocation{
		bucket("2026-12-23T09:00:00Z", "2026-12-23T10:00:00Z"),
		bucket("2026-12-23T10:00:00Z", "2026-12-23T11:00:00Z"),
	}}
	out := ackMapWorkloadTrend(resp, "24h", "Deployment", "shop", "web")
	if !out.Available || len(out.DataPoints) != 2 || out.DataPoints[1].Value != 6 {
		t.Fatalf("workload trend = %+v", out)
	}
	// Σ value×Δt/3600 over consecutive points: 6/h × 1h = 6.
	if out.WindowTotalCost != 6 {
		t.Fatalf("windowTotalCost = %v", out.WindowTotalCost)
	}
	missing := ackMapWorkloadTrend(resp, "24h", "Deployment", "shop", "ghost")
	if missing.Available || missing.Reason != opencost.ReasonNoMetrics {
		t.Fatalf("missing = %+v", missing)
	}
}

func TestACKMapNodes(t *testing.T) {
	resp := ackFixture(t, `{"data":[{
		"node-a":{"properties":{"node":"node-a","providerID":"cn-hangzhou.i-abc",
			"labels":{"node.kubernetes.io/instance-type":"ecs.g7.large","topology.kubernetes.io/region":"cn-hangzhou"}},
			"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":24},
		"node-b":{"properties":{"node":"node-b"},"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":12}
	}]}`)
	out := ackMapNodes(resp, ackPricing{cpuWeight: 1}, "1h")
	if !out.Available || len(out.Nodes) != 2 {
		t.Fatalf("nodes = %+v", out)
	}
	a := out.Nodes[0]
	if a.Name != "node-a" || a.HourlyCost != 24 || a.CPUCost != 24 || a.MemoryCost != 0 ||
		a.ProviderID != "cn-hangzhou.i-abc" || a.InstanceType != "ecs.g7.large" || a.Region != "cn-hangzhou" {
		t.Fatalf("node-a = %+v", a)
	}
}

func TestACKRowHoursAndUsage(t *testing.T) {
	hours, err := ackRowHours("2026-12-23T10:00:00Z", "2026-12-23T11:30:00Z")
	if err != nil || hours != 1.5 {
		t.Fatalf("hours = (%v,%v)", hours, err)
	}
	if _, err := ackRowHours("", ""); err == nil {
		t.Fatal("missing duration accepted")
	}
	if _, err := ackRowHours("2026-12-23T11:00:00Z", "2026-12-23T10:00:00Z"); err == nil {
		t.Fatal("reversed duration accepted")
	}
	f := func(v float64) *float64 { return &v }
	// Usage ratio clamped to 1; missing fields stay unmeasured.
	if usage, ok := ackUsageCost(10, f(1), f(2)); !ok || usage != 10 {
		t.Fatalf("clamped usage = (%v,%v)", usage, ok)
	}
	if usage, ok := ackUsageCost(10, f(0), f(1)); !ok || usage != 10 {
		t.Fatalf("zero-request usage = (%v,%v)", usage, ok)
	}
	if usage, ok := ackUsageCost(10, f(0), f(0)); !ok || usage != 0 {
		t.Fatalf("zero-request zero-usage = (%v,%v)", usage, ok)
	}
	if _, ok := ackUsageCost(10, nil, f(1)); ok {
		t.Fatal("missing request measured")
	}
}

func TestACKFetchWithFallback(t *testing.T) {
	ctx := context.Background()
	data := ackFixture(t, `{"data":[{"shop":{"properties":{"namespace":"shop"},"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":1}}]}`)
	t.Run("daily fallback", func(t *testing.T) {
		var windows []string
		resp, window, err := ackFetchWithFallback(ctx, func(_ context.Context, params map[string]string) (*ackCostResponse, error) {
			windows = append(windows, params["window"])
			if params["window"] == "1h" {
				return &ackCostResponse{}, nil
			}
			return data, nil
		}, map[string]string{})
		if err != nil || window != "1d" || !ackHasData(resp) {
			t.Fatalf("fallback = (%v,%v,%v)", resp, window, err)
		}
		if len(windows) != 2 || windows[0] != "1h" || windows[1] != "24h" {
			t.Fatalf("windows = %v", windows)
		}
	})
	t.Run("error then success", func(t *testing.T) {
		_, window, err := ackFetchWithFallback(ctx, func(_ context.Context, params map[string]string) (*ackCostResponse, error) {
			if params["window"] == "1h" {
				return nil, errors.New("boom")
			}
			return data, nil
		}, map[string]string{})
		if err != nil || window != "1d" {
			t.Fatalf("fallback = (%v,%v)", window, err)
		}
	})
	t.Run("both fail", func(t *testing.T) {
		_, _, err := ackFetchWithFallback(ctx, func(context.Context, map[string]string) (*ackCostResponse, error) {
			return nil, errors.New("boom")
		}, map[string]string{})
		if err == nil {
			t.Fatal("expected error")
		}
	})
}
