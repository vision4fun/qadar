package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/skyhook-io/radar/pkg/auth"
	"github.com/skyhook-io/radar/pkg/k8score"
	authv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"
)

const projectNodeUIDHeader = "X-Radar-Node-UID"

func projectNodeError(w http.ResponseWriter, status int, message string, code ...string) {
	body := map[string]string{"error": message}
	if len(code) != 0 {
		body["errorCode"] = code[0]
	}
	projectNodeJSON(w, status, body)
}

func projectNodeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func (g *gateway) currentNodeCluster(c *child) *ClusterRecord {
	rec := g.clusterRecord(c.name)
	if rec == nil || rec.Removing || rec.TimelineID != c.timelineID || c.removing.Load() || g.sup.find(c.name) != c {
		return nil
	}
	return rec
}

func projectNodeNamespace(node *corev1.Node) string {
	if node == nil || node.Labels[vkTypeLabel] == vkTypeValue {
		return ""
	}
	return node.Labels[nodeNamespaceLabel]
}

func effectiveProjectNodeOps(ctx context.Context, client kubernetes.Interface, rec *ClusterRecord, namespace, username string) (bool, error) {
	binding, err := client.RbacV1().RoleBindings(namespace).Get(ctx, opsBindingName, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if binding.Name != opsBindingName || binding.Namespace != namespace || !ownedGrantBinding(binding) {
		return false, nil
	}
	for _, subject := range binding.Subjects {
		if subject.Kind != rbacv1.UserKind || subject.APIGroup != rbacv1.GroupName || subject.Name != username || subject.Namespace != "" {
			continue
		}
		if rec.OpsPSAExempt {
			return true, nil
		}
		ns, err := client.CoreV1().Namespaces().Get(ctx, namespace, metav1.GetOptions{})
		if apierrors.IsNotFound(err) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		level := ns.Labels[psaEnforceLabel]
		return ns.DeletionTimestamp == nil && (level == psaBaseline || level == "restricted"), nil
	}
	return false, nil
}

func (g *gateway) authorizeProjectNode(w http.ResponseWriter, r *http.Request, c *child, username, name, uid string) (kubernetes.Interface, *corev1.Node) {
	rec := g.currentNodeCluster(c)
	if rec == nil {
		projectNodeError(w, http.StatusServiceUnavailable, "Node cluster unavailable")
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	projects, err := g.sup.repo.ProjectOpsNamespaces(ctx, c.name, username)
	if err != nil {
		projectNodeError(w, http.StatusServiceUnavailable, "Node authorization unavailable")
		return nil, nil
	}
	if len(projects) == 0 {
		projectNodeError(w, http.StatusForbidden, "Current project ops permission is required")
		return nil, nil
	}
	client, err := g.sup.kubeClient(*rec)
	if err != nil {
		projectNodeError(w, http.StatusServiceUnavailable, "Node cluster unavailable")
		return nil, nil
	}
	node, err := client.CoreV1().Nodes().Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		if apierrors.IsNotFound(err) {
			projectNodeError(w, http.StatusNotFound, "Node not found")
		} else {
			projectNodeError(w, http.StatusServiceUnavailable, "Node authorization unavailable")
		}
		return nil, nil
	}
	namespace := projectNodeNamespace(node)
	if namespace == "" || !projects[namespace] {
		projectNodeError(w, http.StatusNotFound, "Node not found")
		return nil, nil
	}
	ok, err := effectiveProjectNodeOps(ctx, client, rec, namespace, username)
	if err != nil {
		projectNodeError(w, http.StatusServiceUnavailable, "Node authorization unavailable")
		return nil, nil
	}
	if !ok {
		projectNodeError(w, http.StatusForbidden, "Current Kubernetes project ops permission is required")
		return nil, nil
	}
	if node.UID == "" || (uid != "" && uid != string(node.UID)) {
		projectNodeError(w, http.StatusConflict, "Node changed since this view loaded", "context_changed")
		return nil, nil
	}
	if g.currentNodeCluster(c) == nil {
		projectNodeError(w, http.StatusServiceUnavailable, "Node cluster unavailable")
		return nil, nil
	}
	return client, node
}

var nodeChildHTTP = &http.Client{
	Timeout:       5 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func checkProjectNodeConnection(w http.ResponseWriter, r *http.Request, c *child, user *auth.User) bool {
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d%s/api/connection?contexts=0", c.port, c.base), nil)
	if err == nil {
		injectIdentity(req, user)
		var resp *http.Response
		resp, err = nodeChildHTTP.Do(req)
		if err == nil {
			defer resp.Body.Close()
			var status struct {
				State       string `json:"state"`
				Context     string `json:"context"`
				ID          string `json:"connectionId"`
				Unreachable string `json:"apiUnreachableSince"`
			}
			if resp.StatusCode == http.StatusOK && json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&status) == nil &&
				status.State == "connected" && status.Unreachable == "" && (c.context == "" || c.context == status.Context) {
				want := r.Header.Get("X-Radar-Connection")
				if want == "" {
					want = r.URL.Query().Get("connection")
				}
				if want != "" && want != status.ID {
					projectNodeError(w, http.StatusConflict, "Cluster changed since this view loaded", "context_changed")
					return false
				}
				return true
			}
		}
	}
	projectNodeError(w, http.StatusServiceUnavailable, "Node cluster unavailable", "cluster_unavailable")
	return false
}

type projectDrainRequest struct {
	DeleteEmptyDirData *bool  `json:"deleteEmptyDirData"`
	Force              bool   `json:"force"`
	GracePeriodSeconds *int64 `json:"gracePeriodSeconds"`
	Timeout            int    `json:"timeout"`
	WaitForDeletion    *bool  `json:"waitForDeletion"`
}

func (req projectDrainRequest) options(execute bool) k8score.DrainOptions {
	opts := k8score.DrainOptions{
		IgnoreDaemonSets: true, DeleteEmptyDirData: execute, Force: req.Force,
		GracePeriodSeconds: req.GracePeriodSeconds,
		WaitForDeletion:    execute && (req.WaitForDeletion == nil || *req.WaitForDeletion),
	}
	if req.DeleteEmptyDirData != nil {
		opts.DeleteEmptyDirData = *req.DeleteEmptyDirData
	}
	if req.Timeout > 0 {
		opts.Timeout = time.Duration(req.Timeout) * time.Second
	}
	return opts
}

func projectNodeOperationError(w http.ResponseWriter, err error) {
	status := http.StatusInternalServerError
	switch {
	case apierrors.IsNotFound(err):
		status = http.StatusNotFound
	case apierrors.IsForbidden(err):
		status = http.StatusForbidden
	case apierrors.IsConflict(err):
		status = http.StatusConflict
	case apierrors.IsInvalid(err), apierrors.IsBadRequest(err):
		status = http.StatusBadRequest
	}
	projectNodeError(w, status, "Node operation failed")
}

func projectPodReader(ctx context.Context, client kubernetes.Interface, user *auth.User) func(namespace, name string) bool {
	groups := append([]string(nil), user.Groups...)
	groups = append(groups, "system:authenticated")
	cache := make(map[[2]string]bool)
	return func(namespace, name string) bool {
		if namespace == "" || name == "" || ctx.Err() != nil {
			return false
		}
		key := [2]string{namespace, name}
		if allowed, ok := cache[key]; ok {
			return allowed
		}
		review, err := client.AuthorizationV1().SubjectAccessReviews().Create(ctx, &authv1.SubjectAccessReview{
			Spec: authv1.SubjectAccessReviewSpec{User: user.Username, Groups: groups, ResourceAttributes: &authv1.ResourceAttributes{
				Namespace: namespace, Verb: "get", Resource: "pods", Name: name,
			}},
		}, metav1.CreateOptions{})
		allowed := err == nil && review.Status.Allowed && !review.Status.Denied && review.Status.EvaluationError == ""
		cache[key] = allowed
		return allowed
	}
}

func projectDrainDecisions(input []k8score.PodDrainDecision, canRead func(string, string) bool) []k8score.PodDrainDecision {
	out := make([]k8score.PodDrainDecision, 0)
	for _, pod := range input {
		if canRead(pod.Namespace, pod.Name) {
			// 说明正文还可能引用不属于 Pod 的控制器或 PDB。
			pod.Reason, pod.PDB = "", ""
			out = append(out, pod)
		}
	}
	return out
}

func projectDrainNames(input []string, canRead func(string, string) bool) []string {
	out := make([]string, 0)
	for _, ref := range input {
		if ns, name, ok := strings.Cut(ref, "/"); ok && canRead(ns, name) {
			out = append(out, ref)
		}
	}
	return out
}

func projectDrainPreview(plan *k8score.DrainPlan, canRead func(string, string) bool) any {
	out := *plan
	out.Pods = projectDrainDecisions(plan.Pods, canRead)
	out.PDBError = ""
	if !out.PDBsEvaluated {
		out.PDBError = "Some disruption budgets could not be evaluated"
	}
	risk := 0
	for _, pod := range plan.Pods {
		if pod.EmptyDir && pod.Outcome != k8score.DrainOutcomeSkip {
			risk++
		}
	}
	return struct {
		k8score.DrainPlan
		HiddenPods   int `json:"hiddenPods"`
		EmptyDirRisk int `json:"emptyDirAtRiskCount"`
	}{out, len(plan.Pods) - len(out.Pods), risk}
}

func projectDrainReceipt(result *k8score.DrainResult, canRead func(string, string) bool) any {
	out := k8score.DrainResult{
		Outcome: result.Outcome, WaitedForDeletion: result.WaitedForDeletion,
		EvictedPods:     projectDrainNames(result.EvictedPods, canRead),
		SkippedPods:     projectDrainDecisions(result.SkippedPods, canRead),
		PendingPods:     projectDrainNames(result.PendingPods, canRead),
		UnconfirmedPods: projectDrainNames(result.UnconfirmedPods, canRead),
	}
	if result.VerificationError != "" {
		out.VerificationError = "Pod departure could not be verified"
	}
	return struct {
		k8score.DrainResult
		Counts map[string]int `json:"counts"`
	}{out, map[string]int{
		"accepted": len(result.EvictedPods), "skipped": len(result.SkippedPods),
		"failed": len(result.Errors), "pending": len(result.PendingPods), "unconfirmed": len(result.UnconfirmedPods),
	}}
}

func (g *gateway) interceptProjectNodeAction(w http.ResponseWriter, r *http.Request, c *child, user *auth.User) bool {
	apiPath := strings.TrimPrefix(r.URL.Path, c.base)
	rest, ok := strings.CutPrefix(apiPath, "/api/nodes/")
	if !ok {
		return false
	}
	name, action, _ := strings.Cut(rest, "/")
	switch action {
	case "project-capabilities", "drain-plan", "drain", "cordon", "uncordon", "project-metadata", "debug":
	case "project-debug-exec":
		http.NotFound(w, r)
		return true
	default:
		return false
	}
	admin, err := g.sup.repo.IsAdmin(user.Username)
	if err != nil {
		projectNodeError(w, http.StatusServiceUnavailable, "Node authorization unavailable")
		return true
	}
	if admin && action != "project-capabilities" {
		return false
	}
	if action == "debug" {
		projectNodeError(w, http.StatusForbidden, "Project node Debug is unavailable")
		return true
	}
	method := http.MethodPost
	if action == "project-capabilities" {
		method = http.MethodGet
	}
	if r.Method != method {
		w.Header().Set("Allow", method)
		projectNodeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return true
	}
	if !sameApprovalOrigin(r) || len(validation.IsDNS1123Subdomain(name)) != 0 {
		projectNodeError(w, http.StatusBadRequest, "Invalid node action request")
		return true
	}
	uid := r.Header.Get(projectNodeUIDHeader)
	if action != "project-capabilities" && uid == "" {
		projectNodeError(w, http.StatusBadRequest, "Node UID is required")
		return true
	}
	if admin {
		projectNodeJSON(w, http.StatusOK, map[string]bool{"superAdmin": true})
		return true
	}
	// 先读完请求体，再核实实时权限，避免慢请求在授权后长时间等待输入。
	var drainRequest projectDrainRequest
	var metadataRequest projectNodeMetadata
	switch action {
	case "drain-plan", "drain":
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
		if err := dec.Decode(&drainRequest); err != io.EOF && (err != nil || dec.Decode(new(any)) != io.EOF) {
			projectNodeError(w, http.StatusBadRequest, "Invalid request body")
			return true
		}
	case "project-metadata":
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
		dec.DisallowUnknownFields()
		if dec.Decode(&metadataRequest) != nil || dec.Decode(new(any)) != io.EOF || !metadataRequest.valid() {
			projectNodeError(w, http.StatusBadRequest, "Invalid or protected node label or taint")
			return true
		}
	}
	if action != "project-capabilities" && !checkProjectNodeConnection(w, r, c, user) {
		return true
	}
	client, node := g.authorizeProjectNode(w, r, c, user.Username, name, uid)
	if client == nil {
		return true
	}
	ctx := r.Context()
	switch action {
	case "project-capabilities":
		projectNodeJSON(w, http.StatusOK, map[string]bool{"cordon": true, "uncordon": true, "drain": true, "labels": true, "taints": true})
		return true
	case "drain-plan", "drain":
		if action == "drain-plan" {
			plan, err := k8score.PlanNodeDrain(ctx, client, name, drainRequest.options(false))
			log.Printf("[project-node] user=%q cluster=%q node=%q uid=%q action=drain-plan success=%t", user.Username, c.name, name, node.UID, err == nil)
			if err != nil {
				projectNodeOperationError(w, err)
			} else {
				readCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
				defer cancel()
				projectNodeJSON(w, http.StatusOK, projectDrainPreview(plan, projectPodReader(readCtx, client, user)))
			}
			return true
		}
		log.Printf("[project-node] user=%q cluster=%q node=%q uid=%q action=drain", user.Username, c.name, name, node.UID)
		result, err := k8score.DrainNode(ctx, client, name, drainRequest.options(true))
		if err != nil {
			log.Printf("[project-node] user=%q cluster=%q node=%q action=drain result=error", user.Username, c.name, name)
			projectNodeOperationError(w, err)
		} else {
			log.Printf("[project-node] user=%q cluster=%q node=%q action=drain outcome=%q accepted=%d failed=%d pending=%d unconfirmed=%d",
				user.Username, c.name, name, result.Outcome, len(result.EvictedPods), len(result.Errors), len(result.PendingPods), len(result.UnconfirmedPods))
			g.invalidateNodeCache(c.name)
			readCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
			defer cancel()
			projectNodeJSON(w, http.StatusOK, projectDrainReceipt(result, projectPodReader(readCtx, client, user)))
		}
		return true
	case "cordon":
		err = k8score.CordonNode(ctx, client, name)
	case "uncordon":
		err = k8score.UncordonNode(ctx, client, name)
	case "project-metadata":
		err = metadataRequest.apply(ctx, client, node)
	}
	log.Printf("[project-node] user=%q cluster=%q node=%q uid=%q action=%q success=%t", user.Username, c.name, name, node.UID, action, err == nil)
	if err != nil {
		projectNodeOperationError(w, err)
	} else {
		g.invalidateNodeCache(c.name)
		projectNodeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	}
	return true
}

type projectNodeTaintChange struct {
	Key    string             `json:"key"`
	Value  *string            `json:"value"`
	Effect corev1.TaintEffect `json:"effect"`
}

type projectNodeMetadata struct {
	Labels map[string]*string       `json:"labels"`
	Taints []projectNodeTaintChange `json:"taints"`
}

func projectNodeProtectedKey(key string) bool {
	if key == nodeNamespaceLabel || key == vkTypeLabel || key == "CriticalAddonsOnly" || key == "agentpool" {
		return true
	}
	domain, _, hasDomain := strings.Cut(key, "/")
	if !hasDomain {
		return false
	}
	for _, suffix := range []string{
		"kubernetes.io", "k8s.io", "alibabacloud.com", "aliyun.com", "karpenter.sh", "radar.qadar.io",
		"cloud.google.com", "amazonaws.com", "azure.com", "openshift.io",
	} {
		if domain == suffix || strings.HasSuffix(domain, "."+suffix) {
			return true
		}
	}
	return false
}

func (req projectNodeMetadata) valid() bool {
	valid := func(key string, value *string) bool {
		return !projectNodeProtectedKey(key) && len(validation.IsQualifiedName(key)) == 0 && (value == nil || len(validation.IsValidLabelValue(*value)) == 0)
	}
	for key, value := range req.Labels {
		if !valid(key, value) {
			return false
		}
	}
	seen := map[[2]string]bool{}
	for _, t := range req.Taints {
		id := [2]string{t.Key, string(t.Effect)}
		if !valid(t.Key, t.Value) || seen[id] || (t.Effect != corev1.TaintEffectNoSchedule && t.Effect != corev1.TaintEffectPreferNoSchedule && t.Effect != corev1.TaintEffectNoExecute) {
			return false
		}
		seen[id] = true
	}
	return len(req.Labels)+len(req.Taints) > 0
}

func (req projectNodeMetadata) apply(ctx context.Context, client kubernetes.Interface, node *corev1.Node) error {
	patch := map[string]any{"metadata": map[string]any{"uid": node.UID, "resourceVersion": node.ResourceVersion}}
	if len(req.Labels) > 0 {
		patch["metadata"].(map[string]any)["labels"] = req.Labels
	}
	if len(req.Taints) > 0 {
		taints := append([]corev1.Taint{}, node.Spec.Taints...)
		for _, change := range req.Taints {
			found := false
			for i := range taints {
				if taints[i].Key != change.Key || taints[i].Effect != change.Effect {
					continue
				}
				found = true
				if change.Value == nil {
					taints = append(taints[:i], taints[i+1:]...)
				} else {
					taints[i].Value = *change.Value
				}
				break
			}
			if !found && change.Value != nil {
				taints = append(taints, corev1.Taint{Key: change.Key, Effect: change.Effect, Value: *change.Value})
			}
		}
		patch["spec"] = map[string]any{"taints": taints}
	}
	payload, err := json.Marshal(patch)
	if err != nil {
		return err
	}
	_, err = client.CoreV1().Nodes().Patch(ctx, node.Name, types.MergePatchType, payload, metav1.PatchOptions{})
	return err
}
