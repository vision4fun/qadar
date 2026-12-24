package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
)

// The pristine child serves connection metadata to every authenticated caller:
// integration endpoints in /api/config, kubeconfig authinfo/file metadata in
// the context enumerations, and client-go error strings that embed the API
// server URL. The gateway's own /api/clusters already restricts that class of
// information to super admins, so the proxy redacts the child's responses the
// same way on the way out. Functional fields pass through untouched — the
// frontend keys views, retry logic and context pinning on state, context name,
// connectionId, errorType and syncStatus, for authorized non-admins too.

// isRedactablePath matches the child endpoints whose JSON carries connection
// details. Suffix matching mirrors isCapabilitiesPath; /api/connection/retry
// and /api/traffic/connection deliberately do not match.
func isRedactablePath(path string) bool {
	return strings.HasSuffix(path, "/api/connection") ||
		strings.HasSuffix(path, "/api/contexts") ||
		strings.HasSuffix(path, "/api/config")
}

// sensitiveConfigKeys are endpoint/credential fields inside the file and
// effective config objects. Presence booleans (*Set/*Managed) and header NAMES
// stay: they say "configured" without saying where or with what.
var sensitiveConfigKeys = []string{
	"prometheusUrl", "kubecostUrl", "kubecostClusterId", "argoCdUrl",
	"argoCdToken", "kubecostApiKey", "prometheusHeaders", "prometheusHeadersFromEnv",
	"openobserve",
}

// redactChildResponse rewrites a child JSON response for callers outside the
// super-admin roster. The outbound request carries the identity the gateway
// injected (browser-supplied identity headers never reach the child), so the
// roster lookup keys on it; a missing identity or a lookup failure redacts
// (fail closed) rather than leaking. The director forces identity encoding for
// these paths; anything unexpected (encoding, non-JSON) passes through
// untouched rather than broken, exactly like advertiseGateway.
func (g *gateway) redactChildResponse(resp *http.Response) error {
	if resp.Request == nil || resp.StatusCode != http.StatusOK || resp.Request.Method != http.MethodGet {
		return nil
	}
	path := resp.Request.URL.Path
	if !isRedactablePath(path) {
		return nil
	}
	if enc := resp.Header.Get("Content-Encoding"); enc != "" && enc != "identity" {
		return nil
	}
	username := resp.Request.Header.Get("X-Forwarded-User")
	if username != "" {
		if admin, err := g.sup.repo.IsAdmin(username); err == nil && admin {
			return nil
		}
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		return err
	}
	restore := func() {
		resp.Body = io.NopCloser(bytes.NewReader(body))
		resp.ContentLength = int64(len(body))
		resp.Header.Set("Content-Length", strconv.Itoa(len(body)))
	}
	var doc any
	if err := json.Unmarshal(body, &doc); err != nil {
		restore() // not JSON (or HEAD's empty body): forward unchanged
		return nil
	}
	switch {
	case strings.HasSuffix(path, "/api/connection"):
		redactConnectionStatus(doc)
	case strings.HasSuffix(path, "/api/contexts"):
		redactContextEntries(doc)
	case strings.HasSuffix(path, "/api/config"):
		redactConfigView(doc)
	}
	out, err := json.Marshal(doc)
	if err != nil {
		restore()
		return nil
	}
	resp.Body = io.NopCloser(bytes.NewReader(out))
	resp.ContentLength = int64(len(out))
	resp.Header.Set("Content-Length", strconv.Itoa(len(out)))
	return nil
}

// redactContextEntries strips kubeconfig authinfo/file metadata from a
// []ContextInfo (the /api/contexts shape). name/cluster/isCurrent stay: the
// omnibar, diagnose pinning and CNPG navigation derive the current context
// name from them. originalName goes too — it can be a full EKS ARN carrying
// the AWS account ID, and every frontend consumer falls back to name.
func redactContextEntries(v any) {
	arr, ok := v.([]any)
	if !ok {
		return
	}
	for _, item := range arr {
		if m, ok := item.(map[string]any); ok {
			delete(m, "user")
			delete(m, "source")
			delete(m, "awsProfile")
			delete(m, "namespace")
			delete(m, "originalName")
		}
	}
}

// redactConnectionStatus keeps the operational shell (state, errorType,
// syncStatus, connectionId, context/clusterName) but replaces the free-text
// error: client-go connection errors embed the API server URL, which is
// exactly the connection detail this redaction exists to withhold.
func redactConnectionStatus(v any) {
	m, ok := v.(map[string]any)
	if !ok {
		return
	}
	redactContextEntries(m["contexts"])
	if s, ok := m["error"].(string); ok && s != "" {
		m["error"] = "Connection failed — ask a gateway super admin for details."
	}
}

// redactConfigView strips integration endpoints/credentials from the operator
// config view: the nested file/effective objects, every integration profile's
// url/clusterId/error (errors can embed the endpoint), and the detected Argo CD
// CLI session (server + user).
func redactConfigView(v any) {
	m, ok := v.(map[string]any)
	if !ok {
		return
	}
	for _, key := range []string{"file", "effective"} {
		if cm, ok := m[key].(map[string]any); ok {
			for _, k := range sensitiveConfigKeys {
				delete(cm, k)
			}
		}
	}
	if profiles, ok := m["integrationProfiles"].(map[string]any); ok {
		for _, p := range profiles {
			if pm, ok := p.(map[string]any); ok {
				delete(pm, "url")
				delete(pm, "clusterId")
				delete(pm, "error")
			}
		}
	}
	delete(m, "argoCdCliSession")
	delete(m, "kubecostEnvError")
	delete(m, "argoCdEnvError")
}
