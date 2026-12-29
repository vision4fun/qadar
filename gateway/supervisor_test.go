package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/skyhook-io/radar/internal/timeline"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// envValue returns the last occurrence of key in env — the value os/exec
// actually hands the child when keys repeat.
func envValue(env []string, key string) (string, bool) {
	val := ""
	found := false
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k == key {
			val, found = v, true
		}
	}
	return val, found
}

func TestChildEnvPinsSharedInstallOptOuts(t *testing.T) {
	// Even an inherited opt-in must lose: the shared install is not a funnel
	// audience, and exec keeps the LAST occurrence of a duplicated key.
	t.Setenv("RADAR_CLOUD_FUNNEL", "on")
	t.Setenv("RADAR_USAGE_REPORTING", "on")
	sup := newSupervisor(testConfig(t), newMemRepo())
	c := &child{name: "alpha", dir: t.TempDir()}

	env := sup.childEnv(c)
	if v, ok := envValue(env, "RADAR_CLOUD_FUNNEL"); !ok || v != "off" {
		t.Fatalf("RADAR_CLOUD_FUNNEL = %q (present=%v), want off", v, ok)
	}
	if v, ok := envValue(env, "RADAR_USAGE_REPORTING"); !ok || v != "off" {
		t.Fatalf("RADAR_USAGE_REPORTING = %q (present=%v), want off", v, ok)
	}
	if v, ok := envValue(env, "HOME"); !ok || v != filepath.Join(c.dir, "home") {
		t.Fatalf("HOME = %q (present=%v), want the child's private home", v, ok)
	}
}

func TestSpawnWidensNamespaceListTimeout(t *testing.T) {
	// Remote control planes can outrun the 5s default; a timeout there is
	// misreported in the UI as an RBAC restriction.
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	sup, _ := runningSupervisorWithFakeKube(t, cfg, newMemRepo())
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, arg := range sup.find("alpha").cmdArgs {
		if arg == "--namespace-list-timeout=30s" {
			found = true
		}
	}
	if !found {
		t.Fatalf("args = %v", sup.find("alpha").cmdArgs)
	}
}

// TestUpdateClusterPolicyHotSwap: production/confirm-policy changes are
// gateway-side write protection — they must update the live child in place,
// never restart it; a context change still restarts on the same port.
func TestUpdateClusterPolicyHotSwap(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	sup, _ := runningSupervisorWithFakeKube(t, cfg, repo)
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	before := sup.find("alpha")

	recs, err := repo.ListClusters()
	if err != nil {
		t.Fatal(err)
	}
	rec := recs[0]
	rec.Production = true
	rec.ConfirmPolicy = "dual"
	if err := sup.updateCluster(rec); err != nil {
		t.Fatal(err)
	}
	if sup.find("alpha") != before {
		t.Fatal("policy change restarted the child")
	}
	before.mu.Lock()
	production, policy := before.production, before.confirmPolicy
	before.mu.Unlock()
	if !production || policy != "dual" {
		t.Fatalf("live flags = %v/%q, want true/dual", production, policy)
	}
	// status() exposes the flags for the frontend gate.
	for _, st := range sup.status() {
		if st["name"] == "alpha" && (st["production"] != true || st["confirmPolicy"] != "dual") {
			t.Fatalf("status = %+v", st)
		}
	}
	// Invalid combinations are refused before anything is persisted.
	bad := rec
	bad.ConfirmPolicy = "triple"
	if err := sup.updateCluster(bad); err == nil {
		t.Fatal("expected invalid-policy error")
	}
	bad = rec
	bad.Production = false // policy without production
	if err := sup.updateCluster(bad); err == nil {
		t.Fatal("expected policy-requires-production error")
	}
	// A context change still restarts the child (new launch configuration).
	rec.Context = "ctx-two"
	if err := sup.updateCluster(rec); err != nil {
		t.Fatal(err)
	}
	if sup.find("alpha") == before {
		t.Fatal("context change did not restart the child")
	}
}

// TestUpdateClusterKubeconfigReplace: a replaced kubeconfig restarts the
// child on the same port even when the resolved context name is unchanged;
// an unchanged re-save is idempotent, and invalid content, a missing pinned
// context or an empty kubeconfig is refused before anything is persisted.
func TestUpdateClusterKubeconfigReplace(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	sup, _ := runningSupervisorWithFakeKube(t, cfg, repo)
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
		t.Fatal(err)
	}
	before := sup.find("alpha")
	port := before.port

	recs, err := repo.ListClusters()
	if err != nil {
		t.Fatal(err)
	}
	rec := recs[0]
	rec.Kubeconfig = replacedKubeconfig
	if err := sup.updateCluster(rec); err != nil {
		t.Fatal(err)
	}
	after := sup.find("alpha")
	if after == before {
		t.Fatal("kubeconfig replacement did not restart the child")
	}
	if after.port != port {
		t.Fatalf("port = %d, want %d", after.port, port)
	}
	recs, _ = repo.ListClusters()
	if recs[0].Kubeconfig != replacedKubeconfig {
		t.Fatalf("stored kubeconfig not replaced: %q", recs[0].Kubeconfig)
	}
	pinned, err := os.ReadFile(filepath.Join(after.dir, "kubeconfig"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(pinned), "https://three.example.com") {
		t.Fatalf("pinned kubeconfig = %s", pinned)
	}
	// An unchanged re-save never drops connections.
	if err := sup.updateCluster(recs[0]); err != nil {
		t.Fatal(err)
	}
	if sup.find("alpha") != after {
		t.Fatal("unchanged update restarted the child")
	}
	// Invalid content, a context missing from the replacement, and an empty
	// kubeconfig are all refused before persistence.
	for _, bad := range []string{"not: [valid: yaml", ""} {
		badRec := recs[0]
		badRec.Kubeconfig = bad
		if err := sup.updateCluster(badRec); err == nil {
			t.Fatalf("expected error for kubeconfig %q", bad)
		}
	}
	missing := recs[0]
	missing.Context = "ctx-two" // not present in replacedKubeconfig
	if err := sup.updateCluster(missing); err == nil {
		t.Fatal("expected missing-context error")
	}
	recs, _ = repo.ListClusters()
	if recs[0].Kubeconfig != replacedKubeconfig || recs[0].Context != "" {
		t.Fatalf("failed update persisted: %+v", recs[0])
	}
}

// TestProductionDefaultsToConfirm: production clusters always carry write
// protection — an omitted/empty policy normalizes to "confirm" (direct
// writes are no longer an option), in the persisted record, the live child
// and the status the frontend reads. Legacy records spawned at boot get the
// same default.
func TestProductionDefaultsToConfirm(t *testing.T) {
	cfg := testConfig(t)
	cfg.RadarBin = fakeRadarBin(t)
	repo := newMemRepo()
	sup, _ := runningSupervisorWithFakeKube(t, cfg, repo)
	if err := sup.addCluster(t.Context(), ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig, Production: true}); err != nil {
		t.Fatal(err)
	}
	recs, err := repo.ListClusters()
	if err != nil {
		t.Fatal(err)
	}
	if recs[0].ConfirmPolicy != "confirm" {
		t.Fatalf("persisted policy = %q, want confirm", recs[0].ConfirmPolicy)
	}
	c := sup.find("alpha")
	c.mu.Lock()
	policy := c.confirmPolicy
	c.mu.Unlock()
	if policy != "confirm" {
		t.Fatalf("live policy = %q, want confirm", policy)
	}
	// An explicit empty policy on update is filled too, never accepted as
	// direct writes.
	rec := recs[0]
	rec.ConfirmPolicy = ""
	if err := sup.updateCluster(rec); err != nil {
		t.Fatal(err)
	}
	recs, err = repo.ListClusters()
	if err != nil {
		t.Fatal(err)
	}
	if recs[0].ConfirmPolicy != "confirm" {
		t.Fatalf("policy after empty update = %q, want confirm", recs[0].ConfirmPolicy)
	}
	// Legacy record (predates the default) restored at boot also surfaces
	// as confirm in status().
	legacy := ClusterRecord{Name: "beta", Kubeconfig: minimalKubeconfig, Production: true}
	if err := repo.AddCluster(legacy); err != nil {
		t.Fatal(err)
	}
	if err := sup.spawn(legacy, 0); err != nil {
		t.Fatal(err)
	}
	for _, st := range sup.status() {
		if (st["name"] == "alpha" || st["name"] == "beta") && st["confirmPolicy"] != "confirm" {
			t.Fatalf("status = %+v, want confirm policy", st)
		}
	}
}

// TestTimelinePostgresLifecycle requires a newly created disposable database
// and the real built Radar child connected to a disposable Kubernetes cluster.
func TestTimelinePostgresLifecycle(t *testing.T) {
	dsn, bin := os.Getenv("RADAR_TIMELINE_TEST_DSN"), os.Getenv("RADAR_TIMELINE_TEST_CHILD")
	configPath := os.Getenv("RADAR_TIMELINE_TEST_KUBECONFIG")
	if dsn == "" || bin == "" || configPath == "" {
		t.Skip("requires RADAR_TIMELINE_TEST_DSN, RADAR_TIMELINE_TEST_CHILD and RADAR_TIMELINE_TEST_KUBECONFIG")
	}
	configBytes, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	kubeconfig := string(configBytes)
	kube, err := loadKubeconfigContent(kubeconfig)
	if err != nil || kube.CurrentContext == "" {
		t.Fatalf("expected a test kubeconfig with a current context: %v", err)
	}
	wantContext := kube.CurrentContext
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var tables int
	if err := db.QueryRow(`SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')`).Scan(&tables); err != nil || tables != 0 {
		t.Fatalf("expected a fresh disposable database: tables=%d err=%v", tables, err)
	}
	repo, err := openClusterStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer repo.Close()
	cfg := testConfig(t)
	cfg.PostgresDSN, cfg.RadarBin = dsn, bin
	start := func() (*supervisor, func()) {
		s := newSupervisor(cfg, repo)
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan struct{})
		go func() { defer close(done); s.run(ctx) }()
		stop := func() { cancel(); <-done }
		t.Cleanup(stop)
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			s.mu.Lock()
			started := s.ctx != nil
			s.mu.Unlock()
			if started {
				return s, stop
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("supervisor did not start")
		return nil, stop
	}
	adopt := func(s *supervisor, name string) {
		t.Helper()
		if err := s.addCluster(t.Context(), ClusterRecord{Name: name, Kubeconfig: kubeconfig}); err != nil {
			t.Fatal(err)
		}
	}
	waitChild := func(s *supervisor, name string) (*child, string) {
		t.Helper()
		deadline := time.Now().Add(35 * time.Second)
		for time.Now().Before(deadline) {
			if c := s.find(name); c != nil {
				schema, err := timelineSchema(c.timelineID)
				if err != nil {
					t.Fatal(err)
				}
				var created bool
				if err := db.QueryRow(`SELECT to_regclass($1) IS NOT NULL`, schema+".radar_timeline_events").Scan(&created); err != nil {
					t.Fatal(err)
				}
				if created {
					return c, schema
				}
			}
			time.Sleep(100 * time.Millisecond)
		}
		t.Fatalf("real child %s did not create its timeline tables", name)
		return nil, ""
	}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	openTimeline := func(c *child) *timeline.PostgresStore {
		t.Helper()
		store, err := timeline.NewPostgresStore(c.timelineDSN)
		check(err)
		t.Cleanup(func() { _ = store.Close() })
		return store
	}
	assertEvent := func(store *timeline.PostgresStore, id, name string) {
		t.Helper()
		items, err := store.Query(t.Context(), timeline.QueryOptions{ClusterContext: wantContext, Namespaces: []string{"radar-spec-history"}, Kinds: []string{"Deployment"}})
		check(err)
		if len(items) != 1 || items[0].ID != id || items[0].Name != name {
			t.Fatalf("expected only %s/%s, got %+v", id, name, items)
		}
	}
	const admin = "spec-timeline-admin@example.com"
	_, err = repo.RecordLogin(admin, nil, nil)
	check(err)
	check(repo.AddAdmin(admin))
	client, err := kubeClientFor(ClusterRecord{Kubeconfig: kubeconfig})
	check(err)
	ns, err := client.CoreV1().Namespaces().Create(t.Context(), &corev1.Namespace{
		ObjectMeta: metav1.ObjectMeta{GenerateName: "radar-timeline-spec-", Labels: map[string]string{psaEnforceLabel: psaBaseline}},
	}, metav1.CreateOptions{})
	check(err)
	t.Cleanup(func() { _ = client.CoreV1().Namespaces().Delete(context.Background(), ns.Name, metav1.DeleteOptions{}) })
	maps := client.CoreV1().ConfigMaps(ns.Name)
	makeChange := func(name string) {
		t.Helper()
		_, err := maps.Create(t.Context(), &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: name}, Data: map[string]string{"observed": "true"}}, metav1.CreateOptions{})
		check(err)
	}
	queryStart := time.Now().Add(-time.Minute).UnixMilli()
	observe := func(s *supervisor, cluster, name string, present bool) {
		t.Helper()
		gw, err := newGateway(s, cfg.AuthSecret, 4*time.Hour, nil)
		check(err)
		deadline := time.Now().Add(15 * time.Second)
		var last *httptest.ResponseRecorder
		for time.Now().Before(deadline) {
			path := fmt.Sprintf("/c/%s/api/timeline/events?from=%d&to=%d&namespaces=%s", cluster, queryStart, time.Now().Add(time.Minute).UnixMilli(), ns.Name)
			last = doJSON(gw, sessionRequestAs("GET", path, admin, ""))
			if last.Code == 200 {
				found, terminal := false, false
				for _, line := range strings.Split(strings.TrimSpace(last.Body.String()), "\n") {
					var row struct {
						timeline.TimelineEvent
						Type string `json:"type"`
					}
					check(json.Unmarshal([]byte(line), &row))
					terminal = terminal || row.Type == "end"
					found = found || (row.Namespace == ns.Name && row.Kind == "ConfigMap" && row.Name == name && row.Source == timeline.SourceInformer)
				}
				if terminal && found == present {
					return
				}
			}
			time.Sleep(100 * time.Millisecond)
		}
		t.Fatalf("%s Timeline: expected presence=%v for %s; last HTTP %d: %s", cluster, present, name, last.Code, last.Body)
	}
	assertStored := func(schema, name string, want bool) {
		t.Helper()
		var exists bool
		check(db.QueryRow(`SELECT EXISTS (SELECT 1 FROM `+schema+`.radar_timeline_events WHERE namespace=$1 AND name=$2 AND kind='ConfigMap')`, ns.Name, name).Scan(&exists))
		if exists != want {
			t.Fatalf("%s: stored %s = %v, want %v", schema, name, exists, want)
		}
	}
	s, stop := start()
	adopt(s, "alpha")
	alpha, aSchema := waitChild(s, "alpha")
	observe(s, "alpha", "alpha-observed", false) // 等到 informer 和 Timeline API 就绪后再触发变更。
	makeChange("alpha-observed")
	observe(s, "alpha", "alpha-observed", true)
	assertStored(aSchema, "alpha-observed", true)
	check(maps.Delete(t.Context(), "alpha-observed", metav1.DeleteOptions{}))
	adopt(s, "beta")
	beta, bSchema := waitChild(s, "beta")
	observe(s, "beta", "alpha-observed", false)
	assertStored(bSchema, "alpha-observed", false)
	if alpha.context != wantContext || beta.context != alpha.context || aSchema == bSchema {
		t.Fatalf("expected identical contexts and distinct schemas, got %s/%s and %s/%s", alpha.context, aSchema, beta.context, bSchema)
	}
	var inPublic bool
	check(db.QueryRow(`SELECT to_regclass('public.radar_timeline_events') IS NOT NULL`).Scan(&inPublic))
	if inPublic {
		t.Fatal("child created timeline events in public")
	}
	a, b := openTimeline(alpha), openTimeline(beta)
	now := time.Now()
	old := timeline.TimelineEvent{ID: "old", Timestamp: now.Add(-48 * time.Hour), ClusterContext: wantContext, Kind: "Deployment", Namespace: "radar-spec-history", Source: timeline.SourceInformer, EventType: timeline.EventTypeAdd}
	recent := old
	recent.ID, recent.Timestamp, recent.Name = "recent", now, "alpha-only"
	old.Name = "alpha-expired"
	check(a.AppendBatch(t.Context(), []timeline.TimelineEvent{old, recent}))
	old.Name = "beta-only"
	check(b.Append(t.Context(), old))
	if deleted, err := a.Cleanup(t.Context(), 24*time.Hour); err != nil || deleted < 1 {
		t.Fatalf("alpha retention deleted %d, err=%v", deleted, err)
	}
	assertEvent(a, "recent", "alpha-only")
	assertEvent(b, "old", "beta-only")
	check(a.Close())
	check(b.Close())

	stop()
	s, stop = start()
	restored, schema := waitChild(s, "alpha")
	if restored.timelineID != alpha.timelineID || schema != aSchema || restored.context != alpha.context {
		t.Fatal("restart changed the timeline identity")
	}
	observe(s, "alpha", "alpha-observed", true)
	a = openTimeline(restored)
	assertEvent(a, "recent", "alpha-only")
	check(a.Close())
	_, err = db.Exec(`CREATE FUNCTION spec_refuse_cluster_delete() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'intentional spec test failure'; END $$;
		CREATE TRIGGER spec_refuse_cluster_delete BEFORE DELETE ON radar_mc_clusters FOR EACH ROW EXECUTE FUNCTION spec_refuse_cluster_delete()`)
	check(err)
	if _, err := s.removeCluster("alpha"); err == nil || !strings.Contains(err.Error(), "intentional spec test failure") {
		t.Fatalf("expected cleanup transaction failure, got %v", err)
	}
	select {
	case <-restored.done:
	default:
		t.Fatal("cleanup was attempted before child stopped")
	}
	stop()
	s, stop = start()
	managed, err := s.managementStatus()
	check(err)
	pending := false
	for _, row := range managed {
		pending = pending || (row["name"] == "alpha" && row["removing"] == true && row["url"] == nil)
	}
	if !pending || s.find("alpha") != nil {
		t.Fatalf("stopped cluster must remain removable after restart: %v", managed)
	}
	a = openTimeline(restored)
	assertEvent(a, "recent", "alpha-only")
	check(a.Close())
	_, err = db.Exec(`DROP TRIGGER spec_refuse_cluster_delete ON radar_mc_clusters`)
	check(err)
	_, err = s.removeCluster("alpha")
	check(err)
	var exists bool
	check(db.QueryRow(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname=$1)`, aSchema).Scan(&exists))
	if exists {
		t.Fatal("retry did not delete the target timeline schema")
	}
	stillBeta, schema := waitChild(s, "beta")
	if schema != bSchema {
		t.Fatal("removing alpha changed beta's schema")
	}
	b = openTimeline(stillBeta)
	assertEvent(b, "old", "beta-only")
	// 两个纳管记录使用同一个测试 API server；待 alpha 卸载后再只向 beta 输入变更。
	s.syncClusterRBAC(ClusterRecord{Name: "beta", Kubeconfig: kubeconfig, TimelineID: stillBeta.timelineID})
	observe(s, "beta", "beta-observed", false)
	makeChange("beta-observed")
	observe(s, "beta", "beta-observed", true)
	assertStored(bSchema, "beta-observed", true)
	check(maps.Delete(t.Context(), "beta-observed", metav1.DeleteOptions{}))
	adopt(s, "alpha")
	newAlpha, schema := waitChild(s, "alpha")
	if schema == aSchema {
		t.Fatal("same-name adoption reused an old timeline schema")
	}
	observe(s, "alpha", "alpha-observed", false)
	observe(s, "alpha", "beta-observed", false)
	assertStored(schema, "alpha-observed", false)
	assertStored(schema, "beta-observed", false)
	a = openTimeline(newAlpha)
	items, err := a.Query(t.Context(), timeline.QueryOptions{ClusterContext: wantContext, Namespaces: []string{"radar-spec-history"}})
	check(err)
	if len(items) != 0 {
		t.Fatalf("new adoption inherited history: %+v", items)
	}
	stop()
}

func TestChildEnvDoesNotInheritAliyunCredentials(t *testing.T) {
	t.Setenv(aliyunAccessKeyIDEnv, "fixture-id")
	t.Setenv(aliyunAccessKeySecretEnv, "fixture-secret")
	t.Setenv("RADAR_MC_PROMETHEUS_AUTH", "Bearer inherited")
	sup := newSupervisor(testConfig(t), newMemRepo())
	c := &child{name: "alpha", dir: t.TempDir()}
	for _, key := range []string{aliyunAccessKeyIDEnv, aliyunAccessKeySecretEnv, "RADAR_MC_PROMETHEUS_AUTH"} {
		if _, ok := envValue(sup.childEnv(c), key); ok {
			t.Errorf("unconfigured child inherited %s", key)
		}
	}
}

func TestChildEnvCarriesDSNAndPrometheusHeader(t *testing.T) {
	t.Setenv(postgresDSNEnv, "postgres://inherited.example/radar")
	for _, key := range []string{"HOST", "PORT", "USER", "PASSWORD", "DATABASE", "SSLMODE"} {
		t.Setenv(postgresEnvPrefix+key, "fixture")
	}
	t.Setenv("RADAR_MC_PROMETHEUS_AUTH", "Bearer inherited")
	cfg := testConfig(t)
	cfg.PostgresDSN = "postgres://example/radar?search_path=public"
	sup := newSupervisor(cfg, newMemRepo())
	dsn, err := timelineChildDSN(cfg.PostgresDSN, "radar_tl_0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	c := &child{name: "alpha", dir: t.TempDir(), prometheusHeader: "Bearer secret", timelineDSN: dsn}

	env := sup.childEnv(c)
	const want = "postgres://example/radar?search_path=radar_tl_0123456789abcdef0123456789abcdef"
	var dsnCount int
	for _, entry := range env {
		key, value, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(key, postgresEnvPrefix) {
			t.Errorf("child inherited gateway PostgreSQL variable %s", key)
		}
		if key == postgresDSNEnv {
			dsnCount++
			if value != want {
				t.Error("child received a DSN other than its schema-specific DSN")
			}
		}
	}
	if dsnCount != 1 {
		t.Fatalf("child got %d Timeline DSNs, want one", dsnCount)
	}
	if v, ok := envValue(env, "RADAR_MC_PROMETHEUS_AUTH"); !ok || v != "Bearer secret" {
		t.Fatalf("RADAR_MC_PROMETHEUS_AUTH = %q (present=%v), want the header", v, ok)
	}
}

// captureLog redirects the standard logger into a buffer for the test's
// duration, without timestamps so lines can be compared verbatim.
func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	oldOut, oldFlags := log.Writer(), log.Flags()
	log.SetOutput(&buf)
	log.SetFlags(0)
	t.Cleanup(func() { log.SetOutput(oldOut); log.SetFlags(oldFlags) })
	return &buf
}

func TestChildLogWriterPrefixesAndReassemblesLines(t *testing.T) {
	buf := captureLog(t)
	w := &childLogWriter{name: "alpha"}

	// A line split across writes (pipe reads chunk arbitrarily) must come
	// out as one prefixed line; a trailing fragment waits for its newline.
	_, _ = w.Write([]byte("first "))
	_, _ = w.Write([]byte("line\nsecond line\nfrag"))
	if got := buf.String(); got != "[child alpha] first line\n[child alpha] second line\n" {
		t.Fatalf("output = %q", got)
	}
	// flush emits the unterminated tail (crash fragment) exactly once.
	w.flush()
	w.flush()
	if got := buf.String(); !strings.HasSuffix(got, "[child alpha] frag\n") || strings.Count(got, "frag") != 1 {
		t.Fatalf("output after flush = %q", got)
	}
}

func TestChildLogWriterConcurrentStreamsKeepLinesIntact(t *testing.T) {
	buf := captureLog(t)
	w := &childLogWriter{name: "alpha"}

	// stdout and stderr share one writer; concurrent whole-line writes
	// must never interleave mid-line.
	var wg sync.WaitGroup
	for _, stream := range []string{"out", "err"} {
		wg.Add(1)
		go func(stream string) {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				_, _ = w.Write([]byte(stream + "-line-" + strings.Repeat("x", 40) + "\n"))
			}
		}(stream)
	}
	wg.Wait()
	lines := strings.Split(strings.TrimSuffix(buf.String(), "\n"), "\n")
	if len(lines) != 100 {
		t.Fatalf("got %d lines, want 100", len(lines))
	}
	for _, ln := range lines {
		if !strings.HasPrefix(ln, "[child alpha] ") || !strings.HasSuffix(ln, strings.Repeat("x", 40)) {
			t.Fatalf("interleaved line: %q", ln)
		}
	}
}
