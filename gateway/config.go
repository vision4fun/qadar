// Package main implements a low-coupling multi-cluster extension for Radar:
// one Radar child process per cluster (proxy auth behind the gateway's OIDC
// login), fronted by a single gateway that routes /c/<name>/ to the matching
// child. Cluster membership lives in PostgreSQL and is managed at runtime
// from the Settings UI — there is no config file. Radar core is unmodified;
// per-user permissions stay exactly the per-cluster SAR/impersonation model
// the single instance already has.
package main

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/skyhook-io/radar/pkg/prom"
)

// Config is the gateway's startup configuration, built entirely from command
// line flags (names mirror Radar's own where the concept is the same).
// Managed clusters are NOT here — they live in the PostgreSQL store.
type Config struct {
	// Listen is the gateway's bind address (--listen-address + --port).
	Listen string
	// PublicURL is the browser-facing origin (--public-url), used for the
	// single OIDC callback. Defaults to http://localhost:<port>.
	PublicURL string
	// RadarBin is the Radar binary to launch per cluster (--radar-bin).
	RadarBin string
	// StateDir holds per-child HOME dirs and generated kubeconfigs
	// (--state-dir, default ~/.radar-multicluster). Child logs are not
	// files: they merge into the gateway's own log stream.
	StateDir string
	// AuthSecret signs the gateway session cookie (--auth-secret). Empty
	// means: load or generate one in the PostgreSQL state table, so sessions
	// survive restarts without a flag.
	AuthSecret string
	// ChildPortBase is the first loopback port considered for children
	// (--child-port-base); ports are allocated dynamically from there.
	ChildPortBase int
	// PostgresDSN is the shared database (--postgres-dsn, env
	// RADAR_TIMELINE_POSTGRES_DSN). It stores cluster membership AND every
	// child's timeline (--timeline-storage=postgres is passed down).
	PostgresDSN string
	// OIDC is the gateway's login configuration; children never talk to the IdP.
	OIDC OIDCConfig
	// DingTalk is the alternative login mode (--auth-dingtalk-*): the gateway
	// speaks DingTalk's OAuth2 directly, no OIDC issuer needed (dingtalk.go).
	// Mutually exclusive with OIDC and Feishu.
	DingTalk DingTalkConfig
	// Feishu is the alternative login mode (--auth-feishu-*): the gateway
	// speaks Feishu's OAuth2 directly, no OIDC issuer needed (feishu.go).
	// Mutually exclusive with OIDC and DingTalk.
	Feishu FeishuConfig
	// SSOGroupPrefix is the OIDC groups prefix mapping to project membership
	// (--sso-group-prefix): <prefix><project> → readonly, <prefix><project>:ops
	// → ops. Default "radar:"; see sso_sync.go.
	SSOGroupPrefix string
	// NoSSOSync disables the login-time SSO reconciliation (--no-sso-sync):
	// groups no longer auto-create projects or add/change/remove sso-sourced
	// memberships. Existing grants (including earlier sso rows) freeze as-is;
	// users are still registered on sight so admins can assign projects
	// manually. Zero value keeps the sync on; see sso_sync.go.
	NoSSOSync bool
}

// OIDCConfig is the gateway's OIDC client configuration (--auth-oidc-* flags,
// same names as Radar).
type OIDCConfig struct {
	Issuer       string
	ClientID     string
	ClientSecret string
	Scopes       string
}

// DingTalkConfig holds the DingTalk app credentials (--auth-dingtalk-*).
// ClientID is the AppKey, ClientSecret the AppSecret; the app's redirect URL
// must register CallbackURL(). CorpID (optional) restricts login to members
// of that organization: the authorize request pins the org selection and the
// callback re-checks the corpId DingTalk returns.
type DingTalkConfig struct {
	ClientID     string
	ClientSecret string
	CorpID       string
}

// FeishuConfig holds the Feishu app credentials (--auth-feishu-*). ClientID
// is the AppID, ClientSecret the AppSecret; the app's redirect URL whitelist
// must register CallbackURL(). TenantKey (optional) restricts login to
// members of that tenant: the callback re-checks the tenant_key Feishu
// reports on user_info.
type FeishuConfig struct {
	ClientID     string
	ClientSecret string
	TenantKey    string
}

// ClusterRecord is one managed cluster as stored in PostgreSQL. Kubeconfig
// holds the full file content pasted in the Settings UI; the child gets a
// generated copy pinned to Context. PrometheusURL/PrometheusHeader are an
// optional manual metrics connection: empty URL means the child runs its
// normal in-cluster auto-discovery; a set URL is passed as --prometheus-url
// (the header rides an env var, never the command line).
//
// PrometheusHeader is an opaque write-only credential: the UI derives any
// scheme-specific value (e.g. Aliyun AK/SK → Basic base64) before sending,
// the API never echoes it back, and it can only be overwritten or cleared.
type ClusterRecord struct {
	TimelineID       string `json:"-"`
	Removing         bool   `json:"-"`
	Name             string `json:"name"`
	Kubeconfig       string `json:"kubeconfig,omitempty"`
	Context          string `json:"context,omitempty"`
	PrometheusURL    string `json:"prometheusUrl,omitempty"`
	PrometheusHeader string `json:"prometheusHeader,omitempty"`
	// PrometheusSingleCluster / PrometheusClusterLabel are operator trust
	// assertions about the metrics backend, passed to the child as
	// --prometheus-single-cluster / --prometheus-cluster-label; they replace
	// automatic identity matching. Mutually exclusive, and tied to the
	// backend: updateCluster clears both when the Prometheus URL or
	// credential changes, mirroring the child's own "cleared when the
	// backend or credentials change" lifetime.
	PrometheusSingleCluster bool      `json:"prometheusSingleCluster,omitempty"`
	PrometheusClusterLabel  string    `json:"prometheusClusterLabel,omitempty"`
	CreatedAt               time.Time `json:"createdAt,omitempty"`
	// Production marks the cluster as a production environment; production
	// clusters always carry write protection — ConfirmPolicy picks the tier:
	// "confirm" (the default) = the operator confirms twice in the UI,
	// "dual" = a different authorized user must approve and replay the write
	// (gateway_apply_requests.go). Direct writes are not an option for
	// production. Both are gateway-side state and never reach the child's
	// launch configuration.
	Production    bool   `json:"production,omitempty"`
	ConfirmPolicy string `json:"confirmPolicy,omitempty"`
	// OpsPSAExempt relaxes the ops grant gate for this cluster: when true,
	// ops RoleBindings land in any namespace regardless of its PodSecurity
	// enforce label. The zero value (false) keeps the gate enforced — ops
	// only lands in baseline/restricted namespaces, with a read-only
	// fallback elsewhere (grants_rbac.go). Fail-closed by design: a record
	// constructed without this field keeps the protection on. Gateway-side
	// state like Production; it never reaches the child's launch config and
	// changes apply live without a restart.
	OpsPSAExempt bool `json:"opsPsaExempt,omitempty"`
}

var clusterNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// applyDefaults fills unset fields and validates. Called after flag parsing.
func (c *Config) applyDefaults() error {
	if c.Listen == "" {
		c.Listen = "127.0.0.1:9290"
	}
	if _, _, err := net.SplitHostPort(c.Listen); err != nil {
		return fmt.Errorf("--listen-address/--port: %w", err)
	}
	if c.RadarBin == "" {
		c.RadarBin = "./radar"
	}
	if c.StateDir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return fmt.Errorf("resolve home dir: %w", err)
		}
		c.StateDir = filepath.Join(home, ".radar-multicluster")
	}
	c.StateDir = expandTilde(c.StateDir)
	if c.ChildPortBase == 0 {
		c.ChildPortBase = 9310
	}
	if c.PublicURL == "" {
		// localhost, not the bind address: the OIDC callback and the browser
		// must agree, and 127.0.0.1 vs localhost are different cookie origins.
		_, port, _ := net.SplitHostPort(c.Listen)
		c.PublicURL = "http://localhost:" + port
	}
	c.PublicURL = strings.TrimRight(c.PublicURL, "/")
	if c.SSOGroupPrefix == "" {
		c.SSOGroupPrefix = "radar:"
	}
	// Login: exactly one of the OIDC triple, the DingTalk pair or the Feishu
	// pair — two identity sources would mint sessions for the same cookie
	// secret with different username semantics.
	dingtalkSet := c.DingTalk.ClientID != "" || c.DingTalk.ClientSecret != ""
	feishuSet := c.Feishu.ClientID != "" || c.Feishu.ClientSecret != ""
	oidcSet := c.OIDC.Issuer != "" || c.OIDC.ClientID != "" || c.OIDC.ClientSecret != ""
	switch {
	case (dingtalkSet && oidcSet) || (feishuSet && oidcSet) || (feishuSet && dingtalkSet):
		return fmt.Errorf("--auth-oidc-*, --auth-dingtalk-* and --auth-feishu-* are mutually exclusive; pick one login mode")
	case dingtalkSet:
		if c.DingTalk.ClientID == "" || c.DingTalk.ClientSecret == "" {
			return fmt.Errorf("--auth-dingtalk-client-id and --auth-dingtalk-client-secret must be set together")
		}
	case feishuSet:
		if c.Feishu.ClientID == "" || c.Feishu.ClientSecret == "" {
			return fmt.Errorf("--auth-feishu-client-id and --auth-feishu-client-secret must be set together")
		}
	case !oidcSet:
		return fmt.Errorf("--auth-oidc-issuer, --auth-oidc-client-id and --auth-oidc-client-secret are required (or --auth-dingtalk-client-id/-secret for DingTalk login, --auth-feishu-client-id/-secret for Feishu login; local dev: run.sh fills the Dex test defaults)")
	case c.OIDC.Issuer == "" || c.OIDC.ClientID == "" || c.OIDC.ClientSecret == "":
		return fmt.Errorf("--auth-oidc-issuer, --auth-oidc-client-id and --auth-oidc-client-secret must be set together")
	}
	return nil
}

func expandTilde(p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, strings.TrimPrefix(p, "~"))
		}
	}
	return p
}

// CallbackURL is the single OIDC callback registered at the IdP: the gateway
// owns login, children run proxy mode and never talk to the IdP themselves.
func (c *Config) CallbackURL() string {
	return c.PublicURL + "/auth/callback"
}

// validateCluster checks a management-API request before anything is spawned
// or persisted. kubeconfig must parse; context (when set) must exist in it.
func validateCluster(name, kubeconfig, context string) error {
	if !clusterNameRE.MatchString(name) {
		return fmt.Errorf("name must match %s", clusterNameRE)
	}
	if strings.TrimSpace(kubeconfig) == "" {
		return fmt.Errorf("kubeconfig is required")
	}
	cfg, err := loadKubeconfigContent(kubeconfig)
	if err != nil {
		return fmt.Errorf("kubeconfig: %w", err)
	}
	if context != "" {
		if _, ok := cfg.Contexts[context]; !ok {
			return fmt.Errorf("context %q not found in kubeconfig", context)
		}
	} else if cfg.CurrentContext == "" {
		return fmt.Errorf("kubeconfig has no current-context; set one or name a context")
	}
	return nil
}

// validateConfirmPolicy checks a cluster's write-protection policy.
// Production clusters always carry protection: "confirm" is a UI-level
// second confirmation (the default), "dual" is server-enforced two-person
// approval. "" is only valid for non-production clusters; a policy without
// the production flag is refused rather than silently ignored.
func validateConfirmPolicy(production bool, policy string) error {
	switch policy {
	case "confirm", "dual":
		if !production {
			return fmt.Errorf("confirmPolicy requires production to be enabled")
		}
	case "":
		if production {
			return fmt.Errorf("production clusters require confirmPolicy \"confirm\" or \"dual\"")
		}
	default:
		return fmt.Errorf("confirmPolicy must be \"confirm\" or \"dual\"")
	}
	return nil
}

// normalizeConfirmPolicy fills the production default: a production cluster
// without an explicit policy gets "confirm" — direct writes are no longer
// offered. Applied before persistence and at spawn, so legacy records with
// an empty policy also surface as confirm.
func normalizeConfirmPolicy(production bool, policy string) string {
	if production && policy == "" {
		return "confirm"
	}
	return policy
}

// validatePrometheus checks the optional manual metrics connection. Radar
// only sends credentials to an explicit URL, so a header without one is
// refused here rather than silently dropped at spawn time.
func validatePrometheus(promURL, header string) error {
	if promURL == "" {
		if header != "" {
			return fmt.Errorf("prometheus header requires a prometheus URL")
		}
		return nil
	}
	u, err := url.Parse(promURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return fmt.Errorf("prometheus URL must be an absolute http(s) address")
	}
	return nil
}

// validatePrometheusScope checks the operator trust assertion about the
// metrics backend. The child refuses both forms at once, so the gateway
// rejects the combination before it can crash-loop a spawn; the label must
// be an exact key=value the child's own scope matcher accepts.
func validatePrometheusScope(single bool, label string) error {
	if single && label != "" {
		return fmt.Errorf("choose single-cluster trust or a cluster label, not both")
	}
	if label == "" {
		return nil
	}
	key, value, ok := strings.Cut(label, "=")
	if !ok {
		return fmt.Errorf("prometheus cluster label must be label=value, e.g. cluster=production")
	}
	if _, err := (prom.WorkloadMetricsScope{ClusterLabels: map[string]string{key: value}}).Matchers(); err != nil {
		return fmt.Errorf("prometheus cluster label: %w", err)
	}
	return nil
}
