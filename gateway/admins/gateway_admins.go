package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"strings"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// Super-admin management API, consumed by Settings → Multi-Cluster:
//
//	GET    /api/admins       → the roster (admins only)
//	POST   /api/admins       → register another admin {"username": "..."}
//	DELETE /api/admins/<name>→ revoke one (never the last)
//	GET    /api/admins/me    → {"username", "admin"} for UI gating
//
// The roster lives in radar_mc_admins. The first authenticated request on a
// fresh install bootstraps its caller as the sole admin (maybeBootstrap);
// every roster change signals the background watch loop to reconcile the
// cluster-admin bindings (admin_rbac.go) — the API never waits on the K8s API.

// maybeBootstrap registers the caller as super admin while the table is
// empty. The atomic flag keeps the hot path off the database once the
// question is settled; a store error leaves it unset so the next request
// retries.
func (g *gateway) maybeBootstrap(username string) {
	if g.bootstrapped.Load() {
		return
	}
	ok, err := g.sup.repo.BootstrapAdmin(username)
	if err != nil {
		log.Printf("[multicluster] admin bootstrap: %v", err)
		return
	}
	g.bootstrapped.Store(true)
	if ok {
		log.Printf("[multicluster] %s registered as the first super admin", username)
		g.sup.requestRBACReconcile()
	}
}

func (g *gateway) handleAdminMe(w http.ResponseWriter, r *http.Request) {
	session := pkgauth.ParseSessionCookie(r, g.secret)
	if session == nil || session.User == nil {
		g.unauthenticated(w, r)
		return
	}
	g.maybeBootstrap(session.User.Username)
	g.syncSSOIdentity(session.User)
	isAdmin, err := g.sup.repo.IsAdmin(session.User.Username)
	if err != nil {
		http.Error(w, "admin check failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"username": session.User.Username,
		"admin":    isAdmin,
	})
}

func (g *gateway) handleListAdmins(w http.ResponseWriter, r *http.Request) {
	if !g.authorizedWrite(w, r) {
		return
	}
	admins, err := g.sup.repo.ListAdmins()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if admins == nil {
		admins = []string{}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"admins": admins})
}

func (g *gateway) handleAddAdmin(w http.ResponseWriter, r *http.Request) {
	if !g.authorizedWrite(w, r) {
		return
	}
	var req struct {
		Username string `json:"username"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return
	}
	name := strings.TrimSpace(req.Username)
	if name == "" || strings.ContainsAny(name, " \t\r\n") {
		http.Error(w, "username is required (the OIDC username, usually an email)", http.StatusBadRequest)
		return
	}
	if err := g.sup.repo.AddAdmin(name); err != nil {
		if strings.Contains(err.Error(), "duplicate") {
			http.Error(w, "already a super admin: "+name, http.StatusConflict)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	// Grant the new admin cluster-admin in every adopted cluster (background).
	g.sup.requestRBACReconcile()
	log.Printf("[multicluster] super admin added: %s", name)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(map[string]string{"username": name})
}

func (g *gateway) handleRemoveAdmin(w http.ResponseWriter, r *http.Request, rawName string) {
	if !g.authorizedWrite(w, r) {
		return
	}
	name, err := url.PathUnescape(rawName)
	if err != nil || name == "" || strings.ContainsAny(name, "/?#") {
		http.Error(w, "invalid admin username", http.StatusBadRequest)
		return
	}
	if err := g.sup.repo.RemoveAdmin(name); err != nil {
		switch {
		case errors.Is(err, errLastAdmin):
			http.Error(w, err.Error(), http.StatusBadRequest)
		case errors.Is(err, sql.ErrNoRows):
			http.Error(w, "unknown admin: "+name, http.StatusNotFound)
		default:
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
		return
	}
	// Revoke the removed admin's cluster-admin everywhere (background).
	g.sup.requestRBACReconcile()
	log.Printf("[multicluster] super admin removed: %s", name)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{"removed": name})
}
