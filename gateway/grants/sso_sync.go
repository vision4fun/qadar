package main

import (
	"strings"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// SSO synchronization over the existing OIDC login: the IdP's groups claim
// is the source of truth for project membership. Projects are cluster-scoped,
// so the convention (prefix configurable via --sso-group-prefix) carries the
// cluster:
//
//	radar:<cluster>:<project>      → readonly member of <project> in <cluster>
//	radar:<cluster>:<project>:ops  → ops member of <project> in <cluster>
//
// Users are registered on first sight; missing projects are auto-created in
// their cluster (groups naming unadopted clusters are skipped). Only
// sso-sourced memberships are reconciled — manual grants survive any group
// change. Namespace associations stay admin-managed: the IdP knows nothing
// about which namespaces a project reaches.
//
// --no-sso-sync turns the reconciliation off entirely: existing grants
// (including earlier sso rows) freeze as-is, users still register on sight,
// and newcomers wait for an admin to assign projects manually.

// parseSSOGroups derives the desired project memberships ([cluster, project]
// → role) from OIDC groups. Malformed names are skipped (never auto-create
// garbage); when a user carries both tiers for one project, ops wins.
func parseSSOGroups(groups []string, prefix string) map[[2]string]string {
	out := map[[2]string]string{}
	if prefix == "" {
		return out
	}
	for _, g := range groups {
		if !strings.HasPrefix(g, prefix) {
			continue
		}
		rest := strings.TrimPrefix(g, prefix)
		role := roleReadonly
		if strings.HasSuffix(rest, ":ops") {
			role = roleOps
			rest = strings.TrimSuffix(rest, ":ops")
		}
		parts := strings.Split(rest, ":")
		if len(parts) != 2 || !clusterNameRE.MatchString(parts[0]) || !clusterNameRE.MatchString(parts[1]) {
			continue
		}
		key := [2]string{parts[0], parts[1]}
		if prev, ok := out[key]; !ok || prev == roleReadonly {
			out[key] = role
		}
	}
	return out
}

// recordSSOLogin 只由已验证的登录回调调用。普通 Cookie/PAT 请求没有这条写路径。
func (g *gateway) recordSSOLogin(user *pkgauth.User) error {
	var desired map[[2]string]string
	if !g.sup.cfg.NoSSOSync {
		desired = parseSSOGroups(user.Groups, g.sup.cfg.SSOGroupPrefix)
	}
	changed, err := g.sup.repo.RecordLogin(user.Username, user.Groups, desired)
	if err == nil && changed {
		g.sup.requestRBACReconcile()
	}
	return err
}
