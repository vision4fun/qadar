package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
	"sigs.k8s.io/yaml"
)

// Production write approvals, consumed by the approval queue panel:
//
//	GET  /api/apply-requests                  → own asks + rows the caller may
//	                                            review (admins: everything)
//	POST /api/apply-requests/<id>/approve     → a DIFFERENT user with ops on
//	                                            every target namespace; replays
//	                                            the recorded write as themselves
//	POST /api/apply-requests/<id>/reject      → same reviewer gate
//	POST /api/apply-requests/<id>/cancel      → requester (or super admin)
//
// Tier-1 scope: the REST write paths whose bodies are self-contained and
// whose reviewed-version guards are not bound to the requesting user —
// POST /api/resources/apply (non-dry-run) and PUT/DELETE
// /api/resources/{kind}/{namespace}/{name}. Streaming/action writes and MCP
// mutations (confirmation tokens bind the caller) are out of scope.
//
// Interception happens in serveCluster BEFORE forwarding: on a production
// cluster with the "dual" policy the request is recorded verbatim and
// answered 403 {code:"approval_required", requestId}. Approval reconstructs
// the request against the child's loopback port under the REVIEWER's
// identity headers — no Origin (the child's same-site check passes), no
// cookies, and the child's RBAC/impersonation decides honestly. The "confirm"
// policy is UI-level only and never intercepts here.

// applyBodyLimit caps a recorded write body — generous for multi-document
// YAML, bounded so the approval table cannot be used as bulk storage.
const applyBodyLimit = 1 << 20

// interceptProductionWrite holds back Tier-1 writes to dual-confirmation
// production clusters. Returns true when the request was answered here and
// must not be forwarded. Fail-closed: a body that cannot be read or recorded
// is refused, never passed through.
func (g *gateway) interceptProductionWrite(w http.ResponseWriter, r *http.Request, c *child, user *pkgauth.User) bool {
	c.mu.Lock()
	production, policy := c.production, c.confirmPolicy
	c.mu.Unlock()
	if !production || policy != confirmPolicyDual || !isTier1Write(r, c.base) {
		return false
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, applyBodyLimit+1))
	if err != nil {
		http.Error(w, "read request body: "+err.Error(), http.StatusBadRequest)
		return true
	}
	if len(body) > applyBodyLimit {
		http.Error(w, "request body too large for approval recording", http.StatusRequestEntityTooLarge)
		return true
	}
	namespaces, summary := applyTargets(r.Method, r.URL.Path, c.base, body)
	created, err := g.sup.repo.CreateApplyRequest(ApplyRequest{
		Cluster: c.name, Requester: user.Username, Method: r.Method,
		Path: r.URL.Path, Query: r.URL.RawQuery, ContentType: r.Header.Get("Content-Type"),
		Body: string(body), Namespaces: namespaces, Summary: summary,
	})
	if err != nil {
		http.Error(w, "record approval request: "+err.Error(), http.StatusInternalServerError)
		return true
	}
	writeJSON(w, http.StatusForbidden, map[string]any{
		"error":     fmt.Sprintf("write held for two-person approval (request #%d) — another authorized operator must approve it in the Approvals panel on the Home page", created.ID),
		"code":      "approval_required",
		"requestId": created.ID,
		"cluster":   c.name,
		"summary":   summary,
	})
	return true
}

// isTier1Write recognizes the self-contained REST write paths. Dry-run
// previews stay interactive (they mutate nothing); everything else under
// /api/ (actions, scale, exec, port-forward, MCP) is outside Tier 1.
func isTier1Write(r *http.Request, base string) bool {
	p := strings.TrimPrefix(r.URL.Path, base)
	switch r.Method {
	case http.MethodPost:
		return p == "/api/resources/apply" && r.URL.Query().Get("dryRun") != "true"
	case http.MethodPut, http.MethodDelete:
		rest := strings.TrimPrefix(p, "/api/resources/")
		return rest != p && strings.Count(rest, "/") == 2
	}
	return false
}

// yamlDocSeparator splits multi-document YAML the way kubectl does.
var yamlDocSeparator = regexp.MustCompile(`(?m)^---[ \t]*$`)

// applyTargets extracts the review scope from a recorded write: the target
// namespaces ("" marks cluster-scoped or namespace-less targets, which only
// a super admin may review) and a human-readable summary for the queue.
// Unparseable apply bodies fail closed to super-admin-only review — the
// child will reject them on replay anyway, but the queue stays honest.
func applyTargets(method, path, base string, body []byte) ([]string, string) {
	if method == http.MethodPost {
		nsSet := map[string]bool{}
		var targets []string
		for _, doc := range yamlDocSeparator.Split(string(body), -1) {
			if strings.TrimSpace(doc) == "" {
				continue
			}
			var meta struct {
				Kind     string `json:"kind"`
				Metadata struct {
					Name      string `json:"name"`
					Namespace string `json:"namespace"`
				} `json:"metadata"`
			}
			if err := yaml.Unmarshal([]byte(doc), &meta); err != nil || meta.Kind == "" {
				return []string{""}, "apply (unrecognized YAML — super-admin review only)"
			}
			nsSet[meta.Metadata.Namespace] = true
			targets = append(targets, applyTargetLine(meta.Kind, meta.Metadata.Namespace, meta.Metadata.Name))
		}
		if len(targets) == 0 {
			return []string{""}, "apply (empty body)"
		}
		namespaces := make([]string, 0, len(nsSet))
		for ns := range nsSet {
			namespaces = append(namespaces, ns)
		}
		sort.Strings(namespaces)
		return namespaces, applySummarize("apply", targets)
	}
	segs := strings.Split(strings.TrimPrefix(path, base+"/api/resources/"), "/")
	kind, ns, name := segs[0], segs[1], segs[2]
	if ns == "_" { // the child's cluster-scoped placeholder
		ns = ""
	}
	return []string{ns}, method + " " + applyTargetLine(kind, ns, name)
}

func applyTargetLine(kind, ns, name string) string {
	if ns == "" {
		return kind + " " + name + " (cluster-scoped)"
	}
	return kind + " " + ns + "/" + name
}

func applySummarize(verb string, targets []string) string {
	const maxShown = 3
	shown := targets
	if len(shown) > maxShown {
		shown = shown[:maxShown]
	}
	out := verb + " " + strings.Join(shown, ", ")
	if len(targets) > maxShown {
		out += fmt.Sprintf(" (+%d more)", len(targets)-maxShown)
	}
	return out
}

func (g *gateway) serveApplyRequestsAPI(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if path == "/api/apply-requests" {
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleListApplyRequests(w, r)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
		return
	}
	rest := strings.TrimPrefix(path, "/api/apply-requests/")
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
		g.handleReviewApplyRequest(w, r, id, true)
	case "reject":
		g.handleReviewApplyRequest(w, r, id, false)
	case "cancel":
		g.handleCancelApplyRequest(w, r, id)
	default:
		http.NotFound(w, r)
	}
}

// applyReviewGate resolves a same-origin session caller WITHOUT requiring
// super admin: reviewing is open to any second person holding ops on every
// target namespace. The SameSite=Lax session cookie already blocks
// cross-site POSTs; the explicit Origin check mirrors authorizedWrite.
func (g *gateway) applyReviewGate(w http.ResponseWriter, r *http.Request) *pkgauth.User {
	if origin := r.Header.Get("Origin"); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || u.Host != r.Host {
			http.Error(w, "cross-origin request rejected", http.StatusForbidden)
			return nil
		}
	}
	return g.quotaSession(w, r)
}

// canReviewApply decides whether user may decide on req: never the
// requester themselves; super admins always; everyone else needs an ops
// effective grant on EVERY target namespace, and cluster-scoped targets
// ("" entry) are super-admin-only.
func (g *gateway) canReviewApply(username string, isAdmin bool, req ApplyRequest, grants []EffectiveGrant) bool {
	if username == req.Requester {
		return false
	}
	if isAdmin {
		return true
	}
	if len(req.Namespaces) == 0 {
		return false
	}
	ops := map[string]bool{}
	for _, gr := range grants {
		if gr.Username == username && gr.Role == roleOps {
			ops[gr.Namespace] = true
		}
	}
	for _, ns := range req.Namespaces {
		if ns == "" || !ops[ns] {
			return false
		}
	}
	return true
}

// handleListApplyRequests reports the caller's own asks plus the rows they
// may review; super admins get the full queue. The username/admin flags let
// the panel split "mine" from "to review" without a second round trip.
func (g *gateway) handleListApplyRequests(w http.ResponseWriter, r *http.Request) {
	user := g.quotaSession(w, r)
	if user == nil {
		return
	}
	isAdmin, err := g.sup.repo.IsAdmin(user.Username)
	if err != nil {
		http.Error(w, "admin check failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	all, err := g.sup.repo.ListApplyRequests("")
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	requests := all
	if !isAdmin {
		// One grants read per cluster, reused across that cluster's rows.
		grantsByCluster := map[string][]EffectiveGrant{}
		requests = []ApplyRequest{}
		for _, req := range all {
			if req.Requester == user.Username {
				requests = append(requests, req)
				continue
			}
			grants, ok := grantsByCluster[req.Cluster]
			if !ok {
				grants, err = g.sup.repo.EffectiveGrants(req.Cluster)
				if err != nil {
					http.Error(w, err.Error(), http.StatusInternalServerError)
					return
				}
				grantsByCluster[req.Cluster] = grants
			}
			if g.canReviewApply(user.Username, false, req, grants) {
				requests = append(requests, req)
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"username": user.Username, "admin": isAdmin, "requests": requests,
	})
}

// handleReviewApplyRequest is the second-person decision path. Approving
// replays the recorded write under the reviewer's own identity immediately
// and records applied/failed; a failed replay stays retryable (the child's
// reviewed-version guard turns drift into a clean 409). Rejecting only
// records the decision.
func (g *gateway) handleReviewApplyRequest(w http.ResponseWriter, r *http.Request, id int64, approve bool) {
	reviewer := g.applyReviewGate(w, r)
	if reviewer == nil {
		return
	}
	comment, ok := decodeReviewComment(w, r)
	if !ok {
		return
	}
	req, err := g.sup.repo.GetApplyRequest(id)
	if err != nil {
		grantStoreError(w, err, "apply request", strconv.FormatInt(id, 10))
		return
	}
	reviewable := req.Status == applyStatusPending || (approve && req.Status == applyStatusFailed)
	if !reviewable {
		http.Error(w, "request is already "+req.Status, http.StatusConflict)
		return
	}
	isAdmin, err := g.sup.repo.IsAdmin(reviewer.Username)
	if err != nil {
		http.Error(w, "admin check failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	grants, err := g.sup.repo.EffectiveGrants(req.Cluster)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if !g.canReviewApply(reviewer.Username, isAdmin, req, grants) {
		http.Error(w, "a different user with ops access to every target namespace must review this request", http.StatusForbidden)
		return
	}
	status, applyError := applyStatusRejected, ""
	if approve {
		status = applyStatusApplied
		if err := g.replayApplyRequest(req, reviewer); err != nil {
			status, applyError = applyStatusFailed, err.Error()
		}
	}
	if err := g.sup.repo.ReviewApplyRequest(id, status, reviewer.Username, comment, applyError); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			http.Error(w, "request was reviewed concurrently", http.StatusConflict)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	updated, err := g.sup.repo.GetApplyRequest(id)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (g *gateway) handleCancelApplyRequest(w http.ResponseWriter, r *http.Request, id int64) {
	user := g.quotaSession(w, r)
	if user == nil {
		return
	}
	isAdmin, err := g.sup.repo.IsAdmin(user.Username)
	if err != nil {
		http.Error(w, "admin check failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if _, err := g.sup.repo.GetApplyRequest(id); err != nil {
		grantStoreError(w, err, "apply request", strconv.FormatInt(id, 10))
		return
	}
	if err := g.sup.repo.CancelApplyRequest(id, user.Username, isAdmin); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			http.Error(w, "only your own pending requests can be cancelled", http.StatusConflict)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"cancelled": id})
}

// replayApplyRequest reconstructs the recorded write against the child's
// loopback port under the reviewer's identity. No Origin header (the child's
// same-site write check admits server-side callers), no cookies, and
// injectIdentity strips any client-supplied identity/Authorization — the
// child impersonates the reviewer, so RBAC stays honest. The reviewed-version
// guard inside the child turns resource drift since recording into a 409.
func (g *gateway) replayApplyRequest(req ApplyRequest, reviewer *pkgauth.User) error {
	c := g.sup.find(req.Cluster)
	if c == nil {
		return fmt.Errorf("cluster %s is not running", req.Cluster)
	}
	target := fmt.Sprintf("http://127.0.0.1:%d%s", c.port, req.Path)
	if req.Query != "" {
		target += "?" + req.Query
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, req.Method, target, strings.NewReader(req.Body))
	if err != nil {
		return err
	}
	if req.ContentType != "" {
		httpReq.Header.Set("Content-Type", req.ContentType)
	}
	injectIdentity(httpReq, reviewer)
	resp, err := http.DefaultClient.Do(httpReq)
	if err != nil {
		return fmt.Errorf("replay to cluster %s: %w", req.Cluster, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 2000))
		return fmt.Errorf("child answered %d: %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	return nil
}
