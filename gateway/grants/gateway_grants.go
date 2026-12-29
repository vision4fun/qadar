package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// Authorization management API, consumed by Settings → Access. Projects are
// cluster-scoped — every project path starts with its cluster:
//
//	GET/POST   /api/clusters/<c>/projects                        → list / create
//	DELETE     /api/clusters/<c>/projects/<name>                 → delete (cascades)
//	GET/POST   /api/clusters/<c>/projects/<name>/members         → list / add
//	PUT/DELETE /api/clusters/<c>/projects/<name>/members/<user>  → re-role / remove
//	GET/POST   /api/clusters/<c>/projects/<name>/namespaces      → list / associate
//	DELETE     /api/clusters/<c>/projects/<name>/namespaces/<ns>
//	GET        /api/clusters/<c>/namespaces                      → live namespace list (grant dropdowns)
//	GET/POST   /api/users/<user>/namespaces                      → direct grants
//	DELETE     /api/users/<user>/namespaces/<cluster>/<ns>
//	GET        /api/users                                        → user overview (admin flag + effective grants)
//	DELETE     /api/users/<user>                                 → delete local Radar account
//	GET        /api/me/grants[?cluster=<c>]                       → own effective grants
//
// Everything except /api/me/grants requires a super admin (authorizedWrite,
// same-origin included). Every mutation persists to PG and returns immediately,
// then signals the background watch loop to reconcile the cluster RoleBindings
// (requestRBACReconcile) — a slow or unreachable cluster never blocks the API.
// The watch loop covers out-of-band changes on top.

// namespaceNameRE is the DNS-1123 label rule Kubernetes namespaces follow
// (stricter than clusterNameRE: no trailing hyphen, max 63 chars).
var namespaceNameRE = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)

// validGrantUsername mirrors the admins API rule: the OIDC username, no
// whitespace and no path metacharacters (it rides URL segments).
func validGrantUsername(name string) bool {
	return name != "" && !strings.ContainsAny(name, " \t\r\n/?#")
}

func (g *gateway) serveGrantsAPI(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	switch {
	case path == "/api/me/grants":
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		g.handleMyGrants(w, r)
	case path == "/api/users":
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		g.handleListUsers(w, r)
	case strings.HasPrefix(path, "/api/users/"):
		g.serveUserGrantsAPI(w, r, strings.TrimPrefix(r.URL.EscapedPath(), "/api/users/"))
	default:
		http.NotFound(w, r)
	}
}

// --- projects (cluster-scoped) ----------------------------------------------

// isClusterProjectsPath reports whether the tail of an /api/clusters/ path is
// "<cluster>/projects[...]" — those routes win over cluster DELETE/PATCH.
func isClusterProjectsPath(rest string) bool {
	i := strings.Index(rest, "/")
	return i > 0 && (rest[i+1:] == "projects" || strings.HasPrefix(rest[i+1:], "projects/"))
}

// isClusterNamespacesPath reports whether the tail is "<cluster>/namespaces"
// or "<cluster>/namespaces/<ns>/psa" — the live namespace list feeding the
// grant dropdowns, plus the quota panel's creation and PSA-toggle surface
// (gateway_namespaces.go).
func isClusterNamespacesPath(rest string) bool {
	i := strings.Index(rest, "/")
	return i > 0 && (rest[i+1:] == "namespaces" || strings.HasPrefix(rest[i+1:], "namespaces/"))
}

// handleListClusterNamespaces lists the cluster's actual namespaces so the
// UI can only grant what exists. Reads go straight to the cluster (the
// gateway's own kubeconfig, like ensureNamespace); an unreachable cluster
// is a 502, not an empty list — the UI must not offer a silent free fall
// back to typed names.
func (g *gateway) handleListClusterNamespaces(w http.ResponseWriter, r *http.Request, rawCluster string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !g.authorizedWrite(w, r) {
		return
	}
	cluster, err := url.PathUnescape(rawCluster)
	if err != nil || !clusterNameRE.MatchString(cluster) {
		http.Error(w, "invalid cluster name", http.StatusBadRequest)
		return
	}
	recs, err := g.sup.repo.ListClusters()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	var rec *ClusterRecord
	for i := range recs {
		if recs[i].Name == cluster {
			rec = &recs[i]
			break
		}
	}
	if rec == nil {
		http.Error(w, "unknown cluster: "+cluster, http.StatusNotFound)
		return
	}
	client, err := g.sup.kubeClient(*rec)
	if err != nil {
		http.Error(w, "cluster unreachable: "+err.Error(), http.StatusBadGateway)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	list, err := client.CoreV1().Namespaces().List(ctx, metav1.ListOptions{})
	if err != nil {
		http.Error(w, "list namespaces: "+err.Error(), http.StatusBadGateway)
		return
	}
	names := make([]string, 0, len(list.Items))
	psa := map[string]string{}
	for _, ns := range list.Items {
		names = append(names, ns.Name)
		if level := ns.Labels[psaEnforceLabel]; level != "" {
			psa[ns.Name] = level
		}
	}
	sort.Strings(names)
	// psa is additive: the grant dropdowns keep reading namespaces verbatim,
	// the quota panel reads the enforce levels for its badges and toggle.
	writeJSON(w, http.StatusOK, map[string]any{"namespaces": names, "psa": psa})
}

// serveClusterProjectsAPI dispatches /api/clusters/<cluster>/projects[...].
// The cluster must be adopted before any project operation — projects live
// inside a cluster, so an unknown one is a 404, not an FK error.
func (g *gateway) serveClusterProjectsAPI(w http.ResponseWriter, r *http.Request, cluster, rest string) {
	cluster, err := url.PathUnescape(cluster)
	if err != nil || !clusterNameRE.MatchString(cluster) {
		http.Error(w, "invalid cluster name", http.StatusBadRequest)
		return
	}
	if !g.clusterAdopted(cluster) {
		http.Error(w, "unknown cluster: "+cluster, http.StatusNotFound)
		return
	}
	if rest == "projects" {
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleListProjects(w, r, cluster)
		case http.MethodPost:
			g.handleCreateProject(w, r, cluster)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
		return
	}
	g.serveProjectAPI(w, r, cluster, strings.TrimPrefix(rest, "projects/"))
}

func (g *gateway) handleListProjects(w http.ResponseWriter, r *http.Request, cluster string) {
	if !g.authorizedWrite(w, r) {
		return
	}
	all, err := g.sup.repo.ListProjects()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	projects := []Project{}
	for _, p := range all {
		if p.Cluster == cluster {
			projects = append(projects, p)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"projects": projects})
}

func (g *gateway) handleCreateProject(w http.ResponseWriter, r *http.Request, cluster string) {
	actor := g.authorizedAdmin(w, r)
	if actor == "" {
		return
	}
	var req struct {
		Name        string `json:"name"`
		Description string `json:"description"`
		// AutoNamespace links the project to the namespace named after it in
		// its own cluster, creating the namespace where it is missing. The
		// association is pure scope — members access it at their own role.
		AutoNamespace bool `json:"autoNamespace"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return
	}
	name := strings.TrimSpace(req.Name)
	if !clusterNameRE.MatchString(name) {
		http.Error(w, "project name must match "+clusterNameRE.String(), http.StatusBadRequest)
		return
	}
	if req.AutoNamespace {
		// The project name doubles as a namespace name, so it must satisfy
		// the stricter DNS-1123 label (no trailing hyphen).
		if !namespaceNameRE.MatchString(name) {
			http.Error(w, "project name must also be a valid namespace name (no trailing hyphen) when auto-namespace is enabled", http.StatusBadRequest)
			return
		}
	}
	desc := strings.TrimSpace(req.Description)
	if err := g.sup.repo.CreateProject(cluster, name, desc); err != nil {
		if strings.Contains(err.Error(), "duplicate") {
			http.Error(w, "project already exists: "+name, http.StatusConflict)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if !req.AutoNamespace {
		writeJSON(w, http.StatusCreated, Project{Cluster: cluster, Name: name, Description: desc})
		return
	}
	// Best-effort: an unreachable cluster must not roll back the project. The
	// association is recorded either way — the binding sync creates the
	// namespace once the cluster is reachable — and the response reports what
	// happened so the UI can surface it.
	result := "exists"
	recs, err := g.sup.repo.ListClusters()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	for _, rec := range recs {
		if rec.Name != cluster {
			continue
		}
		created, err := g.sup.ensureNamespace(rec, name)
		if err != nil {
			result = "error: " + err.Error()
			log.Printf("[multicluster] auto-namespace for project %s on %s: %v user=%q", name, cluster, err, actor)
		} else if created {
			result = "created"
		}
	}
	if err := g.sup.repo.SetProjectNamespace(cluster, name, name); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	g.sup.requestRBACReconcile()
	writeJSON(w, http.StatusCreated, map[string]any{
		"cluster":         cluster,
		"name":            name,
		"description":     desc,
		"namespaceResult": result,
	})
}

// serveProjectAPI dispatches /api/clusters/<c>/projects/<name>[/members|/namespaces...].
func (g *gateway) serveProjectAPI(w http.ResponseWriter, r *http.Request, cluster, rest string) {
	segs := strings.Split(rest, "/")
	name, err := url.PathUnescape(segs[0])
	if err != nil || !clusterNameRE.MatchString(name) {
		http.Error(w, "invalid project name", http.StatusBadRequest)
		return
	}
	switch {
	case len(segs) == 1 && r.Method == http.MethodDelete:
		g.handleDeleteProject(w, r, cluster, name)
	case len(segs) == 2 && segs[1] == "members":
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleListProjectMembers(w, r, cluster, name)
		case http.MethodPost:
			g.handleSetProjectMember(w, r, cluster, name, "")
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	case len(segs) == 3 && segs[1] == "members" && (r.Method == http.MethodPut || r.Method == http.MethodDelete):
		user, err := url.PathUnescape(segs[2])
		if err != nil || !validGrantUsername(user) {
			http.Error(w, "invalid username", http.StatusBadRequest)
			return
		}
		if r.Method == http.MethodPut {
			g.handleSetProjectMember(w, r, cluster, name, user)
		} else {
			g.handleRemoveProjectMember(w, r, cluster, name, user)
		}
	case len(segs) == 2 && segs[1] == "namespaces":
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleListProjectNamespaces(w, r, cluster, name)
		case http.MethodPost:
			g.handleSetProjectNamespace(w, r, cluster, name)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	case len(segs) == 3 && segs[1] == "namespaces" && r.Method == http.MethodDelete:
		ns, err := url.PathUnescape(segs[2])
		if err != nil || !namespaceNameRE.MatchString(ns) {
			http.Error(w, "invalid namespace", http.StatusBadRequest)
			return
		}
		g.handleRemoveProjectNamespace(w, r, cluster, name, ns)
	default:
		http.NotFound(w, r)
	}
}

// requireProject answers 404 when the project does not exist in the cluster;
// every sub-resource operation runs after it so FK violations never surface
// raw.
func (g *gateway) requireProject(w http.ResponseWriter, cluster, name string) bool {
	projects, err := g.sup.repo.ListProjects()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return false
	}
	for _, p := range projects {
		if p.Cluster == cluster && p.Name == name {
			return true
		}
	}
	http.Error(w, "unknown project: "+name, http.StatusNotFound)
	return false
}

func (g *gateway) handleDeleteProject(w http.ResponseWriter, r *http.Request, cluster, name string) {
	if !g.authorizedWrite(w, r) {
		return
	}
	if err := g.sup.repo.DeleteProject(cluster, name); err != nil {
		grantStoreError(w, err, "project", name)
		return
	}
	g.sup.requestRBACReconcile()
	writeJSON(w, http.StatusOK, map[string]string{"removed": name})
}

func (g *gateway) handleListProjectMembers(w http.ResponseWriter, r *http.Request, cluster, name string) {
	if !g.authorizedWrite(w, r) || !g.requireProject(w, cluster, name) {
		return
	}
	members, err := g.sup.repo.ListProjectMembers(cluster, name)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"members": members})
}

// handleSetProjectMember adds (POST, user in body) or re-roles (PUT, user in
// path) one membership. Manual management always wins over SSO reconciliation.
func (g *gateway) handleSetProjectMember(w http.ResponseWriter, r *http.Request, cluster, project, user string) {
	if !g.authorizedWrite(w, r) || !g.requireProject(w, cluster, project) {
		return
	}
	var req struct {
		Username string `json:"username"`
		Role     string `json:"role"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return
	}
	if user == "" {
		user = strings.TrimSpace(req.Username)
	}
	if !validGrantUsername(user) {
		http.Error(w, "username is required (the OIDC username, usually an email)", http.StatusBadRequest)
		return
	}
	if !validRole(req.Role) {
		http.Error(w, "role must be readonly or ops", http.StatusBadRequest)
		return
	}
	if err := g.sup.repo.SetProjectMember(cluster, project, user, req.Role, sourceManual); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	g.sup.requestRBACReconcile()
	writeJSON(w, http.StatusOK, ProjectMember{Cluster: cluster, Project: project, Username: user, Role: req.Role, Source: sourceManual})
}

func (g *gateway) handleRemoveProjectMember(w http.ResponseWriter, r *http.Request, cluster, project, user string) {
	if !g.authorizedWrite(w, r) || !g.requireProject(w, cluster, project) {
		return
	}
	if err := g.sup.repo.RemoveProjectMember(cluster, project, user); err != nil {
		grantStoreError(w, err, "member", user)
		return
	}
	g.sup.requestRBACReconcile()
	writeJSON(w, http.StatusOK, map[string]string{"removed": user})
}

func (g *gateway) handleListProjectNamespaces(w http.ResponseWriter, r *http.Request, cluster, name string) {
	if !g.authorizedWrite(w, r) || !g.requireProject(w, cluster, name) {
		return
	}
	nss, err := g.sup.repo.ListProjectNamespaces(cluster, name)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"namespaces": nss})
}

// handleSetProjectNamespace associates one namespace of the project's own
// cluster (pure scope). The namespace need not exist yet — the binding sync
// creates it as part of reconciling the desired state.
func (g *gateway) handleSetProjectNamespace(w http.ResponseWriter, r *http.Request, cluster, project string) {
	if !g.authorizedWrite(w, r) || !g.requireProject(w, cluster, project) {
		return
	}
	var req struct {
		Namespace string `json:"namespace"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return
	}
	ns := strings.TrimSpace(req.Namespace)
	if !namespaceNameRE.MatchString(ns) {
		http.Error(w, "namespace must be a DNS-1123 label (lowercase letters, digits, hyphens)", http.StatusBadRequest)
		return
	}
	if err := g.sup.repo.SetProjectNamespace(cluster, project, ns); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	g.sup.requestRBACReconcile()
	writeJSON(w, http.StatusOK, map[string]string{"namespace": ns})
}

func (g *gateway) handleRemoveProjectNamespace(w http.ResponseWriter, r *http.Request, cluster, project, ns string) {
	if !g.authorizedWrite(w, r) || !g.requireProject(w, cluster, project) {
		return
	}
	if err := g.sup.repo.RemoveProjectNamespace(cluster, project, ns); err != nil {
		grantStoreError(w, err, "namespace grant", cluster+"/"+ns)
		return
	}
	g.sup.requestRBACReconcile()
	writeJSON(w, http.StatusOK, map[string]string{"removed": cluster + "/" + ns})
}

// --- users overview ---------------------------------------------------------

// userSummary is one row of the Access page's user list: who the user is,
// whether they are a super admin, and their resolved namespace access per
// cluster. Admins carry no grants — their reach is cluster-admin everywhere.
type userSummary struct {
	Username  string           `json:"username"`
	Admin     bool             `json:"admin"`
	LastLogin string           `json:"lastLogin,omitempty"`
	Grants    []EffectiveGrant `json:"grants"`
}

// handleListUsers reports every known user (logged in or pre-provisioned)
// with the admin flag and effective grants across all adopted clusters —
// the same resolution the RBAC sync uses, so the list shows what each user
// can actually reach.
func (g *gateway) handleListUsers(w http.ResponseWriter, r *http.Request) {
	if !g.authorizedWrite(w, r) {
		return
	}
	repo := g.sup.repo
	users, err := repo.ListUsers()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	admins, err := repo.ListAdmins()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	adminSet := map[string]bool{}
	for _, a := range admins {
		adminSet[a] = true
	}
	recs, err := repo.ListClusters()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	byUser := map[string][]EffectiveGrant{}
	for _, rec := range recs {
		grants, err := repo.EffectiveGrants(rec.Name)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		g.sup.annotateGatedOps(r.Context(), rec, grants)
		for _, gr := range grants {
			byUser[gr.Username] = append(byUser[gr.Username], gr)
		}
	}
	out := make([]userSummary, 0, len(users))
	for _, u := range users {
		grants := byUser[u.Username]
		if grants == nil {
			grants = []EffectiveGrant{}
		}
		out = append(out, userSummary{Username: u.Username, Admin: adminSet[u.Username], LastLogin: u.LastLogin, Grants: grants})
	}
	writeJSON(w, http.StatusOK, map[string]any{"users": out})
}

func (g *gateway) handleDeleteUser(w http.ResponseWriter, r *http.Request, username string) {
	actor := g.authorizedAdmin(w, r)
	if actor == "" {
		return
	}
	if err := g.sup.repo.DeleteUser(actor, username); err != nil {
		if errors.Is(err, errDeleteSelf) || errors.Is(err, errLastAdmin) {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		grantStoreError(w, err, "user", username)
		return
	}
	g.sup.requestRBACReconcile()
	writeJSON(w, http.StatusOK, map[string]string{"removed": username})
}

// --- direct user grants ---------------------------------------------------

// serveUserGrantsAPI 处理单用户删除和直接授权子路由。
func (g *gateway) serveUserGrantsAPI(w http.ResponseWriter, r *http.Request, rest string) {
	segs := strings.Split(rest, "/")
	user, err := url.PathUnescape(segs[0])
	if err != nil || !validGrantUsername(user) {
		http.Error(w, "invalid username", http.StatusBadRequest)
		return
	}
	switch {
	case len(segs) == 1 && r.Method == http.MethodDelete:
		g.handleDeleteUser(w, r, user)
	case len(segs) == 2 && segs[1] == "namespaces":
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleListUserNamespaces(w, r, user)
		case http.MethodPost:
			g.handleSetUserNamespace(w, r, user)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	case len(segs) == 4 && segs[1] == "namespaces" && r.Method == http.MethodDelete:
		cluster, ns, ok := parseClusterNamespace(w, segs[2], segs[3])
		if !ok {
			return
		}
		g.handleRemoveUserNamespace(w, r, user, cluster, ns)
	default:
		http.NotFound(w, r)
	}
}

func (g *gateway) handleListUserNamespaces(w http.ResponseWriter, r *http.Request, user string) {
	if !g.authorizedWrite(w, r) {
		return
	}
	grants, err := g.sup.repo.ListUserNamespaces(user)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"namespaces": grants})
}

func (g *gateway) handleSetUserNamespace(w http.ResponseWriter, r *http.Request, user string) {
	if !g.authorizedWrite(w, r) {
		return
	}
	grant, ok := g.decodeNamespaceGrant(w, r)
	if !ok {
		return
	}
	if err := g.sup.repo.SetUserNamespace(user, grant.Cluster, grant.Namespace, grant.Role); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	g.sup.requestRBACReconcile()
	writeJSON(w, http.StatusOK, grant)
}

func (g *gateway) handleRemoveUserNamespace(w http.ResponseWriter, r *http.Request, user, cluster, ns string) {
	if !g.authorizedWrite(w, r) {
		return
	}
	if err := g.sup.repo.RemoveUserNamespace(user, cluster, ns); err != nil {
		grantStoreError(w, err, "namespace grant", cluster+"/"+ns)
		return
	}
	g.sup.requestRBACReconcile()
	writeJSON(w, http.StatusOK, map[string]string{"removed": cluster + "/" + ns})
}

// --- my grants ------------------------------------------------------------

// myGrant is one effective permission of the caller, annotated with where it
// comes from ("direct" and/or "project:<name>") for the Access settings page.
type myGrant struct {
	Cluster   string   `json:"cluster"`
	Namespace string   `json:"namespace"`
	Role      string   `json:"role"`
	Sources   []string `json:"sources"`
	Gated     bool     `json:"gated,omitempty"`
}

// handleMyGrants 返回当前账号的授权，可按集群缩小范围。
// Login is the only requirement — this feeds the user's own
// view, never management. Super admins carry admin:true (their reach is
// cluster-admin, not namespace grants).
func (g *gateway) handleMyGrants(w http.ResponseWriter, r *http.Request) {
	user := g.tokenSession(w, r)
	if user == nil {
		return
	}
	username := user.Username
	repo := g.sup.repo
	isAdmin, err := repo.IsAdmin(username)
	if err != nil {
		http.Error(w, "admin check failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if isAdmin {
		writeJSON(w, http.StatusOK, map[string]any{"username": username, "admin": true, "grants": []myGrant{}})
		return
	}
	cluster := r.URL.Query().Get("cluster")
	recs, err := repo.ListClusters()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	sort.Slice(recs, func(i, j int) bool { return recs[i].Name < recs[j].Name })
	byKey := map[string]*myGrant{}
	var order []string
	for _, rec := range recs {
		if rec.Removing || (cluster != "" && rec.Name != cluster) {
			continue
		}
		grants, err := repo.EffectiveGrants(rec.Name)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		own := grants[:0]
		for _, gr := range grants {
			if gr.Username == username {
				own = append(own, gr)
			}
		}
		g.sup.annotateGatedOps(r.Context(), rec, own)
		for _, gr := range own {
			key := gr.Cluster + "/" + gr.Namespace
			byKey[key] = &myGrant{Cluster: gr.Cluster, Namespace: gr.Namespace, Role: gr.Role, Gated: gr.Gated}
			order = append(order, key)
		}
	}
	if len(order) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"username": username, "admin": false, "grants": []myGrant{}})
		return
	}
	// Source attribution: direct grants first, then every project the user
	// belongs to. Small admin-scale data; a few extra reads per page load.
	if direct, err := repo.ListUserNamespaces(username); err == nil {
		for _, d := range direct {
			if mg := byKey[d.Cluster+"/"+d.Namespace]; mg != nil {
				mg.Sources = append(mg.Sources, "direct")
			}
		}
	}
	projects, err := repo.ListProjects()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	for _, p := range projects {
		if cluster != "" && p.Cluster != cluster {
			continue
		}
		members, err := repo.ListProjectMembers(p.Cluster, p.Name)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		member := false
		for _, m := range members {
			if m.Username == username {
				member = true
				break
			}
		}
		if !member {
			continue
		}
		nss, err := repo.ListProjectNamespaces(p.Cluster, p.Name)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		for _, ns := range nss {
			if mg := byKey[p.Cluster+"/"+ns]; mg != nil {
				mg.Sources = append(mg.Sources, "project:"+p.Name)
			}
		}
	}
	out := make([]myGrant, 0, len(order))
	for _, key := range order {
		mg := byKey[key]
		sort.Strings(mg.Sources)
		out = append(out, *mg)
	}
	writeJSON(w, http.StatusOK, map[string]any{"username": username, "admin": false, "grants": out})
}

// --- shared helpers -------------------------------------------------------

// validateGrantTarget checks the (cluster, namespace) pair shared by both
// grant bodies; returns the 400 message or "" when valid.
func (g *gateway) validateGrantTarget(cluster, namespace string) string {
	if !g.clusterAdopted(cluster) {
		return "unknown cluster: " + cluster
	}
	if !namespaceNameRE.MatchString(namespace) {
		return "namespace must be a DNS-1123 label (lowercase letters, digits, hyphens)"
	}
	return ""
}

// decodeNamespaceGrant reads and validates a {"cluster","namespace","role"}
// body for direct user grants.
func (g *gateway) decodeNamespaceGrant(w http.ResponseWriter, r *http.Request) (NamespaceGrant, bool) {
	var req NamespaceGrant
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return req, false
	}
	req.Cluster = strings.TrimSpace(req.Cluster)
	req.Namespace = strings.TrimSpace(req.Namespace)
	if msg := g.validateGrantTarget(req.Cluster, req.Namespace); msg != "" {
		http.Error(w, msg, http.StatusBadRequest)
		return req, false
	}
	if !validRole(req.Role) {
		http.Error(w, "role must be readonly or ops", http.StatusBadRequest)
		return req, false
	}
	return req, true
}

func (g *gateway) clusterAdopted(name string) bool {
	recs, err := g.sup.repo.ListClusters()
	if err != nil {
		return false
	}
	for _, rec := range recs {
		if rec.Name == name && !rec.Removing {
			return true
		}
	}
	return false
}

// parseClusterNamespace unescapes and validates the two path segments of a
// DELETE .../namespaces/<cluster>/<ns> route.
func parseClusterNamespace(w http.ResponseWriter, rawCluster, rawNS string) (string, string, bool) {
	cluster, err1 := url.PathUnescape(rawCluster)
	ns, err2 := url.PathUnescape(rawNS)
	if err1 != nil || err2 != nil || !clusterNameRE.MatchString(cluster) || !namespaceNameRE.MatchString(ns) {
		http.Error(w, "invalid cluster or namespace", http.StatusBadRequest)
		return "", "", false
	}
	return cluster, ns, true
}

// grantStoreError maps the store's not-found sentinel to 404, everything
// else to 500 — the same shape the admins API uses.
func grantStoreError(w http.ResponseWriter, err error, kind, name string) {
	if errors.Is(err, sql.ErrNoRows) {
		http.Error(w, "unknown "+kind+": "+name, http.StatusNotFound)
		return
	}
	http.Error(w, err.Error(), http.StatusInternalServerError)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
