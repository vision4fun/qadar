// Command multicluster is a low-coupling multi-cluster extension for Radar.
// It supervises one Radar child per cluster (proxy auth behind the gateway's
// OIDC login, per-cluster --base-path) and serves a single gateway entry
// point. There is no config file: startup options are command line flags
// (named like Radar's own where the concept matches), and cluster membership
// lives in PostgreSQL, managed at runtime from Settings → Multi-Cluster.
// The same database stores every child's timeline.
//
// Local development (run PostgreSQL and Dex yourself — see docs/multicluster.md;
// run.sh fills the local Dex test defaults):
//
//	./run.sh
//
// Production (bring your own database and IdP):
//
//	multicluster --postgres-dsn postgres://user:pw@host/radar \
//	  --auth-oidc-issuer https://idp.example.com \
//	  --auth-oidc-client-id radar --auth-oidc-client-secret ... \
//	  --public-url https://radar.example.com
//
// Offline super-admin recovery (only needs the DSN, see admins_cli.go):
//
//	multicluster admins add new-admin@example.com --postgres-dsn ...
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// debugEnabled gates verbose diagnostics (e.g. client-disconnect proxy
// noise), turned on by --debug.
var debugEnabled bool

func debugf(format string, args ...any) {
	if debugEnabled {
		log.Printf(format, args...)
	}
}

func main() {
	// Offline roster subcommand: talks to PostgreSQL only, never starts the
	// server, so it has its own flag set (admins_cli.go).
	if len(os.Args) > 1 && os.Args[1] == "admins" {
		if err := runAdminsCommand(os.Args[2:]); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return // usage already printed by the flag set
			}
			log.Fatalf("[multicluster] admins: %v", err)
		}
		return
	}
	// Offline authorization subcommands: projects and direct user grants
	// (grants_cli.go), same DSN-only trust model as admins.
	if len(os.Args) > 1 && (os.Args[1] == "projects" || os.Args[1] == "grants") {
		if err := runGrantsCommand(os.Args[1], os.Args[2:]); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return
			}
			log.Fatalf("[multicluster] %s: %v", os.Args[1], err)
		}
		return
	}

	// Names mirror cmd/explorer wherever the concept is the same.
	port := flag.Int("port", 9290, "Gateway listen port")
	listenAddress := flag.String("listen-address", "127.0.0.1", "Gateway bind address")
	publicURL := flag.String("public-url", "", "Browser-facing origin of the gateway (default http://localhost:<port>); the OIDC callback is derived from it")
	radarBin := flag.String("radar-bin", "./radar", "Unmodified Radar binary to launch per cluster")
	frontendDir := flag.String("frontend-dir", "", "Gateway frontend assets (default: radar-web next to the gateway binary)")
	stateDir := flag.String("state-dir", "", "Per-child state root: pinned kubeconfigs, private HOMEs, logs (default ~/.radar-multicluster)")
	childPortBase := flag.Int("child-port-base", 9310, "First loopback port considered for children; allocated dynamically upward")
	authSecret := flag.String("auth-secret", "", "HMAC key signing the gateway session cookie; empty = load or generate one in PostgreSQL (survives restarts)")
	postgresDSN := flag.String("postgres-dsn", os.Getenv("RADAR_TIMELINE_POSTGRES_DSN"), "PostgreSQL DSN storing cluster membership and every child's timeline. Env: RADAR_TIMELINE_POSTGRES_DSN")
	oidcIssuer := flag.String("auth-oidc-issuer", "", "OIDC issuer URL (the gateway owns login; children never talk to the IdP)")
	oidcClientID := flag.String("auth-oidc-client-id", "", "OIDC client ID")
	oidcClientSecret := flag.String("auth-oidc-client-secret", "", "OIDC client secret")
	oidcScopes := flag.String("auth-oidc-scopes", "", "Extra OIDC scopes, comma-separated (openid profile email groups are always requested)")
	dingtalkClientID := flag.String("auth-dingtalk-client-id", "", "DingTalk login instead of OIDC: the app's AppKey (mutually exclusive with --auth-oidc-*)")
	dingtalkClientSecret := flag.String("auth-dingtalk-client-secret", "", "DingTalk app AppSecret; username maps to the account email (email permission required)")
	dingtalkCorpID := flag.String("auth-dingtalk-corp-id", "", "Optional DingTalk organization corpId: when set, only members of this org can log in (scope openid corpid + callback re-check)")
	feishuClientID := flag.String("auth-feishu-client-id", "", "Feishu login instead of OIDC: the app's AppID (mutually exclusive with --auth-oidc-* and --auth-dingtalk-*)")
	feishuClientSecret := flag.String("auth-feishu-client-secret", "", "Feishu app AppSecret; username maps to the enterprise email first, personal email fallback (email permission required)")
	feishuTenantKey := flag.String("auth-feishu-tenant-key", "", "Optional Feishu tenant key: when set, only members of this tenant can log in (user_info tenant_key re-check)")
	ssoGroupPrefix := flag.String("sso-group-prefix", "radar:", "OIDC groups prefix mapping to project membership: <prefix><project> = readonly member, <prefix><project>:ops = ops member")
	noSSOSync := flag.Bool("no-sso-sync", false, "Disable automatic SSO project sync: login groups no longer auto-create projects or reconcile sso-sourced memberships; existing grants stay untouched and new users wait for manual assignment")
	dexOut := flag.String("dex-config", "", "Write a Dex config registering the gateway's single OIDC callback to this path, then exit")
	debug := flag.Bool("debug", false, "Verbose logging (e.g. client-disconnect proxy errors otherwise suppressed)")
	flag.Parse()
	debugEnabled = *debug

	cfg := &Config{
		Listen:         net.JoinHostPort(*listenAddress, strconv.Itoa(*port)),
		PublicURL:      *publicURL,
		RadarBin:       *radarBin,
		StateDir:       *stateDir,
		AuthSecret:     *authSecret,
		ChildPortBase:  *childPortBase,
		PostgresDSN:    *postgresDSN,
		SSOGroupPrefix: *ssoGroupPrefix,
		NoSSOSync:      *noSSOSync,
		OIDC: OIDCConfig{
			Issuer:       *oidcIssuer,
			ClientID:     *oidcClientID,
			ClientSecret: *oidcClientSecret,
			Scopes:       *oidcScopes,
		},
		DingTalk: DingTalkConfig{
			ClientID:     *dingtalkClientID,
			ClientSecret: *dingtalkClientSecret,
			CorpID:       *dingtalkCorpID,
		},
		Feishu: FeishuConfig{
			ClientID:     *feishuClientID,
			ClientSecret: *feishuClientSecret,
			TenantKey:    *feishuTenantKey,
		},
	}
	if err := cfg.applyDefaults(); err != nil {
		log.Fatalf("[multicluster] %v", err)
	}

	if *dexOut != "" {
		if cfg.DingTalk.ClientID != "" || cfg.Feishu.ClientID != "" {
			log.Fatalf("[multicluster] --dex-config only applies to OIDC login; DingTalk/Feishu mode needs no IdP config")
		}
		if err := writeDexConfig(cfg, *dexOut); err != nil {
			log.Fatalf("[multicluster] dex config: %v", err)
		}
		log.Printf("[multicluster] Dex config written to %s (issuer %s, callback %s)", *dexOut, cfg.OIDC.Issuer, cfg.CallbackURL())
		return
	}

	// Database is mandatory: explicit flag wins, then the environment. No
	// silent fallback — a gateway without its store cannot persist clusters.
	if cfg.PostgresDSN == "" {
		log.Fatalf("[multicluster] --postgres-dsn is required (or RADAR_TIMELINE_POSTGRES_DSN); see docs/multicluster.md for a local docker PostgreSQL")
	}
	store, err := openClusterStore(cfg.PostgresDSN)
	if err != nil {
		log.Fatalf("[multicluster] %v", err)
	}
	defer store.Close()
	if cfg.AuthSecret == "" {
		cfg.AuthSecret, err = store.loadOrCreateSecret()
		if err != nil {
			log.Fatalf("[multicluster] session secret: %v", err)
		}
	}

	// The gateway owns login (one callback); children run proxy mode behind
	// it. OIDC does discovery here, so the IdP must be up; DingTalk/Feishu
	// modes only talk to their vendor API at login time (dingtalk.go/feishu.go).
	sup := newSupervisor(cfg, store)
	var login loginHandler
	if cfg.DingTalk.ClientID != "" {
		dt := newDingTalkHandler(cfg)
		// Department → project grants (contacts.go): login-time snapshot,
		// same-name convention, fail-closed on any contacts/store failure.
		contacts := newDingTalkContacts(cfg.DingTalk.ClientID, cfg.DingTalk.ClientSecret)
		dt.groupResolver = func(unionID string) ([]string, error) {
			idents, err := contacts.deptIdentifiers(unionID)
			if err != nil {
				return nil, err
			}
			return deptProjectGroups(sup.repo, idents, cfg.SSOGroupPrefix)
		}
		// Org address book email first (contacts.orgEmail), personal email
		// fallback; shares the same cached enterprise token as the department
		// chain.
		dt.orgEmailResolver = contacts.orgEmail
		login = dt
		log.Printf("[multicluster] DingTalk login enabled (register callback %s in the DingTalk app)", cfg.CallbackURL())
	} else if cfg.Feishu.ClientID != "" {
		fs := newFeishuHandler(cfg)
		// Department → project grants (feishu_contacts.go): login-time
		// snapshot, same-name convention, fail-closed on any contacts/store
		// failure. The mapping key is the custom department ID.
		contacts := newFeishuContacts(cfg.Feishu.ClientID, cfg.Feishu.ClientSecret)
		fs.groupResolver = func(openID string) ([]string, error) {
			idents, err := contacts.deptIdentifiers(openID)
			if err != nil {
				return nil, err
			}
			return deptProjectGroups(sup.repo, idents, cfg.SSOGroupPrefix)
		}
		login = fs
		log.Printf("[multicluster] Feishu login enabled (register callback %s in the Feishu app)", cfg.CallbackURL())
	} else {
		oidc, err := newGatewayOIDC(context.Background(), cfg)
		if err != nil {
			log.Fatalf("[multicluster] oidc: %v", err)
		}
		login = oidc
	}
	// Sliding-TTL window for the gateway session, matching auth.Config.Defaults.
	gw, err := newGateway(sup, cfg.AuthSecret, 4*time.Hour, login)
	if err != nil {
		log.Fatalf("[multicluster] %v", err)
	}
	if *frontendDir == "" {
		binary, err := os.Executable()
		if err != nil {
			log.Fatalf("[multicluster] locate gateway binary: %v", err)
		}
		*frontendDir = filepath.Join(filepath.Dir(binary), "radar-web")
	}
	gw.frontend, err = loadGatewayFrontend(os.DirFS(*frontendDir))
	if err != nil {
		log.Fatalf("[multicluster] frontend %s: %v", *frontendDir, err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// Restores the persisted cluster set and supervises it until shutdown.
	go sup.run(ctx)

	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           gw,
		ReadHeaderTimeout: 10 * time.Second,
		// No write timeout: SSE and WebSocket streams are long-lived.
	}
	log.Printf("[multicluster] gateway on %s (public %s); manage clusters in Settings → Multi-Cluster", cfg.Listen, cfg.PublicURL)
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("[multicluster] gateway: %v", err)
	}
	// Children are terminated by sup.run observing ctx; give them a moment
	// to finish graceful shutdown before the process exits.
	time.Sleep(500 * time.Millisecond)
	log.Printf("[multicluster] stopped")
}

// writeDexConfig emits a Dex config with the shared client and the gateway's
// single redirect URI, plus the same static test user as scripts/dex-config.yaml.
// Intended for local development; production IdPs register CallbackURL()
// through their own tooling.
func writeDexConfig(cfg *Config, path string) error {
	var b strings.Builder
	fmt.Fprintf(&b, "issuer: %s\n", cfg.OIDC.Issuer)
	b.WriteString(`storage:
  type: memory
web:
  http: 0.0.0.0:5556
oauth2:
  skipApprovalScreen: true
staticClients:
`)
	fmt.Fprintf(&b, "  - id: %s\n    secret: %s\n    name: Radar\n    redirectURIs:\n      - %s\n", cfg.OIDC.ClientID, cfg.OIDC.ClientSecret, cfg.CallbackURL())
	b.WriteString(`enablePasswordDB: true
staticPasswords:
  - email: admin@example.com
    hash: "$2a$10$2b2cU8CPhOTaGrs1HRQuAueS7JTT5ZHsHSzYiFPm1leZck7Mc8T4W" # password
    username: admin
    userID: "1"
`)
	return os.WriteFile(path, []byte(b.String()), 0o600)
}
