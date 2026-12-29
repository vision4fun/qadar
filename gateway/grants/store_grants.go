package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
)

// The user–project–namespace authorization model. Projects live inside one
// adopted cluster, group users at a role (readonly/ops) and associate
// namespaces of that cluster; individual users can also hold direct
// (cluster, namespace) grants at a role. Roles live on users only — a
// project's namespace association carries no role and never caps a member.
// The gateway reconciles the effective grants into per-namespace RoleBindings
// (grants_rbac.go); children enforce them with their unchanged
// SAR/impersonation model.
const (
	roleReadonly = "readonly" // ClusterRole view: read workloads/config, no Secrets
	roleOps      = "ops"      // ClusterRole edit: read-write incl. Secrets, no RBAC/quota changes

	sourceManual = "manual" // granted through the management API/CLI
	sourceSSO    = "sso"    // derived from OIDC groups; reconciled on login
)

// validRole reports whether r is one of the two permission tiers.
func validRole(r string) bool { return r == roleReadonly || r == roleOps }

// Project is a named group of users inside one adopted cluster.
type Project struct {
	Cluster     string `json:"cluster"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// ProjectMember is one user's membership in a project. Source distinguishes
// manual grants (never touched by SSO reconciliation) from group-derived ones.
type ProjectMember struct {
	Cluster  string `json:"cluster"`
	Project  string `json:"project"`
	Username string `json:"username"`
	Role     string `json:"role"`
	Source   string `json:"source"`
}

// NamespaceGrant is a direct user → namespace grant at a given role.
type NamespaceGrant struct {
	Cluster   string `json:"cluster"`
	Namespace string `json:"namespace"`
	Role      string `json:"role"`
}

// EffectiveGrant is the resolved permission of one user on one namespace:
// the highest role across every project membership and direct grant.
// Super admins are excluded — their reach comes from cluster-admin.
// Gated is an API-only annotation (never set by the SQL resolution or the
// RBAC sync): true when an ops grant's namespace refuses ops via the PSA
// gate, so the grant currently falls back to read-only. The UI warns on it.
type EffectiveGrant struct {
	Username  string `json:"username"`
	Cluster   string `json:"cluster"`
	Namespace string `json:"namespace"`
	Role      string `json:"role"`
	Gated     bool   `json:"gated,omitempty"`
}

// KnownUser is one user the gateway knows about: registered at login or
// pre-provisioned through an admin/member/grant row. LastLogin is RFC3339,
// empty until the user's first login.
type KnownUser struct {
	Username  string `json:"username"`
	LastLogin string `json:"lastLogin,omitempty"`
}

// ListUsers unions every username the gateway has seen — logins, admins,
// project members and direct grants — so pre-provisioned users show up
// before their first login.
func (s *pgStore) ListUsers() ([]KnownUser, error) {
	rows, err := s.db.Query(`
		SELECT names.username, u.last_login_at
		FROM (
			SELECT username FROM radar_mc_users
			UNION SELECT username FROM radar_mc_admins
			UNION SELECT username FROM radar_mc_project_members
			UNION SELECT username FROM radar_mc_user_namespaces
		) names
		LEFT JOIN radar_mc_users u ON u.username = names.username
		ORDER BY names.username`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []KnownUser{}
	for rows.Next() {
		var u KnownUser
		var last sql.NullTime
		if err := rows.Scan(&u.Username, &last); err != nil {
			return nil, err
		}
		if last.Valid {
			u.LastLogin = last.Time.Format(time.RFC3339)
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

func (s *pgStore) ListProjects() ([]Project, error) {
	rows, err := s.db.Query(`SELECT cluster, name, description FROM radar_mc_projects ORDER BY cluster, created_at, name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Project{}
	for rows.Next() {
		var p Project
		if err := rows.Scan(&p.Cluster, &p.Name, &p.Description); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *pgStore) CreateProject(cluster, name, description string) error {
	_, err := s.db.Exec(`INSERT INTO radar_mc_projects (cluster, name, description) VALUES ($1, $2, $3)`, cluster, name, description)
	return err // unique violation surfaces as "duplicate key" — mapped to 409 by the API
}

// DeleteProject removes a project; members and namespace grants cascade.
// sql.ErrNoRows means the project never existed.
func (s *pgStore) DeleteProject(cluster, name string) error {
	res, err := s.db.Exec(`DELETE FROM radar_mc_projects WHERE cluster = $1 AND name = $2`, cluster, name)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

func (s *pgStore) ListProjectMembers(cluster, project string) ([]ProjectMember, error) {
	rows, err := s.db.Query(
		`SELECT cluster, project, username, role, source FROM radar_mc_project_members WHERE cluster = $1 AND project = $2 ORDER BY username`, cluster, project)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ProjectMember{}
	for rows.Next() {
		var m ProjectMember
		if err := rows.Scan(&m.Cluster, &m.Project, &m.Username, &m.Role, &m.Source); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// SetProjectMember upserts one membership. An SSO reconcile never clobbers a
// manual row for the same (cluster, project, user) — manual management wins.
func (s *pgStore) SetProjectMember(cluster, project, username, role, source string) error {
	if source == sourceSSO {
		_, err := s.db.Exec(
			`INSERT INTO radar_mc_project_members (cluster, project, username, role, source) VALUES ($1, $2, $3, $4, 'sso')
			 ON CONFLICT (cluster, project, username) DO UPDATE SET role = EXCLUDED.role
			 WHERE radar_mc_project_members.source = 'sso'`, cluster, project, username, role)
		return err
	}
	_, err := s.db.Exec(
		`INSERT INTO radar_mc_project_members (cluster, project, username, role, source) VALUES ($1, $2, $3, $4, 'manual')
		 ON CONFLICT (cluster, project, username) DO UPDATE SET role = EXCLUDED.role, source = 'manual'`, cluster, project, username, role)
	return err
}

func (s *pgStore) RemoveProjectMember(cluster, project, username string) error {
	res, err := s.db.Exec(`DELETE FROM radar_mc_project_members WHERE cluster = $1 AND project = $2 AND username = $3`, cluster, project, username)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// ListProjectNamespaces returns the project's namespace names (the cluster
// is the project's own — associations are pure scope, no role).
func (s *pgStore) ListProjectNamespaces(cluster, project string) ([]string, error) {
	rows, err := s.db.Query(
		`SELECT namespace FROM radar_mc_project_namespaces WHERE cluster = $1 AND project = $2 ORDER BY namespace`, cluster, project)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var ns string
		if err := rows.Scan(&ns); err != nil {
			return nil, err
		}
		out = append(out, ns)
	}
	return out, rows.Err()
}

func (s *pgStore) SetProjectNamespace(cluster, project, namespace string) error {
	_, err := s.db.Exec(
		`INSERT INTO radar_mc_project_namespaces (cluster, project, namespace) VALUES ($1, $2, $3)
		 ON CONFLICT (cluster, project, namespace) DO NOTHING`, cluster, project, namespace)
	return err
}

func (s *pgStore) RemoveProjectNamespace(cluster, project, namespace string) error {
	res, err := s.db.Exec(
		`DELETE FROM radar_mc_project_namespaces WHERE cluster = $1 AND project = $2 AND namespace = $3`, cluster, project, namespace)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

func (s *pgStore) ListUserNamespaces(username string) ([]NamespaceGrant, error) {
	rows, err := s.db.Query(
		`SELECT cluster, namespace, role FROM radar_mc_user_namespaces WHERE username = $1 ORDER BY cluster, namespace`, username)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanNamespaceGrants(rows)
}

func (s *pgStore) SetUserNamespace(username, cluster, namespace, role string) error {
	_, err := s.db.Exec(
		`INSERT INTO radar_mc_user_namespaces (username, cluster, namespace, role) VALUES ($1, $2, $3, $4)
		 ON CONFLICT (username, cluster, namespace) DO UPDATE SET role = EXCLUDED.role`, username, cluster, namespace, role)
	return err
}

func (s *pgStore) RemoveUserNamespace(username, cluster, namespace string) error {
	res, err := s.db.Exec(
		`DELETE FROM radar_mc_user_namespaces WHERE username = $1 AND cluster = $2 AND namespace = $3`, username, cluster, namespace)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

func scanNamespaceGrants(rows *sql.Rows) ([]NamespaceGrant, error) {
	out := []NamespaceGrant{}
	for rows.Next() {
		var g NamespaceGrant
		if err := rows.Scan(&g.Cluster, &g.Namespace, &g.Role); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// EffectiveGrants expands project memberships and direct grants for one
// cluster into per-(user, namespace) permissions. A project hands each
// member exactly the member's role on every associated namespace (the
// association is pure scope, no cap); across sources (several projects,
// direct grants) the HIGHEST role wins (ops > readonly). Super admins are
// excluded: they hold cluster-admin via the synced binding and need no
// namespace-level grants.
func (s *pgStore) EffectiveGrants(cluster string) ([]EffectiveGrant, error) {
	rows, err := s.db.Query(`
		WITH expanded AS (
			SELECT m.username, pn.namespace, m.role
			FROM radar_mc_project_members m
			JOIN radar_mc_project_namespaces pn ON pn.cluster = m.cluster AND pn.project = m.project
			WHERE m.cluster = $1
			UNION ALL
			SELECT un.username, un.namespace, un.role
			FROM radar_mc_user_namespaces un
			WHERE un.cluster = $1
		)
		SELECT e.username, e.namespace,
		       CASE WHEN bool_or(e.role = 'ops') THEN 'ops' ELSE 'readonly' END
		FROM expanded e
		WHERE NOT EXISTS (SELECT 1 FROM radar_mc_admins a WHERE a.username = e.username)
		GROUP BY e.username, e.namespace
		ORDER BY e.username, e.namespace`, cluster)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []EffectiveGrant{}
	for rows.Next() {
		var g EffectiveGrant
		if err := rows.Scan(&g.Username, &g.Namespace, &g.Role); err != nil {
			return nil, err
		}
		g.Cluster = cluster
		out = append(out, g)
	}
	return out, rows.Err()
}

func (s *pgStore) ProjectOpsNamespaces(ctx context.Context, cluster, username string) (map[string]bool, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT DISTINCT pn.namespace
		FROM radar_mc_project_members m
		JOIN radar_mc_project_namespaces pn ON pn.cluster = m.cluster AND pn.project = m.project
		WHERE m.cluster = $1 AND m.username = $2 AND m.role = 'ops'`, cluster, username)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]bool)
	for rows.Next() {
		var ns string
		if err := rows.Scan(&ns); err != nil {
			return nil, err
		}
		out[ns] = true
	}
	return out, rows.Err()
}

// UserClusters lists the clusters where the user holds at least one grant
// (through a project or directly) — the gateway's cluster visibility gate.
func (s *pgStore) UserClusters(username string) ([]string, error) {
	rows, err := s.db.Query(`
		SELECT DISTINCT cluster FROM (
			SELECT m.cluster
			FROM radar_mc_project_members m
			JOIN radar_mc_project_namespaces pn ON pn.cluster = m.cluster AND pn.project = m.project
			WHERE m.username = $1
			UNION
			SELECT cluster FROM radar_mc_user_namespaces WHERE username = $1
		) c ORDER BY cluster`, username)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		out = append(out, name)
	}
	return out, rows.Err()
}

// GrantsFingerprint hashes the full authorization desired state (admins +
// every grant table, canonically ordered). The watch loop compares it each
// tick so out-of-band changes (offline CLI, direct SQL) reconcile without a
// restart. User rows are excluded: last_login churn must not trigger RBAC
// writes.
func (s *pgStore) GrantsFingerprint() (string, error) {
	var b strings.Builder
	admins, err := s.ListAdmins()
	if err != nil {
		return "", err
	}
	sort.Strings(admins)
	fmt.Fprintf(&b, "admins:%s\n", strings.Join(admins, "\x00"))
	for _, q := range []string{
		`SELECT cluster || ':' || name || ':' || description FROM radar_mc_projects ORDER BY cluster, name`,
		`SELECT cluster || ':' || project || ':' || username || ':' || role || ':' || source FROM radar_mc_project_members ORDER BY cluster, project, username`,
		`SELECT cluster || ':' || project || ':' || namespace FROM radar_mc_project_namespaces ORDER BY cluster, project, namespace`,
		`SELECT username || ':' || cluster || ':' || namespace || ':' || role FROM radar_mc_user_namespaces ORDER BY username, cluster, namespace`,
	} {
		rows, err := s.db.Query(q)
		if err != nil {
			return "", err
		}
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				rows.Close()
				return "", err
			}
			b.WriteString(line)
			b.WriteByte('\n')
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return "", err
		}
	}
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:]), nil
}

var errDeleteSelf = errors.New("cannot delete your own account")

func (s *pgStore) DeleteUser(actor, username string) error {
	if actor == username {
		return errDeleteSelf
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// 先移除身份行，再清理登录回调可能写入的成员关系。
	var removed string
	userErr := tx.QueryRow(`DELETE FROM radar_mc_users WHERE username = $1 RETURNING username`, username).Scan(&removed)
	if userErr != nil && !errors.Is(userErr, sql.ErrNoRows) {
		return userErr
	}
	adminErr := removeAdminTx(tx, username)
	if adminErr != nil && !errors.Is(adminErr, sql.ErrNoRows) {
		return adminErr
	}
	found := userErr == nil || adminErr == nil
	for _, statement := range []string{
		`DELETE FROM radar_mc_project_members WHERE username = $1`,
		`DELETE FROM radar_mc_user_namespaces WHERE username = $1`,
		`DELETE FROM radar_mc_tokens WHERE username = $1`,
	} {
		result, err := tx.Exec(statement, username)
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		if err != nil {
			return err
		}
		found = found || count > 0
	}
	if !found {
		return sql.ErrNoRows
	}
	// 取消尚未审批的请求，保留历史记录。
	for _, statement := range []string{
		`UPDATE radar_mc_apply_requests SET status = 'cancelled', reviewer = $2, reviewed_at = now()
		 WHERE requester = $1 AND status = 'pending'`,
		`UPDATE radar_mc_quota_requests SET status = 'cancelled', reviewer = $2, reviewed_at = now()
		 WHERE requester = $1 AND status = 'pending'`,
	} {
		if _, err := tx.Exec(statement, username, actor); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// RecordLogin 在同一事务更新权威身份与自动成员关系。用户行串行化同一账号的
// 登录和停用操作；nil desired 表示只更新身份，冻结已有 SSO 成员关系。
func (s *pgStore) RecordLogin(username string, groups []string, desired map[[2]string]string) (bool, error) {
	if groups == nil {
		groups = []string{}
	}
	encoded, err := json.Marshal(groups)
	if err != nil {
		return false, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	var active string
	err = tx.QueryRow(`INSERT INTO radar_mc_users (username, last_login_at, identity_groups)
		VALUES ($1, now(), $2::jsonb)
		ON CONFLICT (username) DO UPDATE SET last_login_at = now(), identity_groups = EXCLUDED.identity_groups
		WHERE NOT radar_mc_users.disabled RETURNING username`, username, string(encoded)).Scan(&active)
	if err != nil {
		return false, err
	}
	if desired == nil {
		return false, tx.Commit()
	}

	type membership struct {
		Cluster string `json:"cluster"`
		Project string `json:"project"`
		Role    string `json:"role"`
	}
	wanted := make([]membership, 0, len(desired))
	for key, role := range desired {
		wanted = append(wanted, membership{key[0], key[1], role})
	}
	wantJSON, err := json.Marshal(wanted)
	if err != nil {
		return false, err
	}
	if _, err := tx.Exec(`INSERT INTO radar_mc_projects (cluster, name, description)
		SELECT w.cluster, w.project, 'auto-created from SSO group'
		FROM jsonb_to_recordset($1::jsonb) AS w(cluster text, project text, role text)
		JOIN radar_mc_clusters c ON c.name = w.cluster AND NOT c.removing
		ORDER BY w.cluster, w.project ON CONFLICT (cluster, name) DO NOTHING`, string(wantJSON)); err != nil {
		return false, err
	}
	removed, err := tx.Exec(`DELETE FROM radar_mc_project_members m
		WHERE m.username = $1 AND m.source = 'sso' AND NOT EXISTS (
			SELECT 1 FROM jsonb_to_recordset($2::jsonb) AS w(cluster text, project text, role text)
			JOIN radar_mc_clusters c ON c.name = w.cluster AND NOT c.removing
			WHERE w.cluster = m.cluster AND w.project = m.project
		)`, username, string(wantJSON))
	if err != nil {
		return false, err
	}
	written, err := tx.Exec(`INSERT INTO radar_mc_project_members (cluster, project, username, role, source)
		SELECT w.cluster, w.project, $1, w.role, 'sso'
		FROM jsonb_to_recordset($2::jsonb) AS w(cluster text, project text, role text)
		JOIN radar_mc_projects p ON p.cluster = w.cluster AND p.name = w.project
		JOIN radar_mc_clusters c ON c.name = w.cluster AND NOT c.removing
		ORDER BY w.cluster, w.project
		ON CONFLICT (cluster, project, username) DO UPDATE SET role = EXCLUDED.role
		WHERE radar_mc_project_members.source = 'sso' AND radar_mc_project_members.role <> EXCLUDED.role`, username, string(wantJSON))
	if err != nil {
		return false, err
	}
	deleted, err := removed.RowsAffected()
	if err != nil {
		return false, err
	}
	updated, err := written.RowsAffected()
	if err != nil {
		return false, err
	}
	return deleted+updated > 0, tx.Commit()
}

func (s *pgStore) IdentityGroups(username string) ([]string, error) {
	var raw []byte
	if err := s.db.QueryRow(`SELECT identity_groups FROM radar_mc_users
		WHERE username = $1 AND NOT disabled AND identity_groups IS NOT NULL`, username).Scan(&raw); err != nil {
		return nil, err
	}
	var groups []string
	if err := json.Unmarshal(raw, &groups); err != nil {
		return nil, err
	}
	return groups, nil
}

func (s *pgStore) SetUserDisabled(username string, disabled bool) error {
	_, err := s.db.Exec(`INSERT INTO radar_mc_users (username, disabled) VALUES ($1, $2)
		ON CONFLICT (username) DO UPDATE SET disabled = EXCLUDED.disabled`, username, disabled)
	return err
}
