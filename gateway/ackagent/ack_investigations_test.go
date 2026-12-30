package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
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

func (m *memRepo) CreateACKInvestigationIndex(_ context.Context, row ackInvestigationIndex) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.ackIndexes = append(m.ackIndexes, row)
	return nil
}

func (m *memRepo) ClaimACKInvestigationTurn(_ context.Context, expected ackInvestigationIndex, nextTurn int, at time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.ackIndexes {
		row := &m.ackIndexes[i]
		if row.summary.ID == expected.summary.ID && row.owner == expected.owner && row.instance == expected.instance && row.backend == expected.backend &&
			row.summary.Status == expected.summary.Status && (row.summary.Status == "done" || row.summary.Status == ackInvestigationAwaiting) &&
			row.turns == expected.turns && row.mode == expected.mode && row.summary.UpdatedAt.After(at.Add(-ackInvestigationTTL)) {
			row.summary.Status, row.summary.UpdatedAt, row.turns = "running", at, nextTurn
			return true, nil
		}
	}
	return false, nil
}

func (m *memRepo) UpdateACKInvestigationIndex(_ context.Context, id, status string, at time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.ackIndexes {
		if s := &m.ackIndexes[i].summary; s.ID == id {
			s.Status, s.UpdatedAt = status, at
			return nil
		}
	}
	return sql.ErrNoRows
}

func (m *memRepo) ListACKInvestigationIndexes(_ context.Context, owner, instance, backend, id string, since time.Time) ([]ackInvestigationIndex, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var rows []ackInvestigationIndex
	for _, row := range m.ackIndexes {
		if row.owner == owner && row.instance == instance && row.backend == backend && (id == "" || row.summary.ID == id) && row.summary.UpdatedAt.After(since) {
			rows = append(rows, row)
		}
	}
	return rows, nil
}

const ackTestFindingsJSON = `{"summary":"Check the rollout events","root_cause":"","inconclusive":true,"certainty":"suspected","unresolved":["No rollout events were available"],"steps":[{"kind":"verify","text":"Inspect rollout events","precondition":"Use the current rollout"}]}`

func ackTestFindingsAnswer(report, fields string) string {
	return report + "\n\n" + ackFindingsFence + "\n" + fields + "\n```"
}

func TestACKFindingsDiagnosis(t *testing.T) {
	const prose = "分析正文。"
	assessment := `{"summary":"可能是探针失败","root_cause":"Readiness probe failure","certainty":"established","steps":[{"kind":"mitigate","text":"Review the probe"}],"revises_assessment":true,"recommended_index":1,"healthy":true,"root_cause_evidence_refs":["invented-ref"],"evidence":[{"ref":"invented-ref"}]}`
	dx := ackFindingsDiagnosis(ackTestFindingsAnswer(prose+" [[radar:evidence=0]]", assessment), true)
	if dx.Report != prose || dx.Summary != "可能是探针失败" || dx.RootCause != "Readiness probe failure" || dx.Certainty != "likely" || !dx.RevisesAssessment ||
		len(dx.Steps) != 1 || !slices.Equal(dx.Remediation, []string{"Review the probe"}) {
		t.Fatalf("bad revised assessment: %+v", dx)
	}
	if dx.Healthy || dx.RecommendedIndex != nil || dx.RootCauseEvidence != nil || len(dx.Evidence) != 0 || len(dx.RuledOut) != 0 {
		t.Fatalf("structured answer granted unverified evidence or Apply: %+v", dx)
	}

	initial := ackFindingsDiagnosis(strings.ReplaceAll(ackTestFindingsAnswer(prose, ackTestFindingsJSON), "\n", "\r\n"), false)
	if initial.Summary != "Check the rollout events" || !initial.Inconclusive || initial.Certainty != "suspected" || len(initial.Unresolved) != 1 || initial.RevisesAssessment ||
		len(initial.Steps) != 1 || initial.Steps[0].Kind != "verify" || initial.Steps[0].Precondition != "Use the current rollout" || initial.Report != prose {
		t.Fatalf("bad initial assessment: %+v", initial)
	}
	for _, tc := range []struct {
		name, answer, report string
		followup             bool
	}{
		{"plain Markdown", prose + "\n```json\n{\"summary\":\"example only\"}\n```", prose + "\n```json\n{\"summary\":\"example only\"}\n```", false},
		{"malformed footer", ackTestFindingsAnswer(prose, `{"summary":}`), prose, false},
		{"nonfinal footer", ackTestFindingsAnswer(prose, ackTestFindingsJSON) + "\n\nAdditional text.", prose + "\n\n\nAdditional text.", false},
		{"ordinary follow-up", ackTestFindingsAnswer(prose, `{"revises_assessment":false}`), prose, true},
		{"full follow-up without revision", ackTestFindingsAnswer(prose, ackTestFindingsJSON), prose, true},
		{"incomplete revision", ackTestFindingsAnswer(prose, `{"revises_assessment":true,"summary":"Incomplete"}`), prose, true},
		{"older plain follow-up", prose, prose, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dx := ackFindingsDiagnosis(tc.answer, tc.followup)
			if dx.Report != tc.report || dx.Summary != "" || dx.RevisesAssessment || len(dx.Remediation) != 0 || (tc.followup && dx.RootCause != "") {
				t.Fatalf("answer should remain plain text: %+v", dx)
			}
		})
	}
}

func TestACKFindingsProse(t *testing.T) {
	const prose = "Report text.\n\n"
	answer := ackTestFindingsAnswer("Report text.", ackTestFindingsJSON)
	for i := len(prose); i <= len(answer); i++ {
		if got := ackFindingsProse(answer[:i], true); got != prose {
			t.Fatalf("footer leaked on byte %d: %q", i, got)
		}
	}
	plain := "Report text.\n```json\n{\"status\":\"ok\"}\n```"
	if got := ackFindingsProse(plain, false); got != plain {
		t.Fatalf("ordinary code fence did not survive: %q", got)
	}
}

func TestACKFindingsArchivedQuestions(t *testing.T) {
	const question = "What's next?"
	const quoted = question + ackFindingsFollowupEN + "\nWhat does this mean?"
	for _, tc := range []struct {
		name, content, want string
	}{
		{"legacy", question + ackFindingsInstruction, question},
		{"Chinese", question + ackFindingsFollowupZH, question},
		{"English", question + ackFindingsFollowupEN, question},
		{"original question", question, question},
		{"embedded quote", quoted, quoted},
	} {
		t.Run(tc.name, func(t *testing.T) {
			turns := ackArchivedTurns([]ackAgentHistoryMessage{
				{Type: "human", Content: "Initial prompt" + ackFindingsInstruction},
				{Type: "human", Content: tc.content},
			})
			if len(turns) != 2 || turns[0].question != "" || turns[1].question != tc.want {
				t.Fatalf("unexpected archived questions: %+v", turns)
			}
		})
	}
}

func TestACKInvestigationResume(t *testing.T) {
	const admin, member = "alice@example.com", "bob@example.com"
	const route = "/c/alpha/api/diagnose/runs"
	g, sup, _ := testGatewayWithAdmins(t, admin, "backup@example.com")
	repo := sup.repo
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	clusters, err := repo.ListClusters()
	must(err)
	c := sup.find("alpha")
	for _, rec := range clusters {
		if rec.Name == c.name {
			rec.TimelineID = "resume-instance"
			must(repo.UpdateCluster(rec))
			c.timelineID, c.kubeconfig = rec.TimelineID, rec.Kubeconfig
		}
	}
	_, err = repo.RecordLogin(member, nil, nil)
	must(err)
	must(repo.SetUserNamespace(member, c.name, "shop", roleReadonly))
	cfg := ackAgentConfig{Mode: ackModeAgent, Region: ackAgentRegion, ClusterID: "fixture-ack", AccessKeyID: "fixture-key", AccessKeySecret: "fixture-secret", TimeoutSeconds: 10}
	must(repo.SetACKAgentConfig(t.Context(), c.name, cfg))
	client := fake.NewSimpleClientset()
	client.Resources = []*metav1.APIResourceList{
		{GroupVersion: "apps/v1", APIResources: []metav1.APIResource{{Name: "deployments", Kind: "Deployment", Namespaced: true, Verbs: metav1.Verbs{"get"}}}},
	}
	var allow atomic.Bool
	allow.Store(true)
	client.PrependReactor("create", "subjectaccessreviews", func(action ktesting.Action) (bool, runtime.Object, error) {
		review := action.(ktesting.CreateAction).GetObject().(*authv1.SubjectAccessReview)
		review.Status.Allowed = allow.Load()
		return true, review, nil
	})
	sup.kubeClient = func(ClusterRecord) (kubernetes.Interface, error) { return client, nil }

	type invocation struct {
		ThreadID string          `json:"threadId"`
		RunID    string          `json:"runId"`
		Messages json.RawMessage `json:"messages"`
		Resume   json.RawMessage `json:"resume"`
		Props    struct {
			Language string            `json:"language"`
			Context  map[string]string `json:"ackContext"`
		} `json:"forwardedProps"`
	}
	calls := make(chan invocation, 16)
	var targetVariant atomic.Int32
	g.ackAgentHTTP = &http.Client{Transport: ackAgentTestTransport(func(r *http.Request) (*http.Response, error) {
		var req invocation
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			return nil, err
		}
		calls <- req
		stream := ackAgentTestSuccess
		if len(req.Resume) == 0 {
			args := `{"cluster_id":"fixture-ack","namespace":"shop","kind":"deployment","name":"web","patch":"private patch value"}`
			switch targetVariant.Load() {
			case 1:
				args = `{"namespace":"shop","kind":"deployment","name":"web"}`
			case 2:
				args = `{"clusterId":"fixture-ack","namespace":"other-namespace","kind":"deployment"}`
			}
			stream = ackAgentTestAnswer + `data: {"type":"TOOL_CALL_START","toolCallId":"tool-1","toolCallName":"k8s_resource_patch"}` + "\n\n" +
				fmt.Sprintf(`data: {"type":"TOOL_CALL_ARGS","toolCallId":"tool-1","delta":%q}`+"\n\n", args) +
				`data: {"type":"TOOL_CALL_END","toolCallId":"tool-1"}` + "\n\n" +
				fmt.Sprintf(`data: {"type":"RUN_FINISHED","threadId":%q,"runId":%q,"outcome":{"type":"interrupt","interrupts":[{"id":"approve-1","reason":"tool_call_approve","toolCallId":"tool-1","message":"Restart Deployment shop/web?"},{"id":"ask-1","reason":"ask_human","message":"Which time window?","metadata":{"hidden":"private upstream metadata"}}]}}`+"\n\n", req.ThreadID, req.RunID)
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(strings.NewReader(stream))}, nil
	})}
	nextCall := func() invocation {
		t.Helper()
		select {
		case call := <-calls:
			return call
		case <-time.After(3 * time.Second):
			t.Fatal("upstream request missing")
			return invocation{}
		}
	}
	call := func(method, url, user, body string, want int) string {
		t.Helper()
		res := doJSON(g, sessionRequestAs(method, url, user, body))
		if res.Code != want {
			t.Fatalf("%s %s as %s = %d, want %d: %s", method, url, user, res.Code, want, res.Body)
		}
		return res.Body.String()
	}
	wait := func(path, user, want string) {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if strings.Contains(call("GET", path, user, "", 200), `"status":"`+want+`"`) {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatalf("status did not reach %s", want)
	}
	start := func(user string) (invocation, string) {
		t.Helper()
		body := `{"kind":"Deployment","group":"apps","namespace":"shop","name":"web","ackConfirmed":true,"ackClusterInstance":"` + ackInvestigationInstance(c) + `"}`
		var summary ackInvestigationSummary
		must(json.Unmarshal([]byte(call("POST", route, user, body, 201)), &summary))
		first := nextCall()
		path := route + "/" + summary.ID
		wait(path, user, ackInvestigationAwaiting)
		return first, path
	}
	responses := func(first invocation, decision string) string {
		return fmt.Sprintf(`{"batchId":%q,"ackLanguage":"en","answers":[{"id":"ask-1","answer":" Last 30 minutes "},{"id":"approve-1","answer":%q}]}`, first.RunID, decision)
	}
	readTranscript := func(user, threadID string) string {
		run := g.ackRuns.owned(c, user, threadID)[0]
		run.mu.Lock()
		defer run.mu.Unlock()
		return string(slices.Concat(run.events...))
	}
	first, path := start(admin)
	run := g.ackRuns.owned(c, admin, first.ThreadID)[0]
	transcript := readTranscript(admin, first.ThreadID)
	if !strings.Contains(transcript, `"canApprove":true`) || !strings.Contains(transcript, `"tool":"k8s_resource_patch"`) ||
		!strings.Contains(transcript, `"toolTarget":{"clusterId":"fixture-ack","kind":"deployment","namespace":"shop","name":"web"}`) ||
		strings.Contains(transcript, "private upstream metadata") || strings.Contains(transcript, "private patch value") || strings.Contains(transcript, `"toolCallId"`) {
		t.Fatalf("unexpected review transcript: %s", transcript)
	}
	call("POST", path+"/turns", admin, `{"question":"yes"}`, 409)
	call("POST", path+"/resume", member, responses(first, "yes"), 404)
	call("POST", path+"/resume", admin, fmt.Sprintf(`{"batchId":%q,"answers":[{"id":"tool-1","answer":"yes"},{"id":"ask-1","answer":"x"}]}`, first.RunID), 400)
	call("POST", path+"/resume", admin, fmt.Sprintf(`{"batchId":%q,"answers":[{"id":"ask-1","answer":"x"}]}`, first.RunID), 400)
	call("POST", path+"/resume", admin, `{"batchId":"stale"}`, 409)
	forged := strings.TrimSuffix(responses(first, "yes"), "}") + `,"ackContext":{"namespace":"other"}}`
	call("POST", path+"/resume", admin, forged, 400)
	allow.Store(false)
	call("POST", path+"/resume", admin, responses(first, "yes"), 404)
	allow.Store(true)
	c.mu.Lock()
	c.production, c.confirmPolicy = true, confirmPolicyDual
	c.mu.Unlock()
	call("POST", path+"/resume", admin, responses(first, "yes"), 403)
	c.mu.Lock()
	c.production, c.confirmPolicy = false, ""
	c.mu.Unlock()
	if len(calls) != 0 {
		t.Fatal("invalid approval reached ACK")
	}
	call("POST", path+"/resume", admin, responses(first, "yes"), 202)
	call("POST", path+"/resume", admin, responses(first, "yes"), 409)
	resumed := nextCall()
	wantResume := `[{"interruptId":"approve-1","status":"resolved","payload":{"decision":"yes"}},{"interruptId":"ask-1","status":"resolved","payload":"Last 30 minutes"}]`
	if resumed.ThreadID != first.ThreadID || resumed.RunID == first.RunID || resumed.Messages != nil || string(resumed.Resume) != wantResume ||
		resumed.Props.Language != "en" || len(resumed.Props.Context) != 1 || resumed.Props.Context["clusterId"] != cfg.ClusterID {
		t.Fatalf("invalid resume request: %+v (%s)", resumed, resumed.Resume)
	}
	wait(path, admin, "done")
	run.mu.Lock()
	transcript = string(slices.Concat(run.events...))
	turns := run.turns
	run.mu.Unlock()
	if turns != 1 || strings.Count(transcript, `"type":"turn"`) != 1 || !strings.Contains(transcript, `"report":"A Pod is a Kubernetes workload unit."`) {
		t.Fatalf("resume should finish the same turn and retain text: %s", transcript)
	}
	targetVariant.Store(1)
	first, path = start(admin)
	if transcript = readTranscript(admin, first.ThreadID); !strings.Contains(transcript, `"approvalBlock":"target_cluster_unavailable"`) ||
		!strings.Contains(transcript, `"toolTarget":{"clusterId":"","kind":"deployment","namespace":"shop","name":"web"}`) ||
		strings.Contains(transcript, `"canApprove":true`) {
		t.Fatalf("missing tool cluster must not inherit the investigation cluster: %s", transcript)
	}
	call("POST", path+"/resume", admin, responses(first, "yes"), 403)
	if len(calls) != 0 {
		t.Fatal("approval without a tool cluster reached ACK")
	}
	targetVariant.Store(2)
	first, path = start(admin)
	if transcript = readTranscript(admin, first.ThreadID); !strings.Contains(transcript, `"approvalBlock":"target_not_verified"`) ||
		!strings.Contains(transcript, `"toolTarget":{"clusterId":"fixture-ack","kind":"deployment","namespace":"other-namespace","name":""}`) ||
		strings.Contains(transcript, `"canApprove":true`) || strings.Contains(transcript, `"targetCheck"`) {
		t.Fatalf("admin preview must show the actual target without allowing approval: %s", transcript)
	}
	call("POST", path+"/resume", admin, responses(first, "yes"), 403)
	if len(calls) != 0 {
		t.Fatal("mismatched approval reached ACK")
	}
	call("POST", path+"/resume", admin, responses(first, "no"), 202)
	if resumed = nextCall(); !strings.Contains(string(resumed.Resume), `"decision":"no"`) {
		t.Fatalf("explicit rejection not sent: %s", resumed.Resume)
	}
	wait(path, admin, "done")
	completedPath := path
	first, path = start(admin)
	// 撤销超管后，即使仍有 ops 授权和通过的 SAR，也不能访问或继续 Agent 会话。
	_, err = repo.RecordLogin(admin, nil, nil)
	must(err)
	must(repo.SetUserNamespace(admin, c.name, "shop", roleOps))
	must(repo.RemoveAdmin(admin))
	call("GET", path, admin, "", 404)
	call("GET", path+"/stream", admin, "", 404)
	call("POST", path+"/resume", admin, responses(first, "yes"), 404)
	call("POST", path+"/resume", admin, responses(first, "no"), 404)
	call("POST", completedPath+"/turns", admin, `{"question":"What next?"}`, 404)
	restarted, err := newGateway(sup, sup.cfg.AuthSecret, time.Hour, nil)
	must(err)
	var archiveCalls atomic.Int32
	restarted.ackAgentHTTP = &http.Client{Transport: ackAgentTestTransport(func(*http.Request) (*http.Response, error) {
		archiveCalls.Add(1)
		return nil, fmt.Errorf("unexpected ACK request")
	})}
	if got := doJSON(restarted, sessionRequestAs("GET", route, admin, "")); got.Code != 200 || !strings.Contains(got.Body.String(), `"runs":[]`) {
		t.Fatalf("revoked user's archived Agent runs must not be listed: %d %s", got.Code, got.Body)
	}
	for _, action := range []struct{ method, path, body string }{
		{"GET", completedPath, ""},
		{"GET", completedPath + "/stream", ""},
		{"POST", completedPath + "/turns", `{"question":"What next?"}`},
		{"POST", path + "/resume", responses(first, "no")},
	} {
		if got := doJSON(restarted, sessionRequestAs(action.method, action.path, admin, action.body)); got.Code != 404 {
			t.Fatalf("revoked archived %s %s = %d: %s", action.method, action.path, got.Code, got.Body)
		}
	}
	if len(calls) != 0 || archiveCalls.Load() != 0 {
		t.Fatal("revoked Agent requests reached ACK")
	}
}

func TestACKInvestigationAccessAndReplay(t *testing.T) {
	for _, mode := range []string{ackModeChat, ackModeAgent} {
		t.Run(mode, func(t *testing.T) { testACKInvestigationAccessAndReplay(t, mode) })
	}
}

func testACKInvestigationAccessAndReplay(t *testing.T, mode string) {
	t.Helper()
	const (
		runs     = "/c/alpha/api/diagnose/runs"
		bob      = "bob@example.com"
		carol    = "carol@example.com"
		followup = `{"question":"Which status should I check?","ackLanguage":"zh"}`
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
	if cfg, ok := g.ackInvestigationConfig(t.Context(), sup.find("alpha"), bob); !ok || cfg.Mode != ackModeChat || cfg.TimeoutSeconds != ackAgentDefaultTimeout {
		t.Fatal("stored settings did not resolve to default mode and timeout")
	}
	fixture.TimeoutSeconds, fixture.Mode = 10, mode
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
		if spec.User == "alice@example.com" && attrs.Verb == "get" && attrs.Resource == "nodes" && attrs.Namespace == "" && attrs.Name == "node-a" {
			review.Status.Allowed = true
			return true, review, nil
		}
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
	assertProps := func(p cloudRequest) {
		t.Helper()
		if len(p.Props) != 3 || p.Props["type"] != "QA" || p.Props["agentMode"] != false {
			t.Errorf("ordinary member must always use Chat: %+v", p.Props)
		}
	}
	invocations := make(chan cloudRequest, 4)
	releaseFollowup := make(chan struct{})
	g.ackAgentHTTP = &http.Client{Transport: ackAgentTestTransport(func(r *http.Request) (*http.Response, error) {
		var payload cloudRequest
		raw, err := io.ReadAll(r.Body)
		if err != nil || json.Unmarshal(raw, &payload) != nil || len(payload.Messages) != 1 {
			t.Error("invalid upstream request")
		}
		privateFields := []string{"private-issue-reference", "test-secret-fixture", "fresh-db-group", bob, `"tools"`, fixture.ClusterID}
		for _, private := range privateFields {
			if strings.Contains(string(raw), private) {
				t.Errorf("unexpected cloud payload field: %s", private)
			}
		}
		assertProps(payload)
		invocations <- payload
		if len(payload.Messages) == 1 && strings.HasPrefix(payload.Messages[0].Content, "Which status should I check?") {
			select {
			case <-releaseFollowup:
			case <-r.Context().Done():
				return nil, r.Context().Err()
			}
		}
		footer := fmt.Sprintf(`data: {"type":"TEXT_MESSAGE_CONTENT","delta":%q}`+"\n\n", "\n\n"+ackFindingsFence+"\n"+ackTestFindingsJSON+"\n```")
		return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(strings.NewReader(ackAgentTestAnswer + footer + ackAgentTestSuccess))}, nil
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
	initial := `{"kind":"Deployment","group":"apps","namespace":"shop","name":"web","agent":"ack-agent","ackIssueReason":"CrashLoopBackOff","issueId":"private-issue-reference","ackConfirmed":true,"ackLanguage":"en","ackClusterInstance":"` + instance + `"}`
	call("POST", runs, bob, strings.Replace(initial, `"ackConfirmed":true`, `"ackConfirmed":false`, 1), 400)
	call("POST", runs, bob, strings.Replace(initial, `"ackConfirmed":true,`, "", 1), 400)
	call("POST", runs, bob, strings.Replace(initial, `"shop"`, `"no-access"`, 1), 403)
	call("POST", runs, bob, `{"kind":"Node","group":"","namespace":"","name":"node-a","ackConfirmed":true,"ackClusterInstance":"`+instance+`"}`, 403)
	call("POST", runs, bob, strings.Replace(initial, `"apps"`, `""`, 1), 400)
	for _, injected := range []string{`,"ackContext":{"clusterId":"spoofed","namespace":"other"}`, `,"forwardedProps":{"agentMode":false}`, `,"mode":"chat"`} {
		call("POST", runs, bob, strings.TrimSuffix(initial, "}")+injected+"}", 400)
	}
	if mode == ackModeAgent {
		node := `{"kind":"Node","group":"","namespace":"","name":"node-a","ackConfirmed":true,"ackClusterInstance":"` + instance + `"}`
		if got := call("POST", runs, "alice@example.com", node, 400); !strings.Contains(got, ackAgentNamespaceRequired) {
			t.Fatalf("Agent should require a namespace even for an admin with read access: %s", got)
		}
	}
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
	if first.ThreadID != run.ID || first.Props["language"] != "en" || !strings.Contains(first.Messages[0].Content, "CrashLoopBackOff") || !strings.Contains(first.Messages[0].Content, "Namespace: shop") ||
		!strings.HasSuffix(first.Messages[0].Content, ackFindingsInstruction) {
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
	call("POST", path+"/turns", bob, `{"question":" \t\n"}`, 400)
	call("POST", path+"/turns", bob, `{"question":"Override","ackConfirmed":true,"ackContext":{"namespace":"other"}}`, 400)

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
	// 首轮完成事件可能仍在流中；先读完回放和首轮完结，再检查撤权后的新正文。
	replay := waitFor("event: replay_complete")
	if !strings.Contains(replay, `"type":"done"`) {
		replay += waitFor(`"type":"done"`)
	}
	if !strings.Contains(replay, `"summary":"Check the rollout events"`) || !strings.Contains(replay, `"remediation":["Inspect rollout events"]`) || !strings.Contains(replay, `"ackGuidance":true`) ||
		strings.Contains(replay, ackFindingsFence) || strings.Contains(replay, `"recommendedIndex"`) {
		t.Fatalf("live stream did not project display-only Findings: %s", replay)
	}
	switched := fixture
	if mode == ackModeChat {
		switched.Mode = ackModeAgent
	} else {
		switched.Mode = ackModeChat
	}
	must(repo.SetACKAgentConfig(t.Context(), "alpha", switched))
	if got := call("GET", path, bob, "", 200); !strings.Contains(got, `"canContinue":true`) {
		t.Fatalf("cluster mode switch must preserve the member's live Chat: %s", got)
	}
	rotated := switched
	rotated.AccessKeySecret = "rotated-secret-fixture"
	must(repo.SetACKAgentConfig(t.Context(), "alpha", rotated))
	call("POST", path+"/turns", bob, followup, 409)
	must(repo.SetACKAgentConfig(t.Context(), "alpha", switched))
	call("POST", path+"/turns", bob, followup, 202)
	second := getInvocation()
	if second.ThreadID != first.ThreadID || second.RunID == first.RunID || second.Props["language"] != "zh" || second.Messages[0].Content != "Which status should I check?"+ackFindingsFollowupZH {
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
	for deadline := time.Now().Add(3 * time.Second); !strings.Contains(call("GET", path, bob, "", 200), `"status":"done"`); {
		if time.Now().After(deadline) {
			t.Fatal("follow-up did not finish")
		}
		time.Sleep(10 * time.Millisecond)
	}
	// 新网关实例没有实时缓存，仍应回放三天前更新的调查。
	must(repo.UpdateACKInvestigationIndex(t.Context(), run.ID, "done", time.Now().Add(-3*24*time.Hour)))
	restarted, err := newGateway(sup, sup.cfg.AuthSecret, time.Hour, nil)
	must(err)
	cloudReads := 0
	var revoke, missing, transient bool
	restarted.ackAgentHTTP = &http.Client{Transport: ackAgentTestTransport(func(r *http.Request) (*http.Response, error) {
		if r.Method == http.MethodPost {
			var payload cloudRequest
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Error(err)
			}
			assertProps(payload)
			invocations <- payload
			return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(strings.NewReader(ackAgentTestAnswer + ackAgentTestSuccess))}, nil
		}
		cloudReads++
		if r.Method != "GET" || r.URL.Host != "cs.aliyuncs.com" || r.URL.Path != "/intelligence/sessions/"+first.ThreadID+"/messages" ||
			r.URL.Query().Get("max_results") != "100" || r.Header.Get("X-Acs-Action") != "DescribeSessionMessages" ||
			r.Header.Get("X-Acs-Content-Sha256") != sha256Hex(nil) || !strings.Contains(r.Header.Get("Authorization"), "Credential=test-key-id,") {
			t.Error("unexpected history request")
		}
		status := http.StatusOK
		var messages, next string
		if r.URL.Query().Get("next_token") == "" {
			messages, next = fmt.Sprintf(`{"type":"human","content":%q},{"type":"ai","content":%q}`,
				"Follow-up"+ackFindingsInstruction, ackTestFindingsAnswer("Later answer", `{"revises_assessment":false}`)), "a+/= token"
		} else {
			if r.URL.RawQuery != "max_results=100&next_token=a%2B%2F%3D%20token" {
				t.Error("pagination cursor encoded incorrectly")
			}
			messages = fmt.Sprintf(`{"type":"human","content":"Internal prompt"},{"type":"ai","content":%q,"reasoning_content":"Do not replay"},{"type":"tool","content":"Do not replay"}`,
				ackTestFindingsAnswer("First answer", ackTestFindingsJSON))
		}
		if revoke {
			revoke = false
			must(repo.RemoveProjectNamespace("alpha", "retail", "shop"))
		}
		if missing {
			status = http.StatusNotFound
		}
		if transient {
			status = http.StatusBadGateway
		}
		body := fmt.Sprintf(`{"session_id":%q,"messages":[%s],"next_token":%q}`, first.ThreadID, messages, next)
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	archive := func(method, url, user string, want int) string {
		t.Helper()
		r := sessionRequestAs(method, url, user, strings.Replace(followup, `"ackLanguage":"zh"`, `"ackLanguage":"en"`, 1))
		r.Header.Set("Last-Event-ID", "99")
		res := doJSON(restarted, r)
		if res.Code != want {
			t.Fatalf("%s %s = %d, want %d: %s", method, url, res.Code, want, res.Body)
		}
		return res.Body.String()
	}
	if got := archive("GET", runs, bob, 200); strings.Count(got, run.ID) != 1 {
		t.Fatal("archived run missing or duplicated")
	}
	archive("GET", path+"/stream", carol, 404)
	archive("GET", strings.Replace(path, "/alpha/", "/beta/", 1)+"/stream", bob, 404)
	archive("POST", path+"/turns", carol, 404)
	archive("POST", path+"/stop", bob, 409)
	oversized := `{"question":"` + strings.Repeat("问", 1334) + `"}`
	if res := doJSON(restarted, sessionRequestAs("POST", path+"/turns", bob, oversized)); res.Code != http.StatusBadRequest {
		t.Fatalf("oversized archived follow-up: %d", res.Code)
	}
	if cloudReads != 0 {
		t.Fatal("list, unauthorized read, or follow-up contacted ACK")
	}
	must(repo.SetACKAgentConfig(t.Context(), "alpha", fixture))
	if got := archive("GET", path, bob, 200); !strings.Contains(got, `"canContinue":true`) {
		t.Fatalf("cluster mode switch must preserve the member's archived Chat: %s", got)
	}
	got = archive("GET", path+"/stream", bob, 200)
	if cloudReads != 2 || !strings.Contains(got, "id:\nevent: ack_archive_reset") || strings.Index(got, "First answer") < 0 ||
		strings.Index(got, "Later answer") < strings.Index(got, "First answer") || !strings.Contains(got, "ack_archive_complete") || !strings.Contains(got, `"canContinue":true`) ||
		!strings.Contains(got, `"question":"Follow-up"`) || !strings.Contains(got, `"summary":"Check the rollout events"`) || !strings.Contains(got, `"ackGuidance":true`) ||
		strings.Contains(got, "Internal prompt") || strings.Contains(got, "Do not replay") || strings.Contains(got, ackFindingsFence) {
		t.Fatalf("incorrect archived replay: %s", got)
	}
	missing = true
	if got := archive("GET", path+"/stream", bob, 200); !strings.Contains(got, `"retryable":false`) {
		t.Fatal(got)
	}
	archive("POST", path+"/turns", bob, 409)
	missing, transient = false, true
	if got := archive("GET", path+"/stream", bob, 200); !strings.Contains(got, `"retryable":true`) {
		t.Fatal(got)
	}
	archive("POST", path+"/turns", bob, 503)
	transient, revoke = false, true
	if got := archive("GET", path+"/stream", bob, 200); !strings.Contains(got, "history_unavailable") || strings.Contains(got, "First answer") {
		t.Fatal(got)
	}
	archive("GET", path, bob, 404)
	must(repo.SetProjectNamespace("alpha", "retail", "shop"))
	revoke = true
	archive("POST", path+"/turns", bob, 409)
	must(repo.SetProjectNamespace("alpha", "retail", "shop"))
	changedKey := fixture
	changedKey.AccessKeyID = "different-key"
	must(repo.SetACKAgentConfig(t.Context(), "alpha", changedKey))
	archive("GET", path+"/stream", bob, 404)
	must(repo.SetACKAgentConfig(t.Context(), "alpha", fixture))
	must(repo.UpdateACKInvestigationIndex(t.Context(), run.ID, "running", time.Now()))
	archive("POST", path+"/turns", bob, 409)
	must(repo.UpdateACKInvestigationIndex(t.Context(), run.ID, "done", time.Now()))
	if len(invocations) != 0 {
		t.Fatal("invalid archived follow-up was sent")
	}
	archive("POST", path+"/turns", bob, 202)
	third := getInvocation()
	if third.ThreadID != first.ThreadID || third.RunID == first.RunID || third.RunID == second.RunID || third.Props["language"] != "en" || len(third.Messages) != 1 || third.Messages[0].Content != "Which status should I check?"+ackFindingsFollowupEN {
		t.Fatalf("archived follow-up should send only the new question in the same thread: %+v", third)
	}
	restartedServer := httptest.NewServer(restarted)
	defer restartedServer.Close()
	liveCtx, liveCancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer liveCancel()
	liveRequest := sessionRequestAs("GET", restartedServer.URL+path+"/stream", bob, "").WithContext(liveCtx)
	liveRequest.RequestURI = ""
	liveResponse, err := restartedServer.Client().Do(liveRequest)
	must(err)
	defer liveResponse.Body.Close()
	var transcript strings.Builder
	liveScan := bufio.NewScanner(liveResponse.Body)
	for liveScan.Scan() {
		line := liveScan.Text()
		transcript.WriteString(line)
		if strings.Contains(line, "A Pod is a Kubernetes workload unit.") {
			break
		}
	}
	if got := transcript.String(); !strings.Contains(got, "Later answer") || !strings.Contains(got, "Which status should I check?") || !strings.Contains(got, "A Pod is a Kubernetes workload unit.") {
		t.Fatalf("live stream did not replay both archived and new turns: %s", got)
	}
	liveCancel()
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
	archive("GET", path+"/stream", bob, 404)
}

func TestACKOpeningQuestion(t *testing.T) {
	const admin, member, operator = "alice@example.com", "bob@example.com", "carol@example.com"
	const route = "/c/alpha/api/diagnose/runs"
	const question = "Why are the pods restarting?"
	for _, tc := range []struct {
		name, mode, user, scope string
		status                  int
		context                 map[string]string
	}{
		{"chat without scope", ackModeChat, member, "", 201, nil},
		{"chat with namespace", ackModeChat, member, `,"namespaces":["shop"]`, 201, nil},
		{"chat without a matching grant", ackModeChat, member, `,"namespaces":["other"]`, 403, nil},
		{"agent cluster", ackModeAgent, admin, "", 201, map[string]string{"clusterId": "fixture-ack"}},
		{"agent namespace", ackModeAgent, admin, `,"namespaces":["shop"]`, 201, map[string]string{"clusterId": "fixture-ack", "namespace": "shop"}},
		{"view uses chat without scope on agent cluster", ackModeAgent, member, "", 201, nil},
		{"view uses chat with namespace on agent cluster", ackModeAgent, member, `,"namespaces":["shop"]`, 201, nil},
		{"view cannot select an unauthorized namespace on agent cluster", ackModeAgent, member, `,"namespaces":["other"]`, 403, nil},
		{"view uses chat with pinned resource on agent cluster", ackModeAgent, member, `,"kind":"Deployment","group":"apps","namespace":"shop","name":"web"`, 201, nil},
		{"ops uses chat without scope on agent cluster", ackModeAgent, operator, "", 201, nil},
		{"ops uses chat with pinned resource on agent cluster", ackModeAgent, operator, `,"kind":"Deployment","group":"apps","namespace":"shop","name":"web"`, 201, nil},
		{"agent admin pins resource", ackModeAgent, admin, `,"kind":"Deployment","group":"apps","namespace":"shop","name":"web"`, 201, map[string]string{"clusterId": "fixture-ack", "namespace": "shop", "kind": "Deployment", "name": "web"}},
		{"multiple namespaces", ackModeAgent, admin, `,"namespaces":["shop","other"]`, 400, nil},
		{"invalid namespace", ackModeAgent, admin, `,"namespaces":["*"]`, 400, nil},
		{"client override", ackModeAgent, admin, `,"ackContext":{"clusterId":"other"}`, 400, nil},
		{"legacy temporal filter", ackModeAgent, admin, `,"lookBack":"6h"`, 400, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g, sup, _ := testGatewayWithAdmins(t, admin)
			repo := sup.repo
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			c := sup.find("alpha")
			rec, err := sup.clusterForRemoval(c.name)
			must(err)
			rec.TimelineID = "opening-question-instance"
			must(repo.UpdateCluster(rec))
			c.timelineID, c.kubeconfig = rec.TimelineID, rec.Kubeconfig
			_, err = repo.RecordLogin(member, nil, nil)
			must(err)
			must(repo.SetUserNamespace(member, c.name, "shop", roleReadonly))
			_, err = repo.RecordLogin(operator, nil, nil)
			must(err)
			must(repo.SetUserNamespace(operator, c.name, "shop", roleOps))
			cfg := ackAgentConfig{Mode: tc.mode, ClusterID: "fixture-ack", AccessKeyID: "fixture-key", AccessKeySecret: "fixture-secret", TimeoutSeconds: 10}
			must(repo.SetACKAgentConfig(t.Context(), c.name, cfg))
			client := fake.NewSimpleClientset()
			client.Resources = []*metav1.APIResourceList{{GroupVersion: "apps/v1", APIResources: []metav1.APIResource{{Name: "deployments", Kind: "Deployment", Namespaced: true, Verbs: metav1.Verbs{"get"}}}}}
			client.PrependReactor("create", "subjectaccessreviews", func(action ktesting.Action) (bool, runtime.Object, error) {
				review := action.(ktesting.CreateAction).GetObject().(*authv1.SubjectAccessReview)
				attrs := review.Spec.ResourceAttributes
				review.Status.Allowed = review.Spec.User == tc.user && attrs.Resource == "deployments" && attrs.Namespace == "shop" && attrs.Name == "web"
				return true, review, nil
			})
			sup.kubeClient = func(ClusterRecord) (kubernetes.Interface, error) { return client, nil }
			type invocation struct {
				ThreadID string `json:"threadId"`
				RunID    string `json:"runId"`
				Messages []struct {
					Content string `json:"content"`
				} `json:"messages"`
				Props struct {
					Type      string            `json:"type"`
					AgentMode bool              `json:"agentMode"`
					Context   map[string]string `json:"ackContext"`
				} `json:"forwardedProps"`
			}
			calls := make(chan invocation, 2)
			respond := func(r *http.Request) (*http.Response, error) {
				var req invocation
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
					return nil, err
				}
				calls <- req
				return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(strings.NewReader(ackAgentTestAnswer + ackAgentTestSuccess))}, nil
			}
			g.ackAgentHTTP = &http.Client{Transport: ackAgentTestTransport(respond)}
			call := func(gw *gateway, method, path, user, body string, want int) string {
				t.Helper()
				res := doJSON(gw, sessionRequestAs(method, path, user, body))
				if res.Code != want {
					t.Fatalf("%s %s: %d, want %d: %s", method, path, res.Code, want, res.Body)
				}
				return res.Body.String()
			}
			caps := call(g, "GET", "/c/alpha/api/agents", tc.user, "", 200)
			if !strings.Contains(caps, `"targetQuestions":true`) || !strings.Contains(caps, `"questions":true`) {
				t.Fatalf("incorrect question capability: %s", caps)
			}
			body := fmt.Sprintf(`{"agent":"ack-agent","question":%q,"ackConfirmed":true,"ackClusterInstance":%q%s}`, question, ackInvestigationInstance(c), tc.scope)
			call(g, "POST", route, tc.user, strings.Replace(body, question, strings.Repeat("问", 1334), 1), 400)
			result := call(g, "POST", route, tc.user, body, tc.status)
			if tc.status != 201 {
				if len(calls) != 0 {
					t.Fatal("rejected request reached ACK")
				}
				return
			}
			var run ackInvestigationSummary
			must(json.Unmarshal([]byte(result), &run))
			wantAgent := tc.mode == ackModeAgent && tc.user == admin
			wantType := "QA"
			if wantAgent {
				wantType = "AGENT"
			}
			next := func() invocation {
				t.Helper()
				select {
				case inv := <-calls:
					if inv.ThreadID != run.ID || !maps.Equal(inv.Props.Context, tc.context) ||
						inv.Props.AgentMode != wantAgent || inv.Props.Type != wantType || len(inv.Messages) != 1 {
						t.Fatalf("unexpected ACK request: %+v", inv)
					}
					return inv
				case <-time.After(3 * time.Second):
					t.Fatal("missing ACK request")
					return invocation{}
				}
			}
			first := next()
			prompt := first.Messages[0].Content
			if run.Question != question || !strings.HasSuffix(prompt, ackOpeningQuestionSeparator+question+ackFindingsInstruction) {
				t.Fatalf("opening question missing: %+v", run)
			}
			path := route + "/" + run.ID
			deadline := time.After(3 * time.Second)
			for !strings.Contains(call(g, "GET", path, tc.user, "", 200), `"status":"done"`) {
				select {
				case <-deadline:
					t.Fatal("question did not finish")
				case <-time.After(time.Millisecond):
				}
			}
			if wantAgent && run.Name == "" && g.ackToolApprovalRestriction(t.Context(), g.ackRuns.owned(c, tc.user, run.ID)[0]) != "target_not_verified" {
				t.Fatal("unbound Agent question must not permit write approvals")
			}
			restarted, err := newGateway(sup, sup.cfg.AuthSecret, time.Hour, nil)
			must(err)
			restarted.ackAgentHTTP = &http.Client{Transport: ackAgentTestTransport(func(r *http.Request) (*http.Response, error) {
				if r.Method == http.MethodPost {
					return respond(r)
				}
				body, err := json.Marshal(map[string]any{"session_id": run.ID, "messages": []map[string]string{{"type": "human", "content": prompt}, {"type": "ai", "content": "First answer"}}})
				if err != nil {
					return nil, err
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(body)))}, nil
			})}
			if got := call(restarted, "GET", path, tc.user, "", 200); strings.Contains(got, question) {
				t.Fatal("history index stored the question text")
			}
			if wantAgent {
				chat := cfg
				chat.Mode = ackModeChat
				must(repo.SetACKAgentConfig(t.Context(), c.name, chat))
				if got := call(g, "GET", path, tc.user, "", 200); !strings.Contains(got, `"canContinue":false`) {
					t.Fatalf("Agent thread must not continue in Chat: %s", got)
				}
				call(g, "POST", path+"/turns", tc.user, `{"question":"What next?"}`, 409)
				call(restarted, "POST", path+"/turns", tc.user, `{"question":"What next?"}`, 409)
				if got := call(restarted, "GET", path+"/stream", tc.user, "", 200); !strings.Contains(got, `"canContinue":false`) || !strings.Contains(got, question) {
					t.Fatalf("admin should still be able to read archived Agent threads in Chat: %s", got)
				}
				if len(calls) != 0 {
					t.Fatal("incompatible continuation reached ACK")
				}
				must(repo.SetACKAgentConfig(t.Context(), c.name, cfg))
			}
			got := call(restarted, "GET", path+"/stream", tc.user, "", 200)
			if !strings.Contains(got, question) || strings.Contains(got, ackOpeningQuestionPrefix) || !strings.Contains(got, `"canContinue":true`) {
				t.Fatalf("archive did not restore only the user's question: %s", got)
			}
			call(restarted, "POST", path+"/turns", tc.user, `{"question":"What next?"}`, 202)
			second := next()
			if second.RunID == first.RunID || second.Messages[0].Content != "What next?"+ackFindingsFollowupZH {
				t.Fatal("archived continuation must send only the new question in the same thread")
			}
		})
	}
}

func TestACKInvestigationIndexPostgres(t *testing.T) {
	dsn := os.Getenv("RADAR_ACK_HISTORY_TEST_DSN")
	if dsn == "" {
		t.Skip("requires a disposable PostgreSQL database")
	}
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	store, err := openClusterStore(dsn)
	must(err)
	defer func() { store.Close() }()
	cluster := ClusterRecord{Name: "history-" + newACKAgentID(), TimelineID: newACKAgentID(), Kubeconfig: minimalKubeconfig}
	owner := "history-" + newACKAgentID() + "@example.com"
	must(store.AddCluster(cluster))
	_, err = store.RecordLogin(owner, nil, nil)
	must(err)
	at := time.Now().UTC().Truncate(time.Second)
	create := func(when time.Time) string {
		t.Helper()
		id := newACKAgentID()
		must(store.CreateACKInvestigationIndex(ctx, ackInvestigationIndex{
			owner: owner, timeline: cluster.TimelineID, instance: cluster.TimelineID, backend: "backend", mode: ackModeAgent, openingQuestion: true,
			resource: authv1.ResourceAttributes{Verb: "get", Group: "apps", Version: "v1", Resource: "deployments", Namespace: "shop", Name: "web"},
			summary:  ackInvestigationSummary{ID: id, ackInvestigationTarget: ackInvestigationTarget{Kind: "Deployment"}, Question: "Not saved in PostgreSQL", Status: "running", CreatedAt: when, UpdatedAt: when},
		}))
		return id
	}
	cutoff := at.Add(-7 * 24 * time.Hour)
	expired := create(cutoff)
	retained := create(cutoff.Add(time.Second))
	ids := []string{create(at)}
	// 用更早的查询窗口确认过期行已删除，而不是仅被过滤。
	rows, err := store.ListACKInvestigationIndexes(ctx, owner, cluster.TimelineID, "backend", "", cutoff.Add(-time.Second))
	must(err)
	if len(rows) != 2 || rows[0].summary.ID != ids[0] || rows[1].summary.ID != retained {
		t.Fatalf("expected %s to be removed and %s to be retained: %+v", expired, retained, rows)
	}
	for i := 1; i <= ackInvestigationHistory; i++ {
		ids = append(ids, create(at.Add(time.Duration(i)*time.Second)))
	}
	last := ids[len(ids)-1]
	must(store.UpdateACKInvestigationIndex(ctx, last, "done", at.Add(time.Minute)))
	store.Close()
	store, err = openClusterStore(dsn)
	must(err)
	list := func(user, instance, backend, id string, since time.Time) []ackInvestigationIndex {
		t.Helper()
		rows, err := store.ListACKInvestigationIndexes(ctx, user, instance, backend, id, since)
		must(err)
		return rows
	}
	rows = list(owner, cluster.TimelineID, "backend", "", at.Add(-time.Minute))
	if len(rows) != ackInvestigationHistory || rows[0].summary.ID != last || rows[0].summary.Status != "done" || rows[0].resource.Resource != "deployments" || rows[0].mode != ackModeAgent || !rows[0].openingQuestion || rows[0].summary.Question != "" {
		t.Fatalf("unexpected reopened rows: %+v", rows)
	}
	if len(list(owner, cluster.TimelineID, "backend", ids[0], at)) != 0 || len(list(owner, cluster.TimelineID, "backend", last, at.Add(time.Minute))) != 0 ||
		len(list("different", cluster.TimelineID, "backend", last, at)) != 0 || len(list(owner, cluster.TimelineID, "different", last, at)) != 0 ||
		len(list(owner, "different", "backend", last, at)) != 0 {
		t.Fatal("evicted, expired, or wrong-scope index visible")
	}
	wrongMode := rows[0]
	wrongMode.mode = ackModeChat
	ok, err := store.ClaimACKInvestigationTurn(ctx, wrongMode, 3, at.Add(time.Minute))
	must(err)
	if ok {
		t.Fatal("claim accepted a different mode than the stored investigation")
	}
	legacy := newACKAgentID()
	_, err = store.db.ExecContext(ctx, `INSERT INTO radar_mc_ack_investigations
		(id, owner_name, timeline_id, instance, backend, kind, api_group, api_version, resource, namespace, name, status, created_at, updated_at)
		VALUES ($1,$2,$3,$3,'backend','Deployment','apps','v1','deployments','shop','web','done',$4,$4)`, legacy, owner, cluster.TimelineID, at)
	must(err)
	if got := list(owner, cluster.TimelineID, "backend", legacy, at.Add(-time.Second)); len(got) != 1 || got[0].mode != ackModeChat || got[0].turns != 0 {
		t.Fatalf("legacy index should default to Chat without changing its turn count: %+v", got)
	}
	// 一个旧索引只允许一次从云端计数迁移到下一轮；旧快照不可再认领。
	claims := make(chan bool, 2)
	for range 2 {
		go func() {
			ok, err := store.ClaimACKInvestigationTurn(ctx, rows[0], 3, at.Add(2*time.Minute))
			if err != nil {
				t.Error(err)
			}
			claims <- ok
		}()
	}
	if a, b := <-claims, <-claims; a == b {
		t.Fatal("exactly one gateway should claim a completed turn")
	}
	claimed := list(owner, cluster.TimelineID, "backend", last, at)[0]
	if claimed.turns != 3 || claimed.summary.Status != "running" {
		t.Fatalf("incorrectly claimed row: %+v", claimed)
	}
	must(store.UpdateACKInvestigationIndex(ctx, last, "done", at.Add(3*time.Minute)))
	ok, err = store.ClaimACKInvestigationTurn(ctx, rows[0], 3, at.Add(4*time.Minute))
	must(err)
	if ok {
		t.Fatal("stale completed snapshot could start another turn")
	}
	must(store.UpdateACKInvestigationIndex(ctx, last, ackInvestigationAwaiting, at.Add(4*time.Minute)))
	pending := list(owner, cluster.TimelineID, "backend", last, at)[0]
	ok, err = store.ClaimACKInvestigationTurn(ctx, pending, pending.turns, at.Add(5*time.Minute))
	must(err)
	if !ok {
		t.Fatal("could not claim a pending resume")
	}
	ok, err = store.ClaimACKInvestigationTurn(ctx, pending, pending.turns, at.Add(5*time.Minute))
	must(err)
	if latest := list(owner, cluster.TimelineID, "backend", last, at)[0]; ok || latest.turns != pending.turns || latest.summary.Status != "running" {
		t.Fatalf("resume must claim once without advancing the turn: %+v", latest)
	}
	must(store.DeleteUser("operator@example.com", owner))
	if len(list(owner, cluster.TimelineID, "backend", "", at)) != 0 {
		t.Fatal("user removal did not cascade")
	}
	must(store.DeleteCluster(cluster.Name))
}
