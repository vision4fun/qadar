package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
)

// The pristine Radar child has no gateway flag: the gateway itself advertises
// multiClusterGateway by rewriting the child's /api/capabilities JSON on the
// way out. The frontend gates the cluster switcher and the Multi-Cluster
// settings tab on that field, so standalone Radar stays byte-for-byte upstream.

func isCapabilitiesPath(path string) bool {
	return strings.HasSuffix(path, "/api/capabilities")
}

// advertiseGateway adds "multiClusterGateway": true to a capabilities
// response. The proxy director strips Accept-Encoding for this one path, so
// the body is identity-encoded; anything unexpected (encoding, non-JSON) is
// passed through untouched rather than broken.
func advertiseGateway(resp *http.Response) error {
	if resp.Request == nil || resp.StatusCode != http.StatusOK || !isCapabilitiesPath(resp.Request.URL.Path) {
		return nil
	}
	if resp.Header.Get("Content-Encoding") != "" && resp.Header.Get("Content-Encoding") != "identity" {
		return nil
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
	var caps map[string]any
	if err := json.Unmarshal(body, &caps); err != nil {
		restore() // not JSON (or HEAD's empty body): forward unchanged
		return nil
	}
	caps["multiClusterGateway"] = true
	out, err := json.Marshal(caps)
	if err != nil {
		restore()
		return nil
	}
	resp.Body = io.NopCloser(bytes.NewReader(out))
	resp.ContentLength = int64(len(out))
	resp.Header.Set("Content-Length", strconv.Itoa(len(out)))
	return nil
}
