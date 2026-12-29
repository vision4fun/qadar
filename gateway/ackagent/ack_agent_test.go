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
	const original = `{"region":"cn-hangzhou","clusterId":"fixture-alpha","accessKeyId":"key-fixture-a","accessKeySecret":"fixture-secret-a"}`
	const updated = `{"region":"cn-beijing","clusterId":"fixture-updated","accessKeyId":"key-fixture-a","language":"en","timeoutSeconds":60}`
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
	call(http.MethodPost, testPath+"alpha", admin, newKeyNoSecret, http.StatusBadRequest)
	if hits != 0 {
		t.Fatalf("rejected requests reached the cloud %d times", hits)
	}
	call(http.MethodPost, testPath+"alpha", admin, original, http.StatusOK)
	if got := call(http.MethodGet, configPath+"alpha", admin, "", http.StatusOK); !strings.Contains(got, `"configured":false`) {
		t.Fatalf("first test saved settings: %s", got)
	}
	if got := call(http.MethodPut, configPath+"alpha", admin, original, http.StatusOK); !strings.Contains(got, `"configured":true`) || !strings.Contains(got, `"timeoutSeconds":45`) {
		t.Fatalf("save response missing defaults: %s", got)
	}
	wantAK, wantSecret = "key-fixture-b", "fixture-secret-b"
	call(http.MethodPost, testPath+"alpha", admin, newKey, http.StatusOK)
	call(http.MethodPost, testPath+"alpha", admin, newKeyNoSecret, http.StatusBadRequest)
	call(http.MethodPut, configPath+"alpha", admin, newKeyNoSecret, http.StatusBadRequest)
	wantAK, wantSecret, wantLanguage = "key-fixture-a", "fixture-secret-a", "en"
	call(http.MethodPost, testPath+"alpha", admin, updated, http.StatusOK)
	if got := call(http.MethodGet, configPath+"alpha", admin, "", http.StatusOK); !strings.Contains(got, `"clusterId":"fixture-alpha"`) || !strings.Contains(got, `"accessKeyId":"key-fixture-a"`) {
		t.Fatalf("testing draft changed saved settings: %s", got)
	}
	call(http.MethodPut, configPath+"alpha", admin, updated, http.StatusOK)
	stored, err := sup.repo.GetACKAgentConfig(t.Context(), "alpha")
	if err != nil || stored.AccessKeySecret != wantSecret || stored.ClusterID != "fixture-updated" || stored.TimeoutSeconds != 60 {
		t.Fatal("expected updated settings using the original secret")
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
	if err := json.Unmarshal(body, &payload); err != nil || len(payload.ThreadID) != 32 || len(payload.RunID) != 32 || payload.RunID == payload.ThreadID || len(payload.ForwardedProps) != 3 || payload.ForwardedProps["type"] != "QA" || payload.ForwardedProps["agentMode"] != false || payload.ForwardedProps["language"] != language || strings.Contains(string(body), "fixture-") || strings.Contains(string(body), "clusterId") {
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

func TestACKAgentProbeStream(t *testing.T) {
	for _, tc := range []struct{ name, stream, want string }{
		{"success", ": heartbeat\n\n" + ackAgentTestAnswer + ackAgentTestSuccess, ""},
		{"interrupt", ackAgentTestAnswer + "data: {\"type\":\"RUN_FINISHED\",\"outcome\":{\"type\":\"interrupt\"}}\n\n", "requested input"},
		{"tool event", "data: {\"type\":\"TOOL_CALL_START\"}\n\n" + ackAgentTestAnswer + ackAgentTestSuccess, "attempted to use a tool"},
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
	cfg := ackAgentConfig{Region: "cn-hangzhou", ClusterID: "fixture-cluster", AccessKeyID: "fixture-key-a", AccessKeySecret: "fixture-secret-a", Language: "zh", TimeoutSeconds: 45}
	check(repo.SetACKAgentConfig(ctx, "alpha", cfg))
	if get("alpha") != cfg || get("beta") != (ackAgentConfig{}) {
		t.Fatal("persisted settings did not round-trip independently by cluster")
	}
	change := cfg
	change.Language, change.AccessKeySecret = "en", ""
	check(repo.SetACKAgentConfig(ctx, "alpha", change))
	if got := get("alpha"); got.Language != "en" || got.AccessKeySecret != cfg.AccessKeySecret {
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
