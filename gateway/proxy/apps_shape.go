package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
)

// The pristine child's /api/applications can answer "applications": null.
// With an authenticated caller (every gateway tenant carries an injected
// X-Forwarded-User), filterApplicationAuthenticationRefs copies the shared
// rows via append([]appRow(nil), ...): when the caller's visible namespaces
// hold no applications at all, the copy stays a nil slice and marshals as
// JSON null instead of []. The frontend types the field as a plain array —
// TimelineView's focused-app lookup calls .find on it unguarded — so a
// tenant whose granted namespaces are empty crashes the whole Timeline
// ("Cannot read properties of null (reading 'find')"). Super admins rarely
// hit it because their cluster-wide list is non-empty.
//
// The gateway repairs the shape on the way out: null → []. This is a data
// shape fix, not a visibility filter — it applies to every caller (an admin
// on an app-less cluster gets null too) and never adds or removes rows.
// Bodies without the null pass through byte-identical.

func isAppsShapePath(path string) bool {
	_, apiPath, ok := splitClusterAPIPath(path)
	return ok && apiPath == "/api/applications"
}

// normalizeAppsShape rewrites a null applications field to an empty array.
// The director forces identity encoding for this path; anything unexpected
// (encoding, non-JSON, non-object) passes through untouched rather than
// broken, exactly like advertiseGateway.
func normalizeAppsShape(resp *http.Response) error {
	if resp.Request == nil || resp.StatusCode != http.StatusOK || resp.Request.Method != http.MethodGet {
		return nil
	}
	if !isAppsShapePath(resp.Request.URL.Path) {
		return nil
	}
	if enc := resp.Header.Get("Content-Encoding"); enc != "" && enc != "identity" {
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
	var doc map[string]any
	if err := json.Unmarshal(body, &doc); err != nil {
		restore() // not JSON (or HEAD's empty body): forward unchanged
		return nil
	}
	if v, ok := doc["applications"]; !ok || v != nil {
		restore() // already an array (or absent): forward byte-identical
		return nil
	}
	doc["applications"] = []any{}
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
