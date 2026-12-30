package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/apimachinery/pkg/util/wait"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"sigs.k8s.io/yaml"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
	"github.com/skyhook-io/radar/pkg/k8score"
)

// Completing field removal that server-side apply cannot do (stuck_fields.go).
//
// The YAML editor saves through the child's SSA endpoint (PUT
// <base>/api/resources/{kind}/{ns}/{name}). SSA only removes fields owned by
// the applying manager's *Apply* ledger. A field last written by a full-object
// Update (PUT) — e.g. an older Radar restart that did GET-modify-PUT — sits in
// the *Update* ledger and survives even when the editor omits it (or sets it
// null). The user deletes the field, the server preview predicts it back, and
// the review reads "no effective changes". Current upstream restart uses a
// targeted merge patch and no longer pollutes ownership, but objects polluted
// by older builds stay stuck.
//
// The gateway completes the user's intent at the proxy layer: after the child
// SSA succeeds, any field the submission omitted that survived the apply is
// removed with a targeted JSON-patch (op:remove), which is not bound by SSA
// ownership. The preview is adjusted the same way so the review shows the real
// outcome instead of "no changes".
//
// Security boundary (deliberate, B1 decision): the follow-up patch uses the
// cluster kubeconfig the gateway already holds for RBAC sync, NOT the child's
// per-user impersonation. It runs ONLY after the child SSA returned 2xx — i.e.
// the user already proved update permission on this resource through their own
// RBAC — and removes ONLY fields the user explicitly omitted from their
// submitted YAML. It grants no capability beyond the update the user just
// performed. A resourceVersion test op pins the post-apply version so a
// concurrent write fails the patch instead of being clobbered. Scoped to
// built-in workloads + Argo Rollouts (k8score.WorkloadPodSpecPath); every other
// kind passes through untouched.

// restConfigFor builds a rest.Config from the persisted cluster record,
// honoring the same context override spawn uses for the pinned kubeconfig.
// Shared by kubeClientFor (admin_rbac.go) and dynamicClientFor below.
func restConfigFor(rec ClusterRecord) (*rest.Config, error) {
	apiCfg, err := loadKubeconfigContent(rec.Kubeconfig)
	if err != nil {
		return nil, err
	}
	contextName := rec.Context
	if contextName == "" {
		contextName = apiCfg.CurrentContext
	}
	restCfg, err := clientcmd.NewNonInteractiveClientConfig(*apiCfg, contextName, &clientcmd.ConfigOverrides{}, nil).ClientConfig()
	if err != nil {
		return nil, err
	}
	restCfg.Timeout = 15 * time.Second
	return restCfg, nil
}

func dynamicClientFor(rec ClusterRecord) (dynamic.Interface, error) {
	restCfg, err := restConfigFor(rec)
	if err != nil {
		return nil, err
	}
	return dynamic.NewForConfig(restCfg)
}

// workloadGVR maps the workload kinds WorkloadPodSpecPath covers to their
// group/version/resource. A fixed map avoids a discovery round-trip on the
// write path; the supported set is exactly the embedded-PodSpec workloads.
func workloadGVR(group, kind string) (schema.GroupVersionResource, bool) {
	switch group + "/" + kind {
	case "/Pod":
		return schema.GroupVersionResource{Version: "v1", Resource: "pods"}, true
	case "/ReplicationController":
		return schema.GroupVersionResource{Version: "v1", Resource: "replicationcontrollers"}, true
	case "apps/Deployment":
		return schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}, true
	case "apps/ReplicaSet":
		return schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}, true
	case "apps/StatefulSet":
		return schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "statefulsets"}, true
	case "apps/DaemonSet":
		return schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "daemonsets"}, true
	case "batch/Job":
		return schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}, true
	case "batch/CronJob":
		return schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "cronjobs"}, true
	case "argoproj.io/Rollout":
		return schema.GroupVersionResource{Group: "argoproj.io", Version: "v1alpha1", Resource: "rollouts"}, true
	}
	return schema.GroupVersionResource{}, false
}

func groupOfAPIVersion(apiVersion string) string {
	if i := strings.IndexByte(apiVersion, '/'); i >= 0 {
		return apiVersion[:i]
	}
	return ""
}

// stuckFieldPaths returns the field paths (as segment slices) that the
// submission omitted but that survived the apply: present in pre, absent in
// submitted, still present in post. Detection is a shallow per-level diff over
// the PodSpec — top-level PodSpec fields plus per-container fields (containers
// matched by name) — which covers whole-field omission generally. Removing a
// single item from a retained list (e.g. one volume of several) is out of scope
// for v1; SSA merges those by name and the common stuck case is whole-field.
func stuckFieldPaths(pre, submitted, post *unstructured.Unstructured, specPath []string) [][]string {
	if pre == nil || submitted == nil || post == nil || len(specPath) == 0 {
		return nil
	}
	preSpec, _, _ := unstructured.NestedMap(pre.Object, specPath...)
	submSpec, _, _ := unstructured.NestedMap(submitted.Object, specPath...)
	postSpec, _, _ := unstructured.NestedMap(post.Object, specPath...)
	if preSpec == nil || postSpec == nil {
		return nil
	}
	var paths [][]string
	add := func(segs ...string) {
		path := append([]string{}, specPath...)
		path = append(path, segs...)
		paths = append(paths, path)
	}
	for key := range preSpec {
		if key == "containers" || key == "initContainers" {
			continue
		}
		if _, in := submSpec[key]; in {
			continue
		}
		if _, in := postSpec[key]; !in {
			continue
		}
		add(key)
	}
	for _, listField := range []string{"containers", "initContainers"} {
		preCs := nestedSlice(preSpec[listField])
		submCs := nestedSlice(submSpec[listField])
		submByName := containerNameIndex(submCs)
		postCs := nestedSlice(postSpec[listField])
		postByName := containerNameIndex(postCs)
		for _, raw := range preCs {
			preC, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			name, _ := preC["name"].(string)
			if name == "" {
				continue
			}
			postIdx, inPost := postByName[name]
			if !inPost {
				continue
			}
			postC, _ := postCs[postIdx].(map[string]any)
			submIdx, inSubm := submByName[name]
			if !inSubm {
				add(listField, strconv.Itoa(postIdx))
				continue
			}
			submC, _ := submCs[submIdx].(map[string]any)
			for key := range preC {
				if _, in := submC[key]; in {
					continue
				}
				if _, in := postC[key]; !in {
					continue
				}
				add(listField, strconv.Itoa(postIdx), key)
			}
		}
	}
	sort.Slice(paths, func(i, j int) bool { return removeOrder(paths[i], paths[j]) })
	return paths
}

func nestedSlice(v any) []any {
	s, _ := v.([]any)
	return s
}

func containerNameIndex(cs []any) map[string]int {
	out := map[string]int{}
	for i, raw := range cs {
		if m, ok := raw.(map[string]any); ok {
			if name, _ := m["name"].(string); name != "" {
				out[name] = i
			}
		}
	}
	return out
}

// removeOrder orders removals so deeper paths go first (a container field
// before the container itself) and, at equal depth, larger list indices first
// (removing index 2 before index 1 keeps earlier indices stable).
func removeOrder(a, b []string) bool {
	if len(a) != len(b) {
		return len(a) > len(b)
	}
	for i := range a {
		if a[i] == b[i] {
			continue
		}
		ai, ae := strconv.Atoi(a[i])
		bi, be := strconv.Atoi(b[i])
		if ae == nil && be == nil {
			return ai > bi
		}
		return a[i] > b[i]
	}
	return false
}

func jsonPointer(segs []string) string {
	var b strings.Builder
	for _, s := range segs {
		b.WriteByte('/')
		s = strings.ReplaceAll(s, "~", "~0")
		s = strings.ReplaceAll(s, "/", "~1")
		b.WriteString(s)
	}
	return b.String()
}

type removePatchOp struct {
	Op    string `json:"op"`
	Path  string `json:"path"`
	Value any    `json:"value,omitempty"`
}

// buildRemovePatch pins the post-apply resourceVersion (test op) so a
// concurrent write fails the patch rather than being overwritten, then removes
// each stuck field.
func buildRemovePatch(paths [][]string, resourceVersion string) ([]byte, error) {
	ops := make([]removePatchOp, 0, len(paths)+1)
	if resourceVersion != "" {
		ops = append(ops, removePatchOp{Op: "test", Path: "/metadata/resourceVersion", Value: resourceVersion})
	}
	for _, p := range paths {
		ops = append(ops, removePatchOp{Op: "remove", Path: jsonPointer(p)})
	}
	return json.Marshal(ops)
}

// removeRec deletes the path from a decoded object, navigating maps and slice
// indices alike (unstructured.RemoveNestedField does not handle slices). Used
// to adjust the preview's predicted YAML.
func removeRec(node any, segs []string) any {
	if len(segs) == 0 {
		return node
	}
	switch n := node.(type) {
	case map[string]any:
		child, ok := n[segs[0]]
		if !ok {
			return node
		}
		if len(segs) == 1 {
			delete(n, segs[0])
			return node
		}
		n[segs[0]] = removeRec(child, segs[1:])
		return node
	case []any:
		idx, err := strconv.Atoi(segs[0])
		if err != nil || idx < 0 || idx >= len(n) {
			return node
		}
		if len(segs) == 1 {
			return append(n[:idx], n[idx+1:]...)
		}
		n[idx] = removeRec(n[idx], segs[1:])
		return node
	}
	return node
}

func parseUnstructuredYAML(s string) *unstructured.Unstructured {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	obj := &unstructured.Unstructured{}
	if err := yaml.Unmarshal([]byte(s), &obj.Object); err != nil {
		return nil
	}
	return obj
}

// interceptStuckFieldWrite answers the editor's save (PUT) and review (POST
// preview) when it can complete a stuck-field removal; returns false to let the
// request pass through to the normal proxy untouched.
func (g *gateway) interceptStuckFieldWrite(w http.ResponseWriter, r *http.Request, c *child) bool {
	base := c.base + "/api/resources/"
	if !strings.HasPrefix(r.URL.Path, base) {
		return false
	}
	rest := strings.TrimPrefix(r.URL.Path, base)
	if r.Method == http.MethodPost && rest == "preview" {
		return g.adjustStuckFieldPreview(w, r, c)
	}
	if r.Method == http.MethodPut {
		parts := strings.Split(rest, "/")
		if len(parts) == 3 && parts[2] != "" {
			return g.completeStuckFieldUpdate(w, r, c, parts[0], parts[1], parts[2])
		}
	}
	return false
}

func (g *gateway) completeStuckFieldUpdate(w http.ResponseWriter, r *http.Request, c *child, kind, ns, name string) bool {
	body, err := io.ReadAll(io.LimitReader(r.Body, nsApplyBodyLimit+1))
	if err != nil || len(body) > nsApplyBodyLimit {
		return false // child handles unreadable / oversized bodies
	}
	submitted := parseUnstructuredYAML(string(body))
	if submitted == nil || submitted.GetKind() == "" {
		restoreRequestBody(r, body)
		return false
	}
	group := groupOfAPIVersion(submitted.GetAPIVersion())
	specPath := k8score.WorkloadPodSpecPath(group, submitted.GetKind())
	gvr, ok := workloadGVR(group, submitted.GetKind())
	if len(specPath) == 0 || !ok {
		restoreRequestBody(r, body)
		return false // not a supported workload: pass through
	}
	if ns == "_" {
		ns = ""
	}

	pre := g.getChildResource(c, r, kind, ns, name)

	restoreRequestBody(r, body)
	r.Header.Set("Accept-Encoding", "identity")
	status, header, postBody := g.proxyCapture(c, r)
	if status != http.StatusOK {
		writeCaptured(w, status, header, postBody)
		return true
	}
	post := &unstructured.Unstructured{}
	if err := json.Unmarshal(postBody, &post.Object); err != nil {
		writeCaptured(w, status, header, postBody)
		return true
	}
	stuck := stuckFieldPaths(pre, submitted, post, specPath)
	if len(stuck) == 0 {
		writeCaptured(w, status, header, postBody)
		return true
	}

	rec := g.clusterRecord(c.name)
	if rec == nil {
		log.Printf("[multicluster] stuck-field removal skipped: no record for %s user=%q", c.name, r.Header.Get("X-Forwarded-User"))
		writeCaptured(w, status, header, postBody)
		return true
	}
	dyn, err := g.sup.dynamicClient(*rec)
	if err != nil {
		log.Printf("[multicluster] stuck-field removal client for %s: %v user=%q", c.name, err, r.Header.Get("X-Forwarded-User"))
		writeCaptured(w, status, header, postBody)
		return true
	}
	patch, err := buildRemovePatch(stuck, post.GetResourceVersion())
	if err != nil {
		writeCaptured(w, status, header, postBody)
		return true
	}
	patched, err := dyn.Resource(gvr).Namespace(ns).Patch(r.Context(), name, types.JSONPatchType, patch, metav1.PatchOptions{FieldManager: "radar"})
	if err != nil {
		// SSA already applied; the removal conflicted or was denied. Surface the
		// applied state and log — the user can retry the edit.
		log.Printf("[multicluster] stuck-field removal failed cluster=%s %s/%s/%s: %v user=%q", c.name, kind, ns, name, err, r.Header.Get("X-Forwarded-User"))
		writeCaptured(w, status, header, postBody)
		return true
	}
	log.Printf("[multicluster] stuck-field removal cluster=%s %s/%s/%s user=%s paths=%v",
		c.name, kind, ns, name, r.Header.Get("X-Forwarded-User"), stuck)

	if refreshed := g.getChildResource(c, r, kind, ns, name); refreshed != nil {
		writeJSONObject(w, refreshed.Object)
		return true
	}
	writeJSONObject(w, patched.Object)
	return true
}

func (g *gateway) adjustStuckFieldPreview(w http.ResponseWriter, r *http.Request, c *child) bool {
	body, err := io.ReadAll(io.LimitReader(r.Body, nsApplyBodyLimit+1))
	if err != nil || len(body) > nsApplyBodyLimit {
		return false
	}
	restoreRequestBody(r, body)
	r.Header.Set("Accept-Encoding", "identity")
	status, header, respBody := g.proxyCapture(c, r)
	if status != http.StatusOK {
		writeCaptured(w, status, header, respBody)
		return true
	}
	var resp struct {
		Documents []map[string]any `json:"documents"`
		NonAtomic bool             `json:"nonAtomic"`
		Context   string           `json:"context"`
	}
	if err := json.Unmarshal(respBody, &resp); err != nil {
		writeCaptured(w, status, header, respBody)
		return true
	}
	changed := false
	for _, doc := range resp.Documents {
		if doc["status"] != "accepted" || doc["action"] != "update" {
			continue
		}
		kind, _ := doc["kind"].(string)
		apiVersion, _ := doc["apiVersion"].(string)
		specPath := k8score.WorkloadPodSpecPath(groupOfAPIVersion(apiVersion), kind)
		if len(specPath) == 0 {
			continue
		}
		submYAML, _ := doc["submittedYaml"].(string)
		baseYAML, _ := doc["baselineYaml"].(string)
		predYAML, _ := doc["predictedYaml"].(string)
		pre := parseUnstructuredYAML(baseYAML)
		subm := parseUnstructuredYAML(submYAML)
		post := parseUnstructuredYAML(predYAML)
		stuck := stuckFieldPaths(pre, subm, post, specPath)
		if len(stuck) == 0 {
			continue
		}
		for _, p := range stuck {
			post.Object = removeRec(post.Object, p).(map[string]any)
		}
		newYAML, err := yaml.Marshal(post.Object)
		if err != nil {
			continue
		}
		doc["predictedYaml"] = string(newYAML)
		changed = true
	}
	if !changed {
		writeCaptured(w, status, header, respBody)
		return true
	}
	out, err := json.Marshal(resp)
	if err != nil {
		writeCaptured(w, status, header, respBody)
		return true
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(out)
	return true
}

// clusterRecord looks up the persisted record (kubeconfig) for a child.
func (g *gateway) clusterRecord(name string) *ClusterRecord {
	recs, err := g.sup.repo.ListClusters()
	if err != nil {
		return nil
	}
	for i := range recs {
		if recs[i].Name == name {
			return &recs[i]
		}
	}
	return nil
}

// getChildResource reads the live object through the child (so the user's RBAC
// and namespace visibility apply), returning the unwrapped resource.
func (g *gateway) getChildResource(c *child, r *http.Request, kind, ns, name string) *unstructured.Unstructured {
	getReq := r.Clone(r.Context())
	getReq.Method = http.MethodGet
	getReq.Body = nil
	getReq.ContentLength = 0
	getReq.GetBody = nil
	getReq.URL.Path = c.base + "/api/resources/" + kind + "/" + ns + "/" + name
	getReq.URL.RawQuery = ""
	getReq.Header.Set("Accept-Encoding", "identity")
	status, _, body := g.proxyCapture(c, getReq)
	if status != http.StatusOK {
		return nil
	}
	var wrapper struct {
		Resource map[string]any `json:"resource"`
	}
	if err := json.Unmarshal(body, &wrapper); err != nil || wrapper.Resource == nil {
		return nil
	}
	return &unstructured.Unstructured{Object: wrapper.Resource}
}

var cronHPAGVR = schema.GroupVersionResource{Group: "autoscaling.alibabacloud.com", Version: "v1beta1", Resource: "cronhorizontalpodautoscalers"}

const (
	cronHPAFieldManager   = "kubernetes-cronhpa-controller"
	cronCleanupUnverified = "Replica ownership was not cleaned up because the target or current permissions could not be verified."
	cronCleanupPending    = "Replica ownership was not cleaned up because CronHPA deletion is still pending."
	cronCleanupShared     = "Replica ownership was not cleaned up because another CronHPA still targets the workload."
	cronCleanupChanged    = "Replica ownership cleanup was not confirmed because the target changed or the API server did not accept the cleanup."
)

type cronCleanup struct {
	namespace, name, targetName, targetKind string
	targetGVR                               schema.GroupVersionResource
	targetUID, cronUID                      types.UID
	client                                  dynamic.Interface
	user                                    *pkgauth.User
	warning                                 string
	deletionConfirmed                       bool
}

// 只拦截已有的单对象删除。不增设接受任意目标或任意 managedFields 的写入口。
func (g *gateway) prepareCronCleanup(r *http.Request, c *child, user *pkgauth.User, record *ClusterRecord) *cronCleanup {
	path, ok := strings.CutPrefix(r.URL.Path, c.base+"/api/resources/")
	parts := strings.Split(path, "/")
	query := r.URL.Query()
	if r.Method != http.MethodDelete || !ok || len(parts) != 3 || !strings.EqualFold(parts[0], cronHPAGVR.Resource) ||
		query.Get("group") != cronHPAGVR.Group || r.URL.RawPath != "" || len(validation.IsDNS1123Label(parts[1])) != 0 || len(validation.IsDNS1123Subdomain(parts[2])) != 0 {
		return nil
	}
	plan := &cronCleanup{namespace: parts[1], name: parts[2], warning: cronCleanupUnverified}
	if query.Get("force") == "true" {
		return plan
	}
	if record == nil {
		record = g.clusterRecord(c.name)
	}
	// 网关子进程通常使用 legacy impersonation。不能从这里降级子进程的权限上限。
	mode, modeErr := pkgauth.ImpersonationConfigFromEnv(os.Getenv)
	credentials, credentialsErr := pkgauth.ParseCredentialMode(os.Getenv("RADAR_AUTH_K8S_CREDENTIALS"))
	if record == nil || record.Removing || record.TimelineID != c.timelineID || record.Kubeconfig != c.kubeconfig ||
		(record.Context != "" && record.Context != c.context) || user == nil || user.Username == "" ||
		modeErr != nil || mode.Mode != pkgauth.ImpersonationLegacy || credentialsErr != nil || credentials != pkgauth.CredentialsImpersonate {
		return plan
	}
	identity, err := g.applyIdentity(user.Username, c.name, plan.namespace)
	if err != nil || !slices.Equal(identity.Groups, user.Groups) {
		return plan
	}
	cfg, err := restConfigFor(*record)
	if err != nil {
		return plan
	}
	plan.client, err = pkgauth.ImpersonatedDynamicClient(cfg, identity.Username, identity.Groups)
	if err != nil {
		return plan
	}
	plan.user = identity
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	cron, err := plan.client.Resource(cronHPAGVR).Namespace(plan.namespace).Get(ctx, plan.name, metav1.GetOptions{})
	if err != nil || cron.GetUID() == "" || cron.GetResourceVersion() == "" ||
		(query.Get("uid") != "" && query.Get("uid") != string(cron.GetUID())) ||
		(query.Get("resourceVersion") != "" && query.Get("resourceVersion") != cron.GetResourceVersion()) {
		return plan
	}
	version, kind, name := cronScaleRef(cron)
	if groupOfAPIVersion(version) == "autoscaling" && kind == "HorizontalPodAutoscaler" {
		return nil // 兼容模式不直接写工作负载的 /scale。
	}
	gvr, supported := workloadGVR(groupOfAPIVersion(version), kind)
	if !supported || gvr.GroupVersion().String() != version ||
		(kind != "Deployment" && kind != "StatefulSet" && kind != "Rollout") || len(validation.IsDNS1123Subdomain(name)) != 0 {
		return plan
	}
	target, err := plan.client.Resource(gvr).Namespace(plan.namespace).Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return nil
	}
	if err != nil || target.GetUID() == "" {
		return plan
	}
	// 绑定删除和目标快照，避免清理的是编辑后已不再对应的旧目标。
	query.Set("uid", string(cron.GetUID()))
	query.Set("resourceVersion", cron.GetResourceVersion())
	r.URL.RawQuery = query.Encode()
	plan.targetGVR, plan.targetKind, plan.targetName = gvr, kind, name
	plan.targetUID, plan.cronUID = target.GetUID(), cron.GetUID()
	plan.warning = ""
	return plan
}

func cronScaleRef(obj *unstructured.Unstructured) (version, kind, name string) {
	version, _, _ = unstructured.NestedString(obj.Object, "spec", "scaleTargetRef", "apiVersion")
	kind, _, _ = unstructured.NestedString(obj.Object, "spec", "scaleTargetRef", "kind")
	name, _, _ = unstructured.NestedString(obj.Object, "spec", "scaleTargetRef", "name")
	return
}

func (g *gateway) interceptCronHPADelete(w http.ResponseWriter, r *http.Request, c *child, user *pkgauth.User) bool {
	plan := g.prepareCronCleanup(r, c, user, nil)
	if plan == nil {
		return false
	}
	r.Header.Set("Accept-Encoding", "identity")
	status, header, body := g.proxyCapture(c, r)
	var result map[string]json.RawMessage
	if status == http.StatusOK && json.Unmarshal(body, &result) == nil && result != nil {
		var unknown bool
		if json.Unmarshal(result["outcomeUnknown"], &unknown) == nil && unknown {
			writeCaptured(w, status, header, body)
			return true
		}
		warning := g.finishCronCleanup(r.Context(), c, plan)
		if plan.deletionConfirmed {
			delete(result, "deletionTimestamp")
			delete(result, "pendingFinalizers")
			delete(result, "observationError")
		}
		if warning != "" {
			result["cleanupWarning"], _ = json.Marshal(warning)
		}
		if plan.deletionConfirmed || warning != "" {
			body, _ = json.Marshal(result)
			header.Del("ETag")
			header.Set("Content-Length", strconv.Itoa(len(body)))
		}
	}
	writeCaptured(w, status, header, body)
	return true
}

func (g *gateway) finishCronCleanup(ctx context.Context, c *child, plan *cronCleanup) string {
	if plan == nil {
		return ""
	}
	if plan.warning != "" {
		return plan.warning
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	return plan.release(ctx, func() bool {
		if c.removing.Load() || g.sup.find(c.name) != c {
			return false
		}
		current, err := g.applyIdentity(plan.user.Username, c.name, plan.namespace)
		return err == nil && slices.Equal(current.Groups, plan.user.Groups)
	})
}

func (plan *cronCleanup) release(ctx context.Context, stillAuthorized func() bool) string {
	crons := plan.client.Resource(cronHPAGVR).Namespace(plan.namespace)
	if err := wait.PollUntilContextTimeout(ctx, 200*time.Millisecond, 2*time.Second, true, func(ctx context.Context) (bool, error) {
		obj, err := crons.Get(ctx, plan.name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) {
			return true, nil
		}
		if err != nil {
			return false, err
		}
		return obj.GetUID() != plan.cronUID, nil
	}); err != nil {
		if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
			return cronCleanupUnverified
		}
		return cronCleanupPending
	}
	plan.deletionConfirmed = true
	targetClient := plan.client.Resource(plan.targetGVR).Namespace(plan.namespace)
	target, err := targetClient.Get(ctx, plan.targetName, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return ""
	}
	if err != nil || target.GetUID() != plan.targetUID || target.GetResourceVersion() == "" || target.GetDeletionTimestamp() != nil {
		return cronCleanupUnverified
	}
	patch, remaining, err := cronReplicaOwnershipPatch(target)
	if err != nil {
		return cronCleanupUnverified
	}
	if len(patch) == 0 {
		return ""
	}
	// 先读目标版本，再全量查引用（不能靠缓存或只查同名）；补丁会拒绝期间对目标的写入。
	for options := (metav1.ListOptions{Limit: 250}); ; {
		list, err := crons.List(ctx, options)
		if err != nil {
			return cronCleanupUnverified
		}
		for _, other := range list.Items {
			version, kind, name := cronScaleRef(&other)
			if kind == plan.targetKind && name == plan.targetName && (version == "" || groupOfAPIVersion(version) == plan.targetGVR.Group) {
				return cronCleanupShared
			}
		}
		options.Continue = list.GetContinue()
		if options.Continue == "" {
			break
		}
	}
	options := metav1.PatchOptions{FieldManager: "radar", DryRun: []string{metav1.DryRunAll}}
	for _, dryRun := range []bool{true, false} {
		if !stillAuthorized() {
			return cronCleanupUnverified
		}
		if !dryRun {
			options.DryRun = nil
		}
		updated, err := targetClient.Patch(ctx, plan.targetName, types.JSONPatchType, patch, options)
		if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
			return cronCleanupUnverified
		}
		if err != nil || updated.GetUID() != plan.targetUID || !reflect.DeepEqual(updated.Object["spec"], target.Object["spec"]) {
			return cronCleanupChanged
		}
		fields, _, err := unstructured.NestedSlice(updated.Object, "metadata", "managedFields")
		if err != nil || !reflect.DeepEqual(fields, remaining) {
			return cronCleanupChanged
		}
	}
	return ""
}

func cronReplicaOwnershipPatch(target *unstructured.Unstructured) ([]byte, []any, error) {
	fields, _, err := unstructured.NestedSlice(target.Object, "metadata", "managedFields")
	if err != nil {
		return nil, nil, err
	}
	ops := []map[string]any{
		{"op": "test", "path": "/metadata/uid", "value": string(target.GetUID())},
		{"op": "test", "path": "/metadata/resourceVersion", "value": target.GetResourceVersion()},
	}
	for i := len(fields) - 1; i >= 0; i-- {
		entry, _ := fields[i].(map[string]any)
		if entry["manager"] != cronHPAFieldManager || entry["subresource"] != "scale" || entry["operation"] != "Update" || entry["fieldsType"] != "FieldsV1" {
			continue
		}
		ledger, _ := entry["fieldsV1"].(map[string]any)
		spec, _ := ledger["f:spec"].(map[string]any)
		if _, ok := spec["f:replicas"]; !ok {
			continue
		}
		path := "/metadata/managedFields/" + strconv.Itoa(i)
		switch {
		case len(spec) > 1:
			delete(spec, "f:replicas")
			path += "/fieldsV1/f:spec/f:replicas"
		case len(ledger) > 1:
			delete(ledger, "f:spec")
			path += "/fieldsV1/f:spec"
		default:
			fields = slices.Delete(fields, i, i+1)
		}
		ops = append(ops, map[string]any{"op": "remove", "path": path})
	}
	if len(ops) == 2 {
		return nil, nil, nil
	}
	if len(fields) == 0 {
		return nil, nil, errors.New("refusing to reset the entire managedFields list")
	}
	patch, err := json.Marshal(ops)
	return patch, fields, err
}

func restoreRequestBody(r *http.Request, body []byte) {
	r.Body = io.NopCloser(bytes.NewReader(body))
	r.ContentLength = int64(len(body))
	r.Header.Set("Content-Length", strconv.Itoa(len(body)))
	r.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(body)), nil }
}

// captureRecorder is a minimal http.ResponseWriter that buffers the proxied
// response so the gateway can inspect and post-process it.
type captureRecorder struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func newCaptureRecorder() *captureRecorder {
	return &captureRecorder{header: make(http.Header), status: http.StatusOK}
}

func (r *captureRecorder) Header() http.Header         { return r.header }
func (r *captureRecorder) Write(b []byte) (int, error) { return r.body.Write(b) }
func (r *captureRecorder) WriteHeader(status int)      { r.status = status }
func (r *captureRecorder) Flush()                      {}

func (g *gateway) proxyCapture(c *child, r *http.Request) (int, http.Header, []byte) {
	rec := newCaptureRecorder()
	g.proxyFor(c).ServeHTTP(rec, r)
	return rec.status, rec.header, rec.body.Bytes()
}

func writeCaptured(w http.ResponseWriter, status int, header http.Header, body []byte) {
	for k, vv := range header {
		for _, v := range vv {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func writeJSONObject(w http.ResponseWriter, obj any) {
	out, err := json.Marshal(obj)
	if err != nil {
		http.Error(w, "encode response: "+err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.Itoa(len(out)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(out)
}
