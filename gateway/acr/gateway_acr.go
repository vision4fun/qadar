package main

// ACR image-registry API, consumed by the Settings → Multi-Cluster registry
// section (super admin) and the image pickers (every signed-in user):
//
//	GET/PUT/DELETE /api/acr/config  → the gateway-wide ACR connection
//	                                  (super admin; the secret is write-only)
//	POST           /api/acr/test    → one cheap ListNamespace against the
//	                                  submitted form (never persisted); an
//	                                  empty body tests the stored connection
//	                                  (super admin)
//	GET            /api/acr/namespaces?cluster=<name>
//	                                → public ACR namespaces named after the
//	                                  caller's projects in that cluster
//	GET            /api/acr/repos?cluster=<name>&namespace=<ns>
//	                                → PUBLIC repos of one browsable namespace
//	GET            /api/acr/tags?cluster=<name>&namespace=<ns>&repo=<repo>
//	                                → newest tags of one PUBLIC repo
//
// The picker rule is deliberately narrow for regular users: a namespace is
// suggestible only when its name equals one of the caller's projects AND its
// default repo visibility is PUBLIC; inside it only PUBLIC repos are listed.
// Super admins browse the whole instance — every namespace and repo,
// including PRIVATE ones. Every level is fetched live from ACR on selection
// (no inventory cache), and drill-downs re-validate the namespace so a
// visibility flip in ACR takes effect immediately.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"
)

// acrRegionRE keeps the derived endpoint inside cr.<region>.aliyuncs.com —
// the region is the only URL-shaping input, so it must be a plain label.
var acrRegionRE = regexp.MustCompile(`^[a-z][a-z0-9-]{0,63}$`)

// acrDomainRE validates the optional registry-domain override: a bare host
// (it is spliced into image references, never fetched).
var acrDomainRE = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{0,253}$`)

func (g *gateway) serveAcrAPI(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/api/acr/config":
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleGetAcrConfig(w, r)
		case http.MethodPut:
			g.handlePutAcrConfig(w, r)
		case http.MethodDelete:
			g.handleDeleteAcrConfig(w, r)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	case "/api/acr/test":
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		g.handleAcrTest(w, r)
	case "/api/acr/namespaces", "/api/acr/repos", "/api/acr/tags":
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		switch r.URL.Path {
		case "/api/acr/namespaces":
			g.handleAcrNamespaces(w, r)
		case "/api/acr/repos":
			g.handleAcrRepos(w, r)
		case "/api/acr/tags":
			g.handleAcrTags(w, r)
		}
	default:
		http.NotFound(w, r)
	}
}

// acrConfigView is what the settings page may see — never the secret.
type acrConfigView struct {
	Configured      bool   `json:"configured"`
	GlobalAvailable bool   `json:"globalAvailable"`
	Region          string `json:"region,omitempty"`
	InstanceID      string `json:"instanceId,omitempty"`
	AccessKeyID     string `json:"accessKeyId,omitempty"`
	RegistryDomain  string `json:"registryDomain,omitempty"`
}

func (g *gateway) effectiveAcrConfig(cfg acrConfig) acrConfig {
	if cfg.AccessKeyID == "" && cfg.AccessKeySecret == "" {
		cfg.AccessKeyID, cfg.AccessKeySecret = g.sup.cfg.aliyun.AccessKeyID, g.sup.cfg.aliyun.AccessKeySecret
	}
	return cfg
}

func (g *gateway) viewAcrConfig(cfg acrConfig) acrConfigView {
	return acrConfigView{
		Configured:      g.effectiveAcrConfig(cfg).complete(),
		GlobalAvailable: g.sup.cfg.aliyun.available(),
		Region:          cfg.Region,
		InstanceID:      cfg.InstanceID,
		AccessKeyID:     cfg.AccessKeyID,
		RegistryDomain:  cfg.RegistryDomain,
	}
}

func (g *gateway) handleGetAcrConfig(w http.ResponseWriter, r *http.Request) {
	if !g.authorizedWrite(w, r) {
		return
	}
	cfg, err := g.sup.repo.GetACRConfig()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, g.viewAcrConfig(cfg))
}

// acrConfigRequest is the connection form shared by PUT /config and
// POST /test, so a test can run against the edited form before saving.
type acrConfigRequest struct {
	Region          string `json:"region"`
	InstanceID      string `json:"instanceId"`
	AccessKeyID     string `json:"accessKeyId"`
	AccessKeySecret string `json:"accessKeySecret"`
	RegistryDomain  string `json:"registryDomain"`
}

// 两项留空表示继承；仅在保留原 AccessKey ID 时才复用已存 Secret。
func (g *gateway) parseAcrConfig(w http.ResponseWriter, req acrConfigRequest) (acrConfig, bool) {
	cfg := acrConfig{
		Region:          strings.TrimSpace(req.Region),
		InstanceID:      strings.TrimSpace(req.InstanceID),
		AccessKeyID:     strings.TrimSpace(req.AccessKeyID),
		AccessKeySecret: strings.TrimSpace(req.AccessKeySecret),
		RegistryDomain:  strings.TrimSpace(req.RegistryDomain),
	}
	if !acrRegionRE.MatchString(cfg.Region) {
		http.Error(w, "region must be an Aliyun region id like cn-hangzhou", http.StatusBadRequest)
		return cfg, false
	}
	if cfg.InstanceID == "" {
		http.Error(w, "instanceId is required", http.StatusBadRequest)
		return cfg, false
	}
	if cfg.RegistryDomain != "" && !acrDomainRE.MatchString(cfg.RegistryDomain) {
		http.Error(w, "registryDomain must be a bare hostname (no scheme or path)", http.StatusBadRequest)
		return cfg, false
	}
	if cfg.AccessKeyID == "" {
		if cfg.AccessKeySecret == "" && g.sup.cfg.aliyun.available() {
			return cfg, true
		}
		http.Error(w, "Enter an AccessKey ID and secret, or leave both empty to use the global AccessKey.", http.StatusBadRequest)
		return cfg, false
	}
	if cfg.AccessKeySecret == "" {
		prev, err := g.sup.repo.GetACRConfig()
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return cfg, false
		}
		if prev.AccessKeyID != cfg.AccessKeyID || prev.AccessKeySecret == "" {
			http.Error(w, "accessKeySecret is required", http.StatusBadRequest)
			return cfg, false
		}
		cfg.AccessKeySecret = prev.AccessKeySecret
	}
	return cfg, true
}

// handlePutAcrConfig stores the connection.
func (g *gateway) handlePutAcrConfig(w http.ResponseWriter, r *http.Request) {
	if !g.authorizedWrite(w, r) {
		return
	}
	var req acrConfigRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return
	}
	cfg, ok := g.parseAcrConfig(w, req)
	if !ok {
		return
	}
	if err := g.sup.repo.SetACRConfig(cfg); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, g.viewAcrConfig(cfg))
}

func (g *gateway) handleDeleteAcrConfig(w http.ResponseWriter, r *http.Request) {
	if !g.authorizedWrite(w, r) {
		return
	}
	if err := g.sup.repo.DeleteACRConfig(); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"removed": true})
}

// handleAcrTest pings the submitted form as-is — nothing is persisted, so
// a wrong edit can be tested without clobbering the stored connection. An
// empty body keeps the old behavior of testing the stored connection.
func (g *gateway) handleAcrTest(w http.ResponseWriter, r *http.Request) {
	if !g.authorizedWrite(w, r) {
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4<<10))
	if err != nil {
		http.Error(w, "invalid body: "+err.Error(), http.StatusBadRequest)
		return
	}
	var cfg acrConfig
	if len(bytes.TrimSpace(body)) == 0 {
		cfg, err = g.sup.repo.GetACRConfig()
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if !g.effectiveAcrConfig(cfg).complete() {
			http.Error(w, "ACR is not configured", http.StatusBadRequest)
			return
		}
	} else {
		var req acrConfigRequest
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
			return
		}
		var ok bool
		cfg, ok = g.parseAcrConfig(w, req)
		if !ok {
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if err := g.acrClient(g.effectiveAcrConfig(cfg)).ping(ctx); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// acrProjectNames resolves the project names whose same-named ACR
// namespaces the caller may pick images from: the caller's memberships in
// this cluster, or every project for a super admin.
func (g *gateway) acrProjectNames(username, cluster string) (map[string]bool, error) {
	repo := g.sup.repo
	isAdmin, err := repo.IsAdmin(username)
	if err != nil {
		return nil, err
	}
	projects, err := repo.ListProjects()
	if err != nil {
		return nil, err
	}
	names := map[string]bool{}
	for _, p := range projects {
		if p.Cluster != cluster {
			continue
		}
		if isAdmin {
			names[p.Name] = true
			continue
		}
		members, err := repo.ListProjectMembers(p.Cluster, p.Name)
		if err != nil {
			return nil, err
		}
		for _, m := range members {
			if m.Username == username {
				names[p.Name] = true
				break
			}
		}
	}
	return names, nil
}

// acrPickerAccess is what every picker level resolves before touching ACR.
// Super admins (isAdmin) browse the whole instance; names then stays nil.
type acrPickerAccess struct {
	cfg     acrConfig
	names   map[string]bool
	isAdmin bool
}

// acrPickerScope authenticates the caller and resolves the stored ACR
// connection plus their browsing scope in the requested cluster: super
// admins get the whole instance, regular users the project names whose
// same-named PUBLIC namespaces they may pick from. Writes errors itself.
func (g *gateway) acrPickerScope(w http.ResponseWriter, r *http.Request) (acrPickerAccess, bool) {
	var acc acrPickerAccess
	user := g.tokenSession(w, r)
	if user == nil {
		return acc, false
	}
	cluster := r.URL.Query().Get("cluster")
	if !clusterNameRE.MatchString(cluster) || !g.clusterAdopted(cluster) {
		http.Error(w, "unknown cluster: "+cluster, http.StatusNotFound)
		return acc, false
	}
	cfg, err := g.sup.repo.GetACRConfig()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return acc, false
	}
	acc.cfg = g.effectiveAcrConfig(cfg)
	isAdmin, err := g.sup.repo.IsAdmin(user.Username)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return acc, false
	}
	acc.isAdmin = isAdmin
	if !isAdmin {
		names, err := g.acrProjectNames(user.Username, cluster)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return acc, false
		}
		acc.names = names
	}
	return acc, true
}

// acrNamespaceBrowsable re-checks on every drill-down that the namespace
// still exists and is not deleting; regular users additionally need it to
// be one of their projects AND PUBLIC — a visibility flip in ACR must take
// effect without waiting for any cache. Super admins browse any namespace.
func (g *gateway) acrNamespaceBrowsable(ctx context.Context, c *acrClient, acc acrPickerAccess, ns string) (bool, error) {
	if ns == "" || (!acc.isAdmin && !acc.names[ns]) {
		return false, nil
	}
	nss, err := c.listNamespaces(ctx)
	if err != nil {
		return false, err
	}
	for _, n := range nss {
		if n.NamespaceName == ns {
			return (acc.isAdmin || n.public()) && n.NamespaceStatus != "DELETING", nil
		}
	}
	return false, nil
}

func (g *gateway) handleAcrNamespaces(w http.ResponseWriter, r *http.Request) {
	acc, ok := g.acrPickerScope(w, r)
	if !ok {
		return
	}
	if !acc.cfg.complete() {
		writeJSON(w, http.StatusOK, map[string]any{"configured": false, "namespaces": []string{}})
		return
	}
	if !acc.isAdmin && len(acc.names) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"configured": true, "registry": "", "namespaces": []string{}})
		return
	}
	c := g.acrClient(acc.cfg)
	registry, err := c.registryDomain(r.Context())
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	nss, err := c.listNamespaces(r.Context())
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	out := []string{}
	for _, ns := range nss {
		if ns.NamespaceStatus == "DELETING" {
			continue
		}
		// Super admins see every namespace; regular users only their
		// project-named PUBLIC ones.
		if acc.isAdmin || (acc.names[ns.NamespaceName] && ns.public()) {
			out = append(out, ns.NamespaceName)
		}
	}
	sort.Strings(out)
	writeJSON(w, http.StatusOK, map[string]any{"configured": true, "registry": registry, "namespaces": out})
}

func (g *gateway) handleAcrRepos(w http.ResponseWriter, r *http.Request) {
	acc, ok := g.acrPickerScope(w, r)
	if !ok {
		return
	}
	ns := r.URL.Query().Get("namespace")
	if ns == "" {
		http.Error(w, "namespace is required", http.StatusBadRequest)
		return
	}
	if !acc.cfg.complete() {
		writeJSON(w, http.StatusOK, map[string]any{"repos": []string{}})
		return
	}
	c := g.acrClient(acc.cfg)
	browsable, err := g.acrNamespaceBrowsable(r.Context(), c, acc, ns)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	if !browsable {
		http.Error(w, "unknown namespace: "+ns, http.StatusNotFound)
		return
	}
	repos, err := c.listRepositories(r.Context(), ns)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	out := []string{}
	for _, repo := range repos {
		// Super admins see PRIVATE repos too.
		if acc.isAdmin || strings.EqualFold(repo.RepoType, "PUBLIC") {
			out = append(out, repo.RepoName)
		}
	}
	sort.Strings(out)
	writeJSON(w, http.StatusOK, map[string]any{"repos": out})
}

func (g *gateway) handleAcrTags(w http.ResponseWriter, r *http.Request) {
	acc, ok := g.acrPickerScope(w, r)
	if !ok {
		return
	}
	ns := r.URL.Query().Get("namespace")
	repoName := r.URL.Query().Get("repo")
	if ns == "" || repoName == "" {
		http.Error(w, "namespace and repo are required", http.StatusBadRequest)
		return
	}
	if !acc.cfg.complete() {
		writeJSON(w, http.StatusOK, map[string]any{"tags": []string{}})
		return
	}
	c := g.acrClient(acc.cfg)
	browsable, err := g.acrNamespaceBrowsable(r.Context(), c, acc, ns)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	if !browsable {
		http.Error(w, "unknown namespace: "+ns, http.StatusNotFound)
		return
	}
	// Resolve the repo id server-side and re-check its visibility: the
	// client only ever names repos, never supplies ids or visibility.
	repos, err := c.listRepositories(r.Context(), ns)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	repoID := ""
	for _, repo := range repos {
		if repo.RepoName == repoName && (acc.isAdmin || strings.EqualFold(repo.RepoType, "PUBLIC")) {
			repoID = repo.RepoId
			break
		}
	}
	if repoID == "" {
		http.Error(w, "unknown repo: "+repoName, http.StatusNotFound)
		return
	}
	tags, err := c.listRepoTags(r.Context(), repoID)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tags": acrNewestTags(tags)})
}

// acrClient builds the client for a config; tests swap the factory to point
// at a stub endpoint (same seam pattern as supervisor.kubeClient).
func (g *gateway) acrClient(cfg acrConfig) *acrClient {
	if g.acrClientFor != nil {
		return g.acrClientFor(cfg)
	}
	return newAcrClient(cfg)
}
