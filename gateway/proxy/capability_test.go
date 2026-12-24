package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"testing"
)

// The gateway must advertise multiClusterGateway itself: the pristine child
// never sees a flag, and the rewritten response must stay consistent
// (Content-Length, session-cookie hygiene) for the frontend gating to work.

func TestProxyInjectsGatewayCapability(t *testing.T) {
	var gotEncoding string
	childSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotEncoding = r.Header.Get("Accept-Encoding")
		http.SetCookie(w, &http.Cookie{Name: "radar_session", Value: "child-cache"})
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"authEnabled":true,"configManagement":"operator"}`))
	}))
	t.Cleanup(childSrv.Close)
	u, _ := url.Parse(childSrv.URL)
	port, _ := strconv.Atoi(u.Port())

	g := &gateway{proxies: map[string]*httputil.ReverseProxy{}}
	proxy := g.proxyFor(&child{name: "x", port: port})

	req := httptest.NewRequest(http.MethodGet, "/c/x/api/capabilities", nil)
	req.Header.Set("Accept-Encoding", "gzip, br")
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)

	if gotEncoding != "identity" {
		t.Fatalf("capabilities request must arrive uncompressed, got Accept-Encoding=%q", gotEncoding)
	}
	resp := rec.Result()
	body, _ := io.ReadAll(resp.Body)
	var caps map[string]any
	if err := json.Unmarshal(body, &caps); err != nil {
		t.Fatalf("response is not JSON: %v (%s)", err, body)
	}
	if caps["multiClusterGateway"] != true {
		t.Fatalf("multiClusterGateway not injected: %s", body)
	}
	if caps["authEnabled"] != true || caps["configManagement"] != "operator" {
		t.Fatalf("original capability fields lost: %s", body)
	}
	if resp.Header.Get("Content-Length") != strconv.Itoa(len(body)) {
		t.Fatalf("Content-Length %q != body length %d", resp.Header.Get("Content-Length"), len(body))
	}
	for _, c := range resp.Cookies() {
		if strings.HasPrefix(c.Name, "radar_session") {
			t.Fatalf("child session cookie leaked through: %s", c.Name)
		}
	}
}

func TestProxyLeavesOtherPathsAlone(t *testing.T) {
	var gotEncoding string
	childSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotEncoding = r.Header.Get("Accept-Encoding")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(childSrv.Close)
	u, _ := url.Parse(childSrv.URL)
	port, _ := strconv.Atoi(u.Port())

	g := &gateway{proxies: map[string]*httputil.ReverseProxy{}}
	proxy := g.proxyFor(&child{name: "x", port: port})

	req := httptest.NewRequest(http.MethodGet, "/c/x/api/cluster-info", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)

	if gotEncoding != "gzip" {
		t.Fatalf("non-capabilities request lost Accept-Encoding: %q", gotEncoding)
	}
	if body := rec.Body.String(); body != `{"ok":true}` {
		t.Fatalf("non-capabilities body rewritten: %s", body)
	}
}

func TestAdvertiseGatewayPassesThroughUnexpectedBodies(t *testing.T) {
	mkResp := func(path, encoding, body string) *http.Response {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		resp := &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{},
			Body:       io.NopCloser(strings.NewReader(body)),
			Request:    req,
		}
		if encoding != "" {
			resp.Header.Set("Content-Encoding", encoding)
		}
		return resp
	}

	// Compressed despite the director (unexpected): untouched.
	resp := mkResp("/c/x/api/capabilities", "gzip", "binary-ish")
	if err := advertiseGateway(resp); err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	if string(body) != "binary-ish" {
		t.Fatalf("encoded body rewritten: %q", body)
	}

	// Non-JSON (e.g. a proxy error page): untouched.
	resp = mkResp("/c/x/api/capabilities", "", "<html>nope</html>")
	if err := advertiseGateway(resp); err != nil {
		t.Fatal(err)
	}
	body, _ = io.ReadAll(resp.Body)
	if string(body) != "<html>nope</html>" {
		t.Fatalf("non-JSON body rewritten: %q", body)
	}
	if resp.Header.Get("Content-Length") != strconv.Itoa(len(body)) {
		t.Fatalf("passthrough Content-Length wrong: %q", resp.Header.Get("Content-Length"))
	}
}
