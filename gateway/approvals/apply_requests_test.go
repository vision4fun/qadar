package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// --- memRepo apply-approval methods (mirror pgStore semantics) --------------

func (m *memRepo) CreateApplyRequest(req ApplyRequest) (ApplyRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.hasClusterLocked(req.Cluster) {
		return req, fmt.Errorf("insert on radar_mc_apply_requests violates foreign key constraint")
	}
	// Identical pending ask: hand back the existing row (same approval handle).
	for _, existing := range m.applyReqs {
		if existing.Status == applyStatusPending && existing.Cluster == req.Cluster &&
			existing.Requester == req.Requester && existing.Method == req.Method &&
			existing.Path == req.Path && existing.Query == req.Query && existing.Body == req.Body {
			return existing, nil
		}
	}
	m.applySeq++
	req.ID = m.applySeq
	req.Status = applyStatusPending
	req.CreatedAt = time.Now()
	m.applyReqs = append(m.applyReqs, req)
	return req, nil
}

func (m *memRepo) ListApplyRequests(requester string) ([]ApplyRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []ApplyRequest{}
	// Newest first: ids are monotonic, so walk the slice backwards.
	for i := len(m.applyReqs) - 1; i >= 0; i-- {
		req := m.applyReqs[i]
		if requester == "" || req.Requester == requester {
			out = append(out, req)
		}
	}
	return out, nil
}

func (m *memRepo) GetApplyRequest(id int64) (ApplyRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, req := range m.applyReqs {
		if req.ID == id {
			return req, nil
		}
	}
	return ApplyRequest{}, sql.ErrNoRows
}

func (m *memRepo) ReviewApplyRequest(id int64, status, reviewer, comment, applyError string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, req := range m.applyReqs {
		if req.ID != id {
			continue
		}
		if req.Status != applyStatusPending && req.Status != applyStatusFailed {
			return sql.ErrNoRows
		}
		now := time.Now()
		m.applyReqs[i].Status = status
		m.applyReqs[i].Reviewer = reviewer
		m.applyReqs[i].ReviewComment = comment
		m.applyReqs[i].ApplyError = applyError
		m.applyReqs[i].ReviewedAt = &now
		return nil
	}
	return sql.ErrNoRows
}

func (m *memRepo) CancelApplyRequest(id int64, username string, isAdmin bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, req := range m.applyReqs {
		if req.ID != id {
			continue
		}
		if req.Status != applyStatusPending || (req.Requester != username && !isAdmin) {
			return sql.ErrNoRows
		}
		now := time.Now()
		m.applyReqs[i].Status = applyStatusCancelled
		m.applyReqs[i].Reviewer = username
		m.applyReqs[i].ReviewedAt = &now
		return nil
	}
	return sql.ErrNoRows
}

// --- fixtures ----------------------------------------------------------------

// applyAPITest builds a stub-backed gateway (alice super admin, cluster
// alpha) with bob as the requester and carol as a second ops holder on
// alpha/shop — the two-person cast the dual policy needs.
func applyAPITest(t *testing.T) (*gateway, *supervisor, *memRepo, map[string]*childEcho) {
	t.Helper()
	cfg := testConfig(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	sup := newSupervisor(cfg, repo)
	fakeKube(sup)
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	port, echo := stubChild(t, "alpha")
	injectChild(t, sup, "alpha", port)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleOps); err != nil {
		t.Fatal(err)
	}
	if err := repo.SetUserNamespace("carol@example.com", "alpha", "shop", roleOps); err != nil {
		t.Fatal(err)
	}
	return gw, sup, repo, map[string]*childEcho{"alpha": echo}
}

// markProduction flips the live child's write-protection flags and the store
// record together — the end state updateCluster's hot path produces, without
// needing a supervise loop (stub children have none).
func markProduction(t *testing.T, sup *supervisor, name, policy string) {
	t.Helper()
	recs, err := sup.repo.ListClusters()
	if err != nil {
		t.Fatal(err)
	}
	for _, rec := range recs {
		if rec.Name != name {
			continue
		}
		rec.Production = true
		rec.ConfirmPolicy = policy
		if err := sup.repo.UpdateCluster(rec); err != nil {
			t.Fatal(err)
		}
	}
	c := sup.find(name)
	if c == nil {
		t.Fatalf("unknown cluster %s", name)
	}
	c.mu.Lock()
	c.production = true
	c.confirmPolicy = policy
	c.mu.Unlock()
}

const applyShopYAML = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 1
`

// applyWrite sends a data-plane write as the given session user.
func applyWrite(gw *gateway, username, method, path, body string) *httptest.ResponseRecorder {
	r := sessionRequestAs(method, path, username, body)
	r.Header.Set("Content-Type", "application/yaml")
	return doJSON(gw, r)
}

// heldApproval decodes the 403 approval_required shape.
func heldApproval(t *testing.T, rec *httptest.ResponseRecorder) (int64, string) {
	t.Helper()
	var held struct {
		Code      string `json:"code"`
		RequestID int64  `json:"requestId"`
		Summary   string `json:"summary"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &held); err != nil {
		t.Fatalf("decode held response: %v (body %s)", err, rec.Body.String())
	}
	if held.Code != "approval_required" || held.RequestID <= 0 {
		t.Fatalf("held shape = %+v", held)
	}
	return held.RequestID, held.Summary
}

func decodeApplyRequest(t *testing.T, rec *httptest.ResponseRecorder) ApplyRequest {
	t.Helper()
	var req ApplyRequest
	if err := json.Unmarshal(rec.Body.Bytes(), &req); err != nil {
		t.Fatalf("decode apply request: %v (body %s)", err, rec.Body.String())
	}
	return req
}

// --- interception -------------------------------------------------------------

func TestApplyInterception(t *testing.T) {
	gw, sup, _, echoes := applyAPITest(t)
	echo := echoes["alpha"]

	// Plain cluster: writes pass straight through.
	if rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply", applyShopYAML); rec.Code != 200 {
		t.Fatalf("plain apply code = %d body = %s", rec.Code, rec.Body.String())
	}
	// confirm policy is UI-level: the gateway still forwards.
	markProduction(t, sup, "alpha", confirmPolicyConfirm)
	if rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply", applyShopYAML); rec.Code != 200 {
		t.Fatalf("confirm-policy apply code = %d", rec.Code)
	}

	markProduction(t, sup, "alpha", confirmPolicyDual)
	echo.path = ""
	rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply", applyShopYAML)
	if rec.Code != 403 {
		t.Fatalf("dual apply code = %d body = %s", rec.Code, rec.Body.String())
	}
	id, summary := heldApproval(t, rec)
	if echo.path != "" {
		t.Fatalf("held write reached the child: %q", echo.path)
	}
	if !strings.Contains(summary, "Deployment shop/web") {
		t.Fatalf("summary = %q", summary)
	}
	// Identical resubmission reuses the same pending approval.
	rec = applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply", applyShopYAML)
	if again, _ := heldApproval(t, rec); again != id {
		t.Fatalf("resubmission id = %d, want %d", again, id)
	}
	// Dry-run previews stay interactive.
	if rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply?dryRun=true", applyShopYAML); rec.Code != 200 {
		t.Fatalf("dry-run code = %d", rec.Code)
	}
	// PUT and DELETE on the resource route are held too.
	echo.path = ""
	rec = applyWrite(gw, "bob@example.com", "PUT", "/c/alpha/api/resources/deployments/shop/web", applyShopYAML)
	if rec.Code != 403 {
		t.Fatalf("PUT code = %d", rec.Code)
	}
	if _, summary := heldApproval(t, rec); !strings.Contains(summary, "PUT deployments shop/web") {
		t.Fatalf("PUT summary = %q", summary)
	}
	rec = applyWrite(gw, "bob@example.com", "DELETE", "/c/alpha/api/resources/deployments/shop/web", "")
	if rec.Code != 403 {
		t.Fatalf("DELETE code = %d", rec.Code)
	}
	if echo.path != "" {
		t.Fatalf("held PUT/DELETE reached the child: %q", echo.path)
	}
	// Reads and non-Tier-1 writes are untouched.
	if rec := doJSON(gw, sessionRequestAs("GET", "/c/alpha/api/topology", "bob@example.com", "")); rec.Code != 200 {
		t.Fatalf("read code = %d", rec.Code)
	}
	if rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/deployments/shop/web/scale", `{"replicas":2}`); rec.Code != 200 {
		t.Fatalf("non-tier1 write code = %d", rec.Code)
	}
}

// --- approval lifecycle ---------------------------------------------------------

func TestApplyApprovalLifecycle(t *testing.T) {
	gw, sup, _, echoes := applyAPITest(t)
	echo := echoes["alpha"]
	markProduction(t, sup, "alpha", confirmPolicyDual)

	rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply", applyShopYAML)
	id, _ := heldApproval(t, rec)

	// Listing: bob sees his own ask; carol sees it as reviewable; an
	// ungranted user sees nothing; alice (admin) sees the queue.
	listShape := func(username string) (bool, []ApplyRequest) {
		t.Helper()
		rec := doJSON(gw, sessionRequestAs("GET", "/api/apply-requests", username, ""))
		var list struct {
			Username string         `json:"username"`
			Admin    bool           `json:"admin"`
			Requests []ApplyRequest `json:"requests"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
			t.Fatal(err)
		}
		return list.Admin, list.Requests
	}
	if admin, reqs := listShape("bob@example.com"); admin || len(reqs) != 1 || reqs[0].ID != id {
		t.Fatalf("bob list: admin=%v reqs=%+v", admin, reqs)
	}
	if _, reqs := listShape("carol@example.com"); len(reqs) != 1 {
		t.Fatalf("carol list = %+v", reqs)
	}
	if _, reqs := listShape("dave@example.com"); len(reqs) != 0 {
		t.Fatalf("dave list = %+v", reqs)
	}
	if admin, reqs := listShape("alice@example.com"); !admin || len(reqs) != 1 {
		t.Fatalf("alice list: admin=%v reqs=%+v", admin, reqs)
	}
	if rec := doJSON(gw, httptest.NewRequest("GET", "/api/apply-requests", nil)); rec.Code != 401 {
		t.Fatalf("anonymous list code = %d", rec.Code)
	}

	// The requester can never decide on their own ask; an ungranted second
	// person cannot either.
	approvePath := fmt.Sprintf("/api/apply-requests/%d/approve", id)
	if rec := doJSON(gw, sessionRequestAs("POST", approvePath, "bob@example.com", "")); rec.Code != 403 {
		t.Fatalf("self-approve code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", approvePath, "dave@example.com", "")); rec.Code != 403 {
		t.Fatalf("ungranted approve code = %d", rec.Code)
	}
	if rec := doJSON(gw, httptest.NewRequest("POST", approvePath, nil)); rec.Code != 401 {
		t.Fatalf("anonymous approve code = %d", rec.Code)
	}

	// carol approves: the recorded write replays under HER identity, with
	// the verbatim body and no session cookie or Authorization leaking.
	rec = doJSON(gw, sessionRequestAs("POST", approvePath, "carol@example.com", `{"comment":"checked the diff"}`))
	if rec.Code != 200 {
		t.Fatalf("approve code = %d body = %s", rec.Code, rec.Body.String())
	}
	approved := decodeApplyRequest(t, rec)
	if approved.Status != applyStatusApplied || approved.Reviewer != "carol@example.com" || approved.ReviewComment != "checked the diff" {
		t.Fatalf("approved = %+v", approved)
	}
	if echo.method != "POST" || echo.path != "/c/alpha/api/resources/apply" || echo.body != applyShopYAML {
		t.Fatalf("replay mismatch: method=%q path=%q body=%q", echo.method, echo.path, echo.body)
	}
	if echo.user != "carol@example.com" {
		t.Fatalf("replay identity = %q, want the reviewer", echo.user)
	}
	if echo.cookie != "" || echo.authz != "" {
		t.Fatalf("replay leaked credentials: cookie=%q authz=%q", echo.cookie, echo.authz)
	}
	// Settled rows are not reviewable again.
	if rec := doJSON(gw, sessionRequestAs("POST", approvePath, "alice@example.com", "")); rec.Code != 409 {
		t.Fatalf("re-approve code = %d", rec.Code)
	}

	// Reject path: a fresh ask, declined with a comment — nothing replays.
	rec = applyWrite(gw, "bob@example.com", "PUT", "/c/alpha/api/resources/deployments/shop/api", applyShopYAML)
	rejectID, _ := heldApproval(t, rec)
	echo.path = ""
	rec = doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/apply-requests/%d/reject", rejectID), "carol@example.com", `{"comment":"not now"}`))
	if rec.Code != 200 {
		t.Fatalf("reject code = %d body = %s", rec.Code, rec.Body.String())
	}
	if rejected := decodeApplyRequest(t, rec); rejected.Status != applyStatusRejected || rejected.ReviewComment != "not now" {
		t.Fatalf("rejected = %+v", rejected)
	}
	if echo.path != "" {
		t.Fatalf("rejected request replayed: %q", echo.path)
	}

	// Cancel path: only the requester (or an admin) may withdraw.
	rec = applyWrite(gw, "bob@example.com", "DELETE", "/c/alpha/api/resources/deployments/shop/old", "")
	cancelID, _ := heldApproval(t, rec)
	cancelPath := fmt.Sprintf("/api/apply-requests/%d/cancel", cancelID)
	if rec := doJSON(gw, sessionRequestAs("POST", cancelPath, "carol@example.com", "")); rec.Code != 409 {
		t.Fatalf("foreign cancel code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", cancelPath, "bob@example.com", "")); rec.Code != 200 {
		t.Fatalf("cancel code = %d body = %s", rec.Code, rec.Body.String())
	}
	// Unknown ids are 404 on every action.
	for _, action := range []string{"approve", "reject", "cancel"} {
		if rec := doJSON(gw, sessionRequestAs("POST", "/api/apply-requests/9999/"+action, "alice@example.com", "")); rec.Code != 404 {
			t.Fatalf("unknown %s code = %d", action, rec.Code)
		}
	}
}

func TestApplyClusterScopedAdminOnly(t *testing.T) {
	gw, sup, _, _ := applyAPITest(t)
	markProduction(t, sup, "alpha", confirmPolicyDual)

	// A namespace-less document is cluster-scoped territory: only a super
	// admin may review it, even an ops holder on every named namespace.
	const nsYAML = "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: team-x\n"
	rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply", nsYAML)
	id, summary := heldApproval(t, rec)
	if !strings.Contains(summary, "cluster-scoped") {
		t.Fatalf("summary = %q", summary)
	}
	approvePath := fmt.Sprintf("/api/apply-requests/%d/approve", id)
	if rec := doJSON(gw, sessionRequestAs("POST", approvePath, "carol@example.com", "")); rec.Code != 403 {
		t.Fatalf("ops approve cluster-scoped code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", approvePath, "alice@example.com", "")); rec.Code != 200 {
		t.Fatalf("admin approve code = %d body = %s", rec.Code, rec.Body.String())
	}
	// The "_" namespace placeholder on PUT/DELETE is cluster-scoped too.
	rec = applyWrite(gw, "bob@example.com", "DELETE", "/c/alpha/api/resources/namespaces/_/team-x", "")
	id, _ = heldApproval(t, rec)
	if rec := doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/apply-requests/%d/approve", id), "carol@example.com", "")); rec.Code != 403 {
		t.Fatalf("ops approve cluster-scoped DELETE code = %d", rec.Code)
	}
}

func TestApplyMultiNamespaceNeedsFullCoverage(t *testing.T) {
	gw, sup, repo, _ := applyAPITest(t)
	markProduction(t, sup, "alpha", confirmPolicyDual)

	const multiYAML = applyShopYAML + "---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cfg\n  namespace: payments\n"
	rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply", multiYAML)
	id, _ := heldApproval(t, rec)
	// carol holds ops on shop only: partial coverage must not approve.
	approvePath := fmt.Sprintf("/api/apply-requests/%d/approve", id)
	if rec := doJSON(gw, sessionRequestAs("POST", approvePath, "carol@example.com", "")); rec.Code != 403 {
		t.Fatalf("partial-coverage approve code = %d", rec.Code)
	}
	if err := repo.SetUserNamespace("carol@example.com", "alpha", "payments", roleOps); err != nil {
		t.Fatal(err)
	}
	rec = doJSON(gw, sessionRequestAs("POST", approvePath, "carol@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("full-coverage approve code = %d body = %s", rec.Code, rec.Body.String())
	}
	if approved := decodeApplyRequest(t, rec); approved.Status != applyStatusApplied {
		t.Fatalf("approved = %+v", approved)
	}
}

func TestApplyReplayFailureRetryable(t *testing.T) {
	gw, sup, _, echoes := applyAPITest(t)
	echo := echoes["alpha"]
	markProduction(t, sup, "alpha", confirmPolicyDual)

	rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply", applyShopYAML)
	id, _ := heldApproval(t, rec)
	approvePath := fmt.Sprintf("/api/apply-requests/%d/approve", id)

	// The child's reviewed-version guard answers 409 on drift: the decision
	// is not lost — the row records failed + the error and stays retryable.
	echo.code = 409
	rec = doJSON(gw, sessionRequestAs("POST", approvePath, "carol@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("failed-apply code = %d body = %s", rec.Code, rec.Body.String())
	}
	failed := decodeApplyRequest(t, rec)
	if failed.Status != applyStatusFailed || !strings.Contains(failed.ApplyError, "409") {
		t.Fatalf("failed = %+v", failed)
	}
	// Retry once the drift is resolved: the same row converges to applied.
	echo.code = 0
	rec = doJSON(gw, sessionRequestAs("POST", approvePath, "carol@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("retry code = %d body = %s", rec.Code, rec.Body.String())
	}
	if retried := decodeApplyRequest(t, rec); retried.Status != applyStatusApplied || retried.ApplyError != "" {
		t.Fatalf("retried = %+v", retried)
	}
}
