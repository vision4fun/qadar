package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// Namespace quota expansion API, consumed by the capacity page's quota panel:
//
//	GET  /api/quota-requests                  → own requests (admins: all)
//	POST /api/quota-requests                  → ask for larger hard limits
//	POST /api/quota-requests/<id>/approve     → super admin; writes the quota
//	POST /api/quota-requests/<id>/reject      → super admin
//	POST /api/quota-requests/<id>/cancel      → requester (or super admin)
//
// Reading quotas and namespaces stays with the child's RBAC-honest API; this
// surface only owns the ask/review workflow. Approval applies the change with
// the gateway's own kubeconfig — the requester's edit role deliberately
// excludes resourcequotas writes, which is exactly why the workflow exists.

func (g *gateway) serveQuotaAPI(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if path == "/api/quota-requests" {
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleListQuotaRequests(w, r)
		case http.MethodPost:
			g.handleCreateQuotaRequest(w, r)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
		return
	}
	rest := strings.TrimPrefix(path, "/api/quota-requests/")
	segs := strings.Split(rest, "/")
	id, err := strconv.ParseInt(segs[0], 10, 64)
	if err != nil || id <= 0 {
		http.Error(w, "invalid request id", http.StatusBadRequest)
		return
	}
	if len(segs) != 2 || r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}
	switch segs[1] {
	case "approve":
		g.handleReviewQuotaRequest(w, r, id, true)
	case "reject":
		g.handleReviewQuotaRequest(w, r, id, false)
	case "cancel":
		g.handleCancelQuotaRequest(w, r, id)
	default:
		http.NotFound(w, r)
	}
}

// quotaSession resolves the caller or answers 401 (the shared unauthenticated
// shape). Every quota route requires a login; management routes additionally
// go through authorizedWrite.
func (g *gateway) quotaSession(w http.ResponseWriter, r *http.Request) *pkgauth.User {
	session := pkgauth.ParseSessionCookie(r, g.secret)
	if session == nil || session.User == nil {
		g.unauthenticated(w, r)
		return nil
	}
	return session.User
}

// handleListQuotaRequests reports the caller's own requests; super admins get
// the full review queue. The username/admin flags let the panel split "mine"
// from "to review" without a second round trip.
func (g *gateway) handleListQuotaRequests(w http.ResponseWriter, r *http.Request) {
	user := g.quotaSession(w, r)
	if user == nil {
		return
	}
	isAdmin, err := g.sup.repo.IsAdmin(user.Username)
	if err != nil {
		http.Error(w, "admin check failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	filter := user.Username
	if isAdmin {
		filter = ""
	}
	requests, err := g.sup.repo.ListQuotaRequests(filter)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"username": user.Username, "admin": isAdmin, "requests": requests,
	})
}

// quotaHardLimit caps one request's hard map — a ResourceQuota with dozens of
// entries is already exotic; this keeps bodies and review rows bounded.
const quotaHardLimit = 32

func (g *gateway) handleCreateQuotaRequest(w http.ResponseWriter, r *http.Request) {
	user := g.quotaSession(w, r)
	if user == nil {
		return
	}
	var req struct {
		Cluster   string            `json:"cluster"`
		Namespace string            `json:"namespace"`
		QuotaName string            `json:"quotaName"`
		Hard      map[string]string `json:"hard"`
		Reason    string            `json:"reason"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return
	}
	cluster := strings.TrimSpace(req.Cluster)
	ns := strings.TrimSpace(req.Namespace)
	if msg := g.validateGrantTarget(cluster, ns); msg != "" {
		http.Error(w, msg, http.StatusBadRequest)
		return
	}
	quotaName := strings.TrimSpace(req.QuotaName)
	if !namespaceNameRE.MatchString(quotaName) {
		http.Error(w, "quota name must be a DNS-1123 label (lowercase letters, digits, hyphens)", http.StatusBadRequest)
		return
	}
	if len(req.Hard) == 0 || len(req.Hard) > quotaHardLimit {
		http.Error(w, fmt.Sprintf("hard must carry 1-%d resource entries", quotaHardLimit), http.StatusBadRequest)
		return
	}
	hard := make(map[string]string, len(req.Hard))
	for name, value := range req.Hard {
		name = strings.TrimSpace(name)
		value = strings.TrimSpace(value)
		if name == "" || strings.ContainsAny(name, " \t\r\n") {
			http.Error(w, "invalid resource name in hard", http.StatusBadRequest)
			return
		}
		if _, err := resource.ParseQuantity(value); err != nil {
			http.Error(w, "invalid quantity for "+name+": "+value, http.StatusBadRequest)
			return
		}
		hard[name] = value
	}
	reason := strings.TrimSpace(req.Reason)
	if len(reason) > 2000 {
		http.Error(w, "reason is too long (max 2000 characters)", http.StatusBadRequest)
		return
	}
	// Asking requires reach on the namespace: an effective grant (project or
	// direct) or super admin. The same EffectiveGrants the RBAC sync uses, so
	// the workflow can never outrun the authorization model.
	isAdmin, err := g.sup.repo.IsAdmin(user.Username)
	if err != nil {
		http.Error(w, "admin check failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if !isAdmin {
		grants, err := g.sup.repo.EffectiveGrants(cluster)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		allowed := false
		for _, gr := range grants {
			if gr.Username == user.Username && gr.Namespace == ns {
				allowed = true
				break
			}
		}
		if !allowed {
			http.Error(w, "no grant on namespace "+cluster+"/"+ns, http.StatusForbidden)
			return
		}
	}
	created, err := g.sup.repo.CreateQuotaRequest(QuotaRequest{
		Cluster: cluster, Namespace: ns, QuotaName: quotaName,
		Requester: user.Username, Hard: hard, Reason: reason,
	})
	if err != nil {
		if strings.Contains(err.Error(), "duplicate") {
			http.Error(w, "a pending request already exists for this quota", http.StatusConflict)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

// decodeReviewComment reads the optional {"comment"} body of a review call.
// An empty body is fine — comments are optional on both decisions.
func decodeReviewComment(w http.ResponseWriter, r *http.Request) (string, bool) {
	var req struct {
		Comment string `json:"comment"`
	}
	if r.Body == nil || r.ContentLength == 0 {
		return "", true
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return "", false
	}
	comment := strings.TrimSpace(req.Comment)
	if len(comment) > 2000 {
		http.Error(w, "comment is too long (max 2000 characters)", http.StatusBadRequest)
		return "", false
	}
	return comment, true
}

// handleReviewQuotaRequest is the admin decision path. Approving applies the
// requested hard limits to the cluster immediately (merge into the existing
// quota, create when missing) and records applied/failed; a failed apply stays
// retryable. Rejecting only records the decision.
func (g *gateway) handleReviewQuotaRequest(w http.ResponseWriter, r *http.Request, id int64, approve bool) {
	if !g.authorizedWrite(w, r) {
		return
	}
	comment, ok := decodeReviewComment(w, r)
	if !ok {
		return
	}
	reviewer := g.quotaSession(w, r)
	if reviewer == nil {
		return
	}
	req, err := g.sup.repo.GetQuotaRequest(id)
	if err != nil {
		grantStoreError(w, err, "quota request", strconv.FormatInt(id, 10))
		return
	}
	reviewable := req.Status == quotaStatusPending || (approve && req.Status == quotaStatusFailed)
	if !reviewable {
		http.Error(w, "request is already "+req.Status, http.StatusConflict)
		return
	}
	status, applyError := quotaStatusRejected, ""
	if approve {
		status = quotaStatusApplied
		if err := g.applyQuotaRequest(req); err != nil {
			status, applyError = quotaStatusFailed, err.Error()
		}
	}
	if err := g.sup.repo.ReviewQuotaRequest(id, status, reviewer.Username, comment, applyError); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			http.Error(w, "request was reviewed concurrently", http.StatusConflict)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	updated, err := g.sup.repo.GetQuotaRequest(id)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (g *gateway) handleCancelQuotaRequest(w http.ResponseWriter, r *http.Request, id int64) {
	user := g.quotaSession(w, r)
	if user == nil {
		return
	}
	isAdmin, err := g.sup.repo.IsAdmin(user.Username)
	if err != nil {
		http.Error(w, "admin check failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if _, err := g.sup.repo.GetQuotaRequest(id); err != nil {
		grantStoreError(w, err, "quota request", strconv.FormatInt(id, 10))
		return
	}
	if err := g.sup.repo.CancelQuotaRequest(id, user.Username, isAdmin); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			http.Error(w, "only your own pending requests can be cancelled", http.StatusConflict)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"cancelled": id})
}

// applyQuotaRequest writes the requested hard limits through the gateway's
// own kubeconfig: merge into the named quota when it exists, create it when
// missing (the panel offers quota creation for namespaces without one).
// Existing entries the request does not mention are preserved.
func (g *gateway) applyQuotaRequest(req QuotaRequest) error {
	recs, err := g.sup.repo.ListClusters()
	if err != nil {
		return err
	}
	var rec *ClusterRecord
	for i := range recs {
		if recs[i].Name == req.Cluster {
			rec = &recs[i]
			break
		}
	}
	if rec == nil {
		return fmt.Errorf("unknown cluster: %s", req.Cluster)
	}
	client, err := g.sup.kubeClient(*rec)
	if err != nil {
		return err
	}
	hard := corev1.ResourceList{}
	for name, value := range req.Hard {
		hard[corev1.ResourceName(name)] = resource.MustParse(value)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	quotas := client.CoreV1().ResourceQuotas(req.Namespace)
	existing, err := quotas.Get(ctx, req.QuotaName, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		_, err = quotas.Create(ctx, &corev1.ResourceQuota{
			ObjectMeta: metav1.ObjectMeta{
				Name:      req.QuotaName,
				Namespace: req.Namespace,
				Labels:    map[string]string{"app.kubernetes.io/managed-by": "radar-multicluster"},
			},
			Spec: corev1.ResourceQuotaSpec{Hard: hard},
		}, metav1.CreateOptions{})
		return err
	}
	if err != nil {
		return err
	}
	if existing.Spec.Hard == nil {
		existing.Spec.Hard = corev1.ResourceList{}
	}
	for name, quantity := range hard {
		existing.Spec.Hard[name] = quantity
	}
	_, err = quotas.Update(ctx, existing, metav1.UpdateOptions{})
	return err
}
