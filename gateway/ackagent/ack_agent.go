package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	ackAgentHost           = "cs.aliyuncs.com"
	ackAgentPath           = "/intelligence/invoke"
	ackAgentRegion         = "cn-hangzhou"
	ackAgentDefaultTimeout = 45
	ackModeChat            = "chat"
	ackModeAgent           = "agent"
)

var (
	ackAgentClusterIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,127}$`)
	errACKAgentConfigChanged = errors.New("ACK Agent credentials changed; reload settings and try again")
	ackAgentPublicClient     = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
)

type ackAgentConfig struct {
	Region          string `json:"region"`
	ClusterID       string `json:"clusterId"`
	AccessKeyID     string `json:"accessKeyId"`
	AccessKeySecret string `json:"accessKeySecret,omitempty"`
	Mode            string `json:"mode"`
	TimeoutSeconds  int    `json:"timeoutSeconds"`
}

func (c ackAgentConfig) withGlobalKey(global aliyunCredentials) ackAgentConfig {
	if c.AccessKeyID == "" && c.AccessKeySecret == "" {
		c.AccessKeyID, c.AccessKeySecret = global.AccessKeyID, global.AccessKeySecret
	}
	return c
}

// 单独构建响应，避免设置查询或保存回执带出密钥。
func (c ackAgentConfig) view(global aliyunCredentials) map[string]any {
	timeout, mode := c.TimeoutSeconds, c.Mode
	if mode == "" {
		mode = ackModeChat
	}
	if timeout == 0 {
		timeout = ackAgentDefaultTimeout
	}
	effective := c.withGlobalKey(global)
	return map[string]any{
		"configured":      c.ClusterID != "" && effective.AccessKeyID != "" && effective.AccessKeySecret != "",
		"globalAvailable": global.available(),
		"region":          ackAgentRegion,
		"clusterId":       c.ClusterID,
		"accessKeyId":     c.AccessKeyID,
		"mode":            mode,
		"timeoutSeconds":  timeout,
	}
}

func (c *ackAgentConfig) validate(previous ackAgentConfig, global aliyunCredentials) error {
	if c.Region == "" {
		c.Region = ackAgentRegion
	}
	c.ClusterID = strings.TrimSpace(c.ClusterID)
	c.AccessKeyID = strings.TrimSpace(c.AccessKeyID)
	c.AccessKeySecret = strings.TrimSpace(c.AccessKeySecret)
	if !ackAgentClusterIDPattern.MatchString(c.ClusterID) {
		return errors.New("Enter a valid ACK/ACS cluster ID.")
	}
	if !(c.AccessKeyID == "" && c.AccessKeySecret == "" && global.available()) {
		if !aliyunKeyPattern.MatchString(c.AccessKeyID) || (c.AccessKeySecret != "" && !aliyunKeyPattern.MatchString(c.AccessKeySecret)) {
			return errors.New("Enter a valid AccessKey ID and secret.")
		}
		if c.AccessKeySecret == "" && (previous.AccessKeySecret == "" || previous.AccessKeyID != c.AccessKeyID) {
			return errors.New("Enter the secret for this AccessKey ID.")
		}
	}
	if c.Mode == "" {
		c.Mode = ackModeChat
	}
	if c.Mode != ackModeChat && c.Mode != ackModeAgent {
		return errors.New("Choose Chat or Agent for the ACK Agent mode.")
	}
	if c.TimeoutSeconds == 0 {
		c.TimeoutSeconds = ackAgentDefaultTimeout
	}
	if c.TimeoutSeconds < 10 || c.TimeoutSeconds > 300 {
		return errors.New("Timeout must be between 10 and 300 seconds.")
	}
	return nil
}

func (s *pgStore) GetACKAgentConfig(ctx context.Context, cluster string) (ackAgentConfig, error) {
	var c ackAgentConfig
	var raw []byte
	err := s.db.QueryRowContext(ctx, `SELECT COALESCE(ack_agent_config, '{}'::jsonb) FROM radar_mc_clusters WHERE name = $1 AND NOT removing`, cluster).Scan(&raw)
	if err != nil {
		return c, err
	}
	if err := json.Unmarshal(raw, &c); err != nil {
		return ackAgentConfig{}, err
	}
	return c, nil
}

func (s *pgStore) SetACKAgentConfig(ctx context.Context, cluster string, c ackAgentConfig) error {
	raw, err := json.Marshal(c)
	if err != nil {
		return err
	}
	// 密钥留空时，保存当下再检查其所属的 AccessKey ID，避免并发轮换错配。
	res, err := s.db.ExecContext(ctx, `UPDATE radar_mc_clusters SET ack_agent_config = CASE
		WHEN $3 = '' OR ($2::jsonb ? 'accessKeySecret') THEN $2::jsonb
		ELSE jsonb_set($2::jsonb, '{accessKeySecret}', ack_agent_config->'accessKeySecret') END
		WHERE name = $1 AND NOT removing AND ($3 = '' OR ($2::jsonb ? 'accessKeySecret') OR
			(ack_agent_config->>'accessKeyId' = $3 AND COALESCE(ack_agent_config->>'accessKeySecret', '') <> ''))`, cluster, string(raw), c.AccessKeyID)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return errACKAgentConfigChanged
	}
	return nil
}

func (s *pgStore) DeleteACKAgentConfig(ctx context.Context, cluster string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE radar_mc_clusters SET ack_agent_config = NULL WHERE name = $1 AND NOT removing`, cluster)
	return err
}

func (g *gateway) serveACKAgentAPI(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !g.authorizedWrite(w, r) {
		return
	}
	isTest := r.URL.Path == "/api/ack-agent/test"
	switch r.URL.Path {
	case "/api/ack-agent/config":
		if r.Method != http.MethodGet && r.Method != http.MethodPut && r.Method != http.MethodDelete {
			w.Header().Set("Allow", "GET, PUT, DELETE")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
	case "/api/ack-agent/test":
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
	default:
		http.NotFound(w, r)
		return
	}
	cluster := r.URL.Query().Get("cluster")
	if cluster == "" {
		http.Error(w, "Select a managed cluster.", http.StatusBadRequest)
		return
	}
	var input struct {
		ackAgentConfig
		Language string `json:"language"` // 仅试连使用；兼容旧页面保存时发送此字段。
	}
	if r.Method == http.MethodPut || isTest {
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&input); err != nil || dec.Decode(new(any)) != io.EOF {
			http.Error(w, "Invalid ACK Agent settings.", http.StatusBadRequest)
			return
		}
	}
	// 保存和移除不能跨越同名集群的解纳管和重纳管。试连不持锁、不写库。
	if r.Method == http.MethodPut || r.Method == http.MethodDelete {
		g.sup.lifecycleMu.Lock()
		defer g.sup.lifecycleMu.Unlock()
	}
	ctx := r.Context()
	global := g.sup.cfg.aliyun
	previous, err := g.sup.repo.GetACKAgentConfig(ctx, cluster)
	if errors.Is(err, sql.ErrNoRows) {
		http.Error(w, "Managed cluster not found.", http.StatusNotFound)
		return
	}
	if err != nil {
		http.Error(w, "Could not read ACK Agent settings.", http.StatusInternalServerError)
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, previous.view(global))
		return
	case http.MethodDelete:
		if err := g.sup.repo.DeleteACKAgentConfig(ctx, cluster); err != nil {
			http.Error(w, "Could not remove ACK Agent settings.", http.StatusInternalServerError)
			return
		}
		writeJSON(w, http.StatusOK, (ackAgentConfig{}).view(global))
		return
	}
	cfg := input.ackAgentConfig
	// 不接受地域覆盖；旧值仅用于保持已归档调查的查询范围。
	cfg.Region = previous.Region
	if cfg.Mode == "" {
		cfg.Mode = previous.Mode
	}
	if err := cfg.validate(previous, global); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if isTest {
		if cfg.AccessKeyID != "" && cfg.AccessKeySecret == "" {
			cfg.AccessKeySecret = previous.AccessKeySecret
		}
		client := g.ackAgentHTTP
		if client == nil {
			client = ackAgentPublicClient
		}
		ctx, cancel := context.WithTimeout(ctx, time.Duration(cfg.TimeoutSeconds)*time.Second)
		defer cancel()
		if err := probeACKAgent(ctx, client, cfg.withGlobalKey(global), input.Language); err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				http.Error(w, "ACK Agent connection test timed out.", http.StatusGatewayTimeout)
			} else {
				http.Error(w, err.Error(), http.StatusBadGateway)
			}
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}
	if err := g.sup.repo.SetACKAgentConfig(ctx, cluster, cfg); errors.Is(err, errACKAgentConfigChanged) {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	} else if err != nil {
		http.Error(w, "Could not save ACK Agent settings.", http.StatusInternalServerError)
		return
	}
	if cfg.AccessKeyID != "" && cfg.AccessKeySecret == "" {
		cfg.AccessKeySecret = previous.AccessKeySecret // 仅用来生成 configured 状态。
	}
	writeJSON(w, http.StatusOK, cfg.view(global))
}

// 使用不带集群标识的知识问答验证签名与完整 SSE，不据此判断集群访问权限。
func probeACKAgent(ctx context.Context, client *http.Client, cfg ackAgentConfig, language string) error {
	prompt := "请用一句话解释 Kubernetes Pod。不调用工具，不访问集群，不修改资源。"
	if language == "en" {
		prompt = "Explain a Kubernetes Pod in one sentence. Do not call tools, access clusters, or change resources."
	}
	cfg.Mode = ackModeChat
	return invokeACKAgent(ctx, client, cfg, language, ackInvestigationTarget{}, newACKAgentID(), newACKAgentID(), prompt, nil, nil)
}

const ackAgentNamespaceRequired = "Agent mode requires a resource in a namespace."

const ackToolApproval = "tool_call_approve"
const ackAskHuman = "ask_human"
const ackResourcePatchTool = "k8s_resource_patch"

type ackAgentToolTarget struct {
	ClusterID string `json:"clusterId"`
	Kind      string `json:"kind"`
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
}

func parseACKToolTarget(tool, args string) *ackAgentToolTarget {
	var target *ackAgentToolTarget
	if tool != ackResourcePatchTool {
		if json.Unmarshal([]byte(args), &target) != nil {
			return nil
		}
		return target
	}
	if !json.Valid([]byte(args)) {
		return nil
	}
	dec := json.NewDecoder(strings.NewReader(args))
	if start, err := dec.Token(); err != nil || start != json.Delim('{') {
		return nil
	}
	target = &ackAgentToolTarget{}
	var clusterIDAlias string
	fields := map[string]*string{
		"clusterid": &target.ClusterID, "cluster_id": &clusterIDAlias,
		"kind": &target.Kind, "namespace": &target.Namespace, "name": &target.Name,
	}
	seen := make(map[string]bool, len(fields))
	for dec.More() {
		token, err := dec.Token()
		if err != nil {
			return nil
		}
		key := strings.ToLower(token.(string))
		var value json.RawMessage
		if dec.Decode(&value) != nil {
			return nil
		}
		if field := fields[key]; field != nil {
			if seen[key] || json.Unmarshal(value, field) != nil {
				return nil
			}
			seen[key] = true
		}
	}
	// 只读取工具参数中的集群 ID，不以调查上下文补齐；两个字段冲突时不认定目标。
	if seen["cluster_id"] {
		if !seen["clusterid"] {
			target.ClusterID = clusterIDAlias
		} else if clusterIDAlias != target.ClusterID {
			target.ClusterID = ""
		}
	}
	return target
}

type ackAgentInterrupt struct {
	ID            string              `json:"id"`
	Reason        string              `json:"reason"`
	Message       string              `json:"message,omitempty"`
	ExpiresAt     time.Time           `json:"-"`
	ToolCall      string              `json:"-"`
	Tool          string              `json:"tool,omitempty"`
	CanApprove    bool                `json:"canApprove,omitempty"`
	ApprovalBlock string              `json:"approvalBlock,omitempty"`
	ToolTarget    *ackAgentToolTarget `json:"toolTarget,omitempty"`
	target        *ackAgentToolTarget
}

type ackAgentInterrupted struct{ items []ackAgentInterrupt }

func (*ackAgentInterrupted) Error() string {
	return "ACK Agent requested input; the run did not continue."
}

type ackAgentResume struct {
	InterruptID string `json:"interruptId"`
	Status      string `json:"status"`
	Payload     any    `json:"payload"`
}

// scope 来自网关授权后的调查范围；不接受客户端直接提供的 ACK 上下文。
func invokeACKAgent(ctx context.Context, client *http.Client, cfg ackAgentConfig, language string, scope ackInvestigationTarget, threadID, runID, prompt string, resume []ackAgentResume, onText func(string)) error {
	if language != "en" {
		language = "zh"
	}
	props := map[string]any{"language": language, "type": "QA", "agentMode": false}
	if cfg.Mode == ackModeAgent {
		if cfg.ClusterID == "" {
			return errors.New("An ACK/ACS cluster ID is required in Agent mode.")
		}
		props["type"], props["agentMode"] = "AGENT", true
		bound := map[string]string{"clusterId": cfg.ClusterID}
		if scope.Namespace != "" {
			bound["namespace"] = scope.Namespace
		}
		if scope.Kind != "" && scope.Name != "" {
			bound["kind"], bound["name"] = scope.Kind, scope.Name
		}
		props["ackContext"] = bound
	}
	payload := map[string]any{"threadId": threadID, "runId": runID, "forwardedProps": props}
	if len(resume) != 0 {
		payload["resume"] = resume
	} else {
		payload["messages"] = []map[string]string{{"id": runID, "role": "user", "content": prompt}}
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return errors.New("Could not prepare the ACK Agent request.")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://"+ackAgentHost+ackAgentPath, bytes.NewReader(body))
	if err != nil {
		return errors.New("Could not prepare the ACK Agent request.")
	}
	hash := sha256Hex(body)
	h := map[string]string{
		"host": ackAgentHost, "content-type": "application/json",
		"x-acs-action": "InvokeAgent", "x-acs-version": "2015-12-15", "x-acs-content-sha256": hash,
		"x-acs-date":            time.Now().UTC().Format("2006-01-02T15:04:05Z"),
		"x-acs-signature-nonce": hex.EncodeToString(randBytesACKAgent()),
	}
	for name, value := range h {
		if name != "host" {
			req.Header.Set(name, value)
		}
	}
	authorization, _ := signAlibabaOpenAPIV3(http.MethodPost, ackAgentPath, "", h, hash, cfg.AccessKeyID, cfg.AccessKeySecret)
	req.Header.Set("Authorization", authorization)
	req.Header.Set("Accept", "text/event-stream")
	resp, err := client.Do(req)
	if err != nil {
		return errors.New("Could not reach ACK Agent.")
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return errors.New("ACK Agent rejected the credentials or cs:InvokeAgent permission.")
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("ACK Agent returned HTTP %d.", resp.StatusCode)
	}
	contentType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if contentType != "text/event-stream" {
		return errors.New("ACK Agent did not return an event stream.")
	}
	return readACKAgentEvents(resp.Body, onText, threadID, runID, len(resume) != 0)
}

type ackAgentHistoryMessage struct {
	Type    string `json:"type"`
	Content string `json:"content"`
}

var errACKAgentHistoryUnavailable = errors.New("ACK Agent history is unavailable.")

func describeACKAgentSessionMessages(ctx context.Context, client *http.Client, cfg ackAgentConfig, sessionID string) ([]ackAgentHistoryMessage, error) {
	if !ackInvestigationID.MatchString(sessionID) {
		return nil, errACKAgentHistoryUnavailable
	}
	path := "/intelligence/sessions/" + sessionID + "/messages"
	query := url.Values{"max_results": {"100"}}
	pages := make([][]ackAgentHistoryMessage, 0, 4)
	seen := make(map[string]bool)
	for len(pages) < cap(pages) {
		messages, next, err := readACKAgentHistoryPage(ctx, client, cfg, path, query.Encode(), sessionID)
		if err != nil {
			return nil, err
		}
		pages = append(pages, messages)
		if next == "" {
			var history []ackAgentHistoryMessage
			// 上游先返回最近一页，每页内部按时间正序排列。
			for i := len(pages) - 1; i >= 0; i-- {
				history = append(history, pages[i]...)
			}
			return history, nil
		}
		if len(next) > 2048 || seen[next] {
			break
		}
		seen[next] = true
		query.Set("next_token", next)
	}
	return nil, errACKAgentHistoryUnavailable
}

func readACKAgentHistoryPage(ctx context.Context, client *http.Client, cfg ackAgentConfig, path, query, sessionID string) ([]ackAgentHistoryMessage, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+ackAgentHost+path+"?"+query, nil)
	if err != nil {
		return nil, "", errACKAgentHistoryUnavailable
	}
	hash := sha256Hex(nil)
	headers := map[string]string{
		"host":         ackAgentHost,
		"x-acs-action": "DescribeSessionMessages", "x-acs-version": "2015-12-15", "x-acs-content-sha256": hash,
		"x-acs-date":            time.Now().UTC().Format("2006-01-02T15:04:05Z"),
		"x-acs-signature-nonce": newACKAgentID(),
	}
	for name, value := range headers {
		if name != "host" {
			req.Header.Set(name, value)
		}
	}
	// OpenAPI 签名使用 RFC 3986 空格编码，不能用表单编码的 +。
	req.URL.RawQuery = strings.ReplaceAll(query, "+", "%20")
	auth, _ := signAlibabaOpenAPIV3(http.MethodGet, path, req.URL.RawQuery, headers, hash, cfg.AccessKeyID, cfg.AccessKeySecret)
	req.Header.Set("Authorization", auth)
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, "", errors.New("Could not reach ACK Agent.")
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusTooManyRequests:
		return nil, "", errors.New("Could not read ACK Agent history.")
	default:
		if resp.StatusCode >= 500 {
			return nil, "", errors.New("Could not read ACK Agent history.")
		}
		return nil, "", errACKAgentHistoryUnavailable
	}
	const maxPage = 512 << 10
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxPage+1))
	var page struct {
		SessionID string                   `json:"session_id"`
		Messages  []ackAgentHistoryMessage `json:"messages"`
		NextToken string                   `json:"next_token"`
	}
	if err != nil {
		return nil, "", errors.New("Could not read ACK Agent history.")
	}
	if len(body) > maxPage || json.Unmarshal(body, &page) != nil || page.SessionID != sessionID || page.Messages == nil || len(page.Messages) > 100 {
		return nil, "", errACKAgentHistoryUnavailable
	}
	return page.Messages, page.NextToken, nil
}

func newACKAgentID() string { return hex.EncodeToString(randBytesACKAgent()) }

func randBytesACKAgent() []byte {
	var id [16]byte
	rand.Read(id[:])
	return id[:]
}

func readACKAgentProbe(r io.Reader) error { return readACKAgentEvents(r, nil, "", "", false) }

func readACKAgentEvents(r io.Reader, onText func(string), threadID, runID string, resumed bool) error {
	type toolPreview struct {
		name, args     string
		ended, invalid bool
	}
	tools := make(map[string]*toolPreview)
	var data []string
	var hasAnswer bool
	var answerBytes int
	scanner := bufio.NewScanner(io.LimitReader(r, 1<<20))
	scanner.Buffer(make([]byte, 4096), 256<<10)
	for scanner.Scan() {
		line := scanner.Text()
		if line != "" {
			if value, ok := strings.CutPrefix(line, "data:"); ok {
				data = append(data, strings.TrimPrefix(value, " "))
			}
			continue
		}
		if len(data) == 0 {
			continue
		}
		var event struct {
			Type         string `json:"type"`
			Delta        string `json:"delta"`
			ThreadID     string `json:"threadId"`
			RunID        string `json:"runId"`
			ToolCallID   string `json:"toolCallId"`
			ToolCallName string `json:"toolCallName"`
			Outcome      struct {
				Type       string          `json:"type"`
				Interrupts json.RawMessage `json:"interrupts"`
			} `json:"outcome"`
		}
		if err := json.Unmarshal([]byte(strings.Join(data, "\n")), &event); err != nil {
			return errors.New("ACK Agent returned an invalid event.")
		}
		data = nil
		// 仅在内存提取审批预览所需标识；原始工具参数和结果不转发。
		switch event.Type {
		case "TOOL_CALL_START":
			if onText != nil && event.ToolCallID != "" && len(event.ToolCallID) <= 256 && ackResourceField.MatchString(event.ToolCallName) {
				if tool := tools[event.ToolCallID]; tool != nil {
					tool.invalid = true
				} else if len(tools) < 32 {
					tools[event.ToolCallID] = &toolPreview{name: event.ToolCallName}
				}
			}
		case "TOOL_CALL_ARGS":
			if tool := tools[event.ToolCallID]; tool != nil && !tool.invalid {
				if tool.ended || len(tool.args)+len(event.Delta) > 8<<10 {
					tool.invalid = true
				} else {
					tool.args += event.Delta
				}
			}
		case "TOOL_CALL_END":
			if tool := tools[event.ToolCallID]; tool != nil {
				tool.ended = true
			}
		case "TEXT_MESSAGE_CONTENT":
			answerBytes += len(event.Delta)
			if answerBytes > 32<<10 {
				return errors.New("ACK Agent answer exceeded the size limit.")
			}
			hasAnswer = hasAnswer || strings.TrimSpace(event.Delta) != ""
			if onText != nil && event.Delta != "" {
				onText(event.Delta)
			}
		case "RUN_ERROR":
			return errors.New("ACK Agent reported a run error.")
		case "RUN_FINISHED":
			if event.Outcome.Type == "interrupt" {
				if onText == nil {
					return &ackAgentInterrupted{}
				}
				items := parseACKInterrupts(event.Outcome.Interrupts)
				if len(items) == 0 || event.ThreadID != threadID || event.RunID != runID {
					return errors.New("ACK Agent returned an unsupported or invalid input request.")
				}
				for i := range items {
					item := &items[i]
					if tool := tools[item.ToolCall]; item.Reason == ackToolApproval && tool != nil && !tool.invalid {
						item.Tool = tool.name
						if tool.ended {
							item.target = parseACKToolTarget(tool.name, tool.args)
						}
					}
				}
				return &ackAgentInterrupted{items: items}
			}
			if event.Outcome.Type == "success" && (hasAnswer || resumed) {
				return nil
			}
			return errors.New("ACK Agent did not complete the run with an answer.")
		}
	}
	return errors.New("ACK Agent closed the stream before completing the run.")
}

func parseACKInterrupts(raw json.RawMessage) []ackAgentInterrupt {
	var list []struct {
		ID        string `json:"id"`
		Reason    string `json:"reason"`
		Message   string `json:"message"`
		ToolCall  string `json:"toolCallId"`
		ExpiresAt string `json:"expiresAt"`
	}
	if len(raw) > 64<<10 || json.Unmarshal(raw, &list) != nil || len(list) == 0 || len(list) > 8 {
		return nil
	}
	items := make([]ackAgentInterrupt, 0, len(list))
	seen := make(map[string]bool, len(list))
	for _, item := range list {
		if strings.TrimSpace(item.ID) == "" || len(item.ID) > 256 || seen[item.ID] || len(item.Message) > 4096 ||
			(item.Reason != ackToolApproval && item.Reason != ackAskHuman) {
			return nil
		}
		seen[item.ID] = true
		var expires time.Time
		if item.ExpiresAt != "" {
			var err error
			expires, err = time.Parse(time.RFC3339, item.ExpiresAt)
			if err != nil {
				return nil
			}
		}
		items = append(items, ackAgentInterrupt{ID: item.ID, Reason: item.Reason, Message: strings.TrimSpace(item.Message), ToolCall: item.ToolCall, ExpiresAt: expires})
	}
	return items
}
