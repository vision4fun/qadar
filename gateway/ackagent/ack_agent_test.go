package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func (m *memRepo) GetACKAgentConfig(_ context.Context, cluster string) (ackAgentConfig, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if rec, ok := m.recs[cluster]; !ok || rec.Removing {
		return ackAgentConfig{}, sql.ErrNoRows
	}
	return m.ackAgentCfg[cluster], nil
}

func (m *memRepo) SetACKAgentConfig(_ context.Context, cluster string, cfg ackAgentConfig) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if rec, ok := m.recs[cluster]; !ok || rec.Removing {
		return errACKAgentConfigChanged
	}
	if cfg.AccessKeyID != "" && cfg.AccessKeySecret == "" {
		previous := m.ackAgentCfg[cluster]
		if previous.AccessKeyID != cfg.AccessKeyID || previous.AccessKeySecret == "" {
			return errACKAgentConfigChanged
		}
		cfg.AccessKeySecret = previous.AccessKeySecret
	}
	m.ackAgentCfg[cluster] = cfg
	return nil
}

func (m *memRepo) DeleteACKAgentConfig(_ context.Context, cluster string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.ackAgentCfg, cluster)
	return nil
}

type ackAgentTestTransport func(*http.Request) (*http.Response, error)

func (f ackAgentTestTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

const ackAgentTestAnswer = "data: {\"type\":\"TEXT_MESSAGE_CONTENT\",\r\ndata: \"delta\":\"A Pod is a Kubernetes workload unit.\"}\r\n\r\n"
const ackAgentTestSuccess = "data: {\"type\":\"RUN_FINISHED\",\"outcome\":{\"type\":\"success\"}}\n\n"

func TestACKAgentSettings(t *testing.T) {
	const admin, member = "alice@example.com", "bob@example.com"
	const configPath = "/api/ack-agent/config?cluster="
	const testPath = "/api/ack-agent/test?cluster="
	g, sup, _ := testGatewayWithAdmins(t, admin)
	if err := sup.repo.SetUserNamespace(member, "alpha", "demo", roleOps); err != nil {
		t.Fatal(err)
	}
	call := func(method, path, user, body string, status int) string {
		t.Helper()
		res := doJSON(g, sessionRequestAs(method, path, user, body))
		if res.Code != status || res.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s as %s: status=%d headers=%v body=%s", method, path, user, res.Code, res.Header(), res.Body)
		}
		if strings.Contains(res.Body.String(), "fixture-secret") || strings.Contains(res.Body.String(), "accessKeySecret") {
			t.Fatal("API returned a credential secret or secret field")
		}
		return res.Body.String()
	}
	const original = `{"clusterId":"fixture-alpha","accessKeyId":"key-fixture-a","accessKeySecret":"fixture-secret-a"}`
	const updated = `{"region":"cn-beijing","clusterId":"fixture-updated","accessKeyId":"key-fixture-a","language":"en","timeoutSeconds":300,"mode":"agent"}`
	const newKeyNoSecret = `{"region":"cn-hangzhou","clusterId":"fixture-alpha","accessKeyId":"key-fixture-b"}`
	const newKey = `{"region":"cn-hangzhou","clusterId":"fixture-alpha","accessKeyId":"key-fixture-b","accessKeySecret":"fixture-secret-b"}`

	var hits int
	wantAK, wantSecret, wantLanguage := "key-fixture-a", "fixture-secret-a", "zh"
	g.ackAgentHTTP = &http.Client{Transport: ackAgentTestTransport(func(r *http.Request) (*http.Response, error) {
		hits++
		assertACKAgentProbe(t, r, wantAK, wantSecret, wantLanguage)
		return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"text/event-stream; charset=utf-8"}}, Body: io.NopCloser(strings.NewReader(ackAgentTestAnswer + ackAgentTestSuccess))}, nil
	})}
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		call(method, configPath+"alpha", member, original, http.StatusForbidden)
	}
	call(http.MethodPost, testPath+"alpha", member, original, http.StatusForbidden)
	if got := doJSON(g, httptest.NewRequest(http.MethodGet, configPath+"alpha", nil)).Code; got != http.StatusUnauthorized {
		t.Fatalf("anonymous GET: %d", got)
	}
	cross := sessionRequestAs(http.MethodPost, testPath+"alpha", admin, original)
	cross.Header.Set("Origin", "https://unrelated.example")
	if res := doJSON(g, cross); res.Code != http.StatusForbidden {
		t.Fatalf("cross-origin test: %d", res.Code)
	}
	call(http.MethodPost, testPath+"missing", admin, original, http.StatusNotFound)
	call(http.MethodPost, testPath+"alpha", admin, `{ "endpoint": "https://example.com" }`, http.StatusBadRequest)
	invalidMode := strings.Replace(updated, `"mode":"agent"`, `"mode":"AGENT"`, 1)
	call(http.MethodPost, testPath+"alpha", admin, invalidMode, http.StatusBadRequest)
	call(http.MethodPut, configPath+"alpha", admin, invalidMode, http.StatusBadRequest)
	call(http.MethodPost, testPath+"alpha", admin, newKeyNoSecret, http.StatusBadRequest)
	invalidTimeout := strings.TrimSuffix(original, "}") + `,"timeoutSeconds":301}`
	call(http.MethodPost, testPath+"alpha", admin, invalidTimeout, http.StatusBadRequest)
	if got := call(http.MethodPut, configPath+"alpha", admin, invalidTimeout, http.StatusBadRequest); !strings.Contains(got, "Timeout must be between 10 and 300 seconds.") {
		t.Fatalf("unexpected timeout validation message: %s", got)
	}
	if hits != 0 {
		t.Fatalf("rejected requests reached the cloud %d times", hits)
	}
	call(http.MethodPost, testPath+"alpha", admin, original, http.StatusOK)
	if got := call(http.MethodGet, configPath+"alpha", admin, "", http.StatusOK); !strings.Contains(got, `"configured":false`) {
		t.Fatalf("first test saved settings: %s", got)
	}
	if got := call(http.MethodPut, configPath+"alpha", admin, original, http.StatusOK); !strings.Contains(got, `"configured":true`) || !strings.Contains(got, `"timeoutSeconds":45`) || !strings.Contains(got, `"region":"cn-hangzhou"`) || !strings.Contains(got, `"mode":"chat"`) {
		t.Fatalf("save response missing defaults: %s", got)
	}
	wantAK, wantSecret = "key-fixture-b", "fixture-secret-b"
	call(http.MethodPost, testPath+"alpha", admin, newKey, http.StatusOK)
	call(http.MethodPost, testPath+"alpha", admin, newKeyNoSecret, http.StatusBadRequest)
	call(http.MethodPut, configPath+"alpha", admin, newKeyNoSecret, http.StatusBadRequest)
	wantAK, wantSecret, wantLanguage = "key-fixture-a", "fixture-secret-a", "en"
	call(http.MethodPost, testPath+"alpha", admin, updated, http.StatusOK)
	if got := call(http.MethodGet, configPath+"alpha", admin, "", http.StatusOK); !strings.Contains(got, `"clusterId":"fixture-alpha"`) || !strings.Contains(got, `"accessKeyId":"key-fixture-a"`) || !strings.Contains(got, `"mode":"chat"`) {
		t.Fatalf("testing draft changed saved settings: %s", got)
	}
	if got := call(http.MethodPut, configPath+"alpha", admin, updated, http.StatusOK); !strings.Contains(got, `"mode":"agent"`) {
		t.Fatalf("save response missing Agent mode: %s", got)
	}
	if got := call(http.MethodPut, configPath+"alpha", admin, strings.Replace(updated, `,"mode":"agent"`, "", 1), http.StatusOK); strings.Contains(got, `"language"`) {
		t.Fatal("legacy page language must not be saved in cluster settings")
	}
	stored, err := sup.repo.GetACKAgentConfig(t.Context(), "alpha")
	if err != nil || stored.AccessKeySecret != wantSecret || stored.ClusterID != "fixture-updated" || stored.TimeoutSeconds != 300 || stored.Region != ackAgentRegion || stored.Mode != ackModeAgent {
		t.Fatal("expected updated settings using the original secret, fixed region and saved mode")
	}
	if got := call(http.MethodGet, configPath+"beta", admin, "", http.StatusOK); !strings.Contains(got, `"configured":false`) {
		t.Fatalf("settings leaked to beta: %s", got)
	}
	if err := sup.repo.MarkClusterRemoving("beta"); err != nil {
		t.Fatal(err)
	}
	call(http.MethodPut, configPath+"beta", admin, original, http.StatusNotFound)
	call(http.MethodDelete, configPath+"alpha", admin, "", http.StatusOK)
	call(http.MethodPost, testPath+"alpha", admin, updated, http.StatusBadRequest)
	if hits != 3 {
		t.Fatalf("expected three explicit tests, got %d", hits)
	}
}

func TestACKAgentFixedRegionPreservesLegacyHistory(t *testing.T) {
	const admin = "alice@example.com"
	const path = "/api/ack-agent/config?cluster=alpha"
	g, sup, _ := testGatewayWithAdmins(t, admin)
	legacy := ackAgentConfig{Region: "cn-beijing", ClusterID: "fixture-alpha", AccessKeyID: "key-fixture-a", AccessKeySecret: "fixture-secret-a"}
	if err := sup.repo.SetACKAgentConfig(t.Context(), "alpha", legacy); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{http.MethodGet, http.MethodPut} {
		body := ""
		if method == http.MethodPut {
			body = `{"region":"cn-shanghai","clusterId":"fixture-alpha","accessKeyId":"key-fixture-a"}`
		}
		res := doJSON(g, sessionRequestAs(method, path, admin, body))
		if res.Code != http.StatusOK || !strings.Contains(res.Body.String(), `"region":"cn-hangzhou"`) || !strings.Contains(res.Body.String(), `"configured":true`) {
			t.Fatalf("%s status=%d body=%s", method, res.Code, res.Body)
		}
	}
	stored, err := sup.repo.GetACKAgentConfig(t.Context(), "alpha")
	if err != nil || ackInvestigationHistoryBackend(stored) != ackInvestigationHistoryBackend(legacy) {
		t.Fatal("fixed region changed the legacy history scope")
	}
}

func TestACKAgentGlobalCredentials(t *testing.T) {
	const admin = "alice@example.com"
	const settings = "/api/ack-agent/config?cluster=alpha"
	const probe = "/api/ack-agent/test?cluster=alpha"
	const inherited = `{"region":"cn-hangzhou","clusterId":"fixture-alpha"}`
	const local = `{"region":"cn-hangzhou","clusterId":"fixture-alpha","accessKeyId":"local-key","accessKeySecret":"local-secret"}`
	g, sup, _ := testGatewayWithAdmins(t, admin)
	global := aliyunCredentials{AccessKeyID: "startup-key", AccessKeySecret: "startup-secret"}
	sup.cfg.aliyun = global
	hits, reject := 0, false
	g.ackAgentHTTP = &http.Client{Transport: ackAgentTestTransport(func(r *http.Request) (*http.Response, error) {
		hits++
		if reject {
			assertACKAgentProbe(t, r, "local-key", "local-secret", "zh")
			return &http.Response{StatusCode: http.StatusForbidden, Body: io.NopCloser(strings.NewReader("denied"))}, nil
		}
		assertACKAgentProbe(t, r, global.AccessKeyID, global.AccessKeySecret, "zh")
		return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(strings.NewReader(ackAgentTestAnswer + ackAgentTestSuccess))}, nil
	})}
	call := func(method, path, body string, code int) string {
		t.Helper()
		res := doJSON(g, sessionRequestAs(method, path, admin, body))
		if res.Code != code {
			t.Fatalf("%s %s: %d %s", method, path, res.Code, res.Body)
		}
		view := res.Body.String()
		if strings.Contains(view, global.AccessKeyID) || strings.Contains(view, global.AccessKeySecret) {
			t.Fatal("startup credential was returned to the caller")
		}
		return view
	}
	call(http.MethodPost, probe, inherited, http.StatusOK)
	if view := call(http.MethodGet, settings, "", http.StatusOK); !strings.Contains(view, `"configured":false`) {
		t.Fatal("probe saved the draft")
	}
	if view := call(http.MethodPut, settings, inherited, http.StatusOK); !strings.Contains(view, `"configured":true`) || !strings.Contains(view, `"globalAvailable":true`) {
		t.Fatal("saved target does not report usable inheritance")
	}
	stored, err := sup.repo.GetACKAgentConfig(t.Context(), "alpha")
	if err != nil || stored.ClusterID != "fixture-alpha" || stored.AccessKeyID != "" || stored.AccessKeySecret != "" {
		t.Fatal("startup credentials were persisted or the target was lost")
	}
	call(http.MethodPost, probe, `{"region":"cn-hangzhou","clusterId":"fixture-alpha","accessKeyId":"startup-key"}`, http.StatusBadRequest)
	reject = true
	call(http.MethodPost, probe, local, http.StatusBadGateway)
	if hits != 2 {
		t.Fatalf("expected exactly two upstream calls, got %d", hits)
	}
}

func assertACKAgentProbe(t *testing.T, r *http.Request, key, secret, language string) {
	t.Helper()
	if r.Method != "POST" || r.URL.String() != "https://cs.aliyuncs.com/intelligence/invoke" || r.Header.Get("Accept") != "text/event-stream" || r.Header.Get("Content-Type") != "application/json" || r.Header.Get("X-Acs-Action") != "InvokeAgent" || r.Header.Get("X-Acs-Version") != "2015-12-15" {
		t.Fatalf("unexpected probe request method, host, or metadata")
	}
	if _, ok := r.Context().Deadline(); !ok {
		t.Fatal("probe has no deadline")
	}
	body, err := io.ReadAll(r.Body)
	if err != nil {
		t.Fatal(err)
	}
	var payload struct {
		ThreadID       string         `json:"threadId"`
		RunID          string         `json:"runId"`
		ForwardedProps map[string]any `json:"forwardedProps"`
	}
	if err := json.Unmarshal(body, &payload); err != nil || len(payload.ThreadID) != 32 || len(payload.RunID) != 32 || payload.RunID == payload.ThreadID || len(payload.ForwardedProps) != 3 || payload.ForwardedProps["language"] != language || payload.ForwardedProps["type"] != "QA" || payload.ForwardedProps["agentMode"] != false || strings.Contains(string(body), "fixture-") || strings.Contains(string(body), "clusterId") {
		t.Fatal("probe should send only a knowledge question with no credentials or cluster context")
	}
	sum := sha256.Sum256(body)
	hash := hex.EncodeToString(sum[:])
	if r.Header.Get("X-Acs-Content-Sha256") != hash || len(r.Header.Get("X-Acs-Signature-Nonce")) != 32 {
		t.Fatal("missing or invalid payload digest or nonce")
	}
	const headerList = "content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version"
	canonical := "POST\n/intelligence/invoke\n\n"
	for _, h := range strings.Split(headerList, ";") {
		value := r.Header.Get(h)
		if h == "host" {
			value = r.URL.Host
		}
		canonical += h + ":" + value + "\n"
	}
	canonical += "\n" + headerList + "\n" + hash
	canonicalSum := sha256.Sum256([]byte(canonical))
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("ACS3-HMAC-SHA256\n" + hex.EncodeToString(canonicalSum[:])))
	if r.Header.Get("Authorization") != "ACS3-HMAC-SHA256 Credential="+key+",SignedHeaders="+headerList+",Signature="+hex.EncodeToString(mac.Sum(nil)) {
		t.Fatal("probe authorization did not match the expected ACS3 signature")
	}
}

func TestACKPatchToolTarget(t *testing.T) {
	const resource = `"namespace":"default","kind":"deployment","name":"nginx"`
	expected := ackAgentToolTarget{ClusterID: "c-expected", Kind: "Deployment", Namespace: "default", Name: "nginx"}
	for _, test := range []struct {
		name, args, block string
	}{
		{"camel case", `{"clusterId":"c-expected",` + resource + `}`, ""},
		{"snake case", `{"cluster_id":"c-expected",` + resource + `}`, ""},
		{"same aliases", `{"clusterId":"c-expected","cluster_id":"c-expected",` + resource + `}`, ""},
		{"conflicting aliases", `{"clusterId":"c-other","cluster_id":"c-expected",` + resource + `}`, "target_cluster_unavailable"},
		{"different cluster", `{"cluster_id":"c-other",` + resource + `}`, "target_not_verified"},
		{"missing cluster", `{` + resource + `}`, "target_cluster_unavailable"},
		{"nested cluster", `{"patch":{"clusterId":"c-expected"},` + resource + `}`, "target_cluster_unavailable"},
		{"null cluster", `{"cluster_id":null,` + resource + `}`, "target_cluster_unavailable"},
		{"duplicate field", `{"clusterId":"c-other","clusterId":"c-expected",` + resource + `}`, "target_unavailable"},
		{"duplicate case variant", `{"clusterId":"c-other","ClusterID":"c-expected",` + resource + `}`, "target_unavailable"},
		{"wrong type", `{"cluster_id":["c-expected"],` + resource + `}`, "target_unavailable"},
		{"different namespace", `{"cluster_id":"c-expected","namespace":"shop","kind":"deployment","name":"nginx"}`, "target_not_verified"},
		{"different kind", `{"cluster_id":"c-expected","namespace":"default","kind":"daemonset","name":"nginx"}`, "target_not_verified"},
	} {
		t.Run(test.name, func(t *testing.T) {
			item := ackAgentInterrupt{
				Reason: ackToolApproval, Tool: ackResourcePatchTool, Message: "Patch workload?",
				target: parseACKToolTarget(ackResourcePatchTool, test.args),
			}
			reviewACKTool(&item, expected, "")
			if item.ApprovalBlock != test.block || item.CanApprove != (test.block == "") {
				t.Fatalf("canApprove = %v, approvalBlock = %q, want %q", item.CanApprove, item.ApprovalBlock, test.block)
			}
		})
	}
}

func TestACKAgentProbeStream(t *testing.T) {
	const tools = `data: {"type":"TOOL_CALL_START","toolCallId":"tool-1","toolCallName":"inspect"}` + "\n\n" +
		`data: {"type":"TOOL_CALL_ARGS","toolCallId":"tool-1","delta":"private arguments"}` + "\n\n" +
		`data: {"type":"TOOL_CALL_END","toolCallId":"tool-1"}` + "\n\n" +
		`data: {"type":"TOOL_CALL_RESULT","toolCallId":"tool-1","content":"private result"}` + "\n\n"
	for _, tc := range []struct{ name, stream, want string }{
		{"success", ": heartbeat\n\n" + ackAgentTestAnswer + ackAgentTestSuccess, ""},
		{"interrupt after tool calls", tools + ackAgentTestAnswer + "data: {\"type\":\"RUN_FINISHED\",\"outcome\":{\"type\":\"interrupt\"}}\n\n", "requested input"},
		{"tool calls followed by answer", tools + ackAgentTestAnswer + ackAgentTestSuccess, ""},
		{"tool calls without answer", tools + ackAgentTestSuccess, "did not complete"},
		{"missing answer", ackAgentTestSuccess, "did not complete"},
		{"missing finish", ackAgentTestAnswer, "closed the stream"},
		{"malformed", "data: not-json\n\n", "invalid event"},
		{"upstream error", "data: {\"type\":\"RUN_ERROR\",\"message\":\"upstream private detail\"}\n\n", "reported a run error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := readACKAgentProbe(strings.NewReader(tc.stream))
			if tc.want == "" && err != nil || tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), "private detail")) {
				t.Fatalf("unexpected stream result: %v", err)
			}
		})
	}
	var answer strings.Builder
	if err := readACKAgentEvents(strings.NewReader(tools+ackAgentTestAnswer+ackAgentTestSuccess), func(text string) {
		answer.WriteString(text)
	}, "", "", false); err != nil || answer.String() != "A Pod is a Kubernetes workload unit." {
		t.Fatalf("expected only the answer text, got %q: %v", answer.String(), err)
	}
	if err := ackAgentPublicClient.CheckRedirect(new(http.Request), nil); err != http.ErrUseLastResponse {
		t.Fatalf("ACK Agent redirects must not be followed: %v", err)
	}
}

// 使用一次性数据库验证迁移、读写和保留密钥的 SQL，而不接触实际云端。
func TestACKAgentPostgres(t *testing.T) {
	dsn := os.Getenv("RADAR_ACK_AGENT_TEST_DSN")
	if dsn == "" {
		t.Skip("requires a disposable database in RADAR_ACK_AGENT_TEST_DSN")
	}
	ctx := t.Context()
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var tables int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname = current_schema()`).Scan(&tables); err != nil || tables != 0 {
		t.Fatalf("expected a fresh database, tables=%d: %v", tables, err)
	}
	repo, err := openClusterStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer repo.Close()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	get := func(name string) ackAgentConfig {
		t.Helper()
		cfg, err := repo.GetACKAgentConfig(ctx, name)
		check(err)
		return cfg
	}
	check(repo.AddCluster(ClusterRecord{Name: "alpha", TimelineID: "fixture-alpha"}))
	check(repo.AddCluster(ClusterRecord{Name: "beta", TimelineID: "fixture-beta"}))
	cfg := ackAgentConfig{Region: "cn-hangzhou", ClusterID: "fixture-cluster", AccessKeyID: "fixture-key-a", AccessKeySecret: "fixture-secret-a", Mode: ackModeChat, TimeoutSeconds: 45}
	check(repo.SetACKAgentConfig(ctx, "alpha", cfg))
	if get("alpha") != cfg || get("beta") != (ackAgentConfig{}) {
		t.Fatal("persisted settings did not round-trip independently by cluster")
	}
	_, err = db.ExecContext(ctx, `UPDATE radar_mc_clusters SET ack_agent_config = ack_agent_config || '{"language":"en"}'::jsonb WHERE name = 'alpha'`)
	check(err)
	if get("alpha") != cfg {
		t.Fatal("legacy saved language should not affect the loaded configuration")
	}
	change := cfg
	change.Mode, change.AccessKeySecret = ackModeAgent, ""
	check(repo.SetACKAgentConfig(ctx, "alpha", change))
	if got := get("alpha"); got.Mode != ackModeAgent || got.AccessKeySecret != cfg.AccessKeySecret {
		t.Fatal("stored secret was not reused")
	}
	rotation := cfg
	rotation.AccessKeyID, rotation.AccessKeySecret = "fixture-key-b", "fixture-secret-b"
	check(repo.SetACKAgentConfig(ctx, "alpha", rotation))
	if err := repo.SetACKAgentConfig(ctx, "alpha", change); !errors.Is(err, errACKAgentConfigChanged) || get("alpha") != rotation {
		t.Fatal("a stale update without a secret must not pair with the rotated key")
	}
	inherited := cfg
	inherited.AccessKeyID, inherited.AccessKeySecret = "", ""
	check(repo.SetACKAgentConfig(ctx, "alpha", inherited))
	if get("alpha") != inherited {
		t.Fatal("switching to global credentials did not remove the local override")
	}
	clusters, err := repo.ListClusters()
	check(err)
	if len(clusters) != 2 || clusters[0].Name != "alpha" || clusters[0].PrometheusUseGlobalAK {
		t.Fatal("existing clusters must default to local Prometheus mode")
	}
	cluster := clusters[0]
	cluster.PrometheusURL, cluster.PrometheusUseGlobalAK = fixtureAliyunPrometheusURL, true
	check(repo.UpdateCluster(cluster))
	clusters, err = repo.ListClusters()
	check(err)
	if !clusters[0].PrometheusUseGlobalAK || clusters[0].PrometheusHeader != "" || clusters[1].PrometheusUseGlobalAK {
		t.Fatal("Prometheus inheritance did not round-trip independently by cluster")
	}
	check(repo.DeleteACKAgentConfig(ctx, "alpha"))
	if get("alpha") != (ackAgentConfig{}) {
		t.Fatal("settings were not removed")
	}
	check(repo.MarkClusterRemoving("alpha"))
	if _, err := repo.GetACKAgentConfig(ctx, "alpha"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("removing cluster returned an unexpected error: %v", err)
	}
}
