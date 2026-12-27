package main

import (
	"io/fs"
	"net/http"
	"strings"
)

const gatewayAssetPrefix = "/radar-gateway-ui/"

type gatewayFrontend struct {
	dist   fs.FS
	index  []byte
	assets http.Handler
}

func loadGatewayFrontend(dist fs.FS) (*gatewayFrontend, error) {
	index, err := fs.ReadFile(dist, "index.html")
	if err != nil {
		return nil, err
	}
	return &gatewayFrontend{dist: dist, index: index, assets: http.StripPrefix(gatewayAssetPrefix, http.FileServerFS(dist))}, nil
}

func (f *gatewayFrontend) serveAsset(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, gatewayAssetPrefix)
	if f == nil || !fs.ValidPath(name) || name == "index.html" || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		http.NotFound(w, r)
		return
	}
	if info, err := fs.Stat(f.dist, name); err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	f.assets.ServeHTTP(w, r)
}

func (f *gatewayFrontend) serveIndex(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodHead {
		_, _ = w.Write(f.index)
	}
}

func isGatewayFrontendNavigation(r *http.Request, subpath string) bool {
	if !isNavigation(r) || strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return false
	}
	prefix, _, _ := strings.Cut(strings.TrimPrefix(subpath, "/"), "/")
	switch prefix {
	case "api", "auth", "debug", "metrics", "health", "healthz":
		return false
	}
	return !strings.HasPrefix(prefix, "mcp")
}
