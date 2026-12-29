package main

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	opencost "github.com/skyhook-io/radar/pkg/opencost"
)

// ACK Cost V2 → Radar cost DTO mapping. The Cost V2 envelope is an OpenCost
// dialect (data: [{key: allocation}]) but each row carries ONE blended `cost`
// scalar accumulated over the row's window — no cpuCost/ramCost split and no
// minutes field. The detected costWeights split each row into the resource
// columns via the ACK pricing formula (ackCPUShare); hourly figures are
// cost ÷ (end−start), mirroring the child's Kubecost mapping semantics
// (null ≠ 0, usage ratios clamped to 1).
//
// Currency is CNY: the China-site cost suite estimates in yuan. (The
// international site answers in USD; distinguishing it needs a real-cluster
// signal we do not have yet — flagged for the operator self-test.)

const (
	ackSourceLabel = "ack"
	ackCurrency    = "CNY"
)

type ackCostResponse struct {
	Code    int                         `json:"code"`
	Message string                      `json:"message"`
	Data    []map[string]*ackAllocation `json:"data"`
}

// ackAllocation is one Cost V2 row. The request/usage averages are pointers so
// a missing field stays "unmeasured" instead of reading as zero.
type ackAllocation struct {
	Name                  string        `json:"name"`
	Properties            ackProperties `json:"properties"`
	Start                 string        `json:"start"`
	End                   string        `json:"end"`
	CPUCoreRequestAverage *float64      `json:"cpuCoreRequestAverage"`
	CPUCoreUsageAverage   *float64      `json:"cpuCoreUsageAverage"`
	RAMByteRequestAverage *float64      `json:"ramByteRequestAverage"`
	RAMByteUsageAverage   *float64      `json:"ramByteUsageAverage"`
	Cost                  float64       `json:"cost"`
	CostRatio             float64       `json:"costRatio"`
	CustomCost            float64       `json:"customCost"`
}

type ackProperties struct {
	Namespace      string            `json:"namespace"`
	Pod            string            `json:"pod"`
	Node           string            `json:"node"`
	Controller     string            `json:"controller"`
	ControllerKind string            `json:"controllerKind"`
	ProviderID     string            `json:"providerID"`
	Labels         map[string]string `json:"labels"`
}

// --- row helpers ------------------------------------------------------------

func ackFlatten(resp *ackCostResponse) map[string]*ackAllocation {
	out := map[string]*ackAllocation{}
	if resp == nil {
		return out
	}
	for _, bucket := range resp.Data {
		for key, row := range bucket {
			if row != nil {
				out[key] = row
			}
		}
	}
	return out
}

func ackHasData(resp *ackCostResponse) bool { return len(ackFlatten(resp)) > 0 }

func ackIdleRow(key string, row *ackAllocation) bool {
	return key == "__idle__" || strings.HasSuffix(key, "/__idle__") ||
		row.Name == "__idle__" || row.Properties.Namespace == "__idle__"
}

func ackUnallocatedRow(key string, row *ackAllocation) bool {
	return row.Properties.Namespace == "__unallocated__" ||
		row.Name == "__unallocated__" || strings.Contains(key, "__unallocated__")
}

// ackRowHours derives the row's duration from its timestamps — Cost V2 has no
// minutes field, so the time pair is the only source.
func ackRowHours(start, end string) (float64, error) {
	startTime, startErr := ackParseTime(start)
	endTime, endErr := ackParseTime(end)
	if startErr == nil && endErr == nil && endTime.After(startTime) {
		return endTime.Sub(startTime).Hours(), nil
	}
	return 0, fmt.Errorf("missing valid row duration (%q..%q)", start, end)
}

func ackParseTime(value string) (time.Time, error) {
	for _, layout := range []string{time.RFC3339, "2006-01-02T15:04:05-0700"} {
		if parsed, err := time.Parse(layout, value); err == nil {
			return parsed, nil
		}
	}
	return time.Time{}, fmt.Errorf("invalid timestamp %q", value)
}

// ackThrough keeps the latest row end as the answer's dataThrough.
func ackThrough(current, end string) string {
	endTime, err := ackParseTime(end)
	if err != nil {
		return current
	}
	if current == "" {
		return endTime.UTC().Format(time.RFC3339)
	}
	currentTime, err := ackParseTime(current)
	if err != nil || endTime.After(currentTime) {
		return endTime.UTC().Format(time.RFC3339)
	}
	return current
}

// ackCPUShare is the CPU fraction of one row's blended cost under the ACK
// pricing formula: resource unit price = weight × node price ÷ node capacity,
// so the node price cancels in the ratio:
//
//	cpuShare = (w_cpu·req_cpu/cap_cpu) / (w_cpu·req_cpu/cap_cpu + w_mem·req_mem/cap_mem)
//
// Rows without a known node (or capacity) fall back to the weight×request
// ratio; rows with no requests at all fall back to the weight ratio. With a
// single-resource weight the share degenerates to 1 or 0 exactly.
func ackCPUShare(pricing ackPricing, row *ackAllocation) float64 {
	cpuReq, memReq := 0.0, 0.0
	if row.CPUCoreRequestAverage != nil {
		cpuReq = math.Max(*row.CPUCoreRequestAverage, 0)
	}
	if row.RAMByteRequestAverage != nil {
		memReq = math.Max(*row.RAMByteRequestAverage, 0)
	}
	cpuTerm := pricing.cpuWeight * cpuReq
	memTerm := pricing.memoryWeight * memReq
	if node, ok := pricing.nodes[row.Properties.Node]; ok {
		if node.cpuCapacity > 0 {
			cpuTerm /= node.cpuCapacity
		}
		if node.memoryCapacity > 0 {
			memTerm /= node.memoryCapacity
		}
	}
	if cpuTerm+memTerm <= 0 {
		if pricing.cpuWeight+pricing.memoryWeight <= 0 {
			return 1
		}
		return pricing.cpuWeight / (pricing.cpuWeight + pricing.memoryWeight)
	}
	return cpuTerm / (cpuTerm + memTerm)
}

// ackSplitCost splits one hourly cost into the resource columns by the row's
// pricing share.
func ackSplitCost(pricing ackPricing, row *ackAllocation, hourly float64) (cpu, memory float64) {
	share := ackCPUShare(pricing, row)
	return hourly * share, hourly * (1 - share)
}

// ackUsageCost mirrors the child's kubecostUsageCost: usage-priced cost is
// cost × min(usage/request, 1); request≤0 with usage>0 means all cost is used.
func ackUsageCost(cost float64, request, usage *float64) (float64, bool) {
	if request == nil || usage == nil {
		return 0, false
	}
	if *request <= 0 {
		if *usage > 0 {
			return cost, true
		}
		return 0, true
	}
	ratio := *usage / *request
	if ratio < 0 {
		ratio = 0
	}
	if ratio > 1 {
		ratio = 1
	}
	return cost * ratio, true
}

// ackResourceUsage prices each resource column's usage independently: the
// column's cost × min(usage/request, 1). A zero-cost column is trivially
// measured at zero, so single-resource weights keep the old semantics.
func ackResourceUsage(pricing ackPricing, row *ackAllocation, hourly float64) (cpuUsage, memoryUsage float64, available bool) {
	cpuCost, memoryCost := ackSplitCost(pricing, row, hourly)
	cpuUsage, cpuOK := ackUsageCost(cpuCost, row.CPUCoreRequestAverage, row.CPUCoreUsageAverage)
	memoryUsage, memOK := ackUsageCost(memoryCost, row.RAMByteRequestAverage, row.RAMByteUsageAverage)
	if cpuCost == 0 {
		cpuUsage, cpuOK = 0, true
	}
	if memoryCost == 0 {
		memoryUsage, memOK = 0, true
	}
	return cpuUsage, memoryUsage, cpuOK && memOK
}

func ackIdleFromUsage(usage, alloc float64) float64 {
	if usage <= 0 || alloc <= 0 {
		return 0
	}
	return math.Max(alloc-usage, 0)
}

func ackRoundTo(value float64, places int) float64 {
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return 0
	}
	pow := math.Pow(10, float64(places))
	return math.Round(value*pow) / pow
}

func ackMaxZero(value float64) float64 { return math.Max(value, 0) }

// ackFetchWithFallback mirrors the child's 1h→24h window fallback: a fresh
// cluster may have no last-hour rows yet, and the daily average (displayed as
// "1d") is better than nothing.
func ackFetchWithFallback(ctx context.Context, fetch func(context.Context, map[string]string) (*ackCostResponse, error), params map[string]string) (*ackCostResponse, string, error) {
	for _, attempt := range []struct{ query, display string }{{"1h", "1h"}, {"24h", "1d"}} {
		params["window"] = attempt.query
		resp, err := fetch(ctx, params)
		if err != nil {
			if ctx.Err() != nil {
				return nil, "1d", ctx.Err()
			}
			if attempt.query == "24h" {
				return nil, "1d", err
			}
			continue
		}
		if ackHasData(resp) {
			return resp, attempt.display, nil
		}
	}
	return nil, "1d", nil
}

// ackFilterNamespace builds the Cost V2 namespace filter clause.
func ackFilterNamespace(namespace string) string {
	escaped := strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(namespace)
	return `namespace:"` + escaped + `"`
}

// --- summary ----------------------------------------------------------------

// ackNamespaceAccumulator sums pod-level rows into one namespace row. The
// split happens per pod (each with its own node), so heterogeneous nodes
// price correctly — an aggregate=namespace answer carries no node and could
// only approximate.
type ackNamespaceAccumulator struct {
	hourly, cpuCost, memoryCost float64
	cpuUsage, memoryUsage       float64
	usageOK                     bool
	dataThrough                 string
}

// ackMapSummary maps a pod-level answer (idle=true) into namespace rows by
// local aggregation. allowed=nil means super admin (whole cluster); otherwise
// rows are kept to the granted namespaces and cluster-level idle/unallocated
// figures are dropped, matching the child's FilterCostSummary semantics.
func ackMapSummary(resp *ackCostResponse, pricing ackPricing, window string, allowed map[string]bool) *opencost.CostSummary {
	out := &opencost.CostSummary{
		Available: true, Currency: ackCurrency, Source: ackSourceLabel,
		Window: window, HourlyCostBasis: opencost.HourlyCostBasisAllocated,
	}
	var clusterIdle, unallocated float64
	sawIdleRow := false
	namespaces := map[string]*ackNamespaceAccumulator{}
	for key, row := range ackFlatten(resp) {
		if ackIdleRow(key, row) {
			hours, err := ackRowHours(row.Start, row.End)
			if err != nil {
				continue
			}
			idle := ackMaxZero(row.Cost / hours)
			clusterIdle += idle
			unallocated += idle
			sawIdleRow = true
			out.DataThrough = ackThrough(out.DataThrough, row.End)
			continue
		}
		if ackUnallocatedRow(key, row) {
			continue
		}
		namespace := row.Properties.Namespace
		if namespace == "" {
			namespace = key
		}
		if namespace == "" {
			continue
		}
		if allowed != nil && !allowed[namespace] {
			continue
		}
		hours, err := ackRowHours(row.Start, row.End)
		if err != nil {
			continue
		}
		hourly := row.Cost / hours
		cpu, memory := ackSplitCost(pricing, row, hourly)
		cpuUsage, memoryUsage, usageOK := ackResourceUsage(pricing, row, hourly)
		acc := namespaces[namespace]
		if acc == nil {
			acc = &ackNamespaceAccumulator{usageOK: true}
			namespaces[namespace] = acc
		}
		acc.hourly += hourly
		acc.cpuCost += cpu
		acc.memoryCost += memory
		acc.cpuUsage += cpuUsage
		acc.memoryUsage += memoryUsage
		acc.usageOK = acc.usageOK && usageOK
		acc.dataThrough = ackThrough(acc.dataThrough, row.End)
	}
	var totalAlloc, totalUsage, unusedRequest float64
	for namespace, acc := range namespaces {
		nsRow := opencost.NamespaceCost{
			Name: namespace, Kind: "namespace",
			HourlyCost: acc.hourly, CPUCost: acc.cpuCost, MemoryCost: acc.memoryCost,
			// Storage/network are not broken out by Cost V2: unknown, not zero.
			StorageCost:      nil,
			CPUUsageCost:     acc.cpuUsage,
			MemoryUsageCost:  acc.memoryUsage,
			UsageUnavailable: !acc.usageOK,
		}
		if acc.usageOK {
			usage := acc.cpuUsage + acc.memoryUsage
			nsRow.Efficiency = opencost.EfficiencyPercent(usage, acc.hourly)
			nsRow.IdleCost = ackIdleFromUsage(usage, acc.hourly)
			totalAlloc += acc.hourly
			totalUsage += usage
		}
		nsRow.HourlyCost = ackRoundTo(nsRow.HourlyCost, 4)
		nsRow.CPUCost = ackRoundTo(nsRow.CPUCost, 4)
		nsRow.MemoryCost = ackRoundTo(nsRow.MemoryCost, 4)
		nsRow.CPUUsageCost = ackRoundTo(nsRow.CPUUsageCost, 4)
		nsRow.MemoryUsageCost = ackRoundTo(nsRow.MemoryUsageCost, 4)
		nsRow.IdleCost = ackRoundTo(nsRow.IdleCost, 4)
		out.TotalHourlyCost += nsRow.HourlyCost
		unusedRequest += nsRow.IdleCost
		out.Namespaces = append(out.Namespaces, nsRow)
		out.DataThrough = ackThrough(out.DataThrough, acc.dataThrough)
	}
	if len(out.Namespaces) == 0 {
		return &opencost.CostSummary{
			Available: false, Reason: opencost.ReasonNoMetrics,
			Currency: ackCurrency, Source: ackSourceLabel, Window: window, DataThrough: out.DataThrough,
		}
	}
	sort.Slice(out.Namespaces, func(i, j int) bool { return out.Namespaces[i].HourlyCost > out.Namespaces[j].HourlyCost })
	out.TotalHourlyCost = ackRoundTo(out.TotalHourlyCost, 4)
	out.TotalAllocatedCost = out.TotalHourlyCost
	out.TotalUnusedRequestCost = ackRoundTo(unusedRequest, 4)
	out.TotalIdleCost = ackRoundTo(unusedRequest+clusterIdle, 4)
	out.TotalUnallocatedCost = ackOptionalCost(sawIdleRow, ackRoundTo(unallocated, 4))
	out.ClusterEfficiency = opencost.EfficiencyPercent(totalUsage, totalAlloc)
	if allowed != nil {
		// Scoped answer: unrequested node capacity belongs to the cluster,
		// not to any granted namespace (same posture as FilterCostSummary).
		out.NamespaceScope = make([]string, 0, len(allowed))
		for namespace := range allowed {
			out.NamespaceScope = append(out.NamespaceScope, namespace)
		}
		sort.Strings(out.NamespaceScope)
		out.TotalIdleCost = ackRoundTo(unusedRequest, 4)
		out.TotalUnallocatedCost = nil
	}
	return out
}

func ackOptionalCost(measured bool, value float64) *float64 {
	if !measured {
		return nil
	}
	return &value
}

// --- workloads ---------------------------------------------------------------

type ackWorkloadAccumulator struct {
	row                   opencost.WorkloadCost
	cost                  float64
	cpuCost, memoryCost   float64
	cpuUsage, memoryUsage float64
	durationHours         float64
	start, end            time.Time
	pods                  map[string]struct{}
}

// ackWorkloadIdentity resolves a pod row to its top-level workload. ACK reports
// the pod's direct controller, so Deployment pods arrive as ReplicaSet rows and
// the hash suffix is stripped (same heuristic as the child's pod-owner lookup).
func ackWorkloadIdentity(row *ackAllocation) (string, string, bool) {
	rawKind := row.Properties.ControllerKind
	rawName := row.Properties.Controller
	pod := row.Properties.Pod
	if rawKind == "ReplicaSet" && rawName != "" && rawName != "__unallocated__" {
		if idx := strings.LastIndex(rawName, "-"); idx > 0 {
			return "Deployment", rawName[:idx], true
		}
	}
	if canonical, ok := opencost.CanonicalWorkloadKind(rawKind); ok && rawName != "" && rawName != "__unallocated__" {
		return canonical, rawName, true
	}
	switch strings.ToLower(rawKind) {
	case "job", "jobs":
		if rawName != "" {
			return "Job", rawName, true
		}
	case "cronjob", "cronjobs":
		if rawName != "" {
			return "CronJob", rawName, true
		}
	}
	if pod != "" {
		return "standalone", ackStripPodSuffix(pod), true
	}
	return "", "", false
}

// ackStripPodSuffix drops the trailing "-<rs-hash>-<pod-hash>" (or a single
// suffix) from a standalone pod name, mirroring the child's stripPodSuffix.
func ackStripPodSuffix(name string) string {
	idx := strings.LastIndex(name, "-")
	if idx <= 0 {
		return name
	}
	name = name[:idx]
	idx = strings.LastIndex(name, "-")
	if idx <= 0 {
		return name
	}
	return name[:idx]
}

// ackMapWorkloads maps a pod-level answer filtered to one namespace. Replicas
// counts distinct pods observed in the window — an approximation of the live
// replica count (the gateway holds no pod informer), noted for the self-test.
func ackMapWorkloads(resp *ackCostResponse, pricing ackPricing, window, namespace string) *opencost.WorkloadCostResponse {
	out := &opencost.WorkloadCostResponse{
		Namespace: namespace, Currency: ackCurrency, Source: ackSourceLabel, Window: window,
	}
	workloads := map[string]*ackWorkloadAccumulator{}
	for key, row := range ackFlatten(resp) {
		if ackIdleRow(key, row) || ackUnallocatedRow(key, row) {
			continue
		}
		if row.Properties.Namespace != "" && row.Properties.Namespace != namespace {
			continue
		}
		kind, name, ok := ackWorkloadIdentity(row)
		if !ok {
			continue
		}
		hours, err := ackRowHours(row.Start, row.End)
		if err != nil {
			continue
		}
		cpuCost, memoryCost := ackSplitCost(pricing, row, row.Cost)
		cpuUsage, memoryUsage, usageOK := ackResourceUsage(pricing, row, row.Cost)
		identity := kind + "/" + name
		acc := workloads[identity]
		if acc == nil {
			acc = &ackWorkloadAccumulator{
				row:  opencost.WorkloadCost{Name: name, Kind: kind, CPUUsageAvailable: true, MemoryUsageAvailable: true},
				pods: map[string]struct{}{},
			}
			workloads[identity] = acc
		}
		acc.cost += row.Cost
		acc.cpuCost += cpuCost
		acc.memoryCost += memoryCost
		acc.cpuUsage += cpuUsage
		acc.memoryUsage += memoryUsage
		acc.row.CPUUsageAvailable = acc.row.CPUUsageAvailable && usageOK
		acc.row.MemoryUsageAvailable = acc.row.MemoryUsageAvailable && usageOK
		acc.includeDuration(row.Start, row.End, hours)
		if pod := row.Properties.Pod; pod != "" {
			acc.pods[pod] = struct{}{}
		}
		out.DataThrough = ackThrough(out.DataThrough, row.End)
	}
	for _, acc := range workloads {
		if acc.durationHours <= 0 {
			continue
		}
		row := &acc.row
		hourly := acc.cost / acc.durationHours
		row.CPUCost = acc.cpuCost / acc.durationHours
		row.MemoryCost = acc.memoryCost / acc.durationHours
		row.HourlyCost = hourly
		row.CPUUsageCost = acc.cpuUsage / acc.durationHours
		row.MemoryUsageCost = acc.memoryUsage / acc.durationHours
		usageHourly := row.CPUUsageCost + row.MemoryUsageCost
		row.Replicas = len(acc.pods)
		if row.CPUUsageAvailable {
			row.CPUAllocationUse = opencost.EfficiencyPercent(row.CPUUsageCost, row.CPUCost)
		}
		if row.MemoryUsageAvailable {
			row.MemoryAllocationUse = opencost.EfficiencyPercent(row.MemoryUsageCost, row.MemoryCost)
		}
		if row.CPUUsageAvailable && row.MemoryUsageAvailable {
			row.Efficiency = opencost.EfficiencyPercent(usageHourly, hourly)
			row.IdleCost = ackIdleFromUsage(usageHourly, hourly)
		}
		row.HourlyCost = ackRoundTo(row.HourlyCost, 4)
		row.CPUCost = ackRoundTo(row.CPUCost, 4)
		row.MemoryCost = ackRoundTo(row.MemoryCost, 4)
		row.CPUUsageCost = ackRoundTo(row.CPUUsageCost, 4)
		row.MemoryUsageCost = ackRoundTo(row.MemoryUsageCost, 4)
		row.IdleCost = ackRoundTo(row.IdleCost, 4)
		out.Workloads = append(out.Workloads, *row)
	}
	out.Available = len(out.Workloads) > 0
	if !out.Available {
		out.Reason = opencost.ReasonNoMetrics
	}
	sort.Slice(out.Workloads, func(i, j int) bool { return out.Workloads[i].HourlyCost > out.Workloads[j].HourlyCost })
	return out
}

func (acc *ackWorkloadAccumulator) includeDuration(start, end string, hours float64) {
	if hours > acc.durationHours {
		acc.durationHours = hours
	}
	startTime, startErr := ackParseTime(start)
	endTime, endErr := ackParseTime(end)
	if startErr != nil || endErr != nil || !endTime.After(startTime) {
		return
	}
	if acc.start.IsZero() || startTime.Before(acc.start) {
		acc.start = startTime
	}
	if acc.end.IsZero() || endTime.After(acc.end) {
		acc.end = endTime
	}
	if span := acc.end.Sub(acc.start).Hours(); span > acc.durationHours {
		acc.durationHours = span
	}
}

// ackFocusWorkload narrows a namespace answer to one workload for the detail
// endpoint. The child already verified the resource exists (its 404/403 pass
// through); a workload with no rows reads as no_metrics — a scaled-to-zero
// workload cannot be told apart here without the child's replica count.
func ackFocusWorkload(resp *opencost.WorkloadCostResponse, kind, name string) *opencost.WorkloadCostDetailResponse {
	out := &opencost.WorkloadCostDetailResponse{
		Namespace: resp.Namespace, Kind: kind, Name: name,
		Currency: resp.Currency, Source: resp.Source, Window: resp.Window, DataThrough: resp.DataThrough,
	}
	if resp.Available {
		for i := range resp.Workloads {
			wl := resp.Workloads[i]
			if wl.Kind == kind && wl.Name == name {
				out.Available = true
				out.Current = &wl
				return out
			}
		}
	}
	out.Reason = opencost.ReasonNoMetrics
	return out
}

// --- trend -------------------------------------------------------------------

type ackTrendRangeSettings struct {
	duration    time.Duration
	queryWindow string
	step        string
}

// ackTrendConfig 为不同成本趋势保留各自的查询粒度和展示范围。
func ackTrendConfig(value string, surface costSurface) (string, ackTrendRangeSettings) {
	if surface == costSurfaceTrend {
		// ACK 串行计算每个桶；小时档只请求两个桶，周档按天聚合。
		switch value {
		case "24h":
			return value, ackTrendRangeSettings{duration: 24 * time.Hour, queryWindow: "24h", step: "12h"}
		case "7d":
			return value, ackTrendRangeSettings{duration: 7 * 24 * time.Hour, queryWindow: "7d", step: "24h"}
		default:
			return "6h", ackTrendRangeSettings{duration: 6 * time.Hour, queryWindow: "6h", step: "3h"}
		}
	}
	switch value {
	case "6h":
		return value, ackTrendRangeSettings{duration: 6 * time.Hour, queryWindow: "12h", step: "1h"}
	case "7d":
		return value, ackTrendRangeSettings{duration: 7 * 24 * time.Hour, queryWindow: "8d", step: "24h"}
	default:
		return "24h", ackTrendRangeSettings{duration: 24 * time.Hour, queryWindow: "30h", step: "1h"}
	}
}

type ackOverviewTrend struct {
	opencost.CostTrendResponse
	Step         string          `json:"step"`
	BucketStarts map[int64]int64 `json:"bucketStarts,omitempty"`
}

// ackMapTrend maps an aggregate=namespace stepped answer into per-namespace
// hourly-rate series, top-8 + "other", with the child's window/through
// conventions (bucket timestamp = max row end; point = window cost ÷ hours).
func ackMapTrend(resp *ackCostResponse, rangeLabel string, settings ackTrendRangeSettings, allowed map[string]bool) *ackOverviewTrend {
	out := &ackOverviewTrend{
		CostTrendResponse: opencost.CostTrendResponse{Currency: ackCurrency, Source: ackSourceLabel, Range: rangeLabel},
		Step:              settings.step,
		BucketStarts:      map[int64]int64{},
	}
	pointsByNamespace := map[string]map[int64]float64{}
	for _, bucket := range resp.Data {
		bucketCosts := map[string]float64{}
		var bucketStart, bucketTimestamp int64
		for key, row := range bucket {
			if row == nil || ackIdleRow(key, row) || ackUnallocatedRow(key, row) {
				continue
			}
			namespace := row.Properties.Namespace
			if namespace == "" {
				namespace = key
			}
			if namespace == "" {
				continue
			}
			if allowed != nil && !allowed[namespace] {
				continue
			}
			start, startErr := ackParseTime(row.Start)
			end, endErr := ackParseTime(row.End)
			if startErr != nil || endErr != nil || end.Unix() <= start.Unix() {
				continue
			}
			if bucketStart == 0 || start.Unix() < bucketStart {
				bucketStart = start.Unix()
			}
			if end.Unix() > bucketTimestamp {
				bucketTimestamp = end.Unix()
			}
			bucketCosts[namespace] += row.Cost / end.Sub(start).Hours()
		}
		if len(bucketCosts) == 0 {
			continue
		}
		out.BucketStarts[bucketTimestamp] = bucketStart
		for namespace, value := range bucketCosts {
			if pointsByNamespace[namespace] == nil {
				pointsByNamespace[namespace] = map[int64]float64{}
			}
			pointsByNamespace[namespace][bucketTimestamp] = ackRoundTo(value, 4)
		}
	}
	if len(pointsByNamespace) == 0 {
		out.Reason = opencost.ReasonNoMetrics
		return out
	}
	var latest int64
	for timestamp := range out.BucketStarts {
		if timestamp > latest {
			latest = timestamp
		}
	}
	out.WindowEnd = latest
	out.WindowStart = latest - int64(settings.duration.Seconds())
	out.DataThrough = time.Unix(latest, 0).UTC().Format(time.RFC3339)
	for namespace, values := range pointsByNamespace {
		for timestamp := range values {
			if timestamp <= out.WindowStart {
				delete(values, timestamp)
				delete(out.BucketStarts, timestamp)
			}
		}
		if len(values) == 0 {
			delete(pointsByNamespace, namespace)
		}
	}
	type rankedSeries struct {
		namespace string
		lastCost  float64
	}
	ranked := make([]rankedSeries, 0, len(pointsByNamespace))
	for namespace, values := range pointsByNamespace {
		ranked = append(ranked, rankedSeries{namespace: namespace, lastCost: values[latest]})
	}
	sort.Slice(ranked, func(i, j int) bool {
		if ranked[i].lastCost == ranked[j].lastCost {
			return ranked[i].namespace < ranked[j].namespace
		}
		return ranked[i].lastCost > ranked[j].lastCost
	})
	const maxSeries = 8
	for i, series := range ranked {
		if i >= maxSeries {
			break
		}
		out.Series = append(out.Series, opencost.CostTrendSeries{
			Namespace:  series.namespace,
			DataPoints: ackTrendPoints(pointsByNamespace[series.namespace]),
		})
	}
	if len(ranked) > maxSeries {
		otherByTimestamp := map[int64]float64{}
		for _, series := range ranked[maxSeries:] {
			for timestamp, value := range pointsByNamespace[series.namespace] {
				otherByTimestamp[timestamp] += value
			}
		}
		other := opencost.CostTrendSeries{Namespace: "other", Remainder: true, DataPoints: make([]opencost.CostDataPoint, 0, len(otherByTimestamp))}
		for timestamp, value := range otherByTimestamp {
			other.DataPoints = append(other.DataPoints, opencost.CostDataPoint{Timestamp: timestamp, Value: ackRoundTo(value, 4)})
		}
		sort.Slice(other.DataPoints, func(i, j int) bool { return other.DataPoints[i].Timestamp < other.DataPoints[j].Timestamp })
		out.Series = append(out.Series, other)
	}
	out.Available = true
	out.NamespaceCount = len(ranked)
	return out
}

func ackTrendPoints(values map[int64]float64) []opencost.CostDataPoint {
	points := make([]opencost.CostDataPoint, 0, len(values))
	for timestamp, value := range values {
		points = append(points, opencost.CostDataPoint{Timestamp: timestamp, Value: value})
	}
	sort.Slice(points, func(i, j int) bool { return points[i].Timestamp < points[j].Timestamp })
	return points
}

// ackMapWorkloadTrend maps a stepped pod-level answer filtered to one
// namespace, keeping only rows that resolve to the requested workload.
func ackMapWorkloadTrend(resp *ackCostResponse, rangeLabel, kind, namespace, name string) *opencost.WorkloadCostTrendResponse {
	out := &opencost.WorkloadCostTrendResponse{
		Namespace: namespace, Kind: kind, Name: name,
		Currency: ackCurrency, Source: ackSourceLabel, Range: rangeLabel,
	}
	byTimestamp := map[int64]float64{}
	for _, bucket := range resp.Data {
		var bucketTimestamp int64
		var bucketCost float64
		matched := false
		for key, row := range bucket {
			if row == nil {
				continue
			}
			if end, err := ackParseTime(row.End); err == nil && end.Unix() > bucketTimestamp {
				bucketTimestamp = end.Unix()
			}
			if ackIdleRow(key, row) || ackUnallocatedRow(key, row) {
				continue
			}
			if row.Properties.Namespace != "" && row.Properties.Namespace != namespace {
				continue
			}
			rowKind, rowName, ok := ackWorkloadIdentity(row)
			if !ok || rowKind != kind || rowName != name {
				continue
			}
			hours, err := ackRowHours(row.Start, row.End)
			if err != nil {
				continue
			}
			bucketCost += row.Cost / hours
			matched = true
		}
		if !matched || bucketTimestamp == 0 {
			continue
		}
		byTimestamp[bucketTimestamp] += bucketCost
	}
	if len(byTimestamp) == 0 {
		out.Reason = opencost.ReasonNoMetrics
		return out
	}
	out.Available = true
	out.DataPoints = ackTrendPoints(byTimestamp)
	for i := range out.DataPoints {
		out.DataPoints[i].Value = ackRoundTo(out.DataPoints[i].Value, 4)
	}
	out.WindowTotalCost = ackRoundTo(ackIntegrateHourlyCost(out.DataPoints), 4)
	return out
}

// ackIntegrateHourlyCost mirrors the child's integrateHourlyCost:
// Σ value × Δt/3600 over consecutive points.
func ackIntegrateHourlyCost(points []opencost.CostDataPoint) float64 {
	if len(points) < 2 {
		return 0
	}
	var total float64
	for i := 1; i < len(points); i++ {
		deltaSeconds := points[i].Timestamp - points[i-1].Timestamp
		if deltaSeconds <= 0 {
			continue
		}
		total += points[i].Value * (float64(deltaSeconds) / 3600)
	}
	return total
}

// --- nodes -------------------------------------------------------------------

// ackMapNodes maps an aggregate=node answer. The node row carries the summed
// request averages of its pods, so the same pricing share splits the node's
// blended cost; instance type / region / providerID come from the probe's
// node cache (aggregate rows echo no labels), falling back to row labels.
func ackMapNodes(resp *ackCostResponse, pricing ackPricing, window string) *opencost.NodeCostResponse {
	out := &opencost.NodeCostResponse{Currency: ackCurrency, Source: ackSourceLabel, Window: window}
	for key, row := range ackFlatten(resp) {
		if ackIdleRow(key, row) {
			continue
		}
		name := row.Properties.Node
		if name == "" {
			name = row.Name
		}
		if name == "" {
			name = key
		}
		if name == "" || name == "__unallocated__" {
			continue
		}
		hours, err := ackRowHours(row.Start, row.End)
		if err != nil {
			continue
		}
		hourly := row.Cost / hours
		// The aggregate row's node lives in the key/name, not properties.
		priced := *row
		priced.Properties.Node = name
		cpu, memory := ackSplitCost(pricing, &priced, hourly)
		info := pricing.nodes[name]
		providerID := info.providerID
		if providerID == "" {
			providerID = row.Properties.ProviderID
		}
		instanceType := info.instanceType
		if instanceType == "" {
			instanceType = ackNodeLabel(row, "node.kubernetes.io/instance-type", "beta.kubernetes.io/instance-type")
		}
		region := info.region
		if region == "" {
			region = ackNodeLabel(row, "topology.kubernetes.io/region", "failure-domain.beta.kubernetes.io/region")
		}
		out.Nodes = append(out.Nodes, opencost.NodeCost{
			Name:         name,
			ProviderID:   providerID,
			InstanceType: instanceType,
			Region:       region,
			HourlyCost:   ackRoundTo(hourly, 4),
			CPUCost:      ackRoundTo(cpu, 4),
			MemoryCost:   ackRoundTo(memory, 4),
		})
		out.DataThrough = ackThrough(out.DataThrough, row.End)
	}
	out.Available = len(out.Nodes) > 0
	if !out.Available {
		out.Reason = opencost.ReasonNoMetrics
	}
	sort.Slice(out.Nodes, func(i, j int) bool { return out.Nodes[i].HourlyCost > out.Nodes[j].HourlyCost })
	return out
}

func ackNodeLabel(row *ackAllocation, keys ...string) string {
	for _, key := range keys {
		if value := row.Properties.Labels[key]; value != "" {
			return value
		}
	}
	return ""
}
