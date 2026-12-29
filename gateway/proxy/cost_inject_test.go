package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"

	opencost "github.com/skyhook-io/radar/pkg/opencost"
)

// ackStubSource serves one canned Cost V2 answer for every query.
func ackStubSource(pricing ackPricing, resp *ackCostResponse) *ackSource {
	return &ackSource{pricing: pricing, fetch: func(context.Context, map[string]string) (*ackCostResponse, error) {
		return resp, nil
	}}
}

const ackUnavailableBody = `{"available":false,"reason":"no_cost_source","currency":"USD"}`

func TestCostSurfaceFor(t *testing.T) {
	cases := []struct {
		path string
		want costSurface
		kind string
		ns   string
		name string
	}{
		{"/api/opencost/summary", costSurfaceSummary, "", "", ""},
		{"/api/opencost/workloads", costSurfaceWorkloads, "", "", ""},
		{"/api/opencost/trend", costSurfaceTrend, "", "", ""},
		{"/api/opencost/nodes", costSurfaceNodes, "", "", ""},
		{"/api/opencost/workload/deployment/shop/web", costSurfaceWorkloadDetail, "Deployment", "shop", "web"},
		{"/api/opencost/workload/statefulsets/shop/db/trend", costSurfaceWorkloadTrend, "StatefulSet", "shop", "db"},
		{"/api/opencost/workload/cronjob/shop/nightly", costSurfaceNone, "", "", ""}, // unsupported kind
		{"/api/opencost/workload/deployment/_/web", costSurfaceNone, "", "", ""},
		{"/api/opencost/workload/deployment/shop", costSurfaceNone, "", "", ""},
		{"/api/opencost/workload/deployment/shop/web/extra", costSurfaceNone, "", "", ""},
		{"/api/opencost/application", costSurfaceNone, "", "", ""}, // POST surface, phase 2
		{"/api/resources/pods", costSurfaceNone, "", "", ""},
	}
	for _, c := range cases {
		surface, kind, ns, name := costSurfaceFor(c.path)
		if surface != c.want || kind != c.kind || ns != c.ns || name != c.name {
			t.Errorf("costSurfaceFor(%q) = (%v,%q,%q,%q), want (%v,%q,%q,%q)", c.path, surface, kind, ns, name, c.want, c.kind, c.ns, c.name)
		}
	}
	if !isCostInjectPath("/c/alpha/api/opencost/summary") || isCostInjectPath("/c/alpha/api/resources/pods") || isCostInjectPath("/api/opencost/summary") {
		t.Fatal("isCostInjectPath classification wrong")
	}
}

func TestACKInjectPassthrough(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	gw.ackSourceFor = func(ClusterRecord) (*ackSource, error) {
		return ackStubSource(ackPricing{cpuWeight: 1}, ackFixture(t, ackSummaryFixture)), nil
	}
	cases := []struct {
		name, method, path, user, body string
		status                         int
		encoding                       string
	}{
		{"child has data", "GET", "/c/alpha/api/opencost/summary", "root@example.com", `{"available":true,"totalHourlyCost":5}`, 200, ""},
		{"access denied verdict", "GET", "/c/alpha/api/opencost/summary", "bob@example.com", `{"available":false,"reason":"access_denied"}`, 200, ""},
		{"query error verdict", "GET", "/c/alpha/api/opencost/summary", "root@example.com", `{"available":false,"reason":"query_error"}`, 200, ""},
		{"child 403", "GET", "/c/alpha/api/opencost/summary", "bob@example.com", `{"error":"no access"}`, 403, ""},
		{"compressed", "GET", "/c/alpha/api/opencost/summary", "root@example.com", "binary-ish", 200, "gzip"},
		{"non-JSON", "GET", "/c/alpha/api/opencost/summary", "root@example.com", "<html>nope</html>", 200, ""},
		{"unrelated path", "GET", "/c/alpha/api/resources/pods", "root@example.com", ackUnavailableBody, 200, ""},
		{"POST application", "POST", "/c/alpha/api/opencost/application", "root@example.com", ackUnavailableBody, 200, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			resp := nodeVisResp(c.method, c.path, c.user, c.body)
			resp.StatusCode = c.status
			if c.encoding != "" {
				resp.Header.Set("Content-Encoding", c.encoding)
			}
			if err := gw.injectACKCost(resp); err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(resp.Body)
			if string(body) != c.body {
				t.Fatalf("body rewritten: %s", body)
			}
			if resp.StatusCode != c.status {
				t.Fatalf("status rewritten: %d", resp.StatusCode)
			}
		})
	}
}

func TestACKInjectSummary(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	gw.ackSourceFor = func(ClusterRecord) (*ackSource, error) {
		return ackStubSource(ackPricing{cpuWeight: 1}, ackFixture(t, ackSummaryFixture)), nil
	}
	t.Run("admin sees whole cluster", func(t *testing.T) {
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/summary", "root@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		var out opencost.CostSummary
		if err := json.Unmarshal(body, &out); err != nil {
			t.Fatal(err)
		}
		if !out.Available || out.Source != "ack" || out.Currency != "CNY" || len(out.Namespaces) != 2 || out.TotalHourlyCost != 18 {
			t.Fatalf("summary = %+v", out)
		}
		if resp.ContentLength != int64(len(body)) || resp.Header.Get("Content-Length") != strconv.Itoa(len(body)) {
			t.Fatal("Content-Length not recomputed")
		}
	})
	t.Run("grantee scoped to grants", func(t *testing.T) {
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/summary", "bob@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		var out opencost.CostSummary
		if err := json.Unmarshal(body, &out); err != nil {
			t.Fatal(err)
		}
		if !out.Available || len(out.Namespaces) != 1 || out.Namespaces[0].Name != "shop" || out.TotalHourlyCost != 12 {
			t.Fatalf("scoped summary = %+v", out)
		}
		if len(out.NamespaceScope) != 1 || out.NamespaceScope[0] != "shop" || out.TotalUnallocatedCost != nil {
			t.Fatalf("scope meta = %+v", out)
		}
	})
}

func TestACKInjectFailClosed(t *testing.T) {
	t.Run("probe failure keeps child answer", func(t *testing.T) {
		gw, _, _ := nodeVisGateway(t)
		gw.ackSourceFor = func(ClusterRecord) (*ackSource, error) { return nil, errACKNoWeights }
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/summary", "root@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		if body, _ := io.ReadAll(resp.Body); string(body) != ackUnavailableBody {
			t.Fatalf("body rewritten: %s", body)
		}
	})
	t.Run("grants lookup failure keeps child answer", func(t *testing.T) {
		gw, repo, _ := nodeVisGateway(t)
		gw.sup.repo = nodeVisGrantsFailRepo{clusterRepo: repo}
		gw.ackSourceFor = func(ClusterRecord) (*ackSource, error) {
			return ackStubSource(ackPricing{cpuWeight: 1}, ackFixture(t, ackSummaryFixture)), nil
		}
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/summary", "bob@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		if body, _ := io.ReadAll(resp.Body); string(body) != ackUnavailableBody {
			t.Fatalf("body rewritten: %s", body)
		}
	})
	t.Run("no grants keeps child answer", func(t *testing.T) {
		gw, _, _ := nodeVisGateway(t)
		gw.ackSourceFor = func(ClusterRecord) (*ackSource, error) {
			return ackStubSource(ackPricing{cpuWeight: 1}, ackFixture(t, ackSummaryFixture)), nil
		}
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/summary", "mallory@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		if body, _ := io.ReadAll(resp.Body); string(body) != ackUnavailableBody {
			t.Fatalf("body rewritten: %s", body)
		}
	})
	t.Run("query failure keeps child answer", func(t *testing.T) {
		gw, _, _ := nodeVisGateway(t)
		gw.ackSourceFor = func(ClusterRecord) (*ackSource, error) {
			return &ackSource{pricing: ackPricing{cpuWeight: 1}, fetch: func(context.Context, map[string]string) (*ackCostResponse, error) {
				return nil, errors.New("apiserver unreachable")
			}}, nil
		}
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/summary", "root@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		if body, _ := io.ReadAll(resp.Body); string(body) != ackUnavailableBody {
			t.Fatalf("body rewritten: %s", body)
		}
	})
}

func TestACKInjectOverviewTrend(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	fixture := ackFixture(t, `{"data":[
		{"shop":{"properties":{"namespace":"shop"},"start":"2026-12-23T00:00:00Z","end":"2026-12-23T12:00:00Z","cost":24}},
		{"shop":{"properties":{"namespace":"shop"},"start":"2026-12-23T12:00:00Z","end":"2026-12-24T00:00:00Z","cost":36}}
	]}`)
	calls := 0
	gw.ackSourceFor = func(ClusterRecord) (*ackSource, error) {
		return &ackSource{fetch: func(_ context.Context, params map[string]string) (*ackCostResponse, error) {
			calls++
			if len(params) != 3 || params["window"] != "24h" || params["step"] != "12h" || params["aggregate"] != "namespace" {
				t.Fatalf("unexpected Cost V2 params: %v", params)
			}
			return fixture, nil
		}}, nil
	}
	resp := nodeVisResp("GET", "/c/alpha/api/opencost/trend?range=24h&window=1h&step=1m", "bob@example.com", ackUnavailableBody)
	if err := gw.injectACKCost(resp); err != nil {
		t.Fatal(err)
	}
	var out ackOverviewTrend
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if calls != 1 || !out.Available || out.Source != "ack" || out.Range != "24h" || out.Step != "12h" || len(out.Series) != 1 {
		t.Fatalf("calls = %d, trend = %+v", calls, out)
	}
	points := out.Series[0].DataPoints
	if len(points) != 2 || points[0].Value != 2 || points[1].Value != 3 || points[1].Timestamp-points[0].Timestamp != 12*3600 {
		t.Fatalf("points = %+v", points)
	}
	if len(out.BucketStarts) != 2 || out.BucketStarts[points[0].Timestamp] != out.WindowStart || out.BucketStarts[points[1].Timestamp] != points[0].Timestamp {
		t.Fatalf("bucket starts = %v, window starts at %d", out.BucketStarts, out.WindowStart)
	}
}

func TestACKInjectOverviewTrendUnavailable(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	gw.ackSourceFor = func(ClusterRecord) (*ackSource, error) {
		return &ackSource{fetch: func(_ context.Context, params map[string]string) (*ackCostResponse, error) {
			switch params["window"] {
			case "7d":
				return nil, context.DeadlineExceeded
			case "6h":
				return &ackCostResponse{}, nil
			default:
				t.Fatalf("unexpected Cost V2 params: %v", params)
				return nil, nil
			}
		}}, nil
	}
	for _, c := range []struct{ requested, label, step, reason string }{
		{"", "6h", "3h", opencost.ReasonNoMetrics},
		{"7d", "7d", "24h", opencost.ReasonQueryError},
	} {
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/trend?range="+c.requested, "bob@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		var out ackOverviewTrend
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		if out.Available || out.Source != "ack" || out.Range != c.label || out.Step != c.step || out.Reason != c.reason || len(out.Series) != 0 {
			t.Fatalf("unavailable trend = %+v", out)
		}
	}
}

func TestACKInjectWorkloadSurfaces(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	gw.ackSourceFor = func(ClusterRecord) (*ackSource, error) {
		return ackStubSource(ackPricing{cpuWeight: 1}, ackFixture(t, ackWorkloadsFixture)), nil
	}
	t.Run("workloads granted namespace", func(t *testing.T) {
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/workloads?namespace=shop", "bob@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		var out opencost.WorkloadCostResponse
		if err := json.Unmarshal(body, &out); err != nil {
			t.Fatal(err)
		}
		if !out.Available || out.Namespace != "shop" || len(out.Workloads) != 3 {
			t.Fatalf("workloads = %+v", out)
		}
	})
	t.Run("workloads ungranted namespace passes through", func(t *testing.T) {
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/workloads?namespace=other", "bob@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		if body, _ := io.ReadAll(resp.Body); string(body) != ackUnavailableBody {
			t.Fatalf("body rewritten: %s", body)
		}
	})
	t.Run("workload detail", func(t *testing.T) {
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/workload/deployment/shop/web", "bob@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		var out opencost.WorkloadCostDetailResponse
		if err := json.Unmarshal(body, &out); err != nil {
			t.Fatal(err)
		}
		if !out.Available || out.Kind != "Deployment" || out.Current == nil || out.Current.Name != "web" || out.Current.Replicas != 2 {
			t.Fatalf("detail = %+v", out)
		}
	})
	t.Run("workload detail ungranted namespace passes through", func(t *testing.T) {
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/workload/deployment/other/web", "bob@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		if body, _ := io.ReadAll(resp.Body); string(body) != ackUnavailableBody {
			t.Fatalf("body rewritten: %s", body)
		}
	})
}

func TestACKInjectNodesVisibility(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	nodesResp := ackFixture(t, `{"data":[{
		"node-a":{"properties":{"node":"node-a"},"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":24},
		"node-b":{"properties":{"node":"node-b"},"start":"2026-12-23T10:00:00Z","end":"2026-12-23T11:00:00Z","cost":12}
	}]}`)
	gw.ackSourceFor = func(ClusterRecord) (*ackSource, error) {
		return ackStubSource(ackPricing{cpuWeight: 1}, nodesResp), nil
	}
	t.Run("grantee sees only label-visible nodes", func(t *testing.T) {
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/nodes", "bob@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		var out opencost.NodeCostResponse
		if err := json.Unmarshal(body, &out); err != nil {
			t.Fatal(err)
		}
		if !out.Available || len(out.Nodes) != 1 || out.Nodes[0].Name != "node-a" {
			t.Fatalf("nodes = %+v", out)
		}
	})
	t.Run("admin sees all nodes", func(t *testing.T) {
		resp := nodeVisResp("GET", "/c/alpha/api/opencost/nodes", "root@example.com", ackUnavailableBody)
		if err := gw.injectACKCost(resp); err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		var out opencost.NodeCostResponse
		if err := json.Unmarshal(body, &out); err != nil {
			t.Fatal(err)
		}
		if !out.Available || len(out.Nodes) != 2 {
			t.Fatalf("nodes = %+v", out)
		}
	})
}

// TestACKInjectProxyChain runs the full reverse-proxy path: the director must
// force identity encoding and ModifyResponse must replace the child's
// unavailable answer with ACK data.
func TestACKInjectProxyChain(t *testing.T) {
	gw, _, _ := nodeVisGateway(t)
	gw.ackSourceFor = func(ClusterRecord) (*ackSource, error) {
		return ackStubSource(ackPricing{cpuWeight: 1}, ackFixture(t, ackSummaryFixture)), nil
	}
	var gotEncoding string
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotEncoding = r.Header.Get("Accept-Encoding")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(ackUnavailableBody))
	}))
	defer backend.Close()
	backendURL, _ := url.Parse(backend.URL)
	port, _ := strconv.Atoi(backendURL.Port())
	c := &child{name: "alpha", port: port, base: "/c/alpha"}

	req := httptest.NewRequest("GET", "/c/alpha/api/opencost/summary", nil)
	req.Header.Set("X-Forwarded-User", "root@example.com")
	rec := httptest.NewRecorder()
	gw.proxyFor(c).ServeHTTP(rec, req)

	if gotEncoding != "identity" {
		t.Fatalf("Accept-Encoding = %q, want identity", gotEncoding)
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	var out opencost.CostSummary
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if !out.Available || out.Source != "ack" || out.TotalHourlyCost != 18 {
		t.Fatalf("summary = %+v", out)
	}
	if rec.Header().Get("Content-Length") != strconv.Itoa(rec.Body.Len()) {
		t.Fatalf("Content-Length = %q, body %d", rec.Header().Get("Content-Length"), rec.Body.Len())
	}
}

func TestACKInjectableReason(t *testing.T) {
	for _, reason := range []string{"no_cost_source", "no_prometheus", "no_metrics"} {
		if !ackInjectableReason(reason) {
			t.Errorf("%s should be injectable", reason)
		}
	}
	for _, reason := range []string{"", "access_denied", "query_error", "cluster_scope", "partial_data", "authentication_error"} {
		if ackInjectableReason(reason) {
			t.Errorf("%s should not be injectable", reason)
		}
	}
}
