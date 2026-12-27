package main

import (
	"database/sql"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

// memRepo child-parameter overrides, mirroring store_childparams.go:
// only non-empty overrides are kept, unknown clusters are sql.ErrNoRows.

func (m *memRepo) ListClusterParams(cluster string) (map[string]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := map[string]string{}
	for k, v := range m.childParams[cluster] {
		out[k] = v
	}
	return out, nil
}

func (m *memRepo) SetClusterParams(cluster string, params map[string]string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.recs[cluster]; !ok {
		return sql.ErrNoRows
	}
	clean := map[string]string{}
	for k, v := range params {
		if v != "" {
			clean[k] = v
		}
	}
	m.childParams[cluster] = clean
	return nil
}

func hasChildArg(args []string, want string) bool {
	for _, a := range args {
		if a == want {
			return true
		}
	}
	return false
}

const defaultDebugImageArg = "--debug-image=registry.cn-beijing.aliyuncs.com/acs/busybox:latest"

// A freshly spawned child carries the catalog defaults even with no stored
// overrides: the debug image points at the reachable mirror, not Docker Hub;
// reachability-image stays unset so Radar's own resolution chain applies;
// disable-exec stays off so exec keeps Radar's default (enabled).
func TestChildParamsSpawnDefaults(t *testing.T) {
	_, sup, _ := grantsAPITest(t)
	c := sup.find("alpha")
	if c == nil {
		t.Fatal("alpha not spawned")
	}
	if !hasChildArg(c.cmdArgs, defaultDebugImageArg) {
		t.Fatalf("spawn args missing debug-image default: %v", c.cmdArgs)
	}
	for _, a := range c.cmdArgs {
		if strings.HasPrefix(a, "--reachability-image=") {
			t.Fatalf("reachability-image must stay unset by default: %v", c.cmdArgs)
		}
		if strings.HasPrefix(a, "--disable-exec") {
			t.Fatalf("disable-exec must stay unset by default: %v", c.cmdArgs)
		}
	}
}

func TestChildParamsAPIAuth(t *testing.T) {
	gw, _, _ := grantsAPITest(t)

	if rec := doJSON(gw, httptest.NewRequest("GET", "/api/clusters/alpha/child-params", nil)); rec.Code != 401 {
		t.Fatalf("anonymous code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/child-params", "bob@example.com", "")); rec.Code != 403 {
		t.Fatalf("non-admin get code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "bob@example.com",
		`{"params":{"debug-image":"mirror.example.com/busybox:1.36"}}`)); rec.Code != 403 {
		t.Fatalf("non-admin put code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters/alpha/child-params", "alice@example.com", "")); rec.Code != 405 {
		t.Fatalf("post code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/ghost/child-params", "alice@example.com", "")); rec.Code != 404 {
		t.Fatalf("unknown cluster code = %d", rec.Code)
	}
	// Cross-origin admin write is refused (CSRF).
	r := sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com",
		`{"params":{"debug-image":"mirror.example.com/busybox:1.36"}}`)
	r.Header.Set("Origin", "http://evil.example.com")
	if rec := doJSON(gw, r); rec.Code != 403 {
		t.Fatalf("cross-origin code = %d", rec.Code)
	}
}

func TestChildParamsGetCatalog(t *testing.T) {
	gw, _, _ := grantsAPITest(t)
	rec := doJSON(gw, sessionRequestAs("GET", "/api/clusters/alpha/child-params", "alice@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("get code = %d body = %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Params []childParamView `json:"params"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Params) != 3 {
		t.Fatalf("catalog = %+v", body.Params)
	}
	debug := body.Params[0]
	if debug.Key != "debug-image" || debug.Kind != "image" || debug.Default != "registry.cn-beijing.aliyuncs.com/acs/busybox:latest" {
		t.Fatalf("debug spec = %+v", debug)
	}
	if debug.Value != "" || debug.Effective != debug.Default {
		t.Fatalf("unset override must fall back to the default: %+v", debug)
	}
	probe := body.Params[1]
	if probe.Key != "reachability-image" || probe.Default != "" || probe.Effective != "" {
		t.Fatalf("probe spec = %+v", probe)
	}
	exec := body.Params[2]
	if exec.Key != "disable-exec" || exec.Kind != "bool" || exec.Default != "" || exec.Effective != "" {
		t.Fatalf("disable-exec spec = %+v", exec)
	}
}

func TestChildParamsPutOverrideRestarts(t *testing.T) {
	gw, sup, repo := grantsAPITest(t)
	before := sup.find("alpha")

	rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com",
		`{"params":{"debug-image":"mirror.example.com/busybox:1.36"}}`))
	if rec.Code != 200 {
		t.Fatalf("put code = %d body = %s", rec.Code, rec.Body.String())
	}
	stored, err := repo.ListClusterParams("alpha")
	if err != nil || stored["debug-image"] != "mirror.example.com/busybox:1.36" {
		t.Fatalf("stored = %v err = %v", stored, err)
	}
	after := sup.find("alpha")
	if after == before {
		t.Fatal("changed launch flags must restart the child")
	}
	if after.port != before.port {
		t.Fatalf("restart must keep the port: %d -> %d", before.port, after.port)
	}
	if !hasChildArg(after.cmdArgs, "--debug-image=mirror.example.com/busybox:1.36") {
		t.Fatalf("restart args missing override: %v", after.cmdArgs)
	}
	if hasChildArg(after.cmdArgs, defaultDebugImageArg) {
		t.Fatalf("override must replace the default: %v", after.cmdArgs)
	}
	// The response reflects the stored override and its effective value.
	var body struct {
		Params []childParamView `json:"params"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Params[0].Value != "mirror.example.com/busybox:1.36" || body.Params[0].Effective != "mirror.example.com/busybox:1.36" {
		t.Fatalf("put response = %+v", body.Params[0])
	}
}

func TestChildParamsPutReachability(t *testing.T) {
	gw, sup, _ := grantsAPITest(t)
	rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com",
		`{"params":{"reachability-image":"registry.example.com/radar:v1"}}`))
	if rec.Code != 200 {
		t.Fatalf("put code = %d body = %s", rec.Code, rec.Body.String())
	}
	c := sup.find("alpha")
	if !hasChildArg(c.cmdArgs, "--reachability-image=registry.example.com/radar:v1") {
		t.Fatalf("args missing reachability override: %v", c.cmdArgs)
	}
	// The debug default is untouched by a reachability-only PUT.
	if !hasChildArg(c.cmdArgs, defaultDebugImageArg) {
		t.Fatalf("debug default lost: %v", c.cmdArgs)
	}
}

// The bool parameter renders as --disable-exec=true, restarts on change,
// survives an identical PUT and clears back to "no flag" (exec enabled).
func TestChildParamsPutDisableExec(t *testing.T) {
	gw, sup, repo := grantsAPITest(t)
	before := sup.find("alpha")

	rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com",
		`{"params":{"disable-exec":"true"}}`))
	if rec.Code != 200 {
		t.Fatalf("put code = %d body = %s", rec.Code, rec.Body.String())
	}
	after := sup.find("alpha")
	if after == before {
		t.Fatal("enabling disable-exec must restart the child")
	}
	if !hasChildArg(after.cmdArgs, "--disable-exec=true") {
		t.Fatalf("restart args missing disable-exec: %v", after.cmdArgs)
	}
	if stored, _ := repo.ListClusterParams("alpha"); stored["disable-exec"] != "true" {
		t.Fatalf("stored = %v", stored)
	}
	// Identical repeat: persist is idempotent, no restart.
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com",
		`{"params":{"disable-exec":"true"}}`)); rec.Code != 200 {
		t.Fatalf("repeat put code = %d", rec.Code)
	}
	if sup.find("alpha") != after {
		t.Fatal("identical repeat PUT must not restart the child")
	}
	// Clear: the flag disappears and exec is back on (Radar's default).
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com",
		`{"params":{"disable-exec":""}}`)); rec.Code != 200 {
		t.Fatalf("clear code = %d body = %s", rec.Code, rec.Body.String())
	}
	cleared := sup.find("alpha")
	if cleared == after {
		t.Fatal("clearing disable-exec must restart the child")
	}
	for _, a := range cleared.cmdArgs {
		if strings.HasPrefix(a, "--disable-exec") {
			t.Fatalf("clear must drop the flag entirely: %v", cleared.cmdArgs)
		}
	}
	if stored, _ := repo.ListClusterParams("alpha"); len(stored) != 0 {
		t.Fatalf("empty override must drop the row: %v", stored)
	}
}

func TestChildParamsPutRejectsUnknownAndInvalid(t *testing.T) {
	gw, sup, repo := grantsAPITest(t)
	before := sup.find("alpha")

	for _, body := range []string{
		`{"params":{"no-mcp":"true"}}`,                    // not declared in the catalog
		`{"params":{"debug-image":"-flag-injection"}}`,    // leading dash
		`{"params":{"debug-image":"a b"}}`,                // whitespace
		`{"params":{"debug-image":"reg/img:tag;rm -rf"}}`, // shell metacharacters
		`{"params":{"disable-exec":"yes"}}`,               // bool: not true/false
		`{"params":{"disable-exec":"1"}}`,                 // bool: not true/false
		`{"params":{"disable-exec":"true;rm -rf /"}}`,     // bool: injection refused
	} {
		rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com", body))
		if rec.Code != 400 {
			t.Fatalf("body %s: code = %d", body, rec.Code)
		}
	}
	if sup.find("alpha") != before {
		t.Fatal("a refused PUT must not restart the child")
	}
	if stored, _ := repo.ListClusterParams("alpha"); len(stored) != 0 {
		t.Fatalf("a refused PUT must not persist: %v", stored)
	}
}

func TestChildParamsClearRestoresDefault(t *testing.T) {
	gw, sup, repo := grantsAPITest(t)
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com",
		`{"params":{"debug-image":"mirror.example.com/busybox:1.36"}}`)); rec.Code != 200 {
		t.Fatalf("set code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com",
		`{"params":{"debug-image":""}}`)); rec.Code != 200 {
		t.Fatalf("clear code = %d body = %s", rec.Code, rec.Body.String())
	}
	if stored, _ := repo.ListClusterParams("alpha"); len(stored) != 0 {
		t.Fatalf("empty override must drop the row: %v", stored)
	}
	if c := sup.find("alpha"); !hasChildArg(c.cmdArgs, defaultDebugImageArg) {
		t.Fatalf("clear must restore the catalog default: %v", c.cmdArgs)
	}
}

func TestChildParamsUnchangedNoRestart(t *testing.T) {
	gw, sup, _ := grantsAPITest(t)
	before := sup.find("alpha")
	// Empty set == the stored (empty) set: persist is idempotent, no restart.
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com",
		`{"params":{}}`)); rec.Code != 200 {
		t.Fatalf("empty put code = %d", rec.Code)
	}
	if sup.find("alpha") != before {
		t.Fatal("unchanged PUT must not restart the child")
	}
	// Same again with an explicit override already stored.
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com",
		`{"params":{"debug-image":"mirror.example.com/busybox:1.36"}}`)); rec.Code != 200 {
		t.Fatalf("set code = %d", rec.Code)
	}
	mid := sup.find("alpha")
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/clusters/alpha/child-params", "alice@example.com",
		`{"params":{"debug-image":"mirror.example.com/busybox:1.36"}}`)); rec.Code != 200 {
		t.Fatalf("repeat put code = %d", rec.Code)
	}
	if sup.find("alpha") != mid {
		t.Fatal("identical repeat PUT must not restart the child")
	}
}

func TestChildParamsCascadeOnClusterRemove(t *testing.T) {
	_, sup, repo := grantsAPITest(t)
	if err := repo.SetClusterParams("alpha", map[string]string{"debug-image": "mirror.example.com/busybox:1.36"}); err != nil {
		t.Fatal(err)
	}
	if _, err := sup.removeCluster("alpha"); err != nil {
		t.Fatal(err)
	}
	if stored, _ := repo.ListClusterParams("alpha"); len(stored) != 0 {
		t.Fatalf("cluster removal must cascade the overrides: %v", stored)
	}
}

// adoptionBody builds a POST /api/clusters payload with the minimal
// kubeconfig plus whatever extra fields the caller marshals in.
func adoptionBody(t *testing.T, extra map[string]any) string {
	t.Helper()
	body := map[string]any{"name": "beta", "kubeconfig": minimalKubeconfig}
	for k, v := range extra {
		body[k] = v
	}
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// Adoption configures parameters and production protection in one step:
// the overrides are stored before the first spawn, so the child starts
// with them — no post-adopt restart.
func TestChildParamsAdoptOneStep(t *testing.T) {
	gw, sup, repo := grantsAPITest(t)
	rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters", "alice@example.com", adoptionBody(t, map[string]any{
		"production": true, "confirmPolicy": "dual",
		"params": map[string]string{"debug-image": "mirror.example.com/busybox:1.36", "disable-exec": "true"},
	})))
	if rec.Code != 201 {
		t.Fatalf("adopt code = %d body = %s", rec.Code, rec.Body.String())
	}
	c := sup.find("beta")
	if c == nil {
		t.Fatal("beta not spawned")
	}
	if !hasChildArg(c.cmdArgs, "--debug-image=mirror.example.com/busybox:1.36") {
		t.Fatalf("first spawn must carry the adopted override: %v", c.cmdArgs)
	}
	if !hasChildArg(c.cmdArgs, "--disable-exec=true") {
		t.Fatalf("first spawn must carry the adopted bool override: %v", c.cmdArgs)
	}
	if hasChildArg(c.cmdArgs, defaultDebugImageArg) {
		t.Fatalf("adopted override must replace the default: %v", c.cmdArgs)
	}
	if !c.production || c.confirmPolicy != "dual" {
		t.Fatalf("production protection lost: %+v", c)
	}
	if stored, _ := repo.ListClusterParams("beta"); stored["debug-image"] != "mirror.example.com/busybox:1.36" || stored["disable-exec"] != "true" {
		t.Fatalf("stored = %v", stored)
	}
}

func TestChildParamsAdoptRejectsInvalid(t *testing.T) {
	gw, sup, repo := grantsAPITest(t)
	for _, params := range []map[string]string{
		{"no-mcp": "true"},
		{"debug-image": "-flag-injection"},
		{"disable-exec": "maybe"},
	} {
		rec := doJSON(gw, sessionRequestAs("POST", "/api/clusters", "alice@example.com",
			adoptionBody(t, map[string]any{"params": params})))
		if rec.Code != 400 {
			t.Fatalf("params %v: code = %d", params, rec.Code)
		}
	}
	if sup.find("beta") != nil {
		t.Fatal("a refused adoption must not spawn")
	}
	if recs, _ := repo.ListClusters(); len(recs) != 1 {
		t.Fatalf("a refused adoption must not persist: %+v", recs)
	}
}

func TestChildParamCatalogEndpoint(t *testing.T) {
	gw, _, _ := grantsAPITest(t)
	if rec := doJSON(gw, httptest.NewRequest("GET", "/api/child-params/catalog", nil)); rec.Code != 401 {
		t.Fatalf("anonymous code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/child-params/catalog", "bob@example.com", "")); rec.Code != 403 {
		t.Fatalf("non-admin code = %d", rec.Code)
	}
	rec := doJSON(gw, sessionRequestAs("GET", "/api/child-params/catalog", "alice@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("get code = %d body = %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Params []childParamSpec `json:"params"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Params) != 3 || body.Params[0].Key != "debug-image" || body.Params[0].Default != "registry.cn-beijing.aliyuncs.com/acs/busybox:latest" {
		t.Fatalf("catalog = %+v", body.Params)
	}
	if body.Params[2].Key != "disable-exec" || body.Params[2].Kind != "bool" {
		t.Fatalf("disable-exec catalog entry = %+v", body.Params[2])
	}
}
