package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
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
type EffectiveGrant struct {
	Username  string `json:"username"`
	Cluster   string `json:"cluster"`
	Namespace string `json:"namespace"`
	Role      string `json:"role"`
}

// TouchUser registers the user on first sight and refreshes last_login_at.
// Membership rows deliberately carry no user foreign key: admins can
// pre-provision grants before a user's first login.
func (s *pgStore) TouchUser(username string) error {
	_, err := s.db.Exec(
		`INSERT INTO radar_mc_users (username) VALUES ($1)
		 ON CONFLICT (username) DO UPDATE SET last_login_at = now()`, username)
	return err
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

// ReconcileSSOMemberships makes the user's sso-sourced memberships exactly
// the desired map ([cluster, project] → role), leaving manual rows untouched.
// Projects must already exist (the caller creates missing ones). Returns
// whether anything changed, so the caller can trigger an RBAC reconcile only
// then.
func (s *pgStore) ReconcileSSOMemberships(username string, desired map[[2]string]string) (bool, error) {
	current := map[[2]string]string{}
	rows, err := s.db.Query(
		`SELECT cluster, project, role FROM radar_mc_project_members WHERE username = $1 AND source = 'sso'`, username)
	if err != nil {
		return false, err
	}
	for rows.Next() {
		var cluster, project, role string
		if err := rows.Scan(&cluster, &project, &role); err != nil {
			rows.Close()
			return false, err
		}
		current[[2]string{cluster, project}] = role
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return false, err
	}
	changed := false
	for key, role := range current {
		if want, ok := desired[key]; !ok || want != role {
			changed = true
			break
		}
	}
	if !changed {
		for key, role := range desired {
			if current[key] != role {
				changed = true
				break
			}
		}
	}
	if !changed {
		return false, nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	for key := range current {
		if _, ok := desired[key]; !ok {
			if _, err := tx.Exec(
				`DELETE FROM radar_mc_project_members WHERE username = $1 AND cluster = $2 AND project = $3 AND source = 'sso'`, username, key[0], key[1]); err != nil {
				return false, err
			}
		}
	}
	for key, role := range desired {
		if _, err := tx.Exec(
			`INSERT INTO radar_mc_project_members (cluster, project, username, role, source) VALUES ($1, $2, $3, $4, 'sso')
			 ON CONFLICT (cluster, project, username) DO UPDATE SET role = EXCLUDED.role
			 WHERE radar_mc_project_members.source = 'sso'`, key[0], key[1], username, role); err != nil {
			return false, err
		}
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}
