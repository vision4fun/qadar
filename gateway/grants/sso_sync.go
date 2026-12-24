package main

import (
	"log"
	"sort"
	"strings"
	"sync"
	"time"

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

// ssoSyncTTL bounds how often an unchanged identity re-hits the database.
// A groups change always reconciles immediately (fingerprint differs).
const ssoSyncTTL = 60 * time.Second

type ssoSyncState struct {
	fingerprint string
	at          time.Time
}

// ssoSyncCache lives on the gateway: per-user last-reconciled groups
// fingerprint. Pure fast path — correctness rests on the reconcile itself,
// and a restart simply re-syncs every active user once.
type ssoSyncCache struct {
	mu    sync.Mutex
	users map[string]ssoSyncState
}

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

// syncSSOIdentity registers the user and reconciles their group-derived
// memberships. Called on authenticated gateway paths; the cache keeps the
// steady state off the database. A store error is logged and NOT cached, so
// the next request retries.
func (g *gateway) syncSSOIdentity(user *pkgauth.User) {
	if user == nil || user.Username == "" {
		return
	}
	sorted := append([]string(nil), user.Groups...)
	sort.Strings(sorted)
	fp := strings.Join(sorted, "\x00")

	g.sso.mu.Lock()
	st, ok := g.sso.users[user.Username]
	fresh := ok && st.fingerprint == fp && time.Since(st.at) < ssoSyncTTL
	g.sso.mu.Unlock()
	if fresh {
		return
	}

	changed, err := g.reconcileSSO(user)
	if err != nil {
		log.Printf("[multicluster] sso sync for %s: %v", user.Username, err)
		return
	}
	g.sso.mu.Lock()
	g.sso.users[user.Username] = ssoSyncState{fingerprint: fp, at: time.Now()}
	g.sso.mu.Unlock()
	if changed {
		log.Printf("[multicluster] sso memberships changed for %s; reconciling cluster RBAC", user.Username)
		// The DB reconcile above is the synchronous part — login completes on
		// it. Cluster RBAC converges in the background (watch loop drains this
		// signal); the cluster the user actually enters is additionally
		// reconciled at switch time (reconcileClusterOnSwitchAsync), so an
		// unreachable cluster never blocks the login request.
		g.sup.requestRBACReconcile()
	}
}

// reconcileSSO does the actual store work: touch the user, auto-create
// missing projects named by the groups (only in adopted clusters), then make
// the sso-sourced memberships exactly the derived set. With --no-sso-sync
// only the registration remains.
func (g *gateway) reconcileSSO(user *pkgauth.User) (bool, error) {
	repo := g.sup.repo
	if err := repo.TouchUser(user.Username); err != nil {
		return false, err
	}
	if g.sup.cfg.NoSSOSync {
		// Sync disabled: the user joins the roster (admins need them visible
		// to grant manually) but projects and memberships are left untouched —
		// existing sso rows freeze, no RBAC change is signaled.
		return false, nil
	}
	desired := parseSSOGroups(user.Groups, g.sup.cfg.SSOGroupPrefix)
	if len(desired) > 0 {
		projects, err := repo.ListProjects()
		if err != nil {
			return false, err
		}
		existing := make(map[[2]string]bool, len(projects))
		for _, p := range projects {
			existing[[2]string{p.Cluster, p.Name}] = true
		}
		recs, err := repo.ListClusters()
		if err != nil {
			return false, err
		}
		adopted := make(map[string]bool, len(recs))
		for _, rec := range recs {
			adopted[rec.Name] = true
		}
		for key := range desired {
			if existing[key] {
				continue
			}
			if !adopted[key[0]] {
				// The group names a cluster this gateway does not manage —
				// there is nowhere to create the project.
				delete(desired, key)
				continue
			}
			if err := repo.CreateProject(key[0], key[1], "auto-created from SSO group"); err != nil && !strings.Contains(err.Error(), "duplicate") {
				return false, err
			}
		}
	}
	return repo.ReconcileSSOMemberships(user.Username, desired)
}
