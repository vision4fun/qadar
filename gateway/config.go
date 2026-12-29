// Package main implements a low-coupling multi-cluster extension for Radar:
// one Radar child process per cluster (proxy auth behind the gateway's OIDC
// login), fronted by a single gateway that routes /c/<name>/ to the matching
// child. Cluster membership lives in PostgreSQL and is managed at runtime
// from the Settings UI — there is no config file. Radar core is unmodified;
// per-user permissions stay exactly the per-cluster SAR/impersonation model
// the single instance already has.
package main

import (
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/skyhook-io/radar/pkg/prom"
)

// Config is the gateway's startup configuration from command line flags and
// environment variables.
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
	// PostgresDSN 是网关和各子进程 Timeline 共用的数据库连接串，
	// 由 --postgres-dsn 或环境变量解析得到。
	PostgresDSN string
	aliyun      aliyunCredentials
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

const (
	postgresDSNEnv      = "RADAR_TIMELINE_POSTGRES_DSN"
	postgresEnvPrefix   = "RADAR_POSTGRES_"
	postgresEnvHelp     = postgresDSNEnv + " or " + postgresEnvPrefix + "{HOST,PORT,USER,PASSWORD,DATABASE,SSLMODE}"
	postgresDSNFlagHelp = "PostgreSQL DSN for the gateway and child timelines. Env: " + postgresEnvHelp
)

var postgresHostnameRE = regexp.MustCompile(`^[A-Za-z0-9_.-]+$`)

func resolvePostgresDSN(fs *flag.FlagSet) (string, error) {
	// 显式 flag 优先，包括显式空值（报错，不连接环境变量指向的数据库）。
	var explicit *flag.Flag
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "postgres-dsn" {
			explicit = f
		}
	})
	if explicit != nil {
		if dsn := explicit.Value.String(); dsn != "" {
			return dsn, nil
		}
		return "", errors.New("--postgres-dsn must not be empty")
	}
	if dsn := os.Getenv(postgresDSNEnv); dsn != "" {
		return dsn, nil
	}

	host := os.Getenv(postgresEnvPrefix + "HOST")
	port := os.Getenv(postgresEnvPrefix + "PORT")
	user := os.Getenv(postgresEnvPrefix + "USER")
	password := os.Getenv(postgresEnvPrefix + "PASSWORD")
	database := os.Getenv(postgresEnvPrefix + "DATABASE")
	sslmode := os.Getenv(postgresEnvPrefix + "SSLMODE")
	if host == "" && port == "" && user == "" && password == "" && database == "" && sslmode == "" {
		return "", errors.New("PostgreSQL configuration is required: use --postgres-dsn, " + postgresDSNEnv + ", or RADAR_POSTGRES_HOST, RADAR_POSTGRES_USER and RADAR_POSTGRES_DATABASE")
	}
	var missing []string
	for _, field := range []struct{ name, value string }{{"HOST", host}, {"USER", user}, {"DATABASE", database}} {
		if field.value == "" {
			missing = append(missing, postgresEnvPrefix+field.name)
		}
	}
	if len(missing) != 0 {
		return "", fmt.Errorf("missing PostgreSQL environment variables: %s", strings.Join(missing, ", "))
	}
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		host = host[1 : len(host)-1]
	}
	if net.ParseIP(host) == nil && !postgresHostnameRE.MatchString(host) {
		return "", errors.New("RADAR_POSTGRES_HOST must be a hostname or IP address without a port")
	}
	if port == "" {
		port = "5432"
	}
	if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
		return "", errors.New("RADAR_POSTGRES_PORT must be an integer from 1 to 65535")
	}
	if sslmode == "" {
		sslmode = "require"
	}
	switch sslmode {
	case "disable", "allow", "prefer", "require", "verify-ca", "verify-full":
	default:
		return "", errors.New("RADAR_POSTGRES_SSLMODE must be disable, allow, prefer, require, verify-ca or verify-full")
	}
	u := url.URL{
		Scheme:   "postgres",
		User:     url.UserPassword(user, password),
		Host:     net.JoinHostPort(host, port),
		Path:     "/" + database,
		RawPath:  "/" + url.PathEscape(database),
		RawQuery: url.Values{"sslmode": {sslmode}}.Encode(),
	}
	return u.String(), nil
}

const (
	aliyunAccessKeyIDEnv     = "RADAR_ALIYUN_ACCESS_KEY_ID"
	aliyunAccessKeySecretEnv = "RADAR_ALIYUN_ACCESS_KEY_SECRET"
)

type aliyunCredentials struct {
	AccessKeyID     string
	AccessKeySecret string
}

var aliyunKeyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,256}$`)

func (c aliyunCredentials) available() bool {
	return c.AccessKeyID != "" && c.AccessKeySecret != ""
}

func loadAliyunCredentialsFromEnv() (aliyunCredentials, error) {
	c := aliyunCredentials{
		AccessKeyID:     os.Getenv(aliyunAccessKeyIDEnv),
		AccessKeySecret: os.Getenv(aliyunAccessKeySecretEnv),
	}
	if c == (aliyunCredentials{}) {
		return c, nil
	}
	if !aliyunKeyPattern.MatchString(c.AccessKeyID) || !aliyunKeyPattern.MatchString(c.AccessKeySecret) {
		return aliyunCredentials{}, fmt.Errorf("%s and %s must both contain valid Aliyun AccessKey values", aliyunAccessKeyIDEnv, aliyunAccessKeySecretEnv)
	}
	return c, nil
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
	TimelineID            string `json:"-"`
	Removing              bool   `json:"-"`
	Name                  string `json:"name"`
	Kubeconfig            string `json:"kubeconfig,omitempty"`
	Context               string `json:"context,omitempty"`
	PrometheusURL         string `json:"prometheusUrl,omitempty"`
	PrometheusHeader      string `json:"prometheusHeader,omitempty"`
	PrometheusUseGlobalAK bool   `json:"prometheusUseGlobalAK,omitempty"`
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

var (
	aliyunARMSPrometheusHost = regexp.MustCompile(`^[a-z][a-z0-9-]*\.arms\.aliyuncs\.com$`)
	aliyunSLSPrometheusHost  = regexp.MustCompile(`^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.log\.aliyuncs\.com$`)
	aliyunSLSMetricstore     = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)
)

func isAliyunPrometheusEndpoint(u *url.URL) bool {
	host, port, path := u.Hostname(), u.Port(), u.EscapedPath()
	if aliyunARMSPrometheusHost.MatchString(host) {
		return (port == "" || port == "443" || port == "9443") && strings.HasPrefix(path, "/api/v1/prometheus/")
	}
	if port != "" && port != "443" {
		return false
	}
	match := aliyunSLSPrometheusHost.FindStringSubmatch(host)
	if match == nil {
		return false
	}
	// SLS 查询根地址中的项目名必须与域名一致；拒绝额外路径和转义分隔符。
	metricstore, ok := strings.CutPrefix(strings.TrimSuffix(path, "/"), "/prometheus/"+match[1]+"/")
	return ok && aliyunSLSMetricstore.MatchString(metricstore)
}

func (c *Config) validatePrometheusConnection(rec ClusterRecord) error {
	if err := validatePrometheus(rec.PrometheusURL, rec.PrometheusHeader); err != nil || !rec.PrometheusUseGlobalAK {
		return err
	}
	if rec.PrometheusHeader != "" {
		return errors.New("Choose the global AccessKey or a local Prometheus credential, not both.")
	}
	if !c.aliyun.available() {
		return errors.New("No global Aliyun AccessKey is configured on the gateway.")
	}
	u, err := url.Parse(rec.PrometheusURL)
	if err != nil || u.Scheme != "https" || u.User != nil ||
		u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || !isAliyunPrometheusEndpoint(u) {
		return errors.New("The global AccessKey requires an official Aliyun Prometheus HTTPS API URL.")
	}
	return nil
}

// 共享密钥仅用于经过约束的查询端点，不写回集群记录或 Helm 配置。
func (c *Config) prometheusAuthorization(rec ClusterRecord) string {
	if !rec.PrometheusUseGlobalAK {
		return rec.PrometheusHeader
	}
	if c.validatePrometheusConnection(rec) != nil {
		return ""
	}
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(c.aliyun.AccessKeyID+":"+c.aliyun.AccessKeySecret))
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
