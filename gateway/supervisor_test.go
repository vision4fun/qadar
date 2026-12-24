package main

import (
	"bytes"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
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
	sup := runningSupervisor(t, cfg, newMemRepo())
	if err := sup.addCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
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
	sup := runningSupervisor(t, cfg, repo)
	if err := sup.addCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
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
	sup := runningSupervisor(t, cfg, repo)
	if err := sup.addCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig}); err != nil {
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
	sup := runningSupervisor(t, cfg, repo)
	if err := sup.addCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig, Production: true}); err != nil {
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

func TestChildEnvCarriesDSNAndPrometheusHeader(t *testing.T) {
	cfg := testConfig(t)
	cfg.PostgresDSN = "postgres://example/radar"
	sup := newSupervisor(cfg, newMemRepo())
	c := &child{name: "alpha", dir: t.TempDir(), prometheusHeader: "Bearer secret"}

	env := sup.childEnv(c)
	if v, ok := envValue(env, "RADAR_TIMELINE_POSTGRES_DSN"); !ok || v != cfg.PostgresDSN {
		t.Fatalf("RADAR_TIMELINE_POSTGRES_DSN = %q (present=%v), want %q", v, ok, cfg.PostgresDSN)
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
