package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strconv"
	"testing"
)

// The child answers "applications": null for an authenticated caller whose
// visible namespaces hold no apps (the per-user authorization copy of an
// empty shared list stays a nil slice). The gateway must repair that shape
// to [] for every caller — the Timeline's focused-app lookup calls .find on
// the field unguarded — while leaving every other body byte-identical.

func TestAppsShapeNormalization(t *testing.T) {
	cases := []struct {
		name, method, path, user, body, want string
		wantCode                             int
		// rewritten bodies are re-marshalled (Go sorts map keys), so they
		// compare structurally; pass-through bodies must stay byte-identical.
		rewritten bool
	}{
		{
			name: "tenant null becomes empty array", method: "GET", path: "/c/alpha/api/applications?namespaces=shop", user: "bob@example.com",
			body: `{"applications":null,"access":{"restricted":true}}`,
			want: `{"applications":[],"access":{"restricted":true}}`, rewritten: true,
		},
		{
			name: "admin null becomes empty array too", method: "GET", path: "/c/alpha/api/applications", user: "root@example.com",
			body: `{"applications":null}`,
			want: `{"applications":[]}`, rewritten: true,
		},
		{
			name: "non-empty array passes byte-identical", method: "GET", path: "/c/alpha/api/applications", user: "bob@example.com",
			body: `{"applications":[{"key":"shop/web","name":"web"}]}`,
			want: `{"applications":[{"key":"shop/web","name":"web"}]}`,
		},
		{
			name: "empty array passes byte-identical", method: "GET", path: "/c/alpha/api/applications", user: "bob@example.com",
			body: `{"applications":[]}`,
			want: `{"applications":[]}`,
		},
		{
			name: "absent field passes byte-identical", method: "GET", path: "/c/alpha/api/applications", user: "bob@example.com",
			body: `{"access":{"restricted":false}}`,
			want: `{"access":{"restricted":false}}`,
		},
		{
			name: "other paths keep their null", method: "GET", path: "/c/alpha/api/changes", user: "bob@example.com",
			body: `{"applications":null}`,
			want: `{"applications":null}`,
		},
		{
			name: "non-JSON passes through", method: "GET", path: "/c/alpha/api/applications", user: "bob@example.com",
			body: `upstream exploded`,
			want: `upstream exploded`,
		},
		{
			name: "error status passes through", method: "GET", path: "/c/alpha/api/applications", user: "bob@example.com",
			body: `{"applications":null}`, wantCode: http.StatusServiceUnavailable,
			want: `{"applications":null}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := nodeVisResp(tc.method, tc.path, tc.user, tc.body)
			if tc.wantCode != 0 {
				resp.StatusCode = tc.wantCode
			}
			if err := normalizeAppsShape(resp); err != nil {
				t.Fatal(err)
			}
			out, err := io.ReadAll(resp.Body)
			if err != nil {
				t.Fatal(err)
			}
			if tc.rewritten {
				wantJSON(t, string(out), tc.want)
			} else if string(out) != tc.want {
				t.Fatalf("body = %s, want %s", out, tc.want)
			}
			if resp.ContentLength != int64(len(out)) || resp.Header.Get("Content-Length") != strconv.Itoa(len(out)) {
				t.Fatalf("content length out of sync: %d / %q, body %d bytes", resp.ContentLength, resp.Header.Get("Content-Length"), len(out))
			}
		})
	}
}

func TestAppsShapeSkipsCompressed(t *testing.T) {
	resp := nodeVisResp("GET", "/c/alpha/api/applications", "bob@example.com", `{"applications":null}`)
	resp.Header.Set("Content-Encoding", "gzip")
	if err := normalizeAppsShape(resp); err != nil {
		t.Fatal(err)
	}
	out, _ := io.ReadAll(resp.Body)
	if string(out) != `{"applications":null}` {
		t.Fatalf("compressed body rewritten: %s", out)
	}
}

func TestAppsShapePathMatcher(t *testing.T) {
	cases := []struct {
		path string
		want bool
	}{
		{"/c/alpha/api/applications", true},
		{"/c/alpha/api/applications/history", false},
		{"/c/alpha/api/changes", false},
		{"/api/applications", false},
		{"/c/alpha/", false},
	}
	for _, tc := range cases {
		if got := isAppsShapePath(tc.path); got != tc.want {
			t.Fatalf("isAppsShapePath(%q) = %v, want %v", tc.path, got, tc.want)
		}
	}
}

// The director must force identity encoding on the applications list, and
// the full proxy chain must repair the null end to end.
func TestAppsShapeProxyChain(t *testing.T) {
	var gotEncoding string
	childSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotEncoding = r.Header.Get("Accept-Encoding")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"applications":null,"access":{"restricted":true}}`))
	}))
	t.Cleanup(childSrv.Close)
	u, _ := url.Parse(childSrv.URL)
	port, _ := strconv.Atoi(u.Port())

	g := &gateway{proxies: map[string]*httputil.ReverseProxy{}}
	proxy := g.proxyFor(&child{name: "alpha", port: port})

	req := httptest.NewRequest("GET", "/c/alpha/api/applications?namespaces=shop", nil)
	req.Header.Set("X-Forwarded-User", "bob@example.com")
	req.Header.Set("Accept-Encoding", "gzip, br")
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)

	if gotEncoding != "identity" {
		t.Fatalf("applications request must arrive uncompressed, got Accept-Encoding=%q", gotEncoding)
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d body = %s", rec.Code, rec.Body.String())
	}
	wantJSON(t, rec.Body.String(), `{"applications":[],"access":{"restricted":true}}`)
}
