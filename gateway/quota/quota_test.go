package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
)

// --- memRepo quota methods (mirror pgStore semantics) ----------------------

func (m *memRepo) CreateQuotaRequest(req QuotaRequest) (QuotaRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.hasClusterLocked(req.Cluster) {
		return req, fmt.Errorf("insert on radar_mc_quota_requests violates foreign key constraint")
	}
	for _, q := range m.quotaReqs {
		if q.Status == quotaStatusPending && q.Cluster == req.Cluster && q.Namespace == req.Namespace && q.QuotaName == req.QuotaName {
			return req, fmt.Errorf("duplicate key value violates unique constraint")
		}
	}
	m.quotaSeq++
	req.ID = m.quotaSeq
	req.Status = quotaStatusPending
	req.CreatedAt = time.Now()
	m.quotaReqs = append(m.quotaReqs, req)
	return req, nil
}

func (m *memRepo) ListQuotaRequests(requester string) ([]QuotaRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []QuotaRequest{}
	// Newest first: ids are monotonic, so walk the slice backwards.
	for i := len(m.quotaReqs) - 1; i >= 0; i-- {
		q := m.quotaReqs[i]
		if requester == "" || q.Requester == requester {
			out = append(out, q)
		}
	}
	return out, nil
}

func (m *memRepo) GetQuotaRequest(id int64) (QuotaRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, q := range m.quotaReqs {
		if q.ID == id {
			return q, nil
		}
	}
	return QuotaRequest{}, sql.ErrNoRows
}

func (m *memRepo) ReviewQuotaRequest(id int64, status, reviewer, comment, applyError string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, q := range m.quotaReqs {
		if q.ID != id {
			continue
		}
		if q.Status != quotaStatusPending && q.Status != quotaStatusFailed {
			return sql.ErrNoRows
		}
		now := time.Now()
		m.quotaReqs[i].Status = status
		m.quotaReqs[i].Reviewer = reviewer
		m.quotaReqs[i].ReviewComment = comment
		m.quotaReqs[i].ApplyError = applyError
		m.quotaReqs[i].ReviewedAt = &now
		return nil
	}
	return sql.ErrNoRows
}

func (m *memRepo) CancelQuotaRequest(id int64, username string, isAdmin bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, q := range m.quotaReqs {
		if q.ID != id {
			continue
		}
		if q.Status != quotaStatusPending || (q.Requester != username && !isAdmin) {
			return sql.ErrNoRows
		}
		now := time.Now()
		m.quotaReqs[i].Status = quotaStatusCancelled
		m.quotaReqs[i].Reviewer = username
		m.quotaReqs[i].ReviewedAt = &now
		return nil
	}
	return sql.ErrNoRows
}

// --- API tests --------------------------------------------------------------

// quotaAPITest reuses the grants fixture (alice admin, cluster alpha adopted)
// and gives bob an ops grant on alpha/shop so he can ask for quota there.
func quotaAPITest(t *testing.T) (*gateway, *supervisor, *memRepo, *fake.Clientset) {
	t.Helper()
	gw, sup, repo := grantsAPITest(t)
	if err := repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleOps); err != nil {
		t.Fatal(err)
	}
	iface, err := sup.kubeClient(ClusterRecord{})
	if err != nil {
		t.Fatal(err)
	}
	return gw, sup, repo, iface.(*fake.Clientset)
}

func decodeQuotaRequest(t *testing.T, rec *httptest.ResponseRecorder) QuotaRequest {
	t.Helper()
	var req QuotaRequest
	if err := json.Unmarshal(rec.Body.Bytes(), &req); err != nil {
		t.Fatalf("decode request: %v (body %s)", err, rec.Body.String())
	}
	return req
}

func TestQuotaRequestLifecycle(t *testing.T) {
	gw, _, _, cs := quotaAPITest(t)

	// Anonymous and ungranted users cannot ask.
	if rec := doJSON(gw, httptest.NewRequest("POST", "/api/quota-requests", strings.NewReader(`{}`))); rec.Code != 401 {
		t.Fatalf("anonymous create code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/quota-requests", "carol@example.com",
		`{"cluster":"alpha","namespace":"shop","quotaName":"team-quota","hard":{"requests.cpu":"8"}}`)); rec.Code != 403 {
		t.Fatalf("ungranted create code = %d", rec.Code)
	}
	// Validation: unknown cluster, bad namespace/quota names, bad quantity.
	for _, body := range []string{
		`{"cluster":"ghost","namespace":"shop","quotaName":"q","hard":{"pods":"10"}}`,
		`{"cluster":"alpha","namespace":"Bad_NS","quotaName":"q","hard":{"pods":"10"}}`,
		`{"cluster":"alpha","namespace":"shop","quotaName":"Bad_Name","hard":{"pods":"10"}}`,
		`{"cluster":"alpha","namespace":"shop","quotaName":"q","hard":{"pods":"ten"}}`,
		`{"cluster":"alpha","namespace":"shop","quotaName":"q","hard":{}}`,
	} {
		if rec := doJSON(gw, sessionRequestAs("POST", "/api/quota-requests", "bob@example.com", body)); rec.Code != 400 {
			t.Fatalf("validation %s: code = %d", body, rec.Code)
		}
	}

	// bob asks; the row is pending and attributed to him.
	rec := doJSON(gw, sessionRequestAs("POST", "/api/quota-requests", "bob@example.com",
		`{"cluster":"alpha","namespace":"shop","quotaName":"team-quota","hard":{"requests.cpu":"8","limits.memory":"16Gi"},"reason":"launch week"}`))
	if rec.Code != 201 {
		t.Fatalf("create code = %d body = %s", rec.Code, rec.Body.String())
	}
	req := decodeQuotaRequest(t, rec)
	if req.Status != quotaStatusPending || req.Requester != "bob@example.com" || req.Hard["requests.cpu"] != "8" {
		t.Fatalf("unexpected request: %+v", req)
	}
	// A second pending ask for the same quota is a conflict, not a queue dup.
	if dup := doJSON(gw, sessionRequestAs("POST", "/api/quota-requests", "bob@example.com",
		`{"cluster":"alpha","namespace":"shop","quotaName":"team-quota","hard":{"pods":"50"}}`)); dup.Code != 409 {
		t.Fatalf("duplicate code = %d", dup.Code)
	}

	// Listing: bob sees only his own; alice (admin) sees the queue.
	rec = doJSON(gw, sessionRequestAs("GET", "/api/quota-requests", "bob@example.com", ""))
	var list struct {
		Username string         `json:"username"`
		Admin    bool           `json:"admin"`
		Requests []QuotaRequest `json:"requests"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if list.Admin || len(list.Requests) != 1 || list.Requests[0].ID != req.ID {
		t.Fatalf("bob list = %+v", list)
	}
	rec = doJSON(gw, sessionRequestAs("GET", "/api/quota-requests", "alice@example.com", ""))
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if !list.Admin || len(list.Requests) != 1 {
		t.Fatalf("alice list = %+v", list)
	}

	// bob cannot approve his own ask; alice can, and the quota lands in the
	// cluster through the gateway's kubeconfig.
	if rec := doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/quota-requests/%d/approve", req.ID), "bob@example.com", "")); rec.Code != 403 {
		t.Fatalf("self-approve code = %d", rec.Code)
	}
	rec = doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/quota-requests/%d/approve", req.ID), "alice@example.com", `{"comment":"ok for launch"}`))
	if rec.Code != 200 {
		t.Fatalf("approve code = %d body = %s", rec.Code, rec.Body.String())
	}
	approved := decodeQuotaRequest(t, rec)
	if approved.Status != quotaStatusApplied || approved.Reviewer != "alice@example.com" || approved.ReviewComment != "ok for launch" {
		t.Fatalf("approved = %+v", approved)
	}
	quota, err := cs.CoreV1().ResourceQuotas("shop").Get(context.Background(), "team-quota", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("quota not created on approve: %v", err)
	}
	if got := quota.Spec.Hard[corev1.ResourceRequestsCPU]; got.String() != "8" {
		t.Fatalf("requests.cpu = %s", got.String())
	}
	if got := quota.Spec.Hard[corev1.ResourceLimitsMemory]; got.String() != "16Gi" {
		t.Fatalf("limits.memory = %s", got.String())
	}
	// Settled rows are not reviewable again.
	if rec := doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/quota-requests/%d/approve", req.ID), "alice@example.com", "")); rec.Code != 409 {
		t.Fatalf("re-approve code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/quota-requests/%d/reject", req.ID), "alice@example.com", "")); rec.Code != 409 {
		t.Fatalf("reject applied code = %d", rec.Code)
	}

	// Reject path: a fresh ask on another quota, declined with a comment.
	rec = doJSON(gw, sessionRequestAs("POST", "/api/quota-requests", "bob@example.com",
		`{"cluster":"alpha","namespace":"shop","quotaName":"other-quota","hard":{"pods":"200"}}`))
	other := decodeQuotaRequest(t, rec)
	rec = doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/quota-requests/%d/reject", other.ID), "alice@example.com", `{"comment":"too large"}`))
	if rec.Code != 200 {
		t.Fatalf("reject code = %d body = %s", rec.Code, rec.Body.String())
	}
	if rejected := decodeQuotaRequest(t, rec); rejected.Status != quotaStatusRejected || rejected.ReviewComment != "too large" {
		t.Fatalf("rejected = %+v", rejected)
	}
	if _, err := cs.CoreV1().ResourceQuotas("shop").Get(context.Background(), "other-quota", metav1.GetOptions{}); err == nil {
		t.Fatal("rejected request must not create a quota")
	}

	// Cancel path: only the requester (or an admin) may withdraw a pending ask.
	rec = doJSON(gw, sessionRequestAs("POST", "/api/quota-requests", "bob@example.com",
		`{"cluster":"alpha","namespace":"shop","quotaName":"cancel-me","hard":{"pods":"5"}}`))
	cancelled := decodeQuotaRequest(t, rec)
	if rec := doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/quota-requests/%d/cancel", cancelled.ID), "carol@example.com", "")); rec.Code != 409 {
		t.Fatalf("foreign cancel code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/quota-requests/%d/cancel", cancelled.ID), "bob@example.com", "")); rec.Code != 200 {
		t.Fatalf("cancel code = %d body = %s", rec.Code, rec.Body.String())
	}
	// Unknown ids are 404 on every action.
	for _, action := range []string{"approve", "reject", "cancel"} {
		if rec := doJSON(gw, sessionRequestAs("POST", "/api/quota-requests/9999/"+action, "alice@example.com", "")); rec.Code != 404 {
			t.Fatalf("unknown %s code = %d", action, rec.Code)
		}
	}
}

func TestQuotaApproveMergesExisting(t *testing.T) {
	gw, _, _, cs := quotaAPITest(t)
	// An existing quota with entries the ask does not mention: approval must
	// merge, never replace.
	_, err := cs.CoreV1().ResourceQuotas("shop").Create(context.Background(), &corev1.ResourceQuota{
		ObjectMeta: metav1.ObjectMeta{Name: "team-quota", Namespace: "shop"},
		Spec: corev1.ResourceQuotaSpec{Hard: corev1.ResourceList{
			corev1.ResourceRequestsCPU: resource.MustParse("2"),
			corev1.ResourcePods:        resource.MustParse("10"),
		}},
	}, metav1.CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	rec := doJSON(gw, sessionRequestAs("POST", "/api/quota-requests", "bob@example.com",
		`{"cluster":"alpha","namespace":"shop","quotaName":"team-quota","hard":{"requests.cpu":"8"}}`))
	req := decodeQuotaRequest(t, rec)
	if rec := doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/quota-requests/%d/approve", req.ID), "alice@example.com", "")); rec.Code != 200 {
		t.Fatalf("approve code = %d body = %s", rec.Code, rec.Body.String())
	}
	quota, err := cs.CoreV1().ResourceQuotas("shop").Get(context.Background(), "team-quota", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if got := quota.Spec.Hard[corev1.ResourceRequestsCPU]; got.String() != "8" {
		t.Fatalf("requests.cpu = %s, want 8", got.String())
	}
	if got := quota.Spec.Hard[corev1.ResourcePods]; got.String() != "10" {
		t.Fatalf("pods = %s, want the untouched 10", got.String())
	}
}

func TestQuotaApproveFailureRetryable(t *testing.T) {
	gw, sup, _, cs := quotaAPITest(t)
	rec := doJSON(gw, sessionRequestAs("POST", "/api/quota-requests", "bob@example.com",
		`{"cluster":"alpha","namespace":"shop","quotaName":"team-quota","hard":{"pods":"20"}}`))
	req := decodeQuotaRequest(t, rec)

	// An unreachable cluster must not lose the decision: the row records
	// failed + the error, and stays retryable.
	sup.kubeClient = func(rec ClusterRecord) (kubernetes.Interface, error) {
		return nil, fmt.Errorf("cluster unreachable")
	}
	rec = doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/quota-requests/%d/approve", req.ID), "alice@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("failed-apply code = %d body = %s", rec.Code, rec.Body.String())
	}
	failed := decodeQuotaRequest(t, rec)
	if failed.Status != quotaStatusFailed || !strings.Contains(failed.ApplyError, "cluster unreachable") {
		t.Fatalf("failed = %+v", failed)
	}
	// Retry once the cluster is back: the same row converges to applied.
	sup.kubeClient = func(rec ClusterRecord) (kubernetes.Interface, error) { return cs, nil }
	rec = doJSON(gw, sessionRequestAs("POST", fmt.Sprintf("/api/quota-requests/%d/approve", req.ID), "alice@example.com", ""))
	if rec.Code != 200 {
		t.Fatalf("retry code = %d body = %s", rec.Code, rec.Body.String())
	}
	if retried := decodeQuotaRequest(t, rec); retried.Status != quotaStatusApplied || retried.ApplyError != "" {
		t.Fatalf("retried = %+v", retried)
	}
	if _, err := cs.CoreV1().ResourceQuotas("shop").Get(context.Background(), "team-quota", metav1.GetOptions{}); err != nil {
		t.Fatalf("quota not created on retry: %v", err)
	}
}
