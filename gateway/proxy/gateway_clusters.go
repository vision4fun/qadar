package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"log"
	"net/http"
	"net/url"
	"strings"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// Cluster management API, consumed by the Settings → Multi-Cluster page.
// The switcher shape of GET /api/clusters (name/url/ready) stays public;
// connection details (context, Prometheus URL/auth presence) are operator
// information and only reach a logged-in super admin. Mutations require a
// logged-in super admin (radar_mc_admins) and a same-origin request.
// Per-cluster data access stays governed by Kubernetes RBAC — admins hold
// cluster-admin via the synced binding.

// handleListClusters feeds the top-bar switcher, the setup page's readiness
// poll and the Settings management list. status() builds fresh maps per
// call, so redacting them here never touches supervisor state. Visibility:
// cluster names are not secret — any logged-in user sees the full list
// (entering a cluster is still grant-gated in serveCluster); anonymous
// callers see none. Connection details (context, Prometheus URL/auth) are
// operator information and only reach a logged-in super admin.
func (g *gateway) handleListClusters(w http.ResponseWriter, r *http.Request) {
	st := g.sup.status()
	if !g.isSuperAdmin(r) {
		if session := pkgauth.ParseSessionCookie(r, g.secret); session == nil || session.User == nil {
			st = []map[string]any{}
		}
		for _, c := range st {
			delete(c, "context")
			delete(c, "prometheusUrl")
			delete(c, "prometheusAuth")
			delete(c, "prometheusSingleCluster")
			delete(c, "prometheusClusterLabel")
		}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(st)
}

// canAccessCluster is the cluster visibility gate: super admins reach every
// cluster; everyone else needs at least one grant (through a project or
// direct). Store errors fail closed — an authorization check never guesses.
func (g *gateway) canAccessCluster(username, name string) bool {
	if username == "" {
		return false
	}
	if ok, err := g.sup.repo.IsAdmin(username); err == nil && ok {
		return true
	}
	clusters, err := g.sup.repo.UserClusters(username)
	if err != nil {
		log.Printf("[multicluster] cluster access check for %s: %v", username, err)
		return false
	}
	for _, c := range clusters {
		if c == name {
			return true
		}
	}
	return false
}

// forbiddenCluster answers an authenticated request for a cluster the user
// holds no grant on. Navigations get a notice page that lists every cluster
// (so the user can always switch to one they can access — never a dead end);
// API callers get the JSON error shape.
func (g *gateway) forbiddenCluster(w http.ResponseWriter, r *http.Request, name string) {
	if isNavigation(r) {
		var username string
		if session := pkgauth.ParseSessionCookie(r, g.secret); session != nil && session.User != nil {
			username = session.User.Username
		}
		g.renderClusterNotice(w, username,
			"没有该集群的访问权限",
			"你在集群 "+html.EscapeString(name)+" 没有命名空间权限。请联系管理员将你加入该集群的项目，或为你直接授予命名空间权限。下面可切换到其他集群。",
			name)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusForbidden)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": "no access to cluster: " + name})
}

// noticeCluster is one row of the cluster list on the no-access notice.
type noticeCluster struct {
	Name       string
	URL        string
	Accessible bool
	Current    bool
}

// clusterNoticeHTML is the no-access notice with a cluster switcher list.
// Same visual language as setupHTML. Slots: headline, detail, account line,
// cluster list — all assembled (and escaped) by clusterNoticePage.
const clusterNoticeHTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Radar Multi-Cluster</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:#0d1117; color:#e6edf3; font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; }
  .wrap { width:min(560px, 92vw); text-align:center; }
  h1 { font-size:20px; margin:0 0 8px; }
  p { color:#8b949e; margin:0 0 20px; }
  a { color:#58a6ff; text-decoration:none; }
  .account { margin:0 0 20px; color:#8b949e; }
  .account code { background:#161b22; border:1px solid #30363d; border-radius:4px; padding:2px 6px;
                  color:#e6edf3; font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; }
  .clusters { list-style:none; margin:0 0 20px; padding:0; text-align:left; }
  .clusters li { display:flex; align-items:center; justify-content:space-between; gap:8px;
                 background:#161b22; border:1px solid #30363d; border-radius:6px; padding:8px 12px; margin:0 0 8px; }
  .clusters a { font-weight:600; }
  .tag { font-size:12px; color:#8b949e; border:1px solid #30363d; border-radius:10px; padding:1px 8px; white-space:nowrap; }
  .tag.ok { color:#3fb950; border-color:#238636; }
  .logout { color:#8b949e; }
</style>
</head>
<body>
<div class="wrap">
  <h1>%s</h1>
  <p>%s</p>
  %s
  %s
  <a class="logout" href="/auth/logout">退出登录</a>
</div>
</body>
</html>
`

// clusterNoticePage renders the notice with the caller's account (so the exact
// username can be handed to an admin) and a link to every adopted cluster, so
// a user stranded on a cluster they cannot access can always switch back.
// Empty username omits the account line; an empty cluster list omits the list.
// Every dynamic string is HTML-escaped (usernames come from the IdP).
func clusterNoticePage(username, headline, detail string, clusters []noticeCluster) string {
	account := ""
	if username != "" {
		account = `<p class="account">当前账号：<code>` + html.EscapeString(username) + `</code></p>`
	}
	list := ""
	if len(clusters) > 0 {
		var b strings.Builder
		b.WriteString(`<ul class="clusters">`)
		for _, c := range clusters {
			tag := ""
			if c.Current {
				tag = `<span class="tag">当前</span>`
			} else if c.Accessible {
				tag = `<span class="tag ok">可访问</span>`
			}
			b.WriteString(`<li><a href="` + html.EscapeString(c.URL) + `">` + html.EscapeString(c.Name) + `</a>` + tag + `</li>`)
		}
		b.WriteString(`</ul>`)
		list = b.String()
	}
	return fmt.Sprintf(clusterNoticeHTML, headline, detail, account, list)
}

// renderClusterNotice builds the notice from live cluster state, marking which
// clusters the caller can access and which one they are currently on. Served
// as 403 (access is still denied) but with a way out; the data plane keeps the
// plain JSON 403.
func (g *gateway) renderClusterNotice(w http.ResponseWriter, username, headline, detail, current string) {
	st := g.sup.status()
	clusters := make([]noticeCluster, 0, len(st))
	for _, c := range st {
		name, _ := c["name"].(string)
		url, _ := c["url"].(string)
		clusters = append(clusters, noticeCluster{
			Name:       name,
			URL:        url,
			Accessible: g.canAccessCluster(username, name),
			Current:    name == current,
		})
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusForbidden)
	fmt.Fprint(w, clusterNoticePage(username, headline, detail, clusters))
}

// isSuperAdmin is the silent membership check for read surfaces that degrade
// gracefully instead of rejecting (unlike authorizedWrite, which answers
// 401/403). No bootstrap side effect: a public read never owns the gateway.
func (g *gateway) isSuperAdmin(r *http.Request) bool {
	session := pkgauth.ParseSessionCookie(r, g.secret)
	if session == nil || session.User == nil {
		return false
	}
	ok, err := g.sup.repo.IsAdmin(session.User.Username)
	return err == nil && ok
}

func (g *gateway) handleAddCluster(w http.ResponseWriter, r *http.Request) {
	if !g.authorizedWrite(w, r) {
		return
	}
	var req struct {
		Name                    string            `json:"name"`
		Kubeconfig              string            `json:"kubeconfig"`
		Context                 string            `json:"context"`
		PrometheusURL           string            `json:"prometheusUrl"`
		PrometheusHeader        string            `json:"prometheusHeader"`
		PrometheusSingleCluster bool              `json:"prometheusSingleCluster"`
		PrometheusClusterLabel  string            `json:"prometheusClusterLabel"`
		Production              bool              `json:"production"`
		ConfirmPolicy           string            `json:"confirmPolicy"`
		Params                  map[string]string `json:"params"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return
	}
	// Whitelisted launch parameters ride along with adoption: validated here
	// and stored before the first spawn, so no post-adopt restart is needed.
	params, err := normalizeChildParams(req.Params)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	req.Context = strings.TrimSpace(req.Context)
	rec := ClusterRecord{
		Name: req.Name, Kubeconfig: req.Kubeconfig, Context: req.Context,
		PrometheusURL: strings.TrimSpace(req.PrometheusURL), PrometheusHeader: strings.TrimSpace(req.PrometheusHeader),
		PrometheusSingleCluster: req.PrometheusSingleCluster, PrometheusClusterLabel: strings.TrimSpace(req.PrometheusClusterLabel),
		Production: req.Production, ConfirmPolicy: strings.TrimSpace(req.ConfirmPolicy),
	}
	if err := g.sup.addCluster(rec, params); err != nil {
		msg := err.Error()
		code := http.StatusBadRequest
		if strings.Contains(msg, "already exists") || strings.Contains(msg, "duplicate") {
			code = http.StatusConflict
		}
		http.Error(w, msg, code)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"name": req.Name, "url": "/c/" + req.Name + "/", "ready": false,
	})
}

func (g *gateway) handleRemoveCluster(w http.ResponseWriter, r *http.Request, name string) {
	if !g.authorizedWrite(w, r) {
		return
	}
	if name == "" || strings.ContainsAny(name, "/?#") {
		http.Error(w, "invalid cluster name", http.StatusBadRequest)
		return
	}
	if err := g.sup.removeCluster(name); err != nil {
		if strings.Contains(err.Error(), "unknown cluster") {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{"removed": name})
}

// handleUpdateCluster changes an adopted cluster's kubeconfig / context /
// Prometheus connection / production write protection. Launch-configuration
// changes restart the child; production/policy changes apply live without a
// restart. Fields absent from the body keep their stored value; an explicit
// empty string clears one (back to auto-discovery). The stored kubeconfig
// and header are write-only credentials the API never echoes, so they can
// only be overwritten wholesale — "keep" is the only sane default for an
// omitted field. The kubeconfig is required, so an empty value keeps it
// too (it can never be cleared). Turning production off also clears the
// policy.
func (g *gateway) handleUpdateCluster(w http.ResponseWriter, r *http.Request, name string) {
	if !g.authorizedWrite(w, r) {
		return
	}
	if name == "" || strings.ContainsAny(name, "/?#") {
		http.Error(w, "invalid cluster name", http.StatusBadRequest)
		return
	}
	var req struct {
		Kubeconfig              *string `json:"kubeconfig"`
		Context                 *string `json:"context"`
		PrometheusURL           *string `json:"prometheusUrl"`
		PrometheusHeader        *string `json:"prometheusHeader"`
		PrometheusSingleCluster *bool   `json:"prometheusSingleCluster"`
		PrometheusClusterLabel  *string `json:"prometheusClusterLabel"`
		Production              *bool   `json:"production"`
		ConfirmPolicy           *string `json:"confirmPolicy"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return
	}
	recs, err := g.sup.repo.ListClusters()
	if err != nil {
		http.Error(w, "load cluster: "+err.Error(), http.StatusInternalServerError)
		return
	}
	var rec ClusterRecord
	found := false
	for _, cand := range recs {
		if cand.Name == name {
			rec, found = cand, true
			break
		}
	}
	if !found {
		http.Error(w, "unknown cluster: "+name, http.StatusNotFound)
		return
	}
	if req.Kubeconfig != nil {
		// Paste-to-replace: any non-empty value overwrites the stored
		// credential wholesale; empty keeps it (a cluster always needs one).
		if kc := strings.TrimSpace(*req.Kubeconfig); kc != "" {
			rec.Kubeconfig = kc
		}
	}
	if req.Context != nil {
		rec.Context = strings.TrimSpace(*req.Context)
	}
	if req.PrometheusURL != nil {
		rec.PrometheusURL = strings.TrimSpace(*req.PrometheusURL)
	}
	if req.PrometheusHeader != nil {
		rec.PrometheusHeader = strings.TrimSpace(*req.PrometheusHeader)
	}
	if req.PrometheusSingleCluster != nil {
		rec.PrometheusSingleCluster = *req.PrometheusSingleCluster
	}
	if req.PrometheusClusterLabel != nil {
		rec.PrometheusClusterLabel = strings.TrimSpace(*req.PrometheusClusterLabel)
	}
	if req.Production != nil {
		rec.Production = *req.Production
	}
	if req.ConfirmPolicy != nil {
		rec.ConfirmPolicy = strings.TrimSpace(*req.ConfirmPolicy)
	}
	if !rec.Production {
		rec.ConfirmPolicy = ""
	}
	if err := g.sup.updateCluster(rec); err != nil {
		msg := err.Error()
		code := http.StatusBadRequest
		switch {
		case strings.Contains(msg, "unknown cluster") || errors.Is(err, sql.ErrNoRows):
			code = http.StatusNotFound
		case strings.Contains(msg, "restart with new configuration"):
			code = http.StatusInternalServerError
		}
		http.Error(w, msg, code)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"name": name, "url": "/c/" + name + "/", "ready": false,
	})
}

// authorizedWrite gates mutations: same-origin (when the browser sends an
// Origin), a valid gateway session, and super-admin membership. The session
// cookie is SameSite=Lax, so cross-site POSTs arrive without it and fail here
// anyway. The very first authenticated caller bootstraps as admin, so a fresh
// install is never locked out.
func (g *gateway) authorizedWrite(w http.ResponseWriter, r *http.Request) bool {
	if origin := r.Header.Get("Origin"); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || u.Host != r.Host {
			http.Error(w, "cross-origin request rejected", http.StatusForbidden)
			return false
		}
	}
	session := pkgauth.ParseSessionCookie(r, g.secret)
	if session == nil || session.User == nil {
		g.unauthenticated(w, r)
		return false
	}
	g.maybeBootstrap(session.User.Username)
	isAdmin, err := g.sup.repo.IsAdmin(session.User.Username)
	if err != nil {
		http.Error(w, "admin check failed: "+err.Error(), http.StatusInternalServerError)
		return false
	}
	if !isAdmin {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "super admin required"})
		return false
	}
	return true
}
