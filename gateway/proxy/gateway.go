package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/skyhook-io/radar/internal/auth"
	"github.com/skyhook-io/radar/pkg/traffic"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// loginHandler serves the gateway's /auth/login|callback|logout routes.
// Implemented by internal/auth's OIDC handler, by dingtalkHandler
// (dingtalk.go) and by feishuHandler (feishu.go); all mint the same signed
// session cookie, so everything downstream of login is oblivious to the
// identity source.
type loginHandler interface {
	HandleLogin(http.ResponseWriter, *http.Request)
	HandleCallback(http.ResponseWriter, *http.Request)
	HandleLogout(http.ResponseWriter, *http.Request)
}

// compile-time: the OIDC handler satisfies the route interface.
var _ loginHandler = (*auth.OIDCHandler)(nil)

// gateway routes the single public entry point:
//
//	/                → redirect into the remembered (or first) cluster;
//	                   only shows the setup (first-adopt) page while empty
//	/api/clusters    → GET: switcher shape (name/url/ready) for anyone,
//	                   connection details for super admins only; POST: adopt
//	                   a cluster (super admin required); DELETE
//	                   /api/clusters/<name>: remove it, destroying the child
//	                   and its history; PATCH /api/clusters/<name>: update
//	                   context/Prometheus connection, restarting the child
//	                   (both super admin required)
//	/api/clusters/<name>/projects[...] → cluster-scoped access projects
//	                   (super admin required; gateway_grants.go)
//	/api/clusters/<name>/namespaces → live namespace list + PSA enforce
//	                   levels for the grant dropdowns and the quota panel;
//	                   POST creates a baseline-enforced namespace with an
//	                   optional quota; PUT /<ns>/psa toggles the enforce
//	                   label (super admin; gateway_grants.go +
//	                   gateway_namespaces.go)
//	/api/clusters/<name>/node-labels → node label management (namespace
//	                   ownership is one of the labels): GET list / PUT
//	                   merge-patch labels (super admin; gateway_node_labels.go)
//	/api/clusters/<name>/child-params → whitelisted Radar launch parameters:
//	                   GET catalog+overrides / PUT replace (super admin;
//	                   childparams.go)
//	/api/clusters/<name>/cost-weights → ACK cost-suite pricing weights:
//	                   GET effective costWeights / PUT patch the adapter
//	                   Deployment (super admin; ack_weights_api.go)
//	/api/child-params/catalog → the whitelist declaration itself, for the
//	                   adopt form's one-step parameter inputs (super admin;
//	                   childparams.go)
//	/api/credentials[...] → namespace Secret (credential) management:
//	                   keys-only reads for grantees, values + writes for
//	                   super admins / ops (gateway_credentials.go)
//	/api/users       → user overview: admin flag + effective grants per
//	                   cluster (super admin; gateway_grants.go)
//	/api/users/<user>/namespaces[...] → direct grants (super admin;
//	                   gateway_grants.go); /api/me/grants: own effective grants
//	/api/quota-requests[...] → namespace quota expansion workflow: users ask,
//	                   super admins approve/reject (gateway_quota.go)
//	/api/apply-requests[...] → production write approvals: Tier-1 writes to
//	                   dual-confirmation clusters are recorded and replayed
//	                   by a second authorized user (gateway_apply_requests.go)
//	/api/admins      → super-admin roster: GET/POST, DELETE /api/admins/<name>,
//	                   GET /api/admins/me for UI gating (gateway_admins.go)
//	/api/me/tokens[...] → personal access tokens: own list/mint/revoke;
//	                   /api/tokens: all-user overview + revoke (super admin;
//	                   gateway_tokens.go)
//	/api/acr/*       → the gateway-wide ACR connection (super admin) and
//	                   project-scoped public image suggestions (gateway_acr.go)
//	/auth/*          → the gateway's own login/callback/logout (OIDC, DingTalk or Feishu)
//	/c/<name>/...    → the matching Radar child, path preserved (the child
//	                   serves under the same --base-path, so nothing is
//	                   rewritten and every asset/API/SSE/WebSocket URL the
//	                   frontend builds already carries the prefix)
//
// Login lives ONLY here. Children run proxy mode: every forwarded request
// carries the session identity as X-Forwarded-User/Groups (client-supplied
// copies stripped), and the gateway session cookie never reaches them. The
// data plane also accepts personal access tokens (Authorization: Bearer
// radar_pat_*, gateway_tokens.go) for API/MCP clients; the header is stripped
// before forwarding either way. The original Host header is preserved, so
// each child's Origin/Host write check sees the same public address the
// browser does.
type gateway struct {
	sup       *supervisor
	secret    string
	cookieTTL time.Duration
	login     loginHandler
	frontend  *gatewayFrontend

	// Children come and go at runtime, so proxies are built lazily and
	// cached for the lifetime of the child they point at.
	proxyMu sync.Mutex
	proxies map[string]childProxy

	removalMu sync.Mutex
	removals  map[string]*clusterRemoval

	// acrClientFor is the test seam for the ACR endpoint (gateway_acr.go);
	// the picker itself fetches live, no gateway-side inventory cache.
	acrClientFor func(acrConfig) *acrClient
	ackAgentHTTP *http.Client // 可选测试传输层，正式环境固定访问 ACK OpenAPI。
	ackRuns      ackInvestigationStore

	helmIndexClient *http.Client

	// nodeCache holds per-cluster node lists for the label-gated visibility
	// filter (node_visibility.go); invalidated on node-label writes.
	nodeCacheMu sync.Mutex
	nodeCache   map[string]*nodeCacheEntry

	// ackCostCache holds per-cluster ACK cost-source probes (cost_inject.go);
	// ackSourceFor is the test seam for source construction.
	ackCostMu    sync.Mutex
	ackCostCache map[string]*ackCostEntry
	ackSourceFor func(rec ClusterRecord) (*ackSource, error)

	// ackRecommendCache holds per-cluster scheduling-watermark weight
	// recommendations (ack_weights_api.go), short-TTL so dialog refetches
	// do not re-list every pod.
	ackRecommendMu    sync.Mutex
	ackRecommendCache map[string]*ackRecommendEntry
}

func newGateway(sup *supervisor, secret string, cookieTTL time.Duration, login loginHandler) (*gateway, error) {
	return &gateway{
		sup:          sup,
		secret:       secret,
		cookieTTL:    cookieTTL,
		login:        login,
		proxies:      map[string]childProxy{},
		ackSourceFor: newACKSource,
	}, nil
}

type childProxy struct {
	instance *child
	proxy    *httputil.ReverseProxy
}

func (g *gateway) proxyFor(c *child) *httputil.ReverseProxy {
	g.proxyMu.Lock()
	defer g.proxyMu.Unlock()
	if p := g.proxies[c.name]; p.instance == c {
		return p.proxy
	}
	target, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", c.port))
	proxy := httputil.NewSingleHostReverseProxy(target)
	// Flush immediately: SSE streams (events, logs, topology) must not
	// sit in a proxy buffer. WebSocket upgrades (exec, terminal) are
	// handled by ReverseProxy's built-in hijack path.
	proxy.FlushInterval = -1
	// The capabilities response is rewritten below (capability.go), the
	// connection-detail responses are redacted for non-admins (redact.go),
	// node read surfaces are visibility-filtered (node_visibility.go), and
	// the applications list's null shape is repaired (apps_shape.go), and
	// unavailable cost answers may be replaced with ACK data (cost_inject.go),
	// so those requests must arrive uncompressed. "identity" (not deletion):
	// the transport auto-adds gzip when the header is absent.
	director := proxy.Director
	proxy.Director = func(req *http.Request) {
		director(req)
		if isCapabilitiesPath(req.URL.Path) || isRedactablePath(req.URL.Path) || isNodeFilteredPath(req.URL.Path) || isAppsShapePath(req.URL.Path) || isCostInjectPath(req.URL.Path) || isTrafficSourcesRead(req) {
			req.Header.Set("Accept-Encoding", "identity")
		}
	}
	proxy.ModifyResponse = func(resp *http.Response) error {
		if err := stripSessionSetCookies(resp); err != nil {
			return err
		}
		if err := advertiseGateway(resp); err != nil {
			return err
		}
		if err := normalizeAppsShape(resp); err != nil {
			return err
		}
		if err := g.redactChildResponse(resp); err != nil {
			return err
		}
		if err := g.filterNodeVisibility(resp, c); err != nil {
			return err
		}
		if err := g.correctVirtualCapacity(resp); err != nil {
			return err
		}
		if err := g.injectACKCost(resp); err != nil {
			return err
		}
		return g.injectTerwayTrafficAdvice(resp, c)
	}
	name := c.name
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		// A canceled context means the caller hung up mid-forward (SSE
		// streams cut on refresh/navigation, aborted fetches, shutdown):
		// client-side noise, not a child failure — debug level only.
		username := r.Header.Get("X-Forwarded-User")
		if errors.Is(err, context.Canceled) {
			debugf("[multicluster] proxy %s: %v user=%q", name, err, username)
		} else {
			log.Printf("[multicluster] proxy %s: %v user=%q", name, err, username)
		}
		if isNavigation(r) {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadGateway)
			fmt.Fprint(w, `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>集群实例不可用</title><p>集群实例暂时不可用。<a href="/clusters">打开集群管理</a></p></html>`)
			return
		}
		http.Error(w, "cluster instance unavailable: "+err.Error(), http.StatusBadGateway)
	}
	g.proxies[c.name] = childProxy{instance: c, proxy: proxy}
	return proxy
}

const ackTerwayHubbleDocsURL = "https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/implement-network-observability-by-using-ack-terway-and-cilium-hubble?scm=20140722.S_help%40%40%E6%96%87%E6%A1%A3%40%40259791._.ID_help%40%40%E6%96%87%E6%A1%A3%40%40259791-RL_Hubble-LOC_doc%7EUND%7Eab-OR_ser-PAR1_6a0b3f8717968345845515473d009c-V_4-PAR3_o-RE_new5-P0_0-P1_0&spm=a2c4g.11186623.help-search.i10"

func isTrafficSourcesRead(r *http.Request) bool {
	if r == nil || r.Method != http.MethodGet {
		return false
	}
	_, apiPath, ok := splitClusterAPIPath(r.URL.Path)
	return ok && apiPath == "/api/traffic/sources"
}

func (g *gateway) hasTerway(parent context.Context, c *child) bool {
	client, err := g.sup.kubeClient(ClusterRecord{Name: c.name, Context: c.context, Kubeconfig: c.kubeconfig})
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	// ACK 的共享 ENI、独占 ENI 和旧版 Terway；不据版本号或节点云厂商猜 CNI。
	daemonSets := client.AppsV1().DaemonSets("kube-system")
	for _, name := range []string{"terway-eniip", "terway-eni", "terway"} {
		if ds, err := daemonSets.Get(ctx, name, metav1.GetOptions{}); err == nil && ds.DeletionTimestamp == nil {
			return true
		}
		if ctx.Err() != nil {
			return false
		}
	}
	return false
}

// 只补充已通过网关集群访问校验的流量来源响应；不返回 DaemonSet 内容，也不改变流量来源的连接或权限。
func (g *gateway) injectTerwayTrafficAdvice(resp *http.Response, c *child) error {
	if resp.StatusCode != http.StatusOK || !isTrafficSourcesRead(resp.Request) || resp.Body == nil {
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
	defer func() {
		resp.Body = io.NopCloser(bytes.NewReader(body))
		resp.ContentLength = int64(len(body))
		resp.Header.Set("Content-Length", strconv.Itoa(len(body)))
	}()

	var sources traffic.SourcesResponse
	var doc, cluster map[string]json.RawMessage
	if json.Unmarshal(body, &sources) != nil || json.Unmarshal(body, &doc) != nil ||
		json.Unmarshal(doc["cluster"], &cluster) != nil || cluster == nil {
		return nil
	}
	if sources.Cluster.CNI != "terway" && !g.hasTerway(resp.Request.Context(), c) {
		return nil
	}
	cluster["cni"] = json.RawMessage(`"terway"`)
	cluster["dataplaneV2"] = json.RawMessage(`false`)
	if doc["cluster"], err = json.Marshal(cluster); err != nil {
		return err
	}

	if terwayNeedsHubbleAdvice(sources) {
		recommendation := traffic.Recommendation{
			Name:    "ack-terway-hubble",
			Reason:  "In the ACK console, go to Applications → Helm and install ack-terway-hubble from the app marketplace. Check the Terway network mode requirements in the documentation first.",
			DocsURL: ackTerwayHubbleDocsURL,
		}
		if doc["recommended"], err = json.Marshal(recommendation); err != nil {
			return err
		}
	} else if sources.Active == "" {
		for _, source := range sources.Detected {
			if source.Name == "hubble" && source.Status == "not_found" {
				delete(doc, "recommended") // 保留上游的已安装但不可用诊断。
				break
			}
		}
	}
	out, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	body = out
	resp.Header.Del("ETag")
	return nil
}

func terwayNeedsHubbleAdvice(sources traffic.SourcesResponse) bool {
	if sources.Active != "" {
		return false
	}
	for _, source := range sources.Detected {
		if source.Status == "available" || source.Name == "hubble" {
			return false // 已有来源，或 Hubble 已安装 / 检测失败，不能断言缺失。
		}
	}
	return true
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	switch {
	case path == "/" || path == "/index.html":
		// Post-login hop back to the cluster the user originally wanted.
		if target := takeReturnCookie(w, r, g.sup); target != "" {
			http.Redirect(w, r, target, http.StatusFound)
			return
		}
		// Land straight in a cluster: the remembered one, else the first
		// accessible one (super admins see every cluster).
		if target := g.landingTarget(r); target != "" {
			http.Redirect(w, r, target, http.StatusFound)
			return
		}
		// Clusters exist but this logged-in user holds no grant anywhere:
		// the setup page is for the first adoption, not an access notice. The
		// notice lists every cluster so the user can browse them (each opens
		// its own no-access notice) rather than hitting a dead end.
		if len(g.sup.status()) > 0 {
			if session := g.browserSession(r); session != nil && session.User != nil {
				g.renderClusterNotice(w, session.User.Username,
					"没有可访问的集群",
					"你的账号当前没有任何集群的命名空间授权。请联系管理员将你加入项目，或为你直接授予命名空间权限。下面可浏览已纳管的集群。",
					"")
				return
			}
		}
		// 没有可跳转的实例时仍可纳管和移除集群。
		serveClusterManagementPage(w, r)
	case path == "/clusters":
		serveClusterManagementPage(w, r)
	case path == "/api/child-params/catalog":
		g.handleChildParamCatalog(w, r)
	case path == "/api/clusters":
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleListClusters(w, r)
		case http.MethodPost:
			g.handleAddCluster(w, r)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	case strings.HasPrefix(path, "/api/clusters/") && isClusterProjectsPath(strings.TrimPrefix(path, "/api/clusters/")):
		rest := strings.TrimPrefix(path, "/api/clusters/")
		i := strings.Index(rest, "/")
		g.serveClusterProjectsAPI(w, r, rest[:i], rest[i+1:])
	case strings.HasPrefix(path, "/api/clusters/") && isClusterNamespacesPath(strings.TrimPrefix(path, "/api/clusters/")):
		rest := strings.TrimPrefix(path, "/api/clusters/")
		i := strings.Index(rest, "/")
		g.serveClusterNamespacesAPI(w, r, rest[:i], rest[i+1:])
	case strings.HasPrefix(path, "/api/clusters/") && isClusterNodeLabelsPath(strings.TrimPrefix(path, "/api/clusters/")):
		rest := strings.TrimPrefix(path, "/api/clusters/")
		i := strings.Index(rest, "/")
		g.handleClusterNodeLabels(w, r, rest[:i])
	case strings.HasPrefix(path, "/api/clusters/") && isClusterChildParamsPath(strings.TrimPrefix(path, "/api/clusters/")):
		rest := strings.TrimPrefix(path, "/api/clusters/")
		i := strings.Index(rest, "/")
		g.handleClusterChildParams(w, r, rest[:i])
	case strings.HasPrefix(path, "/api/clusters/") && isClusterCostWeightsPath(strings.TrimPrefix(path, "/api/clusters/")):
		rest := strings.TrimPrefix(path, "/api/clusters/")
		i := strings.Index(rest, "/")
		g.handleClusterCostWeights(w, r, rest[:i])
	case strings.HasPrefix(path, "/api/clusters/") && isClusterCostPrometheusPath(strings.TrimPrefix(path, "/api/clusters/")):
		rest := strings.TrimPrefix(path, "/api/clusters/")
		g.handleClusterCostPrometheus(w, r, rest[:strings.IndexByte(rest, '/')])
	case strings.HasPrefix(path, "/api/clusters/") && (r.Method == http.MethodDelete || r.Method == http.MethodPatch):
		name := strings.TrimPrefix(path, "/api/clusters/")
		if r.Method == http.MethodDelete {
			g.handleRemoveCluster(w, r, name)
		} else {
			g.handleUpdateCluster(w, r, name)
		}
	case path == "/api/users" || strings.HasPrefix(path, "/api/users/") || path == "/api/me/grants":
		g.serveGrantsAPI(w, r)
	case path == "/api/me/tokens" || strings.HasPrefix(path, "/api/me/tokens/") ||
		path == "/api/tokens" || strings.HasPrefix(path, "/api/tokens/"):
		g.serveTokensAPI(w, r)
	case path == "/api/quota-requests" || strings.HasPrefix(path, "/api/quota-requests/"):
		g.serveQuotaAPI(w, r)
	case path == "/api/credentials" || strings.HasPrefix(path, "/api/credentials/"):
		g.serveCredentialsAPI(w, r)
	case path == "/api/apply-requests" || strings.HasPrefix(path, "/api/apply-requests/"):
		g.serveApplyRequestsAPI(w, r)
	case strings.HasPrefix(path, "/api/acr/"):
		g.serveAcrAPI(w, r)
	case strings.HasPrefix(path, "/api/ack-agent/"):
		g.serveACKAgentAPI(w, r)
	case path == "/api/admins/me":
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		g.handleAdminMe(w, r)
	case path == "/api/admins":
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleListAdmins(w, r)
		case http.MethodPost:
			g.handleAddAdmin(w, r)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	case strings.HasPrefix(path, "/api/admins/") && r.Method == http.MethodDelete:
		g.handleRemoveAdmin(w, r, strings.TrimPrefix(path, "/api/admins/"))
	case path == "/healthz":
		w.WriteHeader(http.StatusOK)
		fmt.Fprintln(w, "ok")
	case path == "/auth/login" && g.login != nil:
		g.login.HandleLogin(w, r)
	case path == "/auth/callback" && g.login != nil:
		g.handleLoginCallback(w, r)
	case path == "/auth/logout" && g.login != nil:
		g.login.HandleLogout(w, r)
	case strings.HasPrefix(path, gatewayAssetPrefix):
		g.frontend.serveAsset(w, r)
	case strings.HasPrefix(path, "/c/"):
		g.serveCluster(w, r, path)
	default:
		http.NotFound(w, r)
	}
}

func (g *gateway) serveCluster(w http.ResponseWriter, r *http.Request, path string) {
	rest := strings.TrimPrefix(path, "/c/")
	name := rest
	if i := strings.IndexByte(rest, '/'); i >= 0 {
		name = rest[:i]
	}
	c := g.sup.find(name)
	if c == nil {
		// The cluster may have been removed while this tab was open (here or
		// from another session). Browsers bounce to the root, which lands in
		// a surviving cluster or the setup page; API callers keep the 404.
		if isNavigation(r) {
			http.Redirect(w, r, "/", http.StatusFound)
			return
		}
		http.Error(w, "unknown cluster: "+name, http.StatusNotFound)
		return
	}
	// /c/<name> without a trailing slash would break relative asset URLs in
	// the child's index.html.
	if privateNodeAPI(strings.TrimPrefix(path, c.base)) {
		http.NotFound(w, r)
		return
	}
	stripPrivateNodeHeaders(r.Header)
	if path == "/c/"+name {
		http.Redirect(w, r, path+"/", http.StatusMovedPermanently)
		return
	}
	// The frontend's 401 handler navigates to {base}/auth/login; children in
	// proxy mode have no OIDC routes, so bounce it to the gateway login and
	// remember the cluster for the post-login hop.
	if path == "/c/"+name+"/auth/login" {
		setReturnCookie(w, r, "/c/"+name+"/")
		http.Redirect(w, r, "/auth/login", http.StatusFound)
		return
	}

	user, session := g.authenticate(r, true)
	if user == nil {
		g.unauthenticated(w, r)
		return
	}
	if session != nil {
		g.maybeSlide(w, r, session)
	}
	// Cluster visibility gate: super admins reach everything, everyone else
	// needs at least one grant (project or direct) on this cluster.
	if !g.canAccessCluster(user.Username, name) {
		g.forbiddenCluster(w, r, name, user.Username)
		return
	}
	if c.removing.Load() {
		http.Error(w, "cluster removal in progress", http.StatusServiceUnavailable)
		return
	}
	if g.interceptACKInvestigation(w, r, c, session) {
		return
	}
	if g.interceptHelmRepositoryWrite(w, r, c) || g.interceptProjectNodeAction(w, r, c, user) || g.interceptAssignedNodeRead(w, r, c, user) {
		return
	}
	// Switch-time consistency self-heal: entering a cluster reconciles its
	// RBAC against the desired grants (cached, targeted to this one cluster),
	// so bindings lagging behind the async login reconcile converge shortly
	// after the user lands. Runs in the background — a slow or unreachable
	// cluster API must never block the navigation itself; steady-state data
	// requests skip it via the cache.
	if isNavigation(r) && path == "/c/"+name+"/" {
		g.sup.reconcileClusterOnSwitchAsync(name)
	}
	if g.frontend != nil && isGatewayFrontendNavigation(r, strings.TrimPrefix(path, c.base)) {
		g.frontend.serveIndex(w, r)
		return
	}
	// Connection retry is a process-level operator action: it rebuilds the
	// child's informer cache and drops every user's exec/port-forward
	// sessions. K8s RBAC governs cluster resources, not shared-process
	// disruption, so the gateway reserves it for the super-admin roster it
	// already keeps — no per-user permission mapping needed.
	if r.Method == http.MethodPost && path == "/c/"+name+"/api/connection/retry" {
		if !g.authorizedWrite(w, r) {
			return
		}
	}
	// Namespaces born through the resource view inherit baseline protection
	// by default (ns_baseline.go). Runs before approval recording so a held
	// write replays with the label it will actually carry.
	if injectNamespaceBaseline(w, r, c.base) {
		return
	}
	// Production write protection: on a dual-confirmation cluster, Tier-1
	// writes are recorded verbatim and held for a second person's approval
	// instead of being forwarded (gateway_apply_requests.go).
	if g.interceptProductionWrite(w, r, c, user) {
		return
	}
	injectIdentity(r, user)
	stripSessionCookies(r)
	if g.interceptCronHPADelete(w, r, c, user) {
		return
	}
	// Complete field removals that the child's server-side apply cannot do:
	// a field owned by an old full-object Update ledger survives SSA omission.
	// Runs after identity injection so the captured proxy calls carry the
	// user's X-Forwarded-User (stuck_fields.go).
	if g.interceptStuckFieldWrite(w, r, c) {
		return
	}
	if g.interceptAssignedMCP(w, r, c, user) {
		return
	}
	if r.Method == http.MethodPost && helmRepoRefreshPath(strings.TrimPrefix(path, c.base)) {
		if !c.helmReposMu.TryLock() {
			writeHelmRepoError(w, http.StatusConflict, "Another repository operation is in progress. Try again.")
			return
		}
		defer c.helmReposMu.Unlock()
		if c.removing.Load() || g.sup.find(c.name) != c {
			writeHelmRepoError(w, http.StatusConflict, "The managed cluster changed. Reload the page and try again.")
			return
		}
	}
	g.proxyFor(c).ServeHTTP(w, r)
}

// landingTarget picks the cluster the gateway root should drop the user into:
// the one remembered by the in-app switcher (lastClusterCookie), else the
// first accessible cluster. The cookie is browser-controlled, so it only ever
// selects among known clusters — never an arbitrary redirect target. A
// logged-in user only lands where they hold a grant (admins: everywhere);
// without a session the old behavior stands — the child bounces to login.
func (g *gateway) landingTarget(r *http.Request) string {
	var username string
	if session := g.browserSession(r); session != nil && session.User != nil {
		username = session.User.Username
	}
	if cookie, err := r.Cookie(lastClusterCookie); err == nil {
		if c := g.sup.find(cookie.Value); c != nil && !c.removing.Load() &&
			(username == "" || g.canAccessCluster(username, c.name)) {
			return c.base + "/"
		}
	}
	for _, c := range g.sup.status() {
		name, _ := c["name"].(string)
		if username != "" && !g.canAccessCluster(username, name) {
			continue
		}
		if u, ok := c["url"].(string); ok {
			return u
		}
	}
	return ""
}

// unauthenticated answers browsers with a login redirect (remembering the
// target) and API clients with the same 401 shape Radar itself emits — the
// frontend's authMode:"oidc" branch then navigates to {base}/auth/login,
// which serveCluster bounces back here.
func (g *gateway) unauthenticated(w http.ResponseWriter, r *http.Request) {
	if isNavigation(r) {
		target := r.URL.Path
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		setReturnCookie(w, r, target)
		http.Redirect(w, r, "/auth/login", http.StatusFound)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusUnauthorized)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"error":    "authentication required",
		"authMode": "oidc",
	})
}

func serveClusterManagementPage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodGet {
		fmt.Fprint(w, setupHTML)
	}
}

// setupHTML 由网关直接提供，不依赖集群实例。管理 API 仍负责校验会话、管理员权限和同源请求。
const setupHTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Radar Multi-Cluster</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:#0d1117; color:#e6edf3; font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; }
  .wrap { width:min(640px, 92vw); padding:48px 0; }
  h1 { font-size:22px; margin:0 0 4px; }
  p.sub { color:#8b949e; margin:0 0 24px; font-size:13px; }
  a { color:#58a6ff; }
  label { display:block; margin-bottom:14px; }
  label span { display:block; font-size:12px; color:#8b949e; margin-bottom:5px; }
  input, textarea { width:100%; padding:8px 10px; border:1px solid #30363d; border-radius:8px;
                    background:#161b22; color:#e6edf3; font:inherit; }
  textarea { height:180px; resize:vertical; font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace; }
  input:focus, textarea:focus { outline:none; border-color:#58a6ff; }
  .row { display:grid; grid-template-columns:1fr 1fr; gap:14px; }
  button { padding:8px 18px; border:none; border-radius:8px; background:#1f6feb; color:#fff;
           font:inherit; font-weight:600; cursor:pointer; }
  button:hover { background:#388bfd; }
  button:disabled { opacity:.5; cursor:default; }
  .err { color:#f85149; font-size:12px; min-height:18px; margin:0 0 10px; white-space:pre-wrap; }
  .status { color:#3fb950; font-size:12px; min-height:18px; margin:0 0 10px; }
  .warning { color:#d29922; font-size:12px; }
  .hint { color:#8b949e; font-size:12px; margin-top:22px; }
  #managed-list { list-style:none; padding:0; }
  #managed-list li { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 0; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Radar 集群管理</h1>
  <p class="sub"><a href="/auth/login">登录网关</a>后，管理员可以在这里查看或移除离线集群。新增纳管前，网关会检查集群连接和读取 RoleBinding 的权限。</p>
  <section aria-label="已纳管集群">
    <h2>已纳管集群</h2>
    <p class="sub" id="managed-status" role="status">加载中…</p>
    <ul id="managed-list"></ul>
    <p class="warning" id="managed-warning" role="status"></p>
    <p class="err" id="managed-error" role="alert"></p>
    <p class="hint" id="managed-onboarding" hidden>首次使用建议先创建全局阿里云凭据：<a href="https://ros.console.aliyun.com/cn-hangzhou/stacks/create?templateType=url&amp;templateUrl=https%3A%2F%2Fraw.githubusercontent.com%2Fvision4fun%2Fqadar%2Frefs%2Fheads%2Fmain%2Fdocs%2Fradar-ram-v2.ros.json&amp;step=1&amp;stackNamePrefix=radar-ram&amp;disableRollback=false" target="_blank" rel="noreferrer">通过 ROS 一键创建 Radar RAM 用户并授权</a>，再在 RAM 控制台为该用户生成 AK/SK，配置到网关环境变量后纳管集群。</p>
  </section>
  <form id="adopt">
    <div class="row">
      <label><span>集群名称（小写字母 / 数字 / 连字符，将成为 /c/&lt;名称&gt;/ 路径）</span>
        <input id="name" placeholder="prod-eu" spellcheck="false" autocomplete="off"></label>
      <label><span>Context（可选，默认 current-context）</span>
        <input id="context" placeholder="my-context" spellcheck="false" autocomplete="off"></label>
    </div>
    <label><span>Kubeconfig</span>
      <textarea id="kubeconfig" placeholder="apiVersion: v1&#10;kind: Config&#10;clusters: …" spellcheck="false"></textarea></label>
    <p class="err" id="err" role="alert"></p>
    <p class="status" id="status" role="status"></p>
    <button id="submit" type="submit">纳管集群</button>
  </form>
  <p class="hint">首次安装请先用离线 CLI <code>multicluster admins add &lt;username&gt;</code> 预置管理员。纳管后可在任意实例的 设置 → 多集群 中继续添加或移除集群。</p>
</div>
<script>
const $ = id => document.getElementById(id);
// Same rule as the API (clusterNameRE) and the in-app form.
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
// Set once an adopt succeeds: the poll below then waits for that child to
// report ready before entering it (spawning takes a few seconds).
let adopted = null, waited = 0;
const removing = new Set();
async function removeCluster(name) {
  let res = await fetch('/api/clusters/' + encodeURIComponent(name), {
    method: 'DELETE', headers: { Prefer: 'respond-async' },
  });
  if (res.status === 202) {
    const receipt = res.headers.get('Location');
    if (!receipt) throw new Error('无法读取移除结果，请刷新集群列表。');
    do {
      await new Promise(resolve => setTimeout(resolve, 1000));
      res = await fetch(receipt);
    } while (res.status === 202);
  }
  if (res.status === 401) { location.assign('/auth/login'); return null; }
  if (!res.ok) throw new Error((await res.text()).trim() || '移除失败');
  return res.json();
}
async function loadManagedClusters() {
  const status = $('managed-status');
  try {
    const res = await fetch('/api/clusters?managed=1');
    if (res.status === 401) { status.textContent = '请先登录网关。'; $('managed-onboarding').hidden = true; return; }
    if (res.status === 403) { status.textContent = '仅网关管理员可以管理集群。'; $('managed-onboarding').hidden = true; return; }
    if (!res.ok) throw new Error('读取集群列表失败');
    const rows = await res.json();
    $('managed-list').replaceChildren();
    status.textContent = rows.length ? '' : '还没有纳管任何集群。';
    // 首启空态才建议一键创建全局 AK/SK 的 RAM 用户；有集群后收起。
    $('managed-onboarding').hidden = rows.length !== 0;
    for (const row of rows) {
      const item = document.createElement('li');
      const info = document.createElement('span');
      if (row.ready && row.url) {
        const link = document.createElement('a');
        link.href = row.url;
        link.textContent = row.name;
        info.append(link);
      } else {
        info.textContent = row.name;
      }
      if (row.removing) info.append(' · 待清理');
      else if (!row.ready) info.append(' · 实例未就绪');
      const remove = document.createElement('button');
      const label = row.removing ? '重试卸载' : '移除';
      remove.disabled = removing.has(row.name);
      remove.textContent = remove.disabled ? '移除中…' : label;
      remove.addEventListener('click', async () => {
        if (!window.confirm('确认' + label + ' ' + row.name + '？这会停止实例并删除 Radar 保存的历史记录。')) return;
        removing.add(row.name);
        if (adopted === row.name) {
          adopted = null;
          $('status').textContent = '';
          $('submit').disabled = false;
        }
        remove.disabled = true;
        remove.textContent = '移除中…';
        $('managed-error').textContent = '';
        try {
          const result = await removeCluster(row.name);
          if (!result) return;
          if (result.rbacCleanupIncomplete) {
            $('managed-warning').textContent = row.name + ' 已解除纳管，但未能清理全部集群内权限。';
          }
        } catch (e) {
          $('managed-error').textContent = String(e);
        } finally {
          removing.delete(row.name);
          await loadManagedClusters();
        }
      });
      item.append(info, remove);
      $('managed-list').append(item);
    }
  } catch (e) {
    status.textContent = '无法加载集群列表，请刷新重试。';
    $('managed-onboarding').hidden = true;
  }
}
loadManagedClusters();
$('adopt').addEventListener('submit', async ev => {
  ev.preventDefault();
  const name = $('name').value.trim();
  const kubeconfig = $('kubeconfig').value;
  const err = $('err');
  err.textContent = '';
  if (!NAME_RE.test(name)) { err.textContent = '名称只能用小写字母、数字和连字符。'; return; }
  if (!kubeconfig.trim()) { err.textContent = '请粘贴该集群的 kubeconfig。'; return; }
  $('submit').disabled = true;
  $('status').textContent = '正在检查集群连接…';
  try {
    const res = await fetch('/api/clusters', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, kubeconfig, context: $('context').value.trim() }),
    });
    if (res.status === 401) { location.assign('/auth/login'); return; }
    if (!res.ok) { err.textContent = (await res.text()).trim() || ('纳管失败: ' + res.status); return; }
    const created = await res.json();
    adopted = created.name;
    waited = 0;
    $('status').textContent = '已纳管 ' + adopted + '，正在启动实例，就绪后自动进入…';
    await loadManagedClusters();
  } catch (e) {
    err.textContent = String(e);
  } finally {
    if (!adopted) {
      $('submit').disabled = false;
      $('status').textContent = '';
    }
  }
});
// Readiness poll: enter the adopted cluster once its child is up; a cluster
// adopted elsewhere (another tab/session) lands here the same way. Never
// enters a still-starting instance — the proxy would only answer 502.
setInterval(async () => {
  if (removing.size || (location.pathname === '/clusters' && !adopted)) return;
  try {
    const clusters = await (await fetch('/api/clusters')).json();
    if (!Array.isArray(clusters) || clusters.length === 0) return;
    const target = adopted ? clusters.find(c => c.name === adopted) : clusters[0];
    if (!target) return;
    if (target.ready) { location.replace(target.url); return; }
    if (adopted) {
      waited += 1;
      $('status').textContent = '正在启动 ' + adopted + ' 实例…（' + waited + ' 秒）';
    }
  } catch (e) { /* keep waiting */ }
}, 1000);
</script>
</body>
</html>
`
