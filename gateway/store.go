package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib" // same driver as Radar's timeline store
)

// clusterRepo is the persistence seam the supervisor works against. The
// production implementation is PostgreSQL; tests use an in-memory fake.
type clusterRepo interface {
	ListClusters() ([]ClusterRecord, error)
	AddCluster(rec ClusterRecord) error
	UpdateCluster(rec ClusterRecord) error
	MarkClusterRemoving(name string) error
	DeleteCluster(name string) error

	// Super admins gate cluster adoption/removal and admin management, and
	// are granted cluster-admin in every adopted cluster (admin_rbac.go).
	ListAdmins() ([]string, error)
	IsAdmin(username string) (bool, error)
	AddAdmin(username string) error
	RemoveAdmin(username string) error

	// User–project–namespace grants (store_grants.go): the desired state the
	// gateway reconciles into per-namespace RoleBindings (grants_rbac.go).
	// Projects are cluster-scoped: a project lives in exactly one adopted
	// cluster and its members reach its namespaces at their own role.
	RecordLogin(username string, groups []string, desired map[[2]string]string) (bool, error)
	IdentityGroups(username string) ([]string, error)
	DeleteUser(actor, username string) error
	SetUserDisabled(username string, disabled bool) error
	ListUsers() ([]KnownUser, error)
	ListProjects() ([]Project, error)
	CreateProject(cluster, name, description string) error
	DeleteProject(cluster, name string) error
	ListProjectMembers(cluster, project string) ([]ProjectMember, error)
	SetProjectMember(cluster, project, username, role, source string) error
	RemoveProjectMember(cluster, project, username string) error
	ListProjectNamespaces(cluster, project string) ([]string, error)
	SetProjectNamespace(cluster, project, namespace string) error
	RemoveProjectNamespace(cluster, project, namespace string) error
	ListUserNamespaces(username string) ([]NamespaceGrant, error)
	SetUserNamespace(username, cluster, namespace, role string) error
	RemoveUserNamespace(username, cluster, namespace string) error
	EffectiveGrants(cluster string) ([]EffectiveGrant, error)
	ProjectOpsNamespaces(ctx context.Context, cluster, username string) (map[string]bool, error)
	UserClusters(username string) ([]string, error)
	GrantsFingerprint() (string, error)

	// Namespace quota expansion requests (store_quota.go): users ask, super
	// admins review, approval writes the ResourceQuota via the gateway's own
	// kubeconfig. Rows are the audit trail and are never fingerprinted into
	// RBAC reconciliation — they grant nothing by themselves.
	CreateQuotaRequest(req QuotaRequest) (QuotaRequest, error)
	ListQuotaRequests(requester string) ([]QuotaRequest, error)
	GetQuotaRequest(id int64) (QuotaRequest, error)
	ReviewQuotaRequest(id int64, status, reviewer, comment, applyError string) error
	CancelQuotaRequest(id int64, username string, isAdmin bool) error

	// Production write approvals (store_apply_requests.go): Tier-1 writes to
	// dual-confirmation production clusters are recorded verbatim at the
	// proxy boundary and replayed by a different authorized user on approval.
	// Rows are the audit trail: who asked, who decided, what was replayed.
	CreateApplyRequest(req ApplyRequest) (ApplyRequest, error)
	ListApplyRequests(requester string) ([]ApplyRequest, error)
	GetApplyRequest(id int64) (ApplyRequest, error)
	DecideApplyRequest(id int64, status, reviewer, comment string) error
	FinishApplyRequest(id int64, status, applyError string) error
	CancelApplyRequest(id int64, username string, isAdmin bool) error

	// Personal access tokens (store_tokens.go): long-lived bearer credentials
	// for API/MCP clients, resolved back to the issuing user on the data plane.
	// Rows are revocable state — deleting one kills the credential immediately.
	CreateToken(username, name string, expiresAt time.Time) (APIToken, string, error)
	ListTokens(username string) ([]APIToken, error)
	DeleteToken(id, username string) error
	TokenByHash(hash string) (APIToken, error)
	TouchToken(hash string) error

	// Gateway-wide ACR connection (store_acr.go): one JSON blob in
	// radar_mc_state; the zero config means "not configured".
	GetACRConfig() (acrConfig, error)
	SetACRConfig(cfg acrConfig) error
	DeleteACRConfig() error

	GetACKAgentConfig(ctx context.Context, cluster string) (ackAgentConfig, error)
	SetACKAgentConfig(ctx context.Context, cluster string, cfg ackAgentConfig) error
	DeleteACKAgentConfig(ctx context.Context, cluster string) error
	CreateACKInvestigationIndex(ctx context.Context, row ackInvestigationIndex) error
	ClaimACKInvestigationTurn(ctx context.Context, row ackInvestigationIndex, nextTurn int, at time.Time) (bool, error)
	UpdateACKInvestigationIndex(ctx context.Context, id, status string, at time.Time) error
	ListACKInvestigationIndexes(ctx context.Context, owner, instance, backend, id string, since time.Time) ([]ackInvestigationIndex, error)

	// Per-cluster child launch parameter overrides (store_childparams.go):
	// the whitelisted catalog in childparams.go decides which keys exist;
	// only non-empty overrides are stored, absent = catalog default.
	ListClusterParams(cluster string) (map[string]string, error)
	SetClusterParams(cluster string, params map[string]string) error
}

// errLastAdmin guards against locking everyone out: the admin table must
// never become empty once bootstrapped.
var errLastAdmin = errors.New("cannot remove the last super admin")

// pgStore keeps cluster membership in the same PostgreSQL database the
// children use for their timelines. One database, two concerns:
//
//	radar_mc_clusters / radar_mc_state / radar_mc_admins — gateway-owned (this file)
//	radar_timeline_*                                     — child-owned (internal/timeline)
type pgStore struct {
	db *sql.DB
}

func openClusterStore(dsn string) (*pgStore, error) {
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, fmt.Errorf("postgres: %w", err)
	}
	db.SetMaxOpenConns(4)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, fmt.Errorf("postgres ping: %w", err)
	}
	s := &pgStore{db: db}
	if err := s.migrate(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *pgStore) migrate(ctx context.Context) error {
	// Legacy global projects → cluster-scoped projects, before the idempotent
	// CREATEs below (they must see the new shape, not the old one).
	if err := s.migrateClusterScopedProjects(ctx); err != nil {
		return err
	}
	for _, stmt := range []string{
		`CREATE TABLE IF NOT EXISTS radar_mc_clusters (
			name       TEXT PRIMARY KEY,
			timeline_id TEXT NOT NULL UNIQUE,
			removing BOOLEAN NOT NULL DEFAULT false,
			kubeconfig TEXT NOT NULL,
			context    TEXT NOT NULL DEFAULT '',
			created_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)`,
		// Optional manual Prometheus connection per cluster; empty URL keeps
		// the child's auto-discovery. Added after the fact for existing stores.
		`ALTER TABLE radar_mc_clusters ADD COLUMN IF NOT EXISTS prometheus_url TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE radar_mc_clusters ADD COLUMN IF NOT EXISTS prometheus_header TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE radar_mc_clusters ADD COLUMN IF NOT EXISTS prometheus_use_global_ak BOOLEAN NOT NULL DEFAULT false`,
		// Operator trust assertions about the metrics backend (config.go):
		// mutually exclusive scope overrides passed to the child at spawn.
		`ALTER TABLE radar_mc_clusters ADD COLUMN IF NOT EXISTS prometheus_single_cluster BOOLEAN NOT NULL DEFAULT FALSE`,
		`ALTER TABLE radar_mc_clusters ADD COLUMN IF NOT EXISTS prometheus_cluster_label TEXT NOT NULL DEFAULT ''`,
		// Production write protection (gateway_apply_requests.go): gateway-side
		// flags, never part of the child's launch configuration.
		`ALTER TABLE radar_mc_clusters ADD COLUMN IF NOT EXISTS production BOOLEAN NOT NULL DEFAULT FALSE`,
		`ALTER TABLE radar_mc_clusters ADD COLUMN IF NOT EXISTS confirm_policy TEXT NOT NULL DEFAULT ''`,
		// Per-cluster ops PodSecurity gate exemption (config.go OpsPSAExempt).
		// Default FALSE keeps the gate enforced for existing and new clusters;
		// only an explicit super-admin opt-in relaxes it. Gateway-side state.
		`ALTER TABLE radar_mc_clusters ADD COLUMN IF NOT EXISTS ops_psa_exempt BOOLEAN NOT NULL DEFAULT FALSE`,
		`ALTER TABLE radar_mc_clusters ADD COLUMN IF NOT EXISTS ack_agent_config JSONB`,
		// Per-cluster child launch parameter overrides (childparams.go).
		// Only whitelisted keys with non-empty values land here; cluster
		// removal cascades the rows.
		`CREATE TABLE IF NOT EXISTS radar_mc_cluster_params (
			cluster TEXT NOT NULL REFERENCES radar_mc_clusters(name) ON DELETE CASCADE,
			key     TEXT NOT NULL,
			value   TEXT NOT NULL,
			PRIMARY KEY (cluster, key)
		)`,
		`CREATE TABLE IF NOT EXISTS radar_mc_state (
			key   TEXT PRIMARY KEY,
			value TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS radar_mc_admins (
			username   TEXT PRIMARY KEY,
			created_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)`,
		// User–project–namespace authorization (store_grants.go). Users are
		// registered on first login (or pre-provisioned by an admin); projects
		// live inside one adopted cluster and group users at a role. Roles
		// live on users only (member role / direct grant role); a project's
		// namespace association is pure scope. Cluster removal cascades the
		// cluster's projects; project removal cascades its members and
		// namespaces.
		`CREATE TABLE IF NOT EXISTS radar_mc_users (
			username      TEXT PRIMARY KEY,
			created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
			last_login_at TIMESTAMPTZ,
			identity_groups JSONB,
			disabled BOOLEAN NOT NULL DEFAULT false
		)`,
		`CREATE TABLE IF NOT EXISTS radar_mc_ack_investigations (
			id          TEXT PRIMARY KEY,
			owner_name  TEXT NOT NULL REFERENCES radar_mc_users(username) ON DELETE CASCADE,
			timeline_id TEXT NOT NULL REFERENCES radar_mc_clusters(timeline_id) ON DELETE CASCADE,
			instance    TEXT NOT NULL,
			backend     TEXT NOT NULL,
			kind        TEXT NOT NULL,
			api_group   TEXT NOT NULL,
			api_version TEXT NOT NULL,
			resource    TEXT NOT NULL,
			namespace   TEXT NOT NULL,
			name        TEXT NOT NULL,
			status      TEXT NOT NULL,
			created_at  TIMESTAMPTZ NOT NULL,
			updated_at  TIMESTAMPTZ NOT NULL
		)`,
		`ALTER TABLE radar_mc_ack_investigations ADD COLUMN IF NOT EXISTS turns INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE radar_mc_ack_investigations ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'chat'`,
		`ALTER TABLE radar_mc_ack_investigations ADD COLUMN IF NOT EXISTS opening_question BOOLEAN NOT NULL DEFAULT FALSE`,
		`CREATE INDEX IF NOT EXISTS radar_mc_ack_owner_idx ON radar_mc_ack_investigations (owner_name, timeline_id, updated_at DESC, id DESC)`,
		`CREATE INDEX IF NOT EXISTS radar_mc_ack_expiry_idx ON radar_mc_ack_investigations (updated_at)`,
		`CREATE TABLE IF NOT EXISTS radar_mc_projects (
			cluster     TEXT NOT NULL REFERENCES radar_mc_clusters(name) ON DELETE CASCADE,
			name        TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
			PRIMARY KEY (cluster, name)
		)`,
		`CREATE TABLE IF NOT EXISTS radar_mc_project_members (
			cluster  TEXT NOT NULL,
			project  TEXT NOT NULL,
			username TEXT NOT NULL,
			role     TEXT NOT NULL CHECK (role IN ('readonly','ops')),
			source   TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','sso')),
			PRIMARY KEY (cluster, project, username),
			FOREIGN KEY (cluster, project) REFERENCES radar_mc_projects(cluster, name) ON DELETE CASCADE
		)`,
		`CREATE TABLE IF NOT EXISTS radar_mc_project_namespaces (
			cluster   TEXT NOT NULL,
			project   TEXT NOT NULL,
			namespace TEXT NOT NULL,
			PRIMARY KEY (cluster, project, namespace),
			FOREIGN KEY (cluster, project) REFERENCES radar_mc_projects(cluster, name) ON DELETE CASCADE
		)`,
		`CREATE TABLE IF NOT EXISTS radar_mc_user_namespaces (
			username  TEXT NOT NULL,
			cluster   TEXT NOT NULL REFERENCES radar_mc_clusters(name) ON DELETE CASCADE,
			namespace TEXT NOT NULL,
			role      TEXT NOT NULL CHECK (role IN ('readonly','ops')),
			PRIMARY KEY (username, cluster, namespace)
		)`,
		// Quota expansion workflow (store_quota.go). Cluster removal cascades
		// its requests; the partial unique index keeps at most one pending ask
		// per (cluster, namespace, quota_name) so repeated clicks don't queue
		// duplicates for the reviewer.
		`CREATE TABLE IF NOT EXISTS radar_mc_quota_requests (
			id             BIGSERIAL PRIMARY KEY,
			cluster        TEXT NOT NULL REFERENCES radar_mc_clusters(name) ON DELETE CASCADE,
			namespace      TEXT NOT NULL,
			quota_name     TEXT NOT NULL,
			requester      TEXT NOT NULL,
			hard           TEXT NOT NULL,
			reason         TEXT NOT NULL DEFAULT '',
			status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied','rejected','failed','cancelled')),
			reviewer       TEXT NOT NULL DEFAULT '',
			review_comment TEXT NOT NULL DEFAULT '',
			apply_error    TEXT NOT NULL DEFAULT '',
			created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
			reviewed_at    TIMESTAMPTZ
		)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS radar_mc_quota_requests_one_pending
			ON radar_mc_quota_requests (cluster, namespace, quota_name) WHERE status = 'pending'`,
		// Production write approvals (store_apply_requests.go). The request is
		// stored verbatim (method/path/query/body) so approval can replay it
		// byte-for-byte as the requester. The partial unique index keeps one
		// pending row per identical ask, so repeated clicks reuse the same
		// approval instead of queueing duplicates. Cluster removal cascades.
		`CREATE TABLE IF NOT EXISTS radar_mc_apply_requests (
			id             BIGSERIAL PRIMARY KEY,
			cluster        TEXT NOT NULL REFERENCES radar_mc_clusters(name) ON DELETE CASCADE,
			requester      TEXT NOT NULL,
			method         TEXT NOT NULL,
			path           TEXT NOT NULL,
			query          TEXT NOT NULL DEFAULT '',
			content_type   TEXT NOT NULL DEFAULT '',
			body           TEXT NOT NULL DEFAULT '',
			body_hash      TEXT NOT NULL,
			namespaces     TEXT NOT NULL DEFAULT '[]',
			summary        TEXT NOT NULL DEFAULT '',
			status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','executing','applied','rejected','failed','unknown','cancelled')),
			reviewer       TEXT NOT NULL DEFAULT '',
			review_comment TEXT NOT NULL DEFAULT '',
			apply_error    TEXT NOT NULL DEFAULT '',
			created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
			reviewed_at    TIMESTAMPTZ
		)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS radar_mc_apply_requests_one_pending
			ON radar_mc_apply_requests (cluster, requester, method, path, query, body_hash) WHERE status = 'pending'`,
		// Personal access tokens (store_tokens.go). Only the SHA-256 hash is
		// stored; id is the hash's first 12 hex chars, the public handle for
		// list/revoke.
		`CREATE TABLE IF NOT EXISTS radar_mc_tokens (
			token_hash   TEXT PRIMARY KEY,
			id           TEXT NOT NULL UNIQUE,
			username     TEXT NOT NULL,
			name         TEXT NOT NULL,
			created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
			expires_at   TIMESTAMPTZ NOT NULL,
			last_used_at TIMESTAMPTZ
		)`,
		`CREATE INDEX IF NOT EXISTS radar_mc_tokens_username ON radar_mc_tokens (username)`,
	} {
		if _, err := s.db.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("postgres migrate: %w", err)
		}
	}
	return nil
}

func (s *pgStore) Close() error { return s.db.Close() }

// migrateClusterScopedProjects splits legacy global projects into one
// project per (cluster, name): every cluster a project was associated with
// gets its own copy of the project and its members. Legacy projects without
// any namespace association have no cluster to land in and are dropped
// (logged). Runs once, in a transaction, only when the old shape is detected.
func (s *pgStore) migrateClusterScopedProjects(ctx context.Context) error {
	var exists bool
	if err := s.db.QueryRowContext(ctx, `SELECT to_regclass('radar_mc_projects') IS NOT NULL`).Scan(&exists); err != nil {
		return fmt.Errorf("postgres migrate: %w", err)
	}
	if !exists {
		return nil // fresh install — the CREATEs below build the new shape
	}
	var scoped bool
	if err := s.db.QueryRowContext(ctx,
		`SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name = 'radar_mc_projects' AND column_name = 'cluster')`).Scan(&scoped); err != nil {
		return fmt.Errorf("postgres migrate: %w", err)
	}
	if scoped {
		return nil // already cluster-scoped
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, stmt := range []string{
		`ALTER TABLE radar_mc_project_members RENAME TO radar_mc_project_members_legacy`,
		`ALTER TABLE radar_mc_project_namespaces RENAME TO radar_mc_project_namespaces_legacy`,
		`ALTER TABLE radar_mc_projects RENAME TO radar_mc_projects_legacy`,
		`CREATE TABLE radar_mc_projects (
			cluster     TEXT NOT NULL REFERENCES radar_mc_clusters(name) ON DELETE CASCADE,
			name        TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
			PRIMARY KEY (cluster, name)
		)`,
		`CREATE TABLE radar_mc_project_members (
			cluster  TEXT NOT NULL,
			project  TEXT NOT NULL,
			username TEXT NOT NULL,
			role     TEXT NOT NULL CHECK (role IN ('readonly','ops')),
			source   TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','sso')),
			PRIMARY KEY (cluster, project, username),
			FOREIGN KEY (cluster, project) REFERENCES radar_mc_projects(cluster, name) ON DELETE CASCADE
		)`,
		`CREATE TABLE radar_mc_project_namespaces (
			cluster   TEXT NOT NULL,
			project   TEXT NOT NULL,
			namespace TEXT NOT NULL,
			PRIMARY KEY (cluster, project, namespace),
			FOREIGN KEY (cluster, project) REFERENCES radar_mc_projects(cluster, name) ON DELETE CASCADE
		)`,
		// One project copy per associated cluster; members follow each copy.
		`INSERT INTO radar_mc_projects (cluster, name, description, created_at)
		 SELECT DISTINCT pn.cluster, p.name, p.description, p.created_at
		 FROM radar_mc_projects_legacy p
		 JOIN radar_mc_project_namespaces_legacy pn ON pn.project = p.name`,
		`INSERT INTO radar_mc_project_members (cluster, project, username, role, source)
		 SELECT DISTINCT pn.cluster, m.project, m.username, m.role, m.source
		 FROM radar_mc_project_members_legacy m
		 JOIN radar_mc_project_namespaces_legacy pn ON pn.project = m.project`,
		`INSERT INTO radar_mc_project_namespaces (cluster, project, namespace)
		 SELECT cluster, project, namespace FROM radar_mc_project_namespaces_legacy`,
		`DROP TABLE radar_mc_project_members_legacy`,
		`DROP TABLE radar_mc_project_namespaces_legacy`,
		`DROP TABLE radar_mc_projects_legacy`,
	} {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("postgres migrate cluster-scoped projects: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	log.Printf("[multicluster] migrated global projects to cluster-scoped projects (projects without namespace associations were dropped)")
	return nil
}

func (s *pgStore) ListClusters() ([]ClusterRecord, error) {
	rows, err := s.db.Query(`SELECT name, timeline_id, removing, kubeconfig, context, prometheus_url, prometheus_header, prometheus_single_cluster, prometheus_cluster_label, created_at, production, confirm_policy, ops_psa_exempt, prometheus_use_global_ak FROM radar_mc_clusters ORDER BY created_at, name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ClusterRecord
	for rows.Next() {
		var rec ClusterRecord
		if err := rows.Scan(&rec.Name, &rec.TimelineID, &rec.Removing, &rec.Kubeconfig, &rec.Context, &rec.PrometheusURL, &rec.PrometheusHeader, &rec.PrometheusSingleCluster, &rec.PrometheusClusterLabel, &rec.CreatedAt, &rec.Production, &rec.ConfirmPolicy, &rec.OpsPSAExempt, &rec.PrometheusUseGlobalAK); err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

func (s *pgStore) AddCluster(rec ClusterRecord) error {
	_, err := s.db.Exec(
		`INSERT INTO radar_mc_clusters (name, kubeconfig, context, prometheus_url, prometheus_header, prometheus_single_cluster, prometheus_cluster_label, production, confirm_policy, ops_psa_exempt, timeline_id, prometheus_use_global_ak) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
		rec.Name, rec.Kubeconfig, rec.Context, rec.PrometheusURL, rec.PrometheusHeader, rec.PrometheusSingleCluster, rec.PrometheusClusterLabel, rec.Production, rec.ConfirmPolicy, rec.OpsPSAExempt, rec.TimelineID, rec.PrometheusUseGlobalAK)
	if err != nil {
		return err // unique violation surfaces as "duplicate key" — mapped to 409 by the API
	}
	return nil
}

// UpdateCluster replaces the mutable fields of an existing record (the
// kubeconfig credential, context, the Prometheus connection and the
// production write-protection flags). sql.ErrNoRows means unknown cluster.
func (s *pgStore) UpdateCluster(rec ClusterRecord) error {
	res, err := s.db.Exec(
		`UPDATE radar_mc_clusters SET context = $2, prometheus_url = $3, prometheus_header = $4, production = $5, confirm_policy = $6, kubeconfig = $7, prometheus_single_cluster = $8, prometheus_cluster_label = $9, ops_psa_exempt = $10, prometheus_use_global_ak = $11 WHERE name = $1 AND NOT removing`,
		rec.Name, rec.Context, rec.PrometheusURL, rec.PrometheusHeader, rec.Production, rec.ConfirmPolicy, rec.Kubeconfig, rec.PrometheusSingleCluster, rec.PrometheusClusterLabel, rec.OpsPSAExempt, rec.PrometheusUseGlobalAK)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

func (s *pgStore) MarkClusterRemoving(name string) error {
	_, err := s.db.Exec(`UPDATE radar_mc_clusters SET removing = true WHERE name = $1`, name)
	return err
}

func (s *pgStore) DeleteCluster(name string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var id string
	err = tx.QueryRowContext(ctx, `SELECT timeline_id FROM radar_mc_clusters WHERE name = $1 FOR UPDATE`, name).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	schema, err := timelineSchema(id)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DROP SCHEMA IF EXISTS `+schema+` CASCADE`); err != nil {
		return fmt.Errorf("cleanup timeline: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM radar_mc_clusters WHERE name = $1`, name); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *pgStore) ListAdmins() ([]string, error) {
	rows, err := s.db.Query(`SELECT username FROM radar_mc_admins ORDER BY created_at, username`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		out = append(out, name)
	}
	return out, rows.Err()
}

func (s *pgStore) IsAdmin(username string) (bool, error) {
	var exists bool
	err := s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM radar_mc_admins WHERE username = $1)`, username).Scan(&exists)
	return exists, err
}

func (s *pgStore) AddAdmin(username string) error {
	_, err := s.db.Exec(`INSERT INTO radar_mc_admins (username) VALUES ($1)`, username)
	return err // unique violation surfaces as "duplicate key" — mapped to 409 by the API
}

// RemoveAdmin deletes one admin, refusing to empty the table. Row locks
// serialize concurrent removals so two of them can't together drop the last
// two admins. sql.ErrNoRows means the username was never registered.
func (s *pgStore) RemoveAdmin(username string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := removeAdminTx(tx, username); err != nil {
		return err
	}
	return tx.Commit()
}

func removeAdminTx(tx *sql.Tx, username string) error {
	rows, err := tx.Query(`SELECT username FROM radar_mc_admins ORDER BY username FOR UPDATE`)
	if err != nil {
		return err
	}
	var names []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			return err
		}
		names = append(names, name)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	found := false
	for _, name := range names {
		if name == username {
			found = true
			break
		}
	}
	if !found {
		return sql.ErrNoRows
	}
	if len(names) == 1 {
		return errLastAdmin
	}
	_, err = tx.Exec(`DELETE FROM radar_mc_admins WHERE username = $1`, username)
	return err
}

// loadOrCreateSecret returns the persisted gateway session secret, generating
// and storing one on first use. Keeping it in the database means restarts
// don't log everyone out and no secret flag is required.
func (s *pgStore) loadOrCreateSecret() (string, error) {
	var secret string
	err := s.db.QueryRow(`SELECT value FROM radar_mc_state WHERE key = 'auth_secret'`).Scan(&secret)
	if err == nil && secret != "" {
		return secret, nil
	}
	if err != nil && err != sql.ErrNoRows {
		return "", err
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	secret = hex.EncodeToString(buf)
	if _, err := s.db.Exec(
		`INSERT INTO radar_mc_state (key, value) VALUES ('auth_secret', $1) ON CONFLICT (key) DO NOTHING`, secret); err != nil {
		return "", err
	}
	// A concurrent first boot may have won the insert; read back the winner.
	if err := s.db.QueryRow(`SELECT value FROM radar_mc_state WHERE key = 'auth_secret'`).Scan(&secret); err != nil {
		return "", err
	}
	return secret, nil
}

func newTimelineID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

func timelineSchema(id string) (string, error) {
	raw, err := hex.DecodeString(id)
	if err != nil || len(raw) != 16 || hex.EncodeToString(raw) != id {
		return "", errors.New("invalid Timeline ID")
	}
	return "radar_tl_" + id, nil
}

func (s *pgStore) ensureTimelineSchema(schema string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_, err := s.db.ExecContext(ctx, `CREATE SCHEMA IF NOT EXISTS `+schema)
	return err
}
