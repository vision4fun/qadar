package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// Production write approvals (gateway_apply_requests.go). A Tier-1 write
// (REST apply / resource PUT / resource DELETE) aimed at a dual-confirmation
// production cluster is recorded verbatim at the gateway's proxy boundary
// instead of being forwarded; a DIFFERENT authorized user approves, and the
// approval replays the stored request byte-for-byte under the requester's
// current identity. The row is the
// audit trail: who asked, who decided, what was replayed.
const (
	applyStatusPending   = "pending"   // awaiting a second person's review
	applyStatusExecuting = "executing" // 已认领，不允许其他审批者执行
	applyStatusUnknown   = "unknown"   // 结果待核对，不允许重放
	applyStatusApplied   = "applied"   // approved and replayed successfully
	applyStatusRejected  = "rejected"  // declined by a reviewer
	applyStatusFailed    = "failed"    // 明确未完成；同一申请单不可重放
	applyStatusCancelled = "cancelled" // withdrawn by the requester (or an admin)
)

// Write-protection policies on a production cluster (ClusterRecord.ConfirmPolicy).
const (
	confirmPolicyConfirm = "confirm" // UI-level second confirmation by the operator
	confirmPolicyDual    = "dual"    // server-enforced two-person approval
)

// ApplyRequest is one recorded write. Method/Path/Query/ContentType/Body are
// the verbatim request the gateway held back; replay reconstructs it exactly.
// Namespaces lists the target namespaces extracted at interception time (""
// marks a cluster-scoped or namespace-less target, which only a super admin
// may review); Summary is the human-readable target line for the queue.
type ApplyRequest struct {
	ID            int64      `json:"id"`
	Cluster       string     `json:"cluster"`
	Requester     string     `json:"requester"`
	Method        string     `json:"method"`
	Path          string     `json:"path"`
	Query         string     `json:"query,omitempty"`
	ContentType   string     `json:"contentType,omitempty"`
	Body          string     `json:"body,omitempty"`
	Namespaces    []string   `json:"namespaces"`
	Summary       string     `json:"summary"`
	Status        string     `json:"status"`
	Reviewer      string     `json:"reviewer,omitempty"`
	ReviewComment string     `json:"reviewComment,omitempty"`
	ApplyError    string     `json:"applyError,omitempty"`
	CreatedAt     time.Time  `json:"createdAt"`
	ReviewedAt    *time.Time `json:"reviewedAt,omitempty"`
}

// CreateApplyRequest inserts a pending request and returns it with the
// database-assigned id/created_at. The partial unique index allows only one
// pending row per identical ask (cluster, requester, method, path, query,
// body hash); a repeated submission returns the EXISTING pending row so the
// caller keeps the same approval handle instead of queueing duplicates.
func (s *pgStore) CreateApplyRequest(req ApplyRequest) (ApplyRequest, error) {
	sum := sha256.Sum256([]byte(req.Body))
	hash := hex.EncodeToString(sum[:])
	namespaces, err := json.Marshal(req.Namespaces)
	if err != nil {
		return req, err
	}
	req.Status = applyStatusPending
	err = s.db.QueryRow(
		`INSERT INTO radar_mc_apply_requests
		 (cluster, requester, method, path, query, content_type, body, body_hash, namespaces, summary)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
		 ON CONFLICT DO NOTHING RETURNING id, created_at`,
		req.Cluster, req.Requester, req.Method, req.Path, req.Query, req.ContentType,
		req.Body, hash, string(namespaces), req.Summary,
	).Scan(&req.ID, &req.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		// Identical ask already pending: hand back the existing row.
		row := s.db.QueryRow(
			`SELECT id, cluster, requester, method, path, query, content_type, body, namespaces,
			        summary, status, reviewer, review_comment, apply_error, created_at, reviewed_at
			 FROM radar_mc_apply_requests
			 WHERE cluster = $1 AND requester = $2 AND method = $3 AND path = $4
			   AND query = $5 AND body_hash = $6 AND status = 'pending'`,
			req.Cluster, req.Requester, req.Method, req.Path, req.Query, hash)
		return scanApplyRequest(row)
	}
	return req, err
}

// ListApplyRequests returns requests newest first. An empty requester lists
// everything (the review queue); otherwise only that user's own asks. The
// API layer widens non-admin visibility to rows they may review.
func (s *pgStore) ListApplyRequests(requester string) ([]ApplyRequest, error) {
	rows, err := s.db.Query(
		`SELECT id, cluster, requester, method, path, query, content_type, body, namespaces,
		        summary, status, reviewer, review_comment, apply_error, created_at, reviewed_at
		 FROM radar_mc_apply_requests
		 WHERE $1 = '' OR requester = $1
		 ORDER BY created_at DESC, id DESC`, requester)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ApplyRequest{}
	for rows.Next() {
		req, err := scanApplyRequest(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, req)
	}
	return out, rows.Err()
}

// GetApplyRequest loads one request; sql.ErrNoRows means unknown id.
func (s *pgStore) GetApplyRequest(id int64) (ApplyRequest, error) {
	row := s.db.QueryRow(
		`SELECT id, cluster, requester, method, path, query, content_type, body, namespaces,
		        summary, status, reviewer, review_comment, apply_error, created_at, reviewed_at
		 FROM radar_mc_apply_requests WHERE id = $1`, id)
	return scanApplyRequest(row)
}

// 认领和撤销竞争同一个 pending 条件；只有认领成功方可以开始执行。
func (s *pgStore) DecideApplyRequest(id int64, status, reviewer, comment string) error {
	if status != applyStatusExecuting && status != applyStatusRejected {
		return fmt.Errorf("invalid approval decision: %s", status)
	}
	return applyTransitionResult(s.db.Exec(`UPDATE radar_mc_apply_requests
		 SET status = $2, reviewer = $3, review_comment = $4, reviewed_at = now()
		 WHERE id = $1 AND status = 'pending' AND requester <> $3`, id, status, reviewer, comment))
}

func (s *pgStore) FinishApplyRequest(id int64, status, applyError string) error {
	if status != applyStatusApplied && status != applyStatusFailed && status != applyStatusUnknown {
		return fmt.Errorf("invalid approval result: %s", status)
	}
	return applyTransitionResult(s.db.Exec(`UPDATE radar_mc_apply_requests SET status = $2, apply_error = $3
		 WHERE id = $1 AND status = 'executing'`, id, status, applyError))
}

func applyTransitionResult(res sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err == nil && n == 0 {
		return sql.ErrNoRows
	}
	return err
}

// CancelApplyRequest withdraws a pending request. The requester may cancel
// their own; admins may cancel any. Non-pending rows are left untouched
// (sql.ErrNoRows → 409).
func (s *pgStore) CancelApplyRequest(id int64, username string, isAdmin bool) error {
	res, err := s.db.Exec(
		`UPDATE radar_mc_apply_requests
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

// applyScanner abstracts *sql.Row / *sql.Rows for the shared column layout.
type applyScanner interface {
	Scan(dest ...any) error
}

func scanApplyRequest(row applyScanner) (ApplyRequest, error) {
	var req ApplyRequest
	var namespaces string
	err := row.Scan(&req.ID, &req.Cluster, &req.Requester, &req.Method, &req.Path, &req.Query,
		&req.ContentType, &req.Body, &namespaces, &req.Summary, &req.Status, &req.Reviewer,
		&req.ReviewComment, &req.ApplyError, &req.CreatedAt, &req.ReviewedAt)
	if err != nil {
		return req, err
	}
	if err := json.Unmarshal([]byte(namespaces), &req.Namespaces); err != nil {
		return req, err
	}
	// 超过执行预算仍未写回结果（例如网关退出），只展示待核对，不接管或重试。
	if req.Status == applyStatusExecuting && req.ReviewedAt != nil && time.Since(*req.ReviewedAt) > 2*applyExecutionTimeout {
		req.Status = applyStatusUnknown
		req.ApplyError = "Execution result was not recorded; inspect the resource before submitting again."
	}
	return req, nil
}
