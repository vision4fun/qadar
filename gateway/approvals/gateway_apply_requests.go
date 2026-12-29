package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/skyhook-io/radar/internal/k8s"
	pkgauth "github.com/skyhook-io/radar/pkg/auth"
	"github.com/skyhook-io/radar/pkg/k8score"
	authv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/client-go/kubernetes"
	"sigs.k8s.io/yaml"
)

// Production write approvals, consumed by the approval queue panel:
//
//	GET  /api/apply-requests                  → own asks + rows the caller may
//	                                            review (admins: everything)
//	POST /api/apply-requests/<id>/approve     → a DIFFERENT user with ops on
//	                                            the target namespace (or an admin
//	                                            for cluster scope); the requester executes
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
// a single write against the child's loopback port as the original requester
// only after the database has claimed the row. The "confirm" policy is UI-only.
const (
	applyBodyLimit        = 1 << 20
	applyExecutionTimeout = 30 * time.Second
)

func dualProduction(c *child) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.production && c.confirmPolicy == confirmPolicyDual
}

// interceptProductionWrite holds back Tier-1 writes to dual-confirmation
// production clusters. Returns true when the request was answered here and
// must not be forwarded. Fail-closed: a body that cannot be read or recorded
// is refused, never passed through.
func (g *gateway) interceptProductionWrite(w http.ResponseWriter, r *http.Request, c *child, user *pkgauth.User) bool {
	if !dualProduction(c) {
		return false
	}
	if r.Header.Get("X-Radar-Bulk-Write") == "true" && strings.HasPrefix(r.URL.Path, c.base+"/api/") {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"code": "bulk_write_unsupported", "error": "Bulk writes are not supported with dual approval; submit each resource separately.",
		})
		return true
	}
	if !isTier1Write(r, c.base) {
		return false
	}
	if !sameApprovalOrigin(r) {
		http.Error(w, "cross-origin request rejected", http.StatusForbidden)
		return true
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
	w.Header().Set("Cache-Control", "no-store")
	req := ApplyRequest{Cluster: c.name, Requester: user.Username, Method: r.Method,
		Path: r.URL.Path, Query: r.URL.RawQuery, ContentType: r.Header.Get("Content-Type"), Body: string(body)}
	if r.URL.RawPath != "" {
		http.Error(w, "use a canonical resource path for production approval", http.StatusBadRequest)
		return true
	}
	target, err := parseApplyTarget(req, c.base)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return true
	}
	cluster := g.clusterRecord(c.name)
	client, ok := g.applyKube(w, c, cluster)
	if !ok || !target.resolve(w, client) || g.authorizeApply(w, r.Context(), c.name, client, target, user.Username) == nil {
		return true
	}
	req.Namespaces, req.Summary = []string{target.namespace}, target.summary(req.Method)
	// 防止卸载后同名重纳管时把旧实例的请求写进新实例的审批队列。
	g.sup.lifecycleMu.Lock()
	if g.sup.find(c.name) != c || c.removing.Load() || !dualProduction(c) {
		g.sup.lifecycleMu.Unlock()
		http.Error(w, "cluster changed during submission", http.StatusConflict)
		return true
	}
	created, err := g.sup.repo.CreateApplyRequest(req)
	g.sup.lifecycleMu.Unlock()
	if err != nil {
		http.Error(w, "record approval request: "+err.Error(), http.StatusInternalServerError)
		return true
	}
	writeJSON(w, http.StatusForbidden, map[string]any{
		"error":     fmt.Sprintf("write held for two-person approval (request #%d) — another authorized operator must approve it in the Approvals panel on the Home page", created.ID),
		"code":      "approval_required",
		"requestId": created.ID,
		"cluster":   c.name,
		"summary":   req.Summary,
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

type applyTarget struct {
	kind, pathKind, namespace, name, apiVersion, group string
	verbs                                              []string
	resource                                           k8score.APIResource
}

func parseApplyTarget(req ApplyRequest, base string) (applyTarget, error) {
	query, err := url.ParseQuery(req.Query)
	if err != nil {
		return applyTarget{}, errors.New("invalid write query")
	}
	var target applyTarget
	switch req.Method {
	case http.MethodPost:
		if req.Path != base+"/api/resources/apply" || query.Get("dryRun") == "true" {
			return target, errors.New("not an approvable apply request")
		}
		switch query.Get("mode") {
		case "", "apply":
			target.verbs = []string{"patch", "create"} // SSA can create a previously absent object.
		case "create":
			target.verbs = []string{"create"}
		default:
			return target, errors.New("mode must be apply or create")
		}
	case http.MethodPut, http.MethodDelete:
		prefix := base + "/api/resources/"
		segs := strings.Split(strings.TrimPrefix(req.Path, prefix), "/")
		if !strings.HasPrefix(req.Path, prefix) || len(segs) != 3 || segs[0] == "" || segs[1] == "" || segs[2] == "" {
			return target, errors.New("approval requires a single named resource")
		}
		target.kind, target.namespace, target.name = segs[0], segs[1], segs[2]
		if target.namespace == "_" {
			target.namespace = ""
		}
		if req.Method == http.MethodDelete {
			target.group, target.verbs = query.Get("group"), []string{"delete"}
			if query.Get("force") == "true" {
				if query.Get("uid") != "" || query.Get("resourceVersion") != "" {
					return target, errors.New("force delete cannot be combined with a version or UID")
				}
				target.verbs = append(target.verbs, "patch")
			}
			return target, nil
		}
		target.pathKind, target.verbs = target.kind, []string{"patch", "create"}
	default:
		return target, errors.New("unsupported approval method")
	}
	docs := k8s.SplitYAMLDocuments(strings.TrimSpace(req.Body))
	if len(docs) != 1 {
		return target, errors.New("dual approval requires exactly one YAML document; submit each resource separately")
	}
	var obj unstructured.Unstructured
	if err := yaml.UnmarshalStrict([]byte(docs[0]), &obj.Object); err != nil {
		return target, errors.New("approval requires valid YAML for one resource")
	}
	if _, list := obj.Object["items"]; obj.GetKind() == "List" || (strings.HasSuffix(obj.GetKind(), "List") && list) {
		return target, errors.New("resource lists are not supported by dual approval; submit each resource separately")
	}
	if obj.GetName() == "" || obj.GetKind() == "" || obj.GetAPIVersion() == "" {
		return target, errors.New("approval requires apiVersion, kind and metadata.name")
	}
	if req.Method == http.MethodPut && (obj.GetName() != target.name || obj.GetNamespace() != target.namespace) {
		return target, errors.New("manifest name and namespace must match the resource path")
	}
	if req.Method == http.MethodPost {
		target.kind, target.namespace, target.name = obj.GetKind(), obj.GetNamespace(), obj.GetName()
	}
	target.apiVersion = obj.GetAPIVersion()
	return target, nil
}

func (t *applyTarget) resolve(w http.ResponseWriter, client kubernetes.Interface) bool {
	discovery, err := k8score.NewResourceDiscovery(client.Discovery())
	if err != nil || discovery.LastRefreshFailed() {
		http.Error(w, "resource discovery unavailable", http.StatusServiceUnavailable)
		return false
	}
	if t.apiVersion != "" {
		t.resource, err = discovery.ResolveResourceForAPIVersion(t.kind, t.apiVersion)
		if err != nil {
			http.Error(w, "cannot resolve the resource kind and API version", http.StatusBadRequest)
			return false
		}
		if t.pathKind != "" && !strings.EqualFold(t.pathKind, t.resource.Kind) && !strings.EqualFold(t.pathKind, t.resource.Name) {
			http.Error(w, "manifest kind must match the resource path", http.StatusBadRequest)
			return false
		}
	} else {
		var ok bool
		t.resource, ok = discovery.GetResourceWithGroup(t.kind, t.group)
		if !ok || (t.group == "" && len(discovery.GroupsForKind(t.resource.Kind)) > 1) {
			http.Error(w, "unknown or ambiguous deletion target; specify its API group", http.StatusBadRequest)
			return false
		}
	}
	if t.resource.Namespaced != (t.namespace != "") {
		http.Error(w, "the resource scope does not match the namespace", http.StatusBadRequest)
		return false
	}
	return true
}

func (t applyTarget) summary(method string) string {
	if method == http.MethodPost {
		method = "apply"
	}
	name := t.namespace + "/" + t.name
	if t.namespace == "" {
		name = t.name + " (cluster-scoped)"
	}
	return fmt.Sprintf("%s %s %s [%s/%s]", method, t.kind, name, t.resource.Group, t.resource.Name)
}

func (g *gateway) applyKube(w http.ResponseWriter, c *child, cluster *ClusterRecord) (kubernetes.Interface, bool) {
	if c == nil || cluster == nil || cluster.Removing || c.timelineID != cluster.TimelineID || c.removing.Load() || !dualProduction(c) {
		http.Error(w, "cluster unavailable for dual approval", http.StatusServiceUnavailable)
		return nil, false
	}
	client, err := g.sup.kubeClient(*cluster)
	if err != nil {
		http.Error(w, "cluster authorization unavailable", http.StatusServiceUnavailable)
		return nil, false
	}
	return client, true
}

func (g *gateway) applyIdentity(username, cluster, namespace string) (*pkgauth.User, error) {
	groups, err := g.sup.repo.IdentityGroups(username)
	if err != nil {
		return nil, err
	}
	admin, err := g.sup.repo.IsAdmin(username)
	if err != nil {
		return nil, err
	}
	if !admin {
		grants, err := g.sup.repo.EffectiveGrants(cluster)
		if err != nil {
			return nil, err
		}
		if namespace == "" || !slices.ContainsFunc(grants, func(gr EffectiveGrant) bool {
			return gr.Username == username && gr.Namespace == namespace && gr.Role == roleOps
		}) {
			return nil, sql.ErrNoRows
		}
	}
	return &pkgauth.User{Username: username, Groups: groups}, nil
}

func (g *gateway) authorizeApply(w http.ResponseWriter, ctx context.Context, cluster string, client kubernetes.Interface, target applyTarget, username string) *pkgauth.User {
	user, err := g.applyIdentity(username, cluster, target.namespace)
	if errors.Is(err, sql.ErrNoRows) {
		http.Error(w, "current gateway write permission is required", http.StatusForbidden)
		return nil
	}
	if err != nil {
		http.Error(w, "gateway authorization unavailable", http.StatusServiceUnavailable)
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	groups := slices.Clone(user.Groups)
	if !slices.Contains(groups, "system:authenticated") && !slices.Contains(groups, "system:unauthenticated") {
		groups = append(groups, "system:authenticated")
	}
	for _, verb := range target.verbs {
		attrs := &authv1.ResourceAttributes{Namespace: target.namespace, Verb: verb,
			Group: target.resource.Group, Version: target.resource.Version, Resource: target.resource.Name, Name: target.name}
		if verb == "create" {
			// Kubernetes authorizes a collection POST without a resource name.
			attrs.Name = ""
		}
		review, err := client.AuthorizationV1().SubjectAccessReviews().Create(ctx, &authv1.SubjectAccessReview{
			Spec: authv1.SubjectAccessReviewSpec{User: username, Groups: groups, ResourceAttributes: attrs},
		}, metav1.CreateOptions{})
		if err != nil || review.Status.EvaluationError != "" {
			http.Error(w, "cluster authorization unavailable", http.StatusServiceUnavailable)
			return nil
		}
		if !review.Status.Allowed || review.Status.Denied {
			http.Error(w, "current Kubernetes write permission is required", http.StatusForbidden)
			return nil
		}
	}
	return user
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
	if !sameApprovalOrigin(r) {
		http.Error(w, "cross-origin request rejected", http.StatusForbidden)
		return nil
	}
	return g.quotaSession(w, r)
}

func sameApprovalOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host == r.Host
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
	w.Header().Set("Cache-Control", "no-store")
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

// 批准只有在数据库认领成功后才允许执行；拒绝只记录决定。
func (g *gateway) handleReviewApplyRequest(w http.ResponseWriter, r *http.Request, id int64, approve bool) {
	w.Header().Set("Cache-Control", "no-store")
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
	if req.Status != applyStatusPending {
		http.Error(w, "request is already "+req.Status, http.StatusConflict)
		return
	}
	if req.Requester == reviewer.Username {
		http.Error(w, "a different user must review this request", http.StatusForbidden)
		return
	}
	c := g.sup.find(req.Cluster)
	cluster := g.clusterRecord(req.Cluster)
	client, ok := g.applyKube(w, c, cluster)
	if !ok {
		return
	}
	target, err := parseApplyTarget(req, c.base)
	if err != nil {
		http.Error(w, "stored request cannot be reviewed", http.StatusConflict)
		return
	}
	if !target.resolve(w, client) {
		return
	}
	if len(req.Namespaces) != 1 || req.Namespaces[0] != target.namespace || req.Summary != target.summary(req.Method) {
		http.Error(w, "resource discovery changed; submit a new request", http.StatusConflict)
		return
	}
	reviewer = g.authorizeApply(w, r.Context(), req.Cluster, client, target, reviewer.Username)
	if reviewer == nil {
		return
	}
	decision := applyStatusRejected
	var requester *pkgauth.User
	if approve {
		requester = g.authorizeApply(w, r.Context(), req.Cluster, client, target, req.Requester)
		if requester == nil {
			return
		}
		decision = applyStatusExecuting
	}
	if err := g.sup.repo.DecideApplyRequest(id, decision, reviewer.Username, comment); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			http.Error(w, "request was reviewed or cancelled concurrently", http.StatusConflict)
			return
		}
		http.Error(w, "could not record decision", http.StatusServiceUnavailable)
		return
	}
	if approve {
		status, detail := g.executeClaimedApply(req, target, c, cluster, requester, reviewer)
		if err := g.sup.repo.FinishApplyRequest(id, status, detail); err != nil {
			log.Printf("[multicluster] approval %d: recording outcome failed: %v user=%q", id, err, reviewer.Username)
			http.Error(w, "execution result not recorded; check the resource before submitting again", http.StatusServiceUnavailable)
			return
		}
	}
	updated, err := g.sup.repo.GetApplyRequest(id)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (g *gateway) handleCancelApplyRequest(w http.ResponseWriter, r *http.Request, id int64) {
	user := g.applyReviewGate(w, r)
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

func (g *gateway) executeClaimedApply(req ApplyRequest, target applyTarget, c *child, checked *ClusterRecord, requester, reviewer *pkgauth.User) (string, string) {
	// 回环端口可复用；持锁执行，保证不会因为卸载或更新将申请送入其他子进程。
	g.sup.lifecycleMu.Lock()
	defer g.sup.lifecycleMu.Unlock()
	current := g.clusterRecord(req.Cluster)
	if current == nil || current.Removing || current.TimelineID != checked.TimelineID ||
		current.Kubeconfig != checked.Kubeconfig || current.Context != checked.Context ||
		g.sup.find(req.Cluster) != c || c.removing.Load() || !dualProduction(c) {
		return applyStatusFailed, "The cluster changed before execution."
	}
	for _, checked := range []*pkgauth.User{reviewer, requester} {
		current, err := g.applyIdentity(checked.Username, req.Cluster, target.namespace)
		if err != nil || !slices.Equal(current.Groups, checked.Groups) {
			return applyStatusFailed, "Current gateway permissions changed or could not be verified before execution."
		}
	}
	return g.replayApplyRequest(c, req, requester, current)
}

func (g *gateway) replayApplyRequest(c *child, req ApplyRequest, requester *pkgauth.User, record *ClusterRecord) (string, string) {
	target := url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", c.port), Path: req.Path, RawQuery: req.Query}
	ctx, cancel := context.WithTimeout(context.Background(), applyExecutionTimeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, req.Method, target.String(), strings.NewReader(req.Body))
	if err != nil {
		return applyStatusFailed, "Could not build the recorded write."
	}
	// 独立请求不转发浏览器凭据，不跟随重定向，也不允许 HTTP 客户端重发。
	httpReq.GetBody = nil
	httpReq.Close = true
	if req.ContentType != "" {
		httpReq.Header.Set("Content-Type", req.ContentType)
	}
	injectIdentity(httpReq, requester)
	cronCleanup := g.prepareCronCleanup(httpReq, c, requester, record)
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(httpReq)
	if err != nil {
		return applyStatusUnknown, "The child did not confirm execution; inspect the resource before submitting again."
	}
	defer resp.Body.Close()
	forceDelete := req.Method == http.MethodDelete && target.Query().Get("force") == "true"
	switch resp.StatusCode {
	case http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity:
		if !forceDelete { // 强制删除可能已修改 finalizers，再返回删除错误。
			return applyStatusFailed, fmt.Sprintf("The child refused the write (HTTP %d).", resp.StatusCode)
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return applyStatusUnknown, fmt.Sprintf("The child did not confirm execution (HTTP %d); inspect the resource before submitting again.", resp.StatusCode)
	}
	if req.Method == http.MethodDelete {
		var deletion struct {
			OutcomeUnknown bool `json:"outcomeUnknown"`
		}
		if err := json.NewDecoder(io.LimitReader(resp.Body, applyBodyLimit)).Decode(&deletion); err != nil || deletion.OutcomeUnknown {
			return applyStatusUnknown, "Deletion outcome could not be confirmed; inspect the resource before submitting again."
		}
	}
	if _, err := io.Copy(io.Discard, resp.Body); err != nil {
		return applyStatusUnknown, "The execution response was interrupted; inspect the resource before submitting again."
	}
	return applyStatusApplied, g.finishCronCleanup(ctx, c, cronCleanup)
}
