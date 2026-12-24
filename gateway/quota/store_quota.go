package main

import (
	"database/sql"
	"encoding/json"
	"time"
)

// Namespace ResourceQuota expansion requests (gateway_quota.go). A user who
// holds a grant on a namespace asks for larger hard limits; a super admin
// approves, and the approval writes the ResourceQuota through the gateway's
// own kubeconfig (the requester's RBAC deliberately cannot change quotas).
// The row is the audit trail: who asked, who decided, what was applied.
const (
	quotaStatusPending   = "pending"   // awaiting review
	quotaStatusApplied   = "applied"   // approved and written to the cluster
	quotaStatusRejected  = "rejected"  // declined by an admin
	quotaStatusFailed    = "failed"    // approved but the cluster write failed; retryable
	quotaStatusCancelled = "cancelled" // withdrawn by the requester (or an admin)
)

// QuotaRequest is one expansion ask. Hard carries the desired spec.hard
// entries (resource name → quantity string); approving merges them into the
// target quota, creating the quota when it does not exist yet.
type QuotaRequest struct {
	ID            int64             `json:"id"`
	Cluster       string            `json:"cluster"`
	Namespace     string            `json:"namespace"`
	QuotaName     string            `json:"quotaName"`
	Requester     string            `json:"requester"`
	Hard          map[string]string `json:"hard"`
	Reason        string            `json:"reason,omitempty"`
	Status        string            `json:"status"`
	Reviewer      string            `json:"reviewer,omitempty"`
	ReviewComment string            `json:"reviewComment,omitempty"`
	ApplyError    string            `json:"applyError,omitempty"`
	CreatedAt     time.Time         `json:"createdAt"`
	ReviewedAt    *time.Time        `json:"reviewedAt,omitempty"`
}

// CreateQuotaRequest inserts a pending request and returns it with the
// database-assigned id/created_at. The partial unique index allows only one
// pending request per (cluster, namespace, quota_name); a second ask surfaces
// as "duplicate key" — mapped to 409 by the API.
func (s *pgStore) CreateQuotaRequest(req QuotaRequest) (QuotaRequest, error) {
	hard, err := json.Marshal(req.Hard)
	if err != nil {
		return req, err
	}
	err = s.db.QueryRow(
		`INSERT INTO radar_mc_quota_requests (cluster, namespace, quota_name, requester, hard, reason)
		 VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, created_at`,
		req.Cluster, req.Namespace, req.QuotaName, req.Requester, string(hard), req.Reason,
	).Scan(&req.ID, &req.CreatedAt)
	req.Status = quotaStatusPending
	return req, err
}

// ListQuotaRequests returns requests newest first. An empty requester lists
// everything (the admin review queue); otherwise only that user's own asks.
func (s *pgStore) ListQuotaRequests(requester string) ([]QuotaRequest, error) {
	rows, err := s.db.Query(
		`SELECT id, cluster, namespace, quota_name, requester, hard, reason, status,
		        reviewer, review_comment, apply_error, created_at, reviewed_at
		 FROM radar_mc_quota_requests
		 WHERE $1 = '' OR requester = $1
		 ORDER BY created_at DESC, id DESC`, requester)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []QuotaRequest{}
	for rows.Next() {
		req, err := scanQuotaRequest(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, req)
	}
	return out, rows.Err()
}

// GetQuotaRequest loads one request; sql.ErrNoRows means unknown id.
func (s *pgStore) GetQuotaRequest(id int64) (QuotaRequest, error) {
	row := s.db.QueryRow(
		`SELECT id, cluster, namespace, quota_name, requester, hard, reason, status,
		        reviewer, review_comment, apply_error, created_at, reviewed_at
		 FROM radar_mc_quota_requests WHERE id = $1`, id)
	return scanQuotaRequest(row)
}

// ReviewQuotaRequest records an admin decision. Only pending or failed rows
// are reviewable (failed = retry the cluster write); anything else returns
// sql.ErrNoRows so the API can answer 409 instead of clobbering history.
func (s *pgStore) ReviewQuotaRequest(id int64, status, reviewer, comment, applyError string) error {
	res, err := s.db.Exec(
		`UPDATE radar_mc_quota_requests
		 SET status = $2, reviewer = $3, review_comment = $4, apply_error = $5, reviewed_at = now()
		 WHERE id = $1 AND status IN ('pending','failed')`,
		id, status, reviewer, comment, applyError)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// CancelQuotaRequest withdraws a pending request. The requester may cancel
// their own; admins may cancel any. Non-pending rows are left untouched
// (sql.ErrNoRows → 409).
func (s *pgStore) CancelQuotaRequest(id int64, username string, isAdmin bool) error {
	res, err := s.db.Exec(
		`UPDATE radar_mc_quota_requests
		 SET status = 'cancelled', reviewer = $2, reviewed_at = now()
		 WHERE id = $1 AND status = 'pending' AND (requester = $2 OR $3)`,
		id, username, isAdmin)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// quotaScanner abstracts *sql.Row / *sql.Rows for the shared column layout.
type quotaScanner interface {
	Scan(dest ...any) error
}

func scanQuotaRequest(row quotaScanner) (QuotaRequest, error) {
	var req QuotaRequest
	var hard string
	err := row.Scan(&req.ID, &req.Cluster, &req.Namespace, &req.QuotaName, &req.Requester,
		&hard, &req.Reason, &req.Status, &req.Reviewer, &req.ReviewComment, &req.ApplyError,
		&req.CreatedAt, &req.ReviewedAt)
	if err != nil {
		return req, err
	}
	if err := json.Unmarshal([]byte(hard), &req.Hard); err != nil {
		return req, err
	}
	return req, nil
}
