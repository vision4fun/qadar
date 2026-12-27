package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/skyhook-io/radar/pkg/k8score"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
	dynfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
	"sigs.k8s.io/yaml"
)

// deploymentObj builds a minimal apps/v1 Deployment whose PodSpec optionally
// carries the stuck "localtime" volume + its container mount. rv pins the
// resourceVersion the follow-up patch must test against.
func deploymentObj(rv string, withVolumes bool) *unstructured.Unstructured {
	container := map[string]any{"name": "nginx", "image": "nginx:1.25"}
	spec := map[string]any{"containers": []any{container}}
	if withVolumes {
		spec["volumes"] = []any{map[string]any{
			"name": "localtime", "hostPath": map[string]any{"path": "/etc/localtime"},
		}}
		container["volumeMounts"] = []any{map[string]any{
			"name": "localtime", "mountPath": "/etc/localtime", "readOnly": true,
		}}
	}
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment",
		"metadata": map[string]any{"name": "nginx", "namespace": "default", "resourceVersion": rv},
		"spec":     map[string]any{"template": map[string]any{"spec": spec}},
	}}
}

func TestCronHPAReplicaOwnershipRelease(t *testing.T) {
	gvr, _ := workloadGVR("apps", "Deployment")
	for _, tc := range []struct {
		name, warning string
		patches       int
	}{
		{name: "last CronHPA", patches: 2},
		{name: "another CronHPA targets the workload", warning: cronCleanupShared},
		{name: "replacement workload", warning: cronCleanupUnverified},
		{name: "listing denied", warning: cronCleanupUnverified},
		{name: "patch denied", warning: cronCleanupUnverified, patches: 1},
		{name: "revoked before live patch", warning: cronCleanupUnverified, patches: 1},
		{name: "resource version changed", warning: cronCleanupChanged, patches: 2},
		{name: "dry run changed the spec", warning: cronCleanupChanged, patches: 1},
		{name: "pending finalizer", warning: cronCleanupPending},
	} {
		t.Run(tc.name, func(t *testing.T) {
			target := deploymentObj("17", false)
			target.SetUID("workload-uid")
			if tc.name == "replacement workload" {
				target.SetUID("new-workload-uid")
			}
			_ = unstructured.SetNestedField(target.Object, int64(0), "spec", "replicas")
			entry := func(manager, subresource string, fields map[string]any) map[string]any {
				return map[string]any{"manager": manager, "subresource": subresource, "operation": "Update", "apiVersion": "apps/v1", "fieldsType": "FieldsV1", "fieldsV1": fields}
			}
			fields := []any{
				entry("another-manager", "scale", map[string]any{"f:spec": map[string]any{"f:replicas": map[string]any{}}}),
				entry(cronHPAFieldManager, "", map[string]any{"f:spec": map[string]any{"f:replicas": map[string]any{}}}),
				entry(cronHPAFieldManager, "scale", map[string]any{"f:spec": map[string]any{"f:replicas": map[string]any{}}}),
				entry(cronHPAFieldManager, "scale", map[string]any{"f:spec": map[string]any{"f:replicas": map[string]any{}, "f:other": map[string]any{}}}),
			}
			_ = unstructured.SetNestedSlice(target.Object, fields, "metadata", "managedFields")
			remaining := append(fields[:2:2], entry(cronHPAFieldManager, "scale", map[string]any{"f:spec": map[string]any{"f:other": map[string]any{}}}))
			cron := &unstructured.Unstructured{Object: map[string]any{
				"kind": "CronHorizontalPodAutoscaler", "apiVersion": cronHPAGVR.GroupVersion().String(),
				"metadata": map[string]any{"namespace": "default", "name": "old", "uid": "cron-uid"},
				"spec":     map[string]any{"scaleTargetRef": map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "name": "nginx"}},
			}}
			objects := []runtime.Object{target}
			if tc.name == "another CronHPA targets the workload" {
				cron.SetName("another")
				objects = append(objects, cron)
			}
			if tc.name == "pending finalizer" {
				now := metav1.Now()
				cron.SetDeletionTimestamp(&now)
				objects = append(objects, cron)
			}
			client := dynfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
				cronHPAGVR: "CronHorizontalPodAutoscalerList",
			}, objects...)
			denied := func(gvr schema.GroupVersionResource) error {
				return apierrors.NewForbidden(gvr.GroupResource(), "nginx", io.ErrUnexpectedEOF)
			}
			if tc.name == "listing denied" {
				client.PrependReactor("list", cronHPAGVR.Resource, func(k8stesting.Action) (bool, runtime.Object, error) {
					return true, nil, denied(cronHPAGVR)
				})
			}
			patches := 0
			client.PrependReactor("patch", "deployments", func(a k8stesting.Action) (bool, runtime.Object, error) {
				patches++
				p := a.(k8stesting.PatchActionImpl)
				if (len(p.GetPatchOptions().DryRun) > 0) != (patches == 1) || p.GetSubresource() != "" || p.GetPatchType() != types.JSONPatchType {
					t.Fatalf("unexpected patch options: %+v", p)
				}
				const want = `[{"op":"test","path":"/metadata/uid","value":"workload-uid"},{"op":"test","path":"/metadata/resourceVersion","value":"17"},{"op":"remove","path":"/metadata/managedFields/3/fieldsV1/f:spec/f:replicas"},{"op":"remove","path":"/metadata/managedFields/2"}]`
				if string(p.GetPatch()) != want {
					t.Fatalf("patch = %s", p.GetPatch())
				}
				if tc.name == "patch denied" {
					return true, nil, denied(gvr)
				}
				if tc.name == "resource version changed" && patches == 2 {
					return true, nil, apierrors.NewConflict(gvr.GroupResource(), "nginx", io.ErrUnexpectedEOF)
				}
				updated := target.DeepCopy()
				_ = unstructured.SetNestedSlice(updated.Object, remaining, "metadata", "managedFields")
				if tc.name == "dry run changed the spec" {
					_ = unstructured.SetNestedField(updated.Object, int64(1), "spec", "replicas")
				}
				return true, updated, nil
			})
			plan := &cronCleanup{
				namespace: "default", name: "old", targetName: "nginx", targetKind: "Deployment", targetGVR: gvr,
				targetUID: "workload-uid", cronUID: "cron-uid", client: client,
			}
			got := plan.release(t.Context(), func() bool { return tc.name != "revoked before live patch" || patches == 0 })
			if got != tc.warning || patches != tc.patches {
				t.Fatalf("warning = %q, patches = %d; want %q, %d", got, patches, tc.warning, tc.patches)
			}
		})
	}
}

func deploymentSpecPath() []string { return k8score.WorkloadPodSpecPath("apps", "Deployment") }

func hasNested(obj map[string]any, segs ...string) bool {
	_, found, _ := unstructured.NestedFieldNoCopy(obj, segs...)
	return found
}

// --- pure detection / patch construction ---

func TestStuckFieldPaths(t *testing.T) {
	specPath := deploymentSpecPath()

	t.Run("whole field omitted but survives", func(t *testing.T) {
		pre := deploymentObj("1", true)
		subm := deploymentObj("", false)
		post := deploymentObj("2", true)
		paths := stuckFieldPaths(pre, subm, post, specPath)
		want := map[string]bool{
			"/spec/template/spec/volumes":                   true,
			"/spec/template/spec/containers/0/volumeMounts": true,
		}
		if len(paths) != len(want) {
			t.Fatalf("paths = %v, want %v", paths, want)
		}
		for _, p := range paths {
			if !want[jsonPointer(p)] {
				t.Fatalf("unexpected path %v", p)
			}
		}
		// Deeper paths sort first so a container field is removed before the
		// container itself, and list indices stay stable.
		if jsonPointer(paths[0]) != "/spec/template/spec/containers/0/volumeMounts" {
			t.Fatalf("order = %v", paths)
		}
	})

	t.Run("submission keeps the field -> nothing stuck", func(t *testing.T) {
		pre := deploymentObj("1", true)
		subm := deploymentObj("", true)
		post := deploymentObj("2", true)
		if paths := stuckFieldPaths(pre, subm, post, specPath); len(paths) != 0 {
			t.Fatalf("paths = %v, want none", paths)
		}
	})

	t.Run("SSA already removed it -> nothing stuck", func(t *testing.T) {
		pre := deploymentObj("1", true)
		subm := deploymentObj("", false)
		post := deploymentObj("2", false)
		if paths := stuckFieldPaths(pre, subm, post, specPath); len(paths) != 0 {
			t.Fatalf("paths = %v, want none", paths)
		}
	})

	t.Run("field never present before -> nothing stuck", func(t *testing.T) {
		pre := deploymentObj("1", false)
		subm := deploymentObj("", false)
		post := deploymentObj("2", true)
		if paths := stuckFieldPaths(pre, subm, post, specPath); len(paths) != 0 {
			t.Fatalf("paths = %v, want none", paths)
		}
	})
}

func TestRemoveOrder(t *testing.T) {
	a := []string{"spec", "containers", "2"}
	b := []string{"spec", "containers", "10"}
	if !removeOrder(b, a) { // 10 > 2 numerically, not lexically
		t.Fatal("numeric index ordering failed")
	}
	deep := []string{"spec", "containers", "0", "image"}
	shallow := []string{"spec", "containers", "0"}
	if !removeOrder(deep, shallow) {
		t.Fatal("deeper path must sort first")
	}
}

func TestBuildRemovePatch(t *testing.T) {
	paths := [][]string{{"spec", "template", "spec", "volumes"}}
	out, err := buildRemovePatch(paths, "101")
	if err != nil {
		t.Fatal(err)
	}
	var ops []removePatchOp
	if err := json.Unmarshal(out, &ops); err != nil {
		t.Fatal(err)
	}
	if len(ops) != 2 || ops[0].Op != "test" || ops[0].Path != "/metadata/resourceVersion" || ops[0].Value != "101" {
		t.Fatalf("ops = %+v", ops)
	}
	if ops[1].Op != "remove" || ops[1].Path != "/spec/template/spec/volumes" {
		t.Fatalf("ops = %+v", ops)
	}
	// No resourceVersion -> no test op (still a valid removal patch).
	out, _ = buildRemovePatch(paths, "")
	_ = json.Unmarshal(out, &ops)
	if len(ops) != 1 || ops[0].Op != "remove" {
		t.Fatalf("ops = %+v", ops)
	}
}

func TestJSONPointerEscaping(t *testing.T) {
	if got := jsonPointer([]string{"a~b", "c/d"}); got != "/a~0b/c~1d" {
		t.Fatalf("pointer = %q", got)
	}
}

func TestRemoveRec(t *testing.T) {
	obj := deploymentObj("1", true).Object
	obj = removeRec(obj, []string{"spec", "template", "spec", "containers", "0", "volumeMounts"}).(map[string]any)
	obj = removeRec(obj, []string{"spec", "template", "spec", "volumes"}).(map[string]any)
	if hasNested(obj, "spec", "template", "spec", "volumes") {
		t.Fatal("volumes survived removal")
	}
	c0 := obj["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)["containers"].([]any)[0].(map[string]any)
	if _, ok := c0["volumeMounts"]; ok {
		t.Fatal("volumeMounts survived removal")
	}
	if c0["image"] != "nginx:1.25" {
		t.Fatalf("unrelated container field dropped: %v", c0)
	}
	// Removing a whole slice element shifts indices.
	list := map[string]any{"items": []any{"a", "b", "c"}}
	list = removeRec(list, []string{"items", "1"}).(map[string]any)
	if got := list["items"].([]any); len(got) != 2 || got[0] != "a" || got[1] != "c" {
		t.Fatalf("slice removal = %v", got)
	}
}

func TestWorkloadGVR(t *testing.T) {
	if gvr, ok := workloadGVR("apps", "Deployment"); !ok || gvr.Resource != "deployments" || gvr.Group != "apps" {
		t.Fatalf("deployment gvr = %v ok=%v", gvr, ok)
	}
	if _, ok := workloadGVR("", "ConfigMap"); ok {
		t.Fatal("ConfigMap must not be a supported workload")
	}
	if groupOfAPIVersion("apps/v1") != "apps" || groupOfAPIVersion("v1") != "" {
		t.Fatal("groupOfAPIVersion failed")
	}
}

// --- integration through the gateway proxy ---

// stuckChildStub stands in for a Radar child: GET serves the live object,
// PUT returns the SSA result (and adopts it as live), POST preview returns a
// canned review bundle. The dynamic-client reactor mutates live state on a
// successful removal, mirroring the cluster.
type stuckChildStub struct {
	mu       sync.Mutex
	current  map[string]any
	post     map[string]any
	preview  []byte
	putBody  string
	putCount int
	getCount int
}

func (s *stuckChildStub) handle(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	switch {
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/api/resources/preview"):
		_, _ = w.Write(s.preview)
	case r.Method == http.MethodPut && strings.Contains(r.URL.Path, "/api/resources/"):
		body, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		s.putBody = string(body)
		s.putCount++
		s.current = s.post
		s.mu.Unlock()
		_ = json.NewEncoder(w).Encode(s.post)
	case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/api/resources/"):
		s.mu.Lock()
		cur := s.current
		s.getCount++
		s.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"resource": cur})
	default:
		_, _ = w.Write([]byte(`{}`))
	}
}

func pointerSegs(p string) []string {
	p = strings.TrimPrefix(p, "/")
	if p == "" {
		return nil
	}
	parts := strings.Split(p, "/")
	for i, s := range parts {
		s = strings.ReplaceAll(s, "~1", "/")
		s = strings.ReplaceAll(s, "~0", "~")
		parts[i] = s
	}
	return parts
}

func deepCopyObj(o map[string]any) map[string]any {
	b, _ := json.Marshal(o)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	return m
}

// stuckGateway wires a stub child + a fake dynamic client whose patch reactor
// records the patch and applies the removals to the stub's live state.
func stuckGateway(t *testing.T, stub *stuckChildStub, seed *unstructured.Unstructured) (*gateway, *[]byte) {
	t.Helper()
	cfg := testConfig(t)
	repo := newMemRepo()
	_ = repo.AddAdmin("alice@example.com")
	_ = repo.AddCluster(ClusterRecord{Name: "alpha", Kubeconfig: minimalKubeconfig})
	sup := newSupervisor(cfg, repo)
	fakeKube(sup)

	gvr := schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	scheme := runtime.NewScheme()
	scheme.AddKnownTypeWithName(gvr.GroupVersion().WithKind("Deployment"), &unstructured.Unstructured{})
	scheme.AddKnownTypeWithName(gvr.GroupVersion().WithKind("DeploymentList"), &unstructured.UnstructuredList{})
	dyn := dynfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{gvr: "DeploymentList"}, seed)
	var gotPatch []byte
	dyn.PrependReactor("patch", "deployments", func(action k8stesting.Action) (bool, runtime.Object, error) {
		pa := action.(k8stesting.PatchAction)
		if pa.GetPatchType() != types.JSONPatchType {
			t.Errorf("patch type = %s, want JSONPatchType", pa.GetPatchType())
		}
		gotPatch = pa.GetPatch()
		patched := &unstructured.Unstructured{Object: deepCopyObj(stub.current)}
		var ops []removePatchOp
		_ = json.Unmarshal(pa.GetPatch(), &ops)
		for _, op := range ops {
			if op.Op == "remove" {
				patched.Object = removeRec(patched.Object, pointerSegs(op.Path)).(map[string]any)
			}
		}
		stub.mu.Lock()
		stub.current = patched.Object
		stub.mu.Unlock()
		return true, patched, nil
	})
	sup.dynamicClient = func(ClusterRecord) (dynamic.Interface, error) { return dyn, nil }

	srv := httptest.NewServer(http.HandlerFunc(stub.handle))
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())
	injectChild(t, sup, "alpha", port)
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, nil)
	if err != nil {
		t.Fatal(err)
	}
	return gw, &gotPatch
}

func putYAML(gw *gateway, path, body string) *httptest.ResponseRecorder {
	r := sessionRequest("PUT", path)
	r.Body = io.NopCloser(strings.NewReader(body))
	r.ContentLength = int64(len(body))
	r.Header.Set("Content-Type", "application/yaml")
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, r)
	return rec
}

func TestStuckFieldUpdateCompletesRemoval(t *testing.T) {
	pre := deploymentObj("100", true)
	post := deploymentObj("101", true) // SSA kept the stuck volume + mount
	submYAML, _ := yaml.Marshal(deploymentObj("", false).Object)
	stub := &stuckChildStub{current: pre.Object, post: post.Object}
	gw, gotPatch := stuckGateway(t, stub, post)

	rec := putYAML(gw, "/c/alpha/api/resources/Deployment/default/nginx", string(submYAML))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
	}
	if *gotPatch == nil {
		t.Fatal("no follow-up removal patch issued")
	}
	var ops []removePatchOp
	_ = json.Unmarshal(*gotPatch, &ops)
	if ops[0].Op != "test" || ops[0].Path != "/metadata/resourceVersion" || ops[0].Value != "101" {
		t.Fatalf("resourceVersion not pinned: %+v", ops)
	}
	removed := map[string]bool{}
	for _, op := range ops[1:] {
		if op.Op != "remove" {
			t.Fatalf("unexpected op %+v", op)
		}
		removed[op.Path] = true
	}
	if !removed["/spec/template/spec/volumes"] || !removed["/spec/template/spec/containers/0/volumeMounts"] {
		t.Fatalf("removals = %v", removed)
	}
	// The response is the refreshed object: the stuck fields are gone.
	var resp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if hasNested(resp, "spec", "template", "spec", "volumes") {
		t.Fatalf("volumes still in response: %s", rec.Body.String())
	}
	if stub.putCount != 1 {
		t.Fatalf("PUT forwarded %d times, want 1", stub.putCount)
	}
}

func TestStuckFieldUpdateNoStuckPassesThrough(t *testing.T) {
	pre := deploymentObj("100", true)
	post := deploymentObj("101", true)
	submYAML, _ := yaml.Marshal(deploymentObj("", true).Object) // user kept the volume
	stub := &stuckChildStub{current: pre.Object, post: post.Object}
	gw, gotPatch := stuckGateway(t, stub, post)

	rec := putYAML(gw, "/c/alpha/api/resources/Deployment/default/nginx", string(submYAML))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
	if *gotPatch != nil {
		t.Fatalf("unexpected patch when nothing stuck: %s", *gotPatch)
	}
	if !strings.Contains(rec.Body.String(), "volumes") {
		t.Fatalf("response lost the retained volume: %s", rec.Body.String())
	}
}

func TestStuckFieldUpdateNonWorkloadPassesThrough(t *testing.T) {
	cm := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "ConfigMap",
		"metadata": map[string]any{"name": "cfg", "namespace": "default", "resourceVersion": "5"},
		"data":     map[string]any{"k": "v"},
	}}
	cmYAML, _ := yaml.Marshal(cm.Object)
	stub := &stuckChildStub{current: cm.Object, post: cm.Object}
	gw, gotPatch := stuckGateway(t, stub, cm)

	rec := putYAML(gw, "/c/alpha/api/resources/ConfigMap/default/cfg", string(cmYAML))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
	if *gotPatch != nil {
		t.Fatalf("non-workload must not trigger a patch: %s", *gotPatch)
	}
	// The submitted body reached the child byte-identical (no gateway rewrite).
	if stub.putBody != string(cmYAML) {
		t.Fatalf("child PUT body = %q, want %q", stub.putBody, cmYAML)
	}
	if stub.getCount != 0 {
		t.Fatalf("non-workload should not pre-read the object: getCount=%d", stub.getCount)
	}
}

func TestStuckFieldPreviewAdjusted(t *testing.T) {
	pre := deploymentObj("100", true)
	post := deploymentObj("101", true)
	subm := deploymentObj("", false)
	baseYAML, _ := yaml.Marshal(pre.Object)
	submYAML, _ := yaml.Marshal(subm.Object)
	predYAML, _ := yaml.Marshal(post.Object)
	preview, _ := json.Marshal(map[string]any{
		"documents": []any{map[string]any{
			"status": "accepted", "action": "update",
			"kind": "Deployment", "apiVersion": "apps/v1",
			"submittedYaml": string(submYAML), "baselineYaml": string(baseYAML), "predictedYaml": string(predYAML),
		}},
		"nonAtomic": false, "context": "ctx-one",
	})
	stub := &stuckChildStub{current: pre.Object, post: post.Object, preview: preview}
	gw, _ := stuckGateway(t, stub, post)

	r := sessionRequest("POST", "/c/alpha/api/resources/preview")
	r.Body = io.NopCloser(strings.NewReader(string(submYAML)))
	r.ContentLength = int64(len(submYAML))
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, r)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Documents []struct {
			PredictedYAML string `json:"predictedYaml"`
		} `json:"documents"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Documents) != 1 {
		t.Fatalf("documents = %+v", resp.Documents)
	}
	pred := resp.Documents[0].PredictedYAML
	if strings.Contains(pred, "volumes") || strings.Contains(pred, "localtime") {
		t.Fatalf("preview still predicts the stuck field:\n%s", pred)
	}
	if !strings.Contains(pred, "nginx:1.25") {
		t.Fatalf("preview lost unrelated content:\n%s", pred)
	}
}

// A preview with no stuck field is forwarded byte-identical (no re-marshal).
func TestStuckFieldPreviewUnchangedPassthrough(t *testing.T) {
	pre := deploymentObj("100", true)
	post := deploymentObj("101", true)
	subm := deploymentObj("", true) // nothing omitted
	baseYAML, _ := yaml.Marshal(pre.Object)
	submYAML, _ := yaml.Marshal(subm.Object)
	predYAML, _ := yaml.Marshal(post.Object)
	preview, _ := json.Marshal(map[string]any{
		"documents": []any{map[string]any{
			"status": "accepted", "action": "update",
			"kind": "Deployment", "apiVersion": "apps/v1",
			"submittedYaml": string(submYAML), "baselineYaml": string(baseYAML), "predictedYaml": string(predYAML),
		}},
	})
	stub := &stuckChildStub{current: pre.Object, post: post.Object, preview: preview}
	gw, _ := stuckGateway(t, stub, post)

	r := sessionRequest("POST", "/c/alpha/api/resources/preview")
	r.Body = io.NopCloser(strings.NewReader(string(submYAML)))
	r.ContentLength = int64(len(submYAML))
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, r)
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
	if rec.Body.String() != string(preview) {
		t.Fatalf("unchanged preview was rewritten:\n%s", rec.Body.String())
	}
}

// The patch is pinned to the post-apply resourceVersion: a concurrent write
// (version moved on) must fail the patch, and the applied state is surfaced.
func TestStuckFieldRemovalConflictSurfacesApplied(t *testing.T) {
	pre := deploymentObj("100", true)
	post := deploymentObj("101", true)
	submYAML, _ := yaml.Marshal(deploymentObj("", false).Object)
	stub := &stuckChildStub{current: pre.Object, post: post.Object}
	gw, gotPatch := stuckGateway(t, stub, post)
	// Override the reactor to simulate a conflict (resourceVersion moved on).
	sup := gw.sup
	gvr := schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	scheme := runtime.NewScheme()
	scheme.AddKnownTypeWithName(gvr.GroupVersion().WithKind("Deployment"), &unstructured.Unstructured{})
	scheme.AddKnownTypeWithName(gvr.GroupVersion().WithKind("DeploymentList"), &unstructured.UnstructuredList{})
	dyn := dynfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{gvr: "DeploymentList"}, post)
	dyn.PrependReactor("patch", "deployments", func(action k8stesting.Action) (bool, runtime.Object, error) {
		*gotPatch = action.(k8stesting.PatchAction).GetPatch()
		return true, nil, errConflict
	})
	sup.dynamicClient = func(ClusterRecord) (dynamic.Interface, error) { return dyn, nil }

	rec := putYAML(gw, "/c/alpha/api/resources/Deployment/default/nginx", string(submYAML))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d, want the applied state surfaced", rec.Code)
	}
	if *gotPatch == nil {
		t.Fatal("patch was not attempted")
	}
	// SSA already applied; the response carries the post-apply object.
	if !strings.Contains(rec.Body.String(), "volumes") {
		t.Fatalf("applied state not surfaced: %s", rec.Body.String())
	}
}

var errConflict = &conflictError{}

type conflictError struct{}

func (e *conflictError) Error() string {
	return "the object has been modified; please apply your changes to the latest version"
}
