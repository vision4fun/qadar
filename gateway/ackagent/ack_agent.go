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
	"regexp"
	"strings"
	"time"
)

const (
	ackAgentHost           = "cs.aliyuncs.com"
	ackAgentPath           = "/intelligence/invoke"
	ackAgentDefaultTimeout = 45
)

var (
	ackAgentRegionPattern    = regexp.MustCompile(`^[a-z][a-z0-9-]{0,63}$`)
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
	Language        string `json:"language"`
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
	language, timeout := c.Language, c.TimeoutSeconds
	if language == "" {
		language = "zh"
	}
	if timeout == 0 {
		timeout = ackAgentDefaultTimeout
	}
	effective := c.withGlobalKey(global)
	return map[string]any{
		"configured":      c.Region != "" && c.ClusterID != "" && effective.AccessKeyID != "" && effective.AccessKeySecret != "",
		"globalAvailable": global.available(),
		"region":          c.Region,
		"clusterId":       c.ClusterID,
		"accessKeyId":     c.AccessKeyID,
		"language":        language,
		"timeoutSeconds":  timeout,
	}
}

func (c *ackAgentConfig) validate(previous ackAgentConfig, global aliyunCredentials) error {
	c.Region = strings.TrimSpace(c.Region)
	c.ClusterID = strings.TrimSpace(c.ClusterID)
	c.AccessKeyID = strings.TrimSpace(c.AccessKeyID)
	c.AccessKeySecret = strings.TrimSpace(c.AccessKeySecret)
	if !ackAgentRegionPattern.MatchString(c.Region) || !ackAgentClusterIDPattern.MatchString(c.ClusterID) {
		return errors.New("Enter a valid ACK region and cluster ID.")
	}
	if !(c.AccessKeyID == "" && c.AccessKeySecret == "" && global.available()) {
		if !aliyunKeyPattern.MatchString(c.AccessKeyID) || (c.AccessKeySecret != "" && !aliyunKeyPattern.MatchString(c.AccessKeySecret)) {
			return errors.New("Enter a valid AccessKey ID and secret.")
		}
		if c.AccessKeySecret == "" && (previous.AccessKeySecret == "" || previous.AccessKeyID != c.AccessKeyID) {
			return errors.New("Enter the secret for this AccessKey ID.")
		}
	}
	if c.Language == "" {
		c.Language = "zh"
	}
	if c.Language != "zh" && c.Language != "en" {
		return errors.New("Choose Chinese or English for the Agent language.")
	}
	if c.TimeoutSeconds == 0 {
		c.TimeoutSeconds = ackAgentDefaultTimeout
	}
	if c.TimeoutSeconds < 10 || c.TimeoutSeconds > 120 {
		return errors.New("Timeout must be between 10 and 120 seconds.")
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
	var cfg ackAgentConfig
	if r.Method == http.MethodPut || isTest {
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&cfg); err != nil || dec.Decode(new(any)) != io.EOF {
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
		if err := probeACKAgent(ctx, client, cfg.withGlobalKey(global)); err != nil {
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
func probeACKAgent(ctx context.Context, client *http.Client, cfg ackAgentConfig) error {
	prompt := "请用一句话解释 Kubernetes Pod。不调用工具，不访问集群，不修改资源。"
	if cfg.Language == "en" {
		prompt = "Explain a Kubernetes Pod in one sentence. Do not call tools, access clusters, or change resources."
	}
	return invokeACKAgent(ctx, client, cfg, newACKAgentID(), newACKAgentID(), prompt, nil)
}

// QA 模式不绑定 ACK 集群，不向上游提供工具、Kubernetes 凭据或集群取证能力。
func invokeACKAgent(ctx context.Context, client *http.Client, cfg ackAgentConfig, threadID, runID, prompt string, onText func(string)) error {
	body, err := json.Marshal(map[string]any{
		"threadId": threadID, "runId": runID,
		"messages":       []map[string]string{{"id": runID, "role": "user", "content": prompt}},
		"forwardedProps": map[string]any{"type": "QA", "agentMode": false, "language": cfg.Language},
	})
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
	return readACKAgentEvents(resp.Body, onText)
}

func newACKAgentID() string { return hex.EncodeToString(randBytesACKAgent()) }

func randBytesACKAgent() []byte {
	var id [16]byte
	rand.Read(id[:])
	return id[:]
}

func readACKAgentProbe(r io.Reader) error { return readACKAgentEvents(r, nil) }

func readACKAgentEvents(r io.Reader, onText func(string)) error {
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
			Type    string `json:"type"`
			Delta   string `json:"delta"`
			Outcome struct {
				Type string `json:"type"`
			} `json:"outcome"`
		}
		if err := json.Unmarshal([]byte(strings.Join(data, "\n")), &event); err != nil {
			return errors.New("ACK Agent returned an invalid event.")
		}
		data = nil
		if strings.HasPrefix(event.Type, "TOOL_CALL") {
			return errors.New("ACK Agent attempted to use a tool in read-only QA mode.")
		}
		switch event.Type {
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
				return errors.New("ACK Agent requested input; the run did not continue.")
			}
			if event.Outcome.Type == "success" && hasAnswer {
				return nil
			}
			return errors.New("ACK Agent did not complete the run with an answer.")
		}
	}
	return errors.New("ACK Agent closed the stream before completing the run.")
}
