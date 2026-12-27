package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	authv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	ktesting "k8s.io/client-go/testing"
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

func (m *memRepo) DecideApplyRequest(id int64, status, reviewer, comment string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, req := range m.applyReqs {
		if req.ID != id {
			continue
		}
		if req.Status != applyStatusPending || req.Requester == reviewer {
			return sql.ErrNoRows
		}
		now := time.Now()
		m.applyReqs[i].Status = status
		m.applyReqs[i].Reviewer = reviewer
		m.applyReqs[i].ReviewComment = comment
		m.applyReqs[i].ReviewedAt = &now
		return nil
	}
	return sql.ErrNoRows
}

func (m *memRepo) FinishApplyRequest(id int64, status, applyError string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, req := range m.applyReqs {
		if req.ID == id && req.Status == applyStatusExecuting {
			m.applyReqs[i].Status = status
			m.applyReqs[i].ApplyError = applyError
			return nil
		}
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
	kube := fakeKube(sup)
	verbs := metav1.Verbs{"get", "list", "watch", "create", "patch", "delete"}
	kube.Resources = []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{
			{Name: "namespaces", Kind: "Namespace", Verbs: verbs},
			{Name: "configmaps", Kind: "ConfigMap", Namespaced: true, Verbs: verbs},
		}},
		{GroupVersion: "apps/v1", APIResources: []metav1.APIResource{
			{Name: "deployments", Kind: "Deployment", Namespaced: true, Verbs: verbs},
		}},
	}
	kube.PrependReactor("create", "subjectaccessreviews", func(action ktesting.Action) (bool, runtime.Object, error) {
		review := action.(ktesting.CreateAction).GetObject().(*authv1.SubjectAccessReview).DeepCopy()
		review.Status.Allowed = true
		return true, review, nil
	})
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
	if rec := doJSON(gw, sessionRequestAs("GET", "/c/alpha/api/resources/deployments/shop/web", "bob@example.com", "")); rec.Code != 200 {
		t.Fatalf("read code = %d", rec.Code)
	}
	if rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/deployments/shop/web/scale", `{"replicas":2}`); rec.Code != 200 {
		t.Fatalf("non-tier1 write code = %d", rec.Code)
	}
}

// --- approval lifecycle ---------------------------------------------------------

func TestApplyApprovalLifecycle(t *testing.T) {
	gw, sup, repo, echoes := applyAPITest(t)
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

	// Carol 批准，实际写入使用 Bob 的身份；不转发浏览器凭据。
	if _, err := repo.RecordLogin("bob@example.com", []string{"current-team"}, nil); err != nil {
		t.Fatal(err)
	}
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
	if echo.user != "bob@example.com" || echo.groups != "current-team" {
		t.Fatalf("replay identity = %q, groups = %q; want the requester and current groups", echo.user, echo.groups)
	}
	if echo.cookie != "" || echo.authz != "" {
		t.Fatalf("replay leaked credentials: cookie=%q authz=%q", echo.cookie, echo.authz)
	}
	// Settled rows are not reviewable again.
	if rec := doJSON(gw, sessionRequestAs("POST", approvePath, "alice@example.com", "")); rec.Code != 409 {
		t.Fatalf("re-approve code = %d", rec.Code)
	}

	// Reject path: a fresh ask, declined with a comment — nothing replays.
	rec = applyWrite(gw, "bob@example.com", "PUT", "/c/alpha/api/resources/deployments/shop/web", applyShopYAML)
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
	gw, sup, repo, _ := applyAPITest(t)
	if err := repo.AddAdmin("dave@example.com"); err != nil {
		t.Fatal(err)
	}
	markProduction(t, sup, "alpha", confirmPolicyDual)

	// A namespace-less document is cluster-scoped territory: only a super
	// admin may review it, even an ops holder on every named namespace.
	const nsYAML = "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: team-x\n"
	rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply", nsYAML)
	if rec.Code != 403 || strings.Contains(rec.Body.String(), "approval_required") {
		t.Fatalf("non-admin cluster write was not denied: %d %s", rec.Code, rec.Body)
	}
	rec = applyWrite(gw, "dave@example.com", "POST", "/c/alpha/api/resources/apply", nsYAML)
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
	rec = applyWrite(gw, "dave@example.com", "DELETE", "/c/alpha/api/resources/namespaces/_/team-x", "")
	id, _ = heldApproval(t, rec)
	if rec := doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/apply-requests/%d/approve", id), "carol@example.com", "")); rec.Code != 403 {
		t.Fatalf("ops approve cluster-scoped DELETE code = %d", rec.Code)
	}
}

func TestApplyRejectsMultipleResourcesWithoutForwarding(t *testing.T) {
	gw, sup, repo, echoes := applyAPITest(t)
	markProduction(t, sup, "alpha", confirmPolicyDual)
	for _, body := range []string{
		applyShopYAML + "--- # another document\r\n" + applyShopYAML,
		"apiVersion: v1\nkind: List\nitems: []\n",
	} {
		rec := applyWrite(gw, "alice@example.com", "POST", "/c/alpha/api/resources/apply", body)
		if rec.Code != 400 {
			t.Fatalf("batch apply = %d %s", rec.Code, rec.Body)
		}
	}
	for _, path := range []string{"/c/alpha/api/workloads/deployments/shop/web/scale", "/c/alpha/api/workloads/deployments/shop/web/restart"} {
		r := sessionRequestAs(http.MethodPost, path, "bob@example.com", "")
		r.Header.Set("X-Radar-Bulk-Write", "true")
		if rec := doJSON(gw, r); rec.Code != 400 || !strings.Contains(rec.Body.String(), "bulk_write_unsupported") {
			t.Fatalf("tagged batch write = %d %s", rec.Code, rec.Body)
		}
	}
	reqs, err := repo.ListApplyRequests("")
	if err != nil || len(reqs) != 0 || echoes["alpha"].path != "" {
		t.Fatalf("batch apply had side effects: rows=%d child path=%q err=%v", len(reqs), echoes["alpha"].path, err)
	}
}

func TestApplyReplayFailureIsTerminal(t *testing.T) {
	gw, sup, _, echoes := applyAPITest(t)
	echo := echoes["alpha"]
	markProduction(t, sup, "alpha", confirmPolicyDual)

	rec := applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply", applyShopYAML)
	id, _ := heldApproval(t, rec)
	approvePath := fmt.Sprintf("/api/apply-requests/%d/approve", id)

	// 被版本检查拒绝的旧单不能重放。
	echo.code = 409
	rec = doJSON(gw, sessionRequestAs("POST", approvePath, "carol@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("failed-apply code = %d body = %s", rec.Code, rec.Body.String())
	}
	failed := decodeApplyRequest(t, rec)
	if failed.Status != applyStatusFailed || !strings.Contains(failed.ApplyError, "409") {
		t.Fatalf("failed = %+v", failed)
	}
	echo.path = ""
	rec = doJSON(gw, sessionRequestAs("POST", approvePath, "carol@example.com", ""))
	if rec.Code != 409 || echo.path != "" {
		t.Fatalf("retry submitted a terminal write: code=%d path=%q", rec.Code, echo.path)
	}
}

func TestApplyRechecksRequesterAndReviewer(t *testing.T) {
	gw, sup, repo, echoes := applyAPITest(t)
	markProduction(t, sup, "alpha", confirmPolicyDual)
	path := "/c/alpha/api/resources/apply"
	if err := repo.SetUserNamespace("dave@example.com", "alpha", "shop", roleReadonly); err != nil {
		t.Fatal(err)
	}
	if rec := applyWrite(gw, "dave@example.com", "POST", path, applyShopYAML); rec.Code != 403 || strings.Contains(rec.Body.String(), "approval_required") {
		t.Fatalf("viewer queued a write: %d %s", rec.Code, rec.Body)
	}
	id, _ := heldApproval(t, applyWrite(gw, "bob@example.com", "POST", path, applyShopYAML))
	approve := fmt.Sprintf("/api/apply-requests/%d/approve", id)
	for _, username := range []string{"carol@example.com", "bob@example.com"} {
		if err := repo.SetUserNamespace(username, "alpha", "shop", roleReadonly); err != nil {
			t.Fatal(err)
		}
		rec := doJSON(gw, sessionRequestAs("POST", approve, "carol@example.com", ""))
		if rec.Code != 403 || echoes["alpha"].path != "" {
			t.Fatalf("revoked %s: %d %s", username, rec.Code, rec.Body)
		}
		if err := repo.SetUserNamespace(username, "alpha", "shop", roleOps); err != nil {
			t.Fatal(err)
		}
	}
	if err := repo.SetUserDisabled("bob@example.com", true); err != nil {
		t.Fatal(err)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", approve, "carol@example.com", "")); rec.Code != 403 {
		t.Fatalf("disabled requester: %d %s", rec.Code, rec.Body)
	}
}

func TestApplyConcurrentApprovalAndCancellation(t *testing.T) {
	gw, sup, repo, _ := applyAPITest(t)
	entered := make(chan struct{}, 1)
	unblock := make(chan struct{})
	var calls atomic.Int32
	child := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			entered <- struct{}{}
			<-unblock
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer child.Close()
	defer close(unblock)
	u, _ := url.Parse(child.URL)
	port, _ := strconv.Atoi(u.Port())
	injectChild(t, sup, "alpha", port)
	markProduction(t, sup, "alpha", confirmPolicyDual)
	submit := func() int64 {
		id, _ := heldApproval(t, applyWrite(gw, "bob@example.com", "POST", "/c/alpha/api/resources/apply", applyShopYAML))
		return id
	}
	action := func(id int64, action, user string) *httptest.ResponseRecorder {
		return doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/apply-requests/%d/%s", id, action), user, ""))
	}
	cancelledID := submit()
	if got := action(cancelledID, "cancel", "bob@example.com"); got.Code != 200 {
		t.Fatalf("cancel: %d %s", got.Code, got.Body)
	}
	if got := action(cancelledID, "approve", "carol@example.com"); got.Code != 409 || calls.Load() != 0 {
		t.Fatalf("approval of cancelled row: status=%d writes=%d", got.Code, calls.Load())
	}
	id := submit()
	finished := make(chan *httptest.ResponseRecorder, 1)
	go func() { finished <- action(id, "approve", "carol@example.com") }()
	select {
	case <-entered:
	case got := <-finished:
		t.Fatalf("approval did not reach child: %d %s", got.Code, got.Body)
	case <-time.After(3 * time.Second):
		t.Fatal("approval did not reach the child")
	}
	if req, err := repo.GetApplyRequest(id); err != nil || req.Status != applyStatusExecuting {
		t.Fatalf("in-flight row = %+v, %v", req, err)
	}
	if got := action(id, "approve", "alice@example.com"); got.Code != 409 {
		t.Fatalf("competing approval: %d %s", got.Code, got.Body)
	}
	if got := action(id, "cancel", "bob@example.com"); got.Code != 409 {
		t.Fatalf("competing cancellation: %d %s", got.Code, got.Body)
	}
	unblock <- struct{}{}
	got := <-finished
	if got.Code != 200 || decodeApplyRequest(t, got).Status != applyStatusUnknown {
		t.Fatalf("unconfirmed response: %d %s", got.Code, got.Body)
	}
	if got := action(id, "approve", "carol@example.com"); got.Code != 409 || calls.Load() != 1 {
		t.Fatalf("unknown outcome replayed: status=%d writes=%d", got.Code, calls.Load())
	}
}

// 使用真实 PostgreSQL、Radar 子进程和隔离 Kubernetes。会话按测试夹具签发；此处不验收 SSO。
func TestApplyPostgresKubernetes(t *testing.T) {
	dsn := os.Getenv("RADAR_APPROVAL_TEST_DSN")
	bin, configPath := os.Getenv("RADAR_TIMELINE_TEST_CHILD"), os.Getenv("RADAR_TIMELINE_TEST_KUBECONFIG")
	if dsn == "" || bin == "" || configPath == "" {
		t.Skip("requires RADAR_APPROVAL_TEST_DSN, RADAR_TIMELINE_TEST_CHILD and RADAR_TIMELINE_TEST_KUBECONFIG")
	}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	config, err := os.ReadFile(configPath)
	check(err)
	db, err := sql.Open("pgx", dsn)
	check(err)
	defer db.Close()
	var tables int
	check(db.QueryRow(`SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')`).Scan(&tables))
	if tables != 0 {
		t.Fatal("expected a fresh disposable PostgreSQL database")
	}
	repo, err := openClusterStore(dsn)
	check(err)
	t.Cleanup(func() { _ = repo.Close() })
	cfg := testConfig(t)
	cfg.PostgresDSN, cfg.RadarBin = dsn, bin
	sup := runningSupervisor(t, cfg, repo)
	const admin, requester, reviewer = "spec-approval-admin@example.com", "spec-approval-requester@example.com", "spec-approval-reviewer@example.com"
	for _, username := range []string{admin, requester, reviewer} {
		_, err := repo.RecordLogin(username, nil, nil)
		check(err)
	}
	check(repo.AddAdmin(admin))
	id, err := newTimelineID()
	check(err)
	ns := "radar-approval-" + id[:12]
	cluster := ClusterRecord{Name: "spec-approval", Kubeconfig: string(config), Production: true, ConfirmPolicy: confirmPolicyDual}
	check(sup.addCluster(t.Context(), cluster))
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	check(err)
	request := func(method, path, user, body string) *httptest.ResponseRecorder {
		return doJSON(gw, sessionRequestAs(method, path, user, body))
	}
	if got := request("POST", "/api/clusters/"+cluster.Name+"/namespaces", admin, fmt.Sprintf(`{"name":%q}`, ns)); got.Code != 201 {
		t.Fatalf("create protected namespace: %d %s", got.Code, got.Body)
	}
	kube, err := kubeClientFor(cluster)
	check(err)
	namespace, err := kube.CoreV1().Namespaces().Get(t.Context(), ns, metav1.GetOptions{})
	check(err)
	if namespace.Labels[psaEnforceLabel] != psaBaseline {
		t.Fatal("namespace was not born with baseline enforcement")
	}
	_, err = kube.CoreV1().Pods(ns).Create(t.Context(), &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "psa-admission-check"},
		Spec:       corev1.PodSpec{HostNetwork: true, Containers: []corev1.Container{{Name: "test", Image: "example.invalid/admission-test"}}},
	}, metav1.CreateOptions{DryRun: []string{metav1.DryRunAll}})
	if !apierrors.IsForbidden(err) || !strings.Contains(err.Error(), "violates PodSecurity") {
		t.Fatalf("real Pod Security admission did not reject the noncompliant Pod: %v", err)
	}
	for _, user := range []string{requester, reviewer} {
		check(repo.SetUserNamespace(user, cluster.Name, ns, roleOps))
	}
	sup.syncClusterRBAC(*gw.clusterRecord(cluster.Name))
	path := "/c/" + cluster.Name + "/api/resources/apply?mode=create"
	body := func(name string) string {
		return fmt.Sprintf("apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: %s\n  namespace: %s\ndata:\n  outcome: approved\n", name, ns)
	}
	ready := false
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(150 * time.Millisecond) {
		if got := request("POST", path+"&dryRun=true", requester, body("ready-check")); got.Code == 200 {
			ready = true
			break
		}
	}
	if !ready {
		t.Fatal("real child did not become ready for authenticated writes")
	}
	submit := func(name string) int64 {
		t.Helper()
		id, _ := heldApproval(t, request("POST", path, requester, body(name)))
		return id
	}
	action := func(id int64, verb, user string) *httptest.ResponseRecorder {
		return request("POST", fmt.Sprintf("/api/apply-requests/%d/%s", id, verb), user, "")
	}
	assertAbsent := func(name string) {
		t.Helper()
		if _, err := kube.CoreV1().ConfigMaps(ns).Get(t.Context(), name, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
			t.Fatalf("expected no %s write: %v", name, err)
		}
	}
	cancelled := submit("cancelled")
	if got := action(cancelled, "cancel", requester); got.Code != 200 {
		t.Fatalf("cancel: %d %s", got.Code, got.Body)
	}
	if got := action(cancelled, "approve", reviewer); got.Code != 409 {
		t.Fatalf("approve cancelled: %d %s", got.Code, got.Body)
	}
	assertAbsent("cancelled")

	competing := submit("competing")
	assertAbsent("competing")
	results := make(chan *httptest.ResponseRecorder, 2)
	start := make(chan struct{})
	for _, user := range []string{admin, reviewer} {
		go func() { <-start; results <- action(competing, "approve", user) }()
	}
	close(start)
	var successes, conflicts int
	for range 2 {
		got := <-results
		switch got.Code {
		case 200:
			successes++
			if req := decodeApplyRequest(t, got); req.Status != applyStatusApplied {
				t.Fatalf("execution: %s (%s)", req.Status, req.ApplyError)
			}
		case 409:
			conflicts++
		default:
			t.Fatalf("concurrent approval: %d %s", got.Code, got.Body)
		}
	}
	if successes != 1 || conflicts != 1 {
		t.Fatalf("approved=%d conflicts=%d", successes, conflicts)
	}
	live, err := kube.CoreV1().ConfigMaps(ns).Get(t.Context(), "competing", metav1.GetOptions{})
	check(err)
	if live.Data["outcome"] != "approved" {
		t.Fatal("persisted ConfigMap does not match the request")
	}

	const contestedName = "approve-or-cancel"
	contested := submit(contestedName)
	readyToRace := make(chan struct{})
	approvals, cancellations := make(chan *httptest.ResponseRecorder, 1), make(chan *httptest.ResponseRecorder, 1)
	go func() { <-readyToRace; approvals <- action(contested, "approve", reviewer) }()
	go func() { <-readyToRace; cancellations <- action(contested, "cancel", requester) }()
	close(readyToRace)
	approval, cancellation := <-approvals, <-cancellations
	resolved, err := repo.GetApplyRequest(contested)
	check(err)
	switch {
	case approval.Code == 409 && cancellation.Code == 200:
		if resolved.Status != applyStatusCancelled {
			t.Fatalf("cancellation won: persisted status = %s", resolved.Status)
		}
		assertAbsent(contestedName)
	case approval.Code == 200 && cancellation.Code == 409:
		if resolved.Status != applyStatusApplied {
			t.Fatalf("approval won: persisted status = %s (%s)", resolved.Status, resolved.ApplyError)
		}
		live, err := kube.CoreV1().ConfigMaps(ns).Get(t.Context(), contestedName, metav1.GetOptions{})
		check(err)
		if live.Data["outcome"] != "approved" {
			t.Fatal("persisted contested ConfigMap does not match the request")
		}
	default:
		t.Fatalf("approval/cancellation did not produce exactly one winner: approve=%d %s cancel=%d %s", approval.Code, approval.Body, cancellation.Code, cancellation.Body)
	}

	t.Run("lost receipt after Kubernetes writes", func(t *testing.T) {
		const name = "lost-receipt"
		id := submit(name)
		assertAbsent(name)
		realChild := sup.find(cluster.Name)
		childURL := fmt.Sprintf("http://127.0.0.1:%d", realChild.port)
		var dispatched atomic.Int32
		var childStatus atomic.Int32
		fault := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			dispatched.Add(1)
			if who := r.Header.Get("X-Forwarded-User"); who != requester {
				t.Errorf("forwarded as %q, want original requester", who)
			}
			out := r.Clone(r.Context())
			out.URL, _ = url.Parse(childURL + r.URL.RequestURI())
			out.RequestURI = ""
			client := http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
			resp, err := client.Do(out)
			if err != nil {
				t.Errorf("forward to real Radar: %v", err)
				w.WriteHeader(http.StatusBadGateway)
				return
			}
			defer resp.Body.Close()
			childStatus.Store(int32(resp.StatusCode))
			body, err := io.ReadAll(resp.Body)
			if err != nil || len(body) < 2 {
				t.Errorf("real Radar response too short to truncate: bytes=%d err=%v", len(body), err)
				w.WriteHeader(http.StatusBadGateway)
				return
			}
			// Radar 已经返回完整响应；网关只收到一部分，随后连接关闭。
			w.Header().Set("Content-Length", strconv.Itoa(len(body)))
			w.WriteHeader(resp.StatusCode)
			_, _ = w.Write(body[:1])
		}))
		defer fault.Close()
		addr, err := url.Parse(fault.URL)
		check(err)
		port, err := strconv.Atoi(addr.Port())
		check(err)
		// 仅替换此测试网关的回环地址，不修改正在运行的子进程或服务。
		faultSup := newSupervisor(cfg, repo)
		faultSup.children[cluster.Name] = &child{
			name: cluster.Name, base: realChild.base, timelineID: realChild.timelineID,
			port: port, production: true, confirmPolicy: confirmPolicyDual,
		}
		faultGW, err := newGateway(faultSup, cfg.AuthSecret, 4*time.Hour, nil)
		check(err)
		approve := func(user string) *httptest.ResponseRecorder {
			path := fmt.Sprintf("/api/apply-requests/%d/approve", id)
			return doJSON(faultGW, sessionRequestAs("POST", path, user, ""))
		}
		got := approve(reviewer)
		if got.Code != http.StatusOK || decodeApplyRequest(t, got).Status != applyStatusUnknown {
			t.Fatalf("interrupted response not marked unknown: %d %s", got.Code, got.Body)
		}
		stored, err := repo.GetApplyRequest(id)
		check(err)
		if status := childStatus.Load(); status < 200 || status >= 300 || stored.Status != applyStatusUnknown {
			t.Fatalf("child status=%d, persisted status=%s", status, stored.Status)
		}
		cm, err := kube.CoreV1().ConfigMaps(ns).Get(t.Context(), name, metav1.GetOptions{})
		check(err)
		if cm.Data["outcome"] != "approved" {
			t.Fatal("real write was not persisted before losing the receipt")
		}
		if again := approve(admin); again.Code != http.StatusConflict {
			t.Fatalf("unknown request was eligible for replay: %d %s", again.Code, again.Body)
		}
		if n := dispatched.Load(); n != 1 {
			t.Fatalf("expected exactly one dispatch, got %d", n)
		}
	})

	revoked := submit("revoked")
	check(repo.RemoveUserNamespace(requester, cluster.Name, ns))
	if got := action(revoked, "approve", admin); got.Code != 403 {
		t.Fatalf("approve revoked: %d %s", got.Code, got.Body)
	}
	assertAbsent("revoked")
}
