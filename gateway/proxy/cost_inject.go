package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	opencost "github.com/skyhook-io/radar/pkg/opencost"
)

// ACK cost injection: when the pristine child answers a cost read with
// "no source configured", the gateway probes the cluster's ACK cost suite
// (ack_cost.go) and replaces the unavailable body with mapped Cost V2 data
// (ack_mapping.go). The child stays untouched; clusters without the suite,
// with mixed-weight models, or with a working cost source of their own pass
// through exactly as before.
//
// Gating: non-200 answers (the child's own 403/404 RBAC verdicts) and
// available:true answers are never touched. Injected summaries/trends are
// scoped to the caller's effective namespace grants (fail-closed: a failed
// grants lookup keeps the child's unavailable answer); the nodes view is
// narrowed to the caller's label-visible nodes, reusing node_visibility.go.

// --- surface classification -------------------------------------------------

type costSurface int

const (
	costSurfaceNone costSurface = iota
	costSurfaceSummary
	costSurfaceWorkloads
	costSurfaceTrend
	costSurfaceNodes
	costSurfaceWorkloadDetail
	costSurfaceWorkloadTrend
)

// costSurfaceFor classifies the child's cost read paths. The workload detail
// paths also yield kind/namespace/name; an unparseable or unsupported kind
// returns none (the child's own answer passes through). POST application
// surfaces are out of scope for phase 1.
func costSurfaceFor(apiPath string) (surface costSurface, kind, namespace, name string) {
	switch apiPath {
	case "/api/opencost/summary":
		return costSurfaceSummary, "", "", ""
	case "/api/opencost/workloads":
		return costSurfaceWorkloads, "", "", ""
	case "/api/opencost/trend":
		return costSurfaceTrend, "", "", ""
	case "/api/opencost/nodes":
		return costSurfaceNodes, "", "", ""
	}
	rest, found := strings.CutPrefix(apiPath, "/api/opencost/workload/")
	if !found {
		return costSurfaceNone, "", "", ""
	}
	segs := strings.Split(rest, "/")
	if len(segs) != 3 && !(len(segs) == 4 && segs[3] == "trend") {
		return costSurfaceNone, "", "", ""
	}
	canonical, ok := opencost.CanonicalWorkloadKind(segs[0])
	if !ok || segs[1] == "" || segs[1] == "_" || segs[2] == "" {
		return costSurfaceNone, "", "", ""
	}
	if len(segs) == 4 {
		return costSurfaceWorkloadTrend, canonical, segs[1], segs[2]
	}
	return costSurfaceWorkloadDetail, canonical, segs[1], segs[2]
}

// isCostInjectPath reports whether the director must force identity encoding
// so the response can be rewritten (same posture as node_visibility.go).
func isCostInjectPath(path string) bool {
	_, apiPath, ok := splitClusterAPIPath(path)
	if !ok {
		return false
	}
	surface, _, _, _ := costSurfaceFor(apiPath)
	return surface != costSurfaceNone
}

// --- probe cache --------------------------------------------------------------

type ackCostEntry struct {
	mu  sync.Mutex
	at  time.Time
	src *ackSource
	err error
}

const (
	ackProbeTTL    = 60 * time.Second
	ackProbeErrTTL = 15 * time.Second
)

// cachedACKSource resolves one cluster's ACK source, caching both success and
// failure so an absent suite or an unreachable apiserver is not probed once
// per request. Errors mean "do not inject".
func (g *gateway) cachedACKSource(rec ClusterRecord) (*ackSource, error) {
	g.ackCostMu.Lock()
	if g.ackCostCache == nil {
		g.ackCostCache = map[string]*ackCostEntry{}
	}
	e := g.ackCostCache[rec.Name]
	if e == nil {
		e = &ackCostEntry{}
		g.ackCostCache[rec.Name] = e
	}
	g.ackCostMu.Unlock()

	e.mu.Lock()
	defer e.mu.Unlock()
	ttl := ackProbeTTL
	if e.err != nil {
		ttl = ackProbeErrTTL
	}
	if !e.at.IsZero() && time.Since(e.at) < ttl {
		return e.src, e.err
	}
	src, err := g.ackSourceFor(rec)
	e.at, e.src, e.err = time.Now(), src, err
	return src, err
}

// invalidateACKCostCache drops a cluster's cached probe so the next cost
// read re-detects immediately (called after a successful cost-weights PUT).
func (g *gateway) invalidateACKCostCache(cluster string) {
	g.ackCostMu.Lock()
	delete(g.ackCostCache, cluster)
	g.ackCostMu.Unlock()
}

// --- ModifyResponse entry -----------------------------------------------------

// ackInjectableReasons are the child's "no cost source" verdicts the gateway
// may override. Anything else (access_denied, query_error, cluster_scope, …)
// is the child's own substantive answer and passes through untouched.
func ackInjectableReason(reason string) bool {
	switch reason {
	case opencost.ReasonNoCostSource, opencost.ReasonNoPrometheus, opencost.ReasonNoMetrics:
		return true
	}
	return false
}

func (g *gateway) injectACKCost(resp *http.Response) error {
	if resp.Request == nil || resp.StatusCode != http.StatusOK || resp.Request.Method != http.MethodGet {
		return nil
	}
	cluster, apiPath, ok := splitClusterAPIPath(resp.Request.URL.Path)
	if !ok {
		return nil
	}
	surface, kind, namespace, name := costSurfaceFor(apiPath)
	if surface == costSurfaceNone {
		return nil
	}
	if enc := resp.Header.Get("Content-Encoding"); enc != "" && enc != "identity" {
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
	var verdict struct {
		Available bool   `json:"available"`
		Reason    string `json:"reason"`
	}
	if err := json.Unmarshal(body, &verdict); err != nil || verdict.Available || !ackInjectableReason(verdict.Reason) {
		restore()
		return nil
	}
	rec := g.clusterRecord(cluster)
	if rec == nil {
		restore()
		return nil
	}
	username := resp.Request.Header.Get("X-Forwarded-User")
	src, err := g.cachedACKSource(*rec)
	if err != nil {
		debugf("[multicluster] ACK cost probe %s: %v user=%q", cluster, err, username)
		restore()
		return nil
	}
	admin, err := g.sup.repo.IsAdmin(username)
	if err != nil {
		restore() // fail closed: identity unresolved, keep the unavailable answer
		return nil
	}
	var allowed map[string]bool
	if !admin {
		grants, err := g.sup.repo.EffectiveGrants(cluster)
		if err != nil {
			restore() // fail closed: grants unresolved
			return nil
		}
		allowed = map[string]bool{}
		for _, gr := range grants {
			if gr.Username == username {
				allowed[gr.Namespace] = true
			}
		}
		if len(allowed) == 0 {
			restore()
			return nil
		}
	}
	// Namespace-addressed surfaces: the child already RBAC-gated them, but the
	// injected data comes from the gateway's own credential — re-check.
	if namespace != "" && !admin && !allowed[namespace] {
		restore()
		return nil
	}

	ctx, cancel := context.WithTimeout(resp.Request.Context(), 20*time.Second)
	defer cancel()
	query := resp.Request.URL.Query()
	var out any
	var available bool
	switch surface {
	case costSurfaceSummary:
		// Pod-level rows (no aggregate): each pod carries its node, so the
		// mixed-weight split prices per node; namespaces are summed locally.
		ackResp, window, err := ackFetchWithFallback(ctx, src.fetch, map[string]string{"idle": "true"})
		if err != nil {
			log.Printf("[multicluster] ACK cost summary query %s: %v user=%q", cluster, err, username)
			restore()
			return nil
		}
		mapped := ackMapSummary(ackResp, src.pricing, window, allowed)
		out, available = mapped, mapped.Available
	case costSurfaceWorkloads:
		ns := query.Get("namespace")
		if ns == "" || (!admin && !allowed[ns]) {
			restore()
			return nil
		}
		ackResp, window, err := ackFetchWithFallback(ctx, src.fetch, map[string]string{"filter": ackFilterNamespace(ns)})
		if err != nil {
			log.Printf("[multicluster] ACK cost workloads query %s/%s: %v user=%q", cluster, ns, err, username)
			restore()
			return nil
		}
		mapped := ackMapWorkloads(ackResp, src.pricing, window, ns)
		out, available = mapped, mapped.Available
	case costSurfaceTrend:
		rangeLabel, settings := ackTrendConfig(query.Get("range"), surface)
		ackResp, err := src.fetch(ctx, map[string]string{"window": settings.queryWindow, "step": settings.step, "aggregate": "namespace"})
		if err != nil {
			log.Printf("[multicluster] ACK cost trend query %s: %v user=%q", cluster, err, username)
			out = &ackOverviewTrend{
				CostTrendResponse: opencost.CostTrendResponse{Source: ackSourceLabel, Currency: ackCurrency, Range: rangeLabel, Reason: opencost.ReasonQueryError},
				Step:              settings.step,
			}
			break
		}
		out = ackMapTrend(ackResp, rangeLabel, settings, allowed)
	case costSurfaceNodes:
		ackResp, window, err := ackFetchWithFallback(ctx, src.fetch, map[string]string{"aggregate": "node"})
		if err != nil {
			log.Printf("[multicluster] ACK cost nodes query %s: %v user=%q", cluster, err, username)
			restore()
			return nil
		}
		mapped := ackMapNodes(ackResp, src.pricing, window)
		if !admin && mapped.Available {
			vis := g.nodeVisibilityFor(cluster, username)
			kept := mapped.Nodes[:0]
			for _, node := range mapped.Nodes {
				if vis.names[node.Name] {
					kept = append(kept, node)
				}
			}
			mapped.Nodes = kept
			mapped.Available = len(kept) > 0
		}
		out, available = mapped, mapped.Available
	case costSurfaceWorkloadDetail:
		ackResp, window, err := ackFetchWithFallback(ctx, src.fetch, map[string]string{"filter": ackFilterNamespace(namespace)})
		if err != nil {
			log.Printf("[multicluster] ACK cost workload query %s/%s: %v user=%q", cluster, namespace, err, username)
			restore()
			return nil
		}
		mapped := ackFocusWorkload(ackMapWorkloads(ackResp, src.pricing, window, namespace), kind, name)
		out, available = mapped, mapped.Available
	case costSurfaceWorkloadTrend:
		rangeLabel, settings := ackTrendConfig(query.Get("range"), surface)
		ackResp, err := src.fetch(ctx, map[string]string{"window": settings.queryWindow, "step": settings.step, "filter": ackFilterNamespace(namespace)})
		if err != nil {
			log.Printf("[multicluster] ACK cost workload trend query %s/%s: %v user=%q", cluster, namespace, err, username)
			restore()
			return nil
		}
		mapped := ackMapWorkloadTrend(ackResp, rangeLabel, kind, namespace, name)
		out, available = mapped, mapped.Available
	}
	if !available && surface != costSurfaceTrend {
		// Nothing usable from ACK either: keep the child's original answer
		// (its guidance text matches the cluster's actual configuration).
		restore()
		return nil
	}
	encoded, err := json.Marshal(out)
	if err != nil {
		restore()
		return nil
	}
	resp.Body = io.NopCloser(bytes.NewReader(encoded))
	resp.ContentLength = int64(len(encoded))
	resp.Header.Set("Content-Length", strconv.Itoa(len(encoded)))
	return nil
}
