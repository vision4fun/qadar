package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	authv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

func TestACKInvestigationAccessAndReplay(t *testing.T) {
	const (
		runs     = "/c/alpha/api/diagnose/runs"
		bob      = "bob@example.com"
		carol    = "carol@example.com"
		followup = `{"question":"Which status should I check?","ackConfirmed":true}`
	)
	g, sup, _ := testGatewayWithAdmins(t, "alice@example.com")
	repo := sup.repo
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	records, err := repo.ListClusters()
	must(err)
	for _, rec := range records {
		rec.TimelineID, rec.Context = "instance-"+rec.Name, "ctx-"+rec.Name
		must(repo.UpdateCluster(rec))
		c := sup.find(rec.Name)
		c.timelineID, c.kubeconfig = rec.TimelineID, rec.Kubeconfig
	}
	must(repo.CreateProject("alpha", "retail", ""))
	must(repo.SetProjectNamespace("alpha", "retail", "shop"))
	for _, user := range []string{bob, carol} {
		_, err := repo.RecordLogin(user, []string{"fresh-db-group"}, nil)
		must(err)
		must(repo.SetProjectMember("alpha", "retail", user, roleReadonly, sourceManual))
	}
	must(repo.SetUserNamespace(bob, "alpha", "other", roleReadonly))
	must(repo.SetUserNamespace(bob, "beta", "shop", roleReadonly))
	fixture := ackAgentConfig{Region: "cn-hangzhou", ClusterID: "cloud-id-only", AccessKeyID: "test-key-id", AccessKeySecret: "test-secret-fixture"}
	must(repo.SetACKAgentConfig(t.Context(), "alpha", fixture))
	if cfg, ok := g.ackInvestigationConfig(t.Context(), sup.find("alpha")); !ok || cfg.Language != "zh" || cfg.TimeoutSeconds != ackAgentDefaultTimeout {
		t.Fatal("stored settings did not resolve to default language and timeout")
	}
	fixture.Language, fixture.TimeoutSeconds = "en", 10
	must(repo.SetACKAgentConfig(t.Context(), "alpha", fixture))

	client := fake.NewSimpleClientset()
	client.Resources = []*metav1.APIResourceList{
		{GroupVersion: "apps/v1", APIResources: []metav1.APIResource{{Name: "deployments", Kind: "Deployment", Namespaced: true, Verbs: metav1.Verbs{"get"}}}},
		{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "nodes", Kind: "Node", Verbs: metav1.Verbs{"get"}}}},
	}
	var allow atomic.Bool
	allow.Store(true)
	client.PrependReactor("create", "subjectaccessreviews", func(action ktesting.Action) (bool, runtime.Object, error) {
		review := action.(ktesting.CreateAction).GetObject().(*authv1.SubjectAccessReview)
		spec := review.Spec
		attrs := spec.ResourceAttributes
		if spec.User != bob || !slices.Equal(spec.Groups, []string{"fresh-db-group", "system:authenticated"}) ||
			attrs.Verb != "get" || attrs.Group != "apps" || attrs.Version != "v1" || attrs.Resource != "deployments" || attrs.Namespace != "shop" || attrs.Name != "web" {
			t.Errorf("unexpected authorization request: %+v %+v", spec, attrs)
		}
		review.Status.Allowed = allow.Load()
		return true, review, nil
	})
	sup.kubeClient = func(ClusterRecord) (kubernetes.Interface, error) { return client, nil }

	type cloudRequest struct {
		ThreadID string `json:"threadId"`
		RunID    string `json:"runId"`
		Messages []struct {
			Content string `json:"content"`
		} `json:"messages"`
		Props map[string]any `json:"forwardedProps"`
	}
	invocations := make(chan cloudRequest, 4)
	releaseFollowup := make(chan struct{})
	g.ackAgentHTTP = &http.Client{Transport: ackAgentTestTransport(func(r *http.Request) (*http.Response, error) {
		var payload cloudRequest
		raw, err := io.ReadAll(r.Body)
		if err != nil || json.Unmarshal(raw, &payload) != nil || len(payload.Messages) != 1 {
			t.Error("invalid upstream request")
		}
		for _, private := range []string{"private-issue-reference", "cloud-id-only", "test-secret-fixture", "fresh-db-group", bob, `"tools"`} {
			if strings.Contains(string(raw), private) {
				t.Errorf("unexpected cloud payload field: %s", private)
			}
		}
		if payload.Props["type"] != "QA" || payload.Props["agentMode"] != false || payload.Props["language"] != "en" {
			t.Error("not a read-only QA request")
		}
		invocations <- payload
		if len(payload.Messages) == 1 && payload.Messages[0].Content == "Which status should I check?" {
			select {
			case <-releaseFollowup:
			case <-r.Context().Done():
				return nil, r.Context().Err()
			}
		}
		return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(strings.NewReader(ackAgentTestAnswer + ackAgentTestSuccess))}, nil
	})}
	call := func(method, path, user, body string, status int) string {
		t.Helper()
		res := doJSON(g, sessionRequestAs(method, path, user, body))
		if res.Code != status {
			t.Fatalf("%s %s as %s = %d, want %d: %s", method, path, user, res.Code, status, res.Body)
		}
		return res.Body.String()
	}
	getInvocation := func() cloudRequest {
		t.Helper()
		select {
		case p := <-invocations:
			return p
		case <-time.After(3 * time.Second):
			t.Fatal("cloud request missing")
			return cloudRequest{}
		}
	}
	var probe struct {
		Enabled  bool   `json:"enabled"`
		Eligible bool   `json:"eligible"`
		Reason   string `json:"unavailableReason"`
	}
	got := call("GET", "/c/alpha/api/agents", bob, "", 200)
	must(json.Unmarshal([]byte(got), &probe))
	if !probe.Enabled || !probe.Eligible || probe.Reason != "" || !strings.Contains(got, `"hosted":true`) || strings.Contains(got, "test-key-id") {
		t.Fatalf("configured ACK Agent should enable the investigation workspace: %s", got)
	}
	got = call("GET", "/c/beta/api/agents", bob, "", 200)
	must(json.Unmarshal([]byte(got), &probe))
	if probe.Enabled || probe.Eligible || probe.Reason != "shared" {
		t.Fatalf("unconfigured cluster should not open the investigation workspace: %s", got)
	}
	instance := ackInvestigationInstance(sup.find("alpha"))
	initial := `{"kind":"Deployment","group":"apps","namespace":"shop","name":"web","agent":"ack-agent","ackIssueReason":"CrashLoopBackOff","issueId":"private-issue-reference","ackConfirmed":true,"ackClusterInstance":"` + instance + `"}`
	call("POST", runs, bob, strings.Replace(initial, `"ackConfirmed":true`, `"ackConfirmed":false`, 1), 400)
	call("POST", runs, bob, strings.Replace(initial, `"shop"`, `"no-access"`, 1), 403)
	call("POST", runs, bob, `{"kind":"Node","group":"","namespace":"","name":"node-a","ackConfirmed":true,"ackClusterInstance":"`+instance+`"}`, 403)
	call("POST", runs, bob, strings.Replace(initial, `"apps"`, `""`, 1), 400)
	allow.Store(false)
	call("POST", runs, bob, initial, 403)
	allow.Store(true)
	cross := sessionRequestAs("POST", runs, bob, initial)
	cross.Header.Set("Origin", "https://fixture.invalid")
	if res := doJSON(g, cross); res.Code != 403 {
		t.Fatalf("cross-origin status %d", res.Code)
	}
	if len(invocations) != 0 {
		t.Fatal("denied request reached cloud")
	}

	var run ackInvestigationSummary
	must(json.Unmarshal([]byte(call("POST", runs, bob, initial, 201)), &run))
	if !ackInvestigationID.MatchString(run.ID) || !run.OwnedByMe || run.Visibility != "private" {
		t.Fatalf("unexpected summary: %+v", run)
	}
	first := getInvocation()
	if first.ThreadID != run.ID || !strings.Contains(first.Messages[0].Content, "CrashLoopBackOff") || !strings.Contains(first.Messages[0].Content, "Namespace: shop") {
		t.Fatal("first request did not match preview")
	}
	path := runs + "/" + run.ID
	for _, suffix := range []string{"", "/stream"} {
		call("GET", path+suffix, carol, "", 404)
	}
	call("POST", path+"/turns", carol, followup, 404)
	call("POST", path+"/stop", carol, "", 404)
	call("GET", strings.Replace(path, "/alpha/", "/beta/", 1), bob, "", 404)
	if got := call("GET", runs, carol, "", 200); strings.Contains(got, run.ID) {
		t.Fatal("another user's run was listed")
	}
	call("POST", path+"/turns", bob, `{"apply":true,"ackConfirmed":true}`, 400)
	call("POST", path+"/turns", bob, `{"question":"unconfirmed"}`, 400)

	server := httptest.NewServer(g)
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	request := sessionRequestAs("GET", server.URL+path+"/stream", bob, "")
	request.RequestURI = ""
	request.Header.Set("Last-Event-ID", "2")
	stream, err := server.Client().Do(request.WithContext(ctx))
	must(err)
	defer stream.Body.Close()
	if stream.StatusCode != 200 || stream.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("stream status %d", stream.StatusCode)
	}
	scanner := bufio.NewScanner(stream.Body)
	waitFor := func(text string) string {
		t.Helper()
		var output strings.Builder
		for scanner.Scan() {
			line := scanner.Text()
			output.WriteString(line + "\n")
			if strings.Contains(line, text) {
				return output.String()
			}
		}
		t.Fatalf("stream did not contain %q: %s (%v)", text, output.String(), scanner.Err())
		return ""
	}
	if got := waitFor("A Pod is a Kubernetes workload unit."); strings.Contains(got, "id: 1\n") || strings.Contains(got, "id: 2\n") || strings.Contains(got, "evidenceRef") {
		t.Fatalf("replay repeated prior events or fabricated evidence: %q", got)
	}
	rotated := fixture
	rotated.AccessKeySecret = "rotated-secret-fixture"
	must(repo.SetACKAgentConfig(t.Context(), "alpha", rotated))
	call("POST", path+"/turns", bob, followup, 409)
	must(repo.SetACKAgentConfig(t.Context(), "alpha", fixture))
	call("POST", path+"/turns", bob, followup, 202)
	second := getInvocation()
	if second.ThreadID != first.ThreadID || second.RunID == first.RunID || second.Messages[0].Content != "Which status should I check?" {
		t.Fatal("follow-up did not reuse only the thread")
	}
	// 丢掉目标命名空间，但保留其他命名空间的授权；缓存和已连接的流都不能绕过撤权。
	must(repo.RemoveProjectNamespace("alpha", "retail", "shop"))
	close(releaseFollowup)
	if got := waitFor("event: history_unavailable"); strings.Contains(got, "Which status") || strings.Contains(got, "A Pod") {
		t.Fatalf("revoked stream leaked a new event: %q", got)
	}
	if got := call("GET", runs, bob, "", 200); strings.Contains(got, run.ID) {
		t.Fatal("revoked run was listed")
	}
	call("GET", path, bob, "", 404)
	call("GET", path+"/stream", bob, "", 404)
	call("POST", path+"/turns", bob, followup, 404)

	must(repo.SetProjectNamespace("alpha", "retail", "shop"))
	allow.Store(false)
	call("GET", path, bob, "", 404)
	allow.Store(true)
	// 同名重纳管后保留用户原有的测试授权，旧 ID 仍不可见。
	oldChild := sup.find("alpha")
	record, err := sup.clusterForRemoval("alpha")
	must(err)
	record.TimelineID = "instance-alpha-new"
	must(repo.UpdateCluster(record))
	injectChild(t, sup, "alpha", oldChild.port)
	newChild := sup.find("alpha")
	newChild.timelineID, newChild.kubeconfig = record.TimelineID, record.Kubeconfig
	call("POST", runs, bob, initial, 409)
	call("GET", path, bob, "", 404)
	call("POST", path+"/turns", bob, followup, 404)
}
