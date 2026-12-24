package main

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// child is one supervised Radar instance bound to one cluster. Children are
// created and destroyed at runtime by the management API; the supervisor
// keeps each one running (with crash backoff) until it is removed.
type child struct {
	name    string
	port    int
	base    string // URL prefix the child serves under, /c/<name>
	dir     string // per-child state dir (kubeconfig, HOME)
	context string // resolved kubeconfig context (timeline cluster_context)
	cmdArgs []string

	kubeconfig       string // stored kubeconfig content, immutable after spawn
	prometheusURL    string // manual metrics endpoint, "" = auto-discovery
	prometheusHeader string // Authorization value, injected via env (never args)

	// Operator trust assertions about the metrics backend (config.go);
	// launch configuration, immutable after spawn like the fields above.
	prometheusSingleCluster bool
	prometheusClusterLabel  string

	// childParams holds the stored launch-parameter overrides
	// (childparams.go catalog); immutable after spawn like the fields above.
	childParams map[string]string

	// Gateway-side write protection (gateway_apply_requests.go). Unlike the
	// launch configuration above, these never reach the child process and
	// are updated in place under mu — a policy change must not restart it.
	production    bool
	confirmPolicy string

	mu      sync.Mutex
	cmd     *exec.Cmd
	ready   bool
	stopped bool

	cancel context.CancelFunc // stops this child's supervise loop
	done   chan struct{}      // closed when the supervise loop has exited
}

// supervisor launches and keeps the per-cluster Radar children running.
// Membership is persisted through repo before a child is spawned, so a
// gateway restart resumes exactly the managed set.
type supervisor struct {
	cfg    *Config
	repo   clusterRepo
	client *http.Client
	// kubeClient builds the per-cluster clientset used for admin RBAC sync
	// (admin_rbac.go); tests swap in a fake.
	kubeClient func(rec ClusterRecord) (kubernetes.Interface, error)
	// dynamicClient builds the per-cluster dynamic client used to complete
	// stuck-field removal after SSA (stuck_fields.go); tests swap in a fake.
	dynamicClient func(rec ClusterRecord) (dynamic.Interface, error)
	// adminWatchInterval is how often run() re-checks the admin roster for
	// out-of-band changes (offline admins subcommand); tests shorten it.
	adminWatchInterval time.Duration
	// adminReconcileInterval forces a full RBAC reconcile even when nothing
	// observable changed, so a sync that failed while a cluster was
	// unreachable (or a binding deleted out of band) self-heals without a
	// restart. Stateless by design: PG holds the desired state, every tick
	// re-derives it, so a gateway restart loses nothing.
	adminReconcileInterval time.Duration

	mu       sync.Mutex
	children map[string]*child
	// adminSyncPending names clusters whose last admin RBAC sync failed;
	// the watch loop retries them every tick. An in-process fast path only —
	// correctness rests on the boot and periodic reconciles, not on it.
	adminSyncPending map[string]struct{}
	// rbacReconcileReq prompts a background full reconcile (e.g. after an SSO
	// membership change) without blocking the request that caused it. Buffered
	// 1 + non-blocking send debounces bursts; the watch loop drains it.
	rbacReconcileReq chan struct{}
	// rbacSwitchAt caches the last switch-time RBAC reconcile per cluster so
	// steady-state data requests never pay for it (reconcileClusterOnSwitch).
	rbacSwitchAt map[string]time.Time
	// rbacSwitchBusy marks clusters whose background switch reconcile is still
	// in flight, so hammer-refreshing a slow cluster never piles up syncs.
	rbacSwitchBusy map[string]bool
	ctx            context.Context // lifecycle of run(); parent of every child
	wg             sync.WaitGroup
}

func newSupervisor(cfg *Config, repo clusterRepo) *supervisor {
	return &supervisor{
		cfg:                    cfg,
		repo:                   repo,
		client:                 &http.Client{Timeout: 3 * time.Second},
		kubeClient:             kubeClientFor,
		dynamicClient:          dynamicClientFor,
		children:               map[string]*child{},
		adminWatchInterval:     30 * time.Second,
		adminReconcileInterval: 5 * time.Minute,
		adminSyncPending:       map[string]struct{}{},
		rbacReconcileReq:       make(chan struct{}, 1),
		rbacSwitchAt:           map[string]time.Time{},
		rbacSwitchBusy:         map[string]bool{},
	}
}

// run restores the persisted cluster set, supervises it, and on shutdown
// stops every child and waits for the loops to exit.
func (s *supervisor) run(ctx context.Context) {
	s.mu.Lock()
	s.ctx = ctx
	s.mu.Unlock()

	recs, err := s.repo.ListClusters()
	if err != nil {
		log.Printf("[multicluster] load clusters: %v", err)
	}
	for _, rec := range recs {
		if err := s.spawn(rec, 0); err != nil {
			log.Printf("[multicluster] restore cluster %s: %v", rec.Name, err)
		}
	}
	// Reconcile gateway-managed RBAC on boot: grants may have drifted while
	// the gateway was down (or a previous sync failed best-effort).
	s.syncAllClusterRBAC()
	s.watchAdminRoster(ctx)

	s.mu.Lock()
	for _, c := range s.children {
		c.cancel()
	}
	s.mu.Unlock()
	s.wg.Wait()
}

// watchAdminRoster blocks until ctx is done, polling the authorization
// desired state (admin roster + every grant table, hashed into one
// fingerprint) so changes made outside the HTTP API (the offline admins/
// projects/grants subcommands, direct SQL) reconcile the cluster RBAC
// without a gateway restart. One cheap fingerprint query per tick; the K8s
// API is only touched when the state actually changed, a previous sync
// failed (pending retry), or the periodic reconcile interval elapsed.
// HTTP-driven changes still sync immediately at the API layer — the extra
// reconcile here is idempotent.
func (s *supervisor) watchAdminRoster(ctx context.Context) {
	lastKey, _ := s.repo.GrantsFingerprint()
	ticker := time.NewTicker(s.adminWatchInterval)
	defer ticker.Stop()
	reconcile := time.NewTicker(s.adminReconcileInterval)
	defer reconcile.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-reconcile.C:
			// Unconditional full reconcile: heals failed syncs (e.g. the
			// cluster was unreachable at adoption) and out-of-band drift
			// even if the process restarted and lost the pending set.
			s.syncAllClusterRBAC()
		case <-s.rbacReconcileReq:
			// Prompt reconcile requested by a request path (SSO membership
			// change) that must not block on the K8s API itself.
			s.syncAllClusterRBAC()
			lastKey, _ = s.repo.GrantsFingerprint()
		case <-ticker.C:
			key, err := s.repo.GrantsFingerprint()
			if err != nil {
				log.Printf("[multicluster] authorization watch: %v", err)
				continue
			}
			if key != lastKey {
				lastKey = key
				log.Printf("[multicluster] authorization changed out of band; reconciling cluster RBAC")
				s.syncAllClusterRBAC()
				continue
			}
			s.retryPendingAdminSync()
		}
	}
}

// requestRBACReconcile asks the watch loop for a prompt full reconcile without
// blocking the caller on the K8s API. Buffered-1 + non-blocking send debounces
// bursts; the watch loop drains it, and the periodic reconcile converges even
// if the signal is lost. Every authorization write path (grants, admins,
// bootstrap, SSO membership change) uses this instead of syncing inline.
func (s *supervisor) requestRBACReconcile() {
	select {
	case s.rbacReconcileReq <- struct{}{}:
	default:
	}
}

// retryPendingAdminSync re-attempts clusters whose last RBAC sync failed,
// so a cluster that was unreachable at adoption gets its grants shortly
// after connectivity returns instead of waiting for the periodic reconcile.
// Records are re-read from the repo so a removed or reconfigured cluster is
// never synced from stale state.
func (s *supervisor) retryPendingAdminSync() {
	s.mu.Lock()
	if len(s.adminSyncPending) == 0 {
		s.mu.Unlock()
		return
	}
	pending := make([]string, 0, len(s.adminSyncPending))
	for name := range s.adminSyncPending {
		pending = append(pending, name)
	}
	s.mu.Unlock()
	recs, err := s.repo.ListClusters()
	if err != nil {
		log.Printf("[multicluster] list clusters for pending RBAC retry: %v", err)
		return
	}
	byName := make(map[string]ClusterRecord, len(recs))
	for _, rec := range recs {
		byName[rec.Name] = rec
	}
	for _, name := range pending {
		rec, ok := byName[name]
		if !ok {
			// Cluster removed while its sync was pending; drop it.
			s.setAdminSyncPending(name, false)
			continue
		}
		s.syncClusterRBAC(rec)
	}
}

// switchReconcileTTL bounds how often switching into a cluster re-reconciles
// its RBAC; the watch loop and periodic reconcile cover ongoing convergence.
const switchReconcileTTL = 30 * time.Second

// reconcileClusterOnSwitch self-heals one cluster's gateway-managed RBAC when
// a user switches into it, so bindings lagging behind the async login reconcile
// converge shortly after the user lands. Targeted (one cluster, not all) and
// cached; best-effort — a failure marks the cluster pending for the watch loop
// and never fails the request. Synchronous core; navigation requests call
// reconcileClusterOnSwitchAsync so a slow cluster API never blocks the page.
func (s *supervisor) reconcileClusterOnSwitch(name string) {
	s.mu.Lock()
	if t, ok := s.rbacSwitchAt[name]; ok && time.Since(t) < switchReconcileTTL {
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	recs, err := s.repo.ListClusters()
	if err != nil {
		log.Printf("[multicluster] list clusters for switch RBAC check: %v", err)
		return
	}
	for _, rec := range recs {
		if rec.Name != name {
			continue
		}
		s.syncClusterRBAC(rec)
		s.mu.Lock()
		s.rbacSwitchAt[name] = time.Now()
		s.mu.Unlock()
		return
	}
}

// reconcileClusterOnSwitchAsync is the navigation-path entry: it returns
// immediately and runs the switch reconcile in the background, so landing on
// a cluster never waits on the K8s API (bindings converge shortly after; the
// watch loop and periodic reconcile cover failures). The busy guard collapses
// concurrent navigations into one in-flight sync per cluster.
func (s *supervisor) reconcileClusterOnSwitchAsync(name string) {
	s.mu.Lock()
	if s.rbacSwitchBusy[name] {
		s.mu.Unlock()
		return
	}
	if t, ok := s.rbacSwitchAt[name]; ok && time.Since(t) < switchReconcileTTL {
		s.mu.Unlock()
		return
	}
	s.rbacSwitchBusy[name] = true
	s.mu.Unlock()
	go func() {
		s.reconcileClusterOnSwitch(name)
		s.mu.Lock()
		delete(s.rbacSwitchBusy, name)
		s.mu.Unlock()
	}()
}

// setAdminSyncPending records or clears a cluster's failed-sync marker.
func (s *supervisor) setAdminSyncPending(name string, pending bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if pending {
		s.adminSyncPending[name] = struct{}{}
	} else {
		delete(s.adminSyncPending, name)
	}
}

// addCluster validates, persists, then spawns. Persistence comes first so a
// crash between the two leaves a record the next boot resumes (or the user
// can delete), never an orphan process. Optional launch-parameter overrides
// (childparams.go catalog, already normalized by the API layer) are stored
// before the spawn so the very first process start carries them — adoption
// configures parameters in one step, no restart afterwards.
func (s *supervisor) addCluster(rec ClusterRecord, params ...map[string]string) error {
	if err := validateCluster(rec.Name, rec.Kubeconfig, rec.Context); err != nil {
		return err
	}
	if err := validatePrometheus(rec.PrometheusURL, rec.PrometheusHeader); err != nil {
		return err
	}
	if err := validatePrometheusScope(rec.PrometheusSingleCluster, rec.PrometheusClusterLabel); err != nil {
		return err
	}
	rec.ConfirmPolicy = normalizeConfirmPolicy(rec.Production, rec.ConfirmPolicy)
	if err := validateConfirmPolicy(rec.Production, rec.ConfirmPolicy); err != nil {
		return err
	}
	s.mu.Lock()
	_, exists := s.children[rec.Name]
	s.mu.Unlock()
	if exists {
		return fmt.Errorf("cluster %q already exists", rec.Name)
	}
	if err := s.repo.AddCluster(rec); err != nil {
		return err
	}
	if len(params) > 0 && len(params[0]) > 0 {
		if err := s.repo.SetClusterParams(rec.Name, params[0]); err != nil {
			_ = s.repo.DeleteCluster(rec.Name)
			return err
		}
	}
	if err := s.spawn(rec, 0); err != nil {
		_ = s.repo.DeleteCluster(rec.Name)
		return err
	}
	// Grant every registered super admin cluster-admin in the new cluster,
	// and apply any namespace grants that already reference it.
	s.syncClusterRBAC(rec)
	return nil
}

// updateCluster persists changed cluster settings. Context/kubeconfig/
// Prometheus changes restart the child on the same port with the new launch
// configuration; production/confirm-policy changes are gateway-side write
// protection and update the live child in place — no restart, no dropped
// connections. The record is updated first so a crash mid-restart resumes
// the new config.
func (s *supervisor) updateCluster(rec ClusterRecord) error {
	if strings.TrimSpace(rec.Kubeconfig) == "" {
		return fmt.Errorf("kubeconfig is required")
	}
	if err := validatePrometheus(rec.PrometheusURL, rec.PrometheusHeader); err != nil {
		return err
	}
	if err := validatePrometheusScope(rec.PrometheusSingleCluster, rec.PrometheusClusterLabel); err != nil {
		return err
	}
	rec.ConfirmPolicy = normalizeConfirmPolicy(rec.Production, rec.ConfirmPolicy)
	if err := validateConfirmPolicy(rec.Production, rec.ConfirmPolicy); err != nil {
		return err
	}
	s.mu.Lock()
	c := s.children[rec.Name]
	s.mu.Unlock()
	if c == nil {
		return fmt.Errorf("unknown cluster: %s", rec.Name)
	}
	// Resolve the effective context to decide whether the launch
	// configuration actually changed ("" means the kubeconfig default).
	// A replaced kubeconfig must be re-validated even when the context
	// name stays the same — the pinned context has to exist in it.
	contextName := rec.Context
	kubeconfigChanged := rec.Kubeconfig != c.kubeconfig
	if contextName == "" || contextName != c.context || kubeconfigChanged {
		apiCfg, err := loadKubeconfigContent(rec.Kubeconfig)
		if err != nil {
			return fmt.Errorf("cluster %s: kubeconfig: %w", rec.Name, err)
		}
		if contextName == "" {
			contextName = apiCfg.CurrentContext
		} else if _, ok := apiCfg.Contexts[contextName]; !ok {
			return fmt.Errorf("context %q not found in kubeconfig", contextName)
		}
	}
	// Trust assertions are tied to the backend: a new URL or credential
	// invalidates them (the child clears its own scope the same way), so
	// they never silently carry over to a different store. Re-asserting is
	// a follow-up update against the now-current backend.
	if rec.PrometheusURL != c.prometheusURL || rec.PrometheusHeader != c.prometheusHeader {
		rec.PrometheusSingleCluster, rec.PrometheusClusterLabel = false, ""
	}
	if err := s.repo.UpdateCluster(rec); err != nil {
		return err
	}
	if contextName == c.context && !kubeconfigChanged && rec.PrometheusURL == c.prometheusURL && rec.PrometheusHeader == c.prometheusHeader &&
		rec.PrometheusSingleCluster == c.prometheusSingleCluster && rec.PrometheusClusterLabel == c.prometheusClusterLabel {
		c.mu.Lock()
		c.production = rec.Production
		c.confirmPolicy = rec.ConfirmPolicy
		c.mu.Unlock()
		return nil
	}
	if err := s.restartChild(c, rec); err != nil {
		// The record already holds the new config; the next gateway boot
		// retries the spawn. Surface the failure instead of hiding it.
		return fmt.Errorf("restart with new configuration: %w", err)
	}
	log.Printf("[multicluster] cluster %s restarted with updated configuration", rec.Name)
	return nil
}

// restartChild stops one child and respawns it from rec on the same port.
// The caller holds no lock; the record must already be persisted so a crash
// mid-restart resumes the new configuration.
func (s *supervisor) restartChild(c *child, rec ClusterRecord) error {
	port := c.port
	c.cancel()
	select {
	case <-c.done:
	case <-time.After(15 * time.Second):
		log.Printf("[multicluster] child %s did not stop within 15s; restarting anyway", rec.Name)
	}
	s.mu.Lock()
	delete(s.children, rec.Name)
	s.mu.Unlock()
	return s.spawn(rec, port)
}

// applyChildParams persists a validated override set (childparams.go) and
// restarts the child only when the effective launch flags actually change.
// An unchanged PUT still persists (idempotent) but never drops connections.
func (s *supervisor) applyChildParams(rec ClusterRecord, params map[string]string) error {
	s.mu.Lock()
	c := s.children[rec.Name]
	s.mu.Unlock()
	if c == nil {
		return fmt.Errorf("unknown cluster: %s", rec.Name)
	}
	if err := s.repo.SetClusterParams(rec.Name, params); err != nil {
		return err
	}
	if sameChildParams(c.childParams, params) {
		return nil
	}
	if err := s.restartChild(c, rec); err != nil {
		return fmt.Errorf("restart with new configuration: %w", err)
	}
	log.Printf("[multicluster] cluster %s restarted with updated child parameters", rec.Name)
	return nil
}

// removeCluster stops the child, deletes the record and its timeline
// history, and wipes its state dir.
func (s *supervisor) removeCluster(name string) error {
	s.mu.Lock()
	c := s.children[name]
	if c != nil {
		delete(s.children, name)
	}
	s.mu.Unlock()
	if c == nil {
		return fmt.Errorf("unknown cluster: %s", name)
	}
	c.cancel()
	select {
	case <-c.done:
	case <-time.After(15 * time.Second):
		log.Printf("[multicluster] child %s did not stop within 15s; removing anyway", name)
	}
	// Revoke the gateway-managed grants while the record (kubeconfig) still
	// exists.
	if recs, err := s.repo.ListClusters(); err == nil {
		for _, rec := range recs {
			if rec.Name == name {
				s.cleanupClusterRBAC(rec)
				break
			}
		}
	}
	if err := s.repo.DeleteCluster(name); err != nil {
		return err
	}
	s.setAdminSyncPending(name, false)
	if pg, ok := s.repo.(*pgStore); ok {
		if err := pg.cleanupTimeline(c.context); err != nil {
			log.Printf("[multicluster] cleanup timeline for %s: %v", name, err)
		}
	}
	if err := os.RemoveAll(c.dir); err != nil {
		log.Printf("[multicluster] remove state dir for %s: %v", name, err)
	}
	log.Printf("[multicluster] cluster %s removed", name)
	return nil
}

// spawn starts one child from a persisted record. The caller holds no lock.
// keepPort > 0 reuses a port freed by a stopped child (configuration update);
// 0 allocates a fresh one (adoption, boot restore).
func (s *supervisor) spawn(rec ClusterRecord, keepPort int) error {
	// Legacy records may predate the confirm default; production always
	// carries protection from here on.
	rec.ConfirmPolicy = normalizeConfirmPolicy(rec.Production, rec.ConfirmPolicy)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx == nil {
		return fmt.Errorf("supervisor not running")
	}
	if _, exists := s.children[rec.Name]; exists {
		return fmt.Errorf("cluster %q already exists", rec.Name)
	}
	apiCfg, err := loadKubeconfigContent(rec.Kubeconfig)
	if err != nil {
		return fmt.Errorf("cluster %s: kubeconfig: %w", rec.Name, err)
	}
	contextName := rec.Context
	if contextName == "" {
		contextName = apiCfg.CurrentContext
	}
	port := keepPort
	if port == 0 {
		var err error
		port, err = s.allocPortLocked()
		if err != nil {
			return err
		}
	}
	dir := filepath.Join(s.cfg.StateDir, rec.Name)
	if err := os.MkdirAll(filepath.Join(dir, "home"), 0o700); err != nil {
		return fmt.Errorf("cluster %s: state dir: %w", rec.Name, err)
	}
	kcPath := filepath.Join(dir, "kubeconfig")
	if err := pinKubeconfig(apiCfg, contextName, kcPath); err != nil {
		return fmt.Errorf("cluster %s: %w", rec.Name, err)
	}
	base := "/c/" + rec.Name
	args := []string{
		"--kubeconfig=" + kcPath,
		"--port=" + fmt.Sprint(port),
		"--listen-address=127.0.0.1",
		"--base-path=" + base,
		"--no-browser",
		// Version checks are noise for gateway-managed children; upgrades are
		// the operator's job (swap --radar-bin and restart the gateway).
		"--no-version-check",
		// The gateway owns OIDC login; the child trusts the identity headers
		// it injects. Loopback-only listen + gateway as the sole entry point
		// is the proxy-mode contract (external headers never reach it).
		"--auth-mode=proxy",
		"--auth-proxy-logout-url=" + s.cfg.PublicURL + "/auth/logout",
		// Children talk to remote control planes; the default 5s namespace
		// LIST deadline misreports a slow answer as "Limited list — RBAC".
		"--namespace-list-timeout=30s",
	}
	if s.cfg.PostgresDSN != "" {
		// Same database as the gateway's membership tables; the child's
		// timeline store creates and owns its radar_timeline_* relations.
		args = append(args, "--timeline-storage=postgres")
	}
	if rec.PrometheusURL != "" {
		// Manual metrics endpoint: skips the child's auto-discovery. The
		// auth header rides an env var (runOnce), never the command line.
		args = append(args, "--prometheus-url="+rec.PrometheusURL)
		if rec.PrometheusHeader != "" {
			args = append(args, "--prometheus-header-from-env=Authorization=RADAR_MC_PROMETHEUS_AUTH")
		}
	}
	// Operator scope assertions replace the child's automatic identity
	// matching; validatePrometheusScope guarantees at most one form.
	if rec.PrometheusSingleCluster {
		args = append(args, "--prometheus-single-cluster=true")
	}
	if rec.PrometheusClusterLabel != "" {
		args = append(args, "--prometheus-cluster-label="+rec.PrometheusClusterLabel)
	}
	// Whitelisted launch-parameter overrides (childparams.go): catalog
	// defaults apply even without a stored override (e.g. the debug image
	// points at a reachable mirror instead of Docker Hub).
	storedParams, err := s.repo.ListClusterParams(rec.Name)
	if err != nil {
		return fmt.Errorf("cluster %s: child parameters: %w", rec.Name, err)
	}
	args = append(args, childParamArgs(storedParams)...)
	childCtx, cancel := context.WithCancel(s.ctx)
	c := &child{
		name: rec.Name, port: port, base: base, dir: dir, context: contextName,
		kubeconfig:              rec.Kubeconfig,
		prometheusURL:           rec.PrometheusURL,
		prometheusHeader:        rec.PrometheusHeader,
		prometheusSingleCluster: rec.PrometheusSingleCluster,
		prometheusClusterLabel:  rec.PrometheusClusterLabel,
		childParams:             storedParams,
		production:              rec.Production, confirmPolicy: rec.ConfirmPolicy,
		cmdArgs: args, cancel: cancel, done: make(chan struct{}),
	}
	s.children[rec.Name] = c
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer close(c.done)
		s.supervise(childCtx, c)
	}()
	return nil
}

// allocPortLocked finds a free loopback port from ChildPortBase upward,
// skipping ports held by siblings and probing the OS so a stale external
// process can't be mistaken for a child. Caller holds s.mu.
func (s *supervisor) allocPortLocked() (int, error) {
	used := map[int]bool{}
	for _, c := range s.children {
		used[c.port] = true
	}
	for port := s.cfg.ChildPortBase; port < s.cfg.ChildPortBase+1000; port++ {
		if used[port] {
			continue
		}
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err != nil {
			continue
		}
		_ = ln.Close()
		return port, nil
	}
	return 0, fmt.Errorf("no free child port from %d", s.cfg.ChildPortBase)
}

func loadKubeconfigContent(content string) (*clientcmdapi.Config, error) {
	return clientcmd.Load([]byte(content))
}

// pinKubeconfig writes a copy of cfg with current-context set to want, so
// several children can share one source without fighting over it.
func pinKubeconfig(cfg *clientcmdapi.Config, want, dst string) error {
	pinned := cfg.DeepCopy()
	if want != "" {
		if _, ok := pinned.Contexts[want]; !ok {
			return fmt.Errorf("context %q not found in kubeconfig", want)
		}
		pinned.CurrentContext = want
	}
	if pinned.CurrentContext == "" {
		return fmt.Errorf("kubeconfig has no current-context; set one or name a context")
	}
	return clientcmd.WriteToFile(*pinned, dst)
}

// supervise keeps one child running until its context is cancelled.
func (s *supervisor) supervise(ctx context.Context, c *child) {
	backoff := time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		started := time.Now()
		err := s.runOnce(ctx, c)
		c.mu.Lock()
		c.ready = false
		c.mu.Unlock()
		if ctx.Err() != nil {
			return
		}
		log.Printf("[multicluster] child %s exited: %v", c.name, err)
		// A child that stayed up a while earns a fast restart; a crash loop
		// backs off so a broken kubeconfig doesn't spin the CPU.
		if time.Since(started) > time.Minute {
			backoff = time.Second
		}
		log.Printf("[multicluster] restarting %s in %s", c.name, backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 30*time.Second {
			backoff *= 2
		}
	}
}

// childEnv builds the child's environment. A private HOME keeps each child's
// ~/.radar (settings, helm caches, MCP port files) separate — siblings never
// share writable state. The timeline DSN rides the same env Radar itself reads.
func (s *supervisor) childEnv(c *child) []string {
	env := append(os.Environ(), "HOME="+filepath.Join(c.dir, "home"))
	if s.cfg.PostgresDSN != "" {
		env = append(env, "RADAR_TIMELINE_POSTGRES_DSN="+s.cfg.PostgresDSN)
	}
	if c.prometheusHeader != "" {
		// Credentials stay out of argv (ps-visible); Radar resolves the
		// header value from this env at startup.
		env = append(env, "RADAR_MC_PROMETHEUS_AUTH="+c.prometheusHeader)
	}
	// The shared install is not an OSS funnel audience: upstream's own opt-out
	// drops the cloudConnect capability, so the top-bar "Meet Radar Cloud"
	// button and every cloud hint self-hide. Appended last so it wins over any
	// inherited value (exec dedups env keeping the last occurrence).
	env = append(env, "RADAR_CLOUD_FUNNEL=off")
	// Same reasoning for usage telemetry: a gateway-managed child never asks
	// its users, so pin the opt-out instead of relying on the shared-install
	// default. Appended last so it also beats an inherited value.
	env = append(env, "RADAR_USAGE_REPORTING=off")
	return env
}

// runOnce starts the child, waits for its health endpoint, then blocks until
// it exits or ctx is cancelled (SIGTERM, then SIGKILL after a grace period).
func (s *supervisor) runOnce(ctx context.Context, c *child) error {
	// Child output joins the gateway's own log stream instead of a per-child
	// file; the line prefix keeps interleaved clusters attributable.
	lw := &childLogWriter{name: c.name}
	defer lw.flush()

	cmd := exec.Command(s.cfg.RadarBin, c.cmdArgs...)
	cmd.Env = s.childEnv(c)
	cmd.Stdout = lw
	cmd.Stderr = lw
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start: %w", err)
	}
	c.mu.Lock()
	c.cmd = cmd
	c.mu.Unlock()
	log.Printf("[multicluster] child %s started (pid %d, port %d)", c.name, cmd.Process.Pid, c.port)

	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	// Readiness poll: the child answers its prefixed health endpoint once
	// the HTTP server is up (cluster connectivity continues in background).
	// runCtx ties the poller to THIS process instance: without it a poller
	// outlives its exited child (done is consumed by the select below) and
	// could mark a restarted sibling — or any other process on the port —
	// as ready.
	runCtx, cancelRun := context.WithCancel(ctx)
	defer cancelRun()
	healthURL := fmt.Sprintf("http://127.0.0.1:%d%s/health", c.port, c.base)
	go func() {
		for i := 0; i < 60; i++ {
			select {
			case <-runCtx.Done():
				return
			case <-time.After(500 * time.Millisecond):
			}
			resp, err := s.client.Get(healthURL)
			if err == nil {
				resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					c.mu.Lock()
					c.ready = true
					c.mu.Unlock()
					log.Printf("[multicluster] child %s ready", c.name)
					return
				}
			}
		}
	}()

	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		c.mu.Lock()
		c.stopped = true
		c.mu.Unlock()
		_ = cmd.Process.Signal(os.Interrupt)
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			_ = cmd.Process.Kill()
			<-done
		}
		return ctx.Err()
	}
}

// childLogWriter merges a child's stdout/stderr into the gateway's log
// stream, prefixing every line with the cluster name. One instance serves
// both output pipes: the mutex plus partial-line buffer keep concurrent
// writes from splitting or interleaving a line mid-text.
type childLogWriter struct {
	mu   sync.Mutex
	name string
	pend []byte // partial line awaiting its newline
}

func (w *childLogWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.pend = append(w.pend, p...)
	for {
		i := bytes.IndexByte(w.pend, '\n')
		if i < 0 {
			break
		}
		log.Printf("[child %s] %s", w.name, w.pend[:i])
		w.pend = w.pend[i+1:]
	}
	return len(p), nil
}

// flush emits a trailing line the child never terminated (e.g. a crash
// fragment). Called after cmd.Wait, when both output pipes are drained.
func (w *childLogWriter) flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.pend) > 0 {
		log.Printf("[child %s] %s", w.name, w.pend)
		w.pend = nil
	}
}

// status reports each child for the root redirect, the top-bar switcher and
// the Settings management list.
func (s *supervisor) status() []map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	names := make([]string, 0, len(s.children))
	for name := range s.children {
		names = append(names, name)
	}
	sort.Strings(names)
	out := make([]map[string]any, 0, len(names))
	for _, name := range names {
		c := s.children[name]
		c.mu.Lock()
		ready := c.ready
		production, confirmPolicy := c.production, c.confirmPolicy
		c.mu.Unlock()
		out = append(out, map[string]any{
			"name":    c.name,
			"url":     c.base + "/",
			"ready":   ready,
			"context": c.context,
			// The URL is safe to show; the header value is a write-only
			// credential and never leaves the gateway — only its presence
			// is reported.
			"prometheusUrl":  c.prometheusURL,
			"prometheusAuth": c.prometheusHeader != "",
			// Scope assertions are operator information, not credentials;
			// handleListClusters strips them for non-admins alongside the URL.
			"prometheusSingleCluster": c.prometheusSingleCluster,
			"prometheusClusterLabel":  c.prometheusClusterLabel,
			// Write-protection flags are safe for every logged-in user: the
			// frontend needs them to gate the confirmation/approval UX.
			"production":    production,
			"confirmPolicy": confirmPolicy,
		})
	}
	return out
}

// find returns the child serving the given URL name, or nil.
func (s *supervisor) find(name string) *child {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.children[name]
}
