package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"strings"
)

// Super-admin management API, consumed by Settings → Multi-Cluster:
//
//	GET    /api/admins       → the roster (admins only)
//	POST   /api/admins       → register another admin {"username": "..."}
//	DELETE /api/admins/<name>→ revoke one (never the last)
//	GET    /api/admins/me    → {"username", "admin"} for UI gating
//
// 首位超管必须通过离线 admins CLI 显式预置。后续权限变更由后台对账。

func (g *gateway) handleAdminMe(w http.ResponseWriter, r *http.Request) {
	user := g.tokenSession(w, r)
	if user == nil {
		return
	}
	isAdmin, err := g.sup.repo.IsAdmin(user.Username)
	if err != nil {
		http.Error(w, "admin check failed: "+err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"username": user.Username,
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
	actor := g.authorizedAdmin(w, r)
	if actor == "" {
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
	log.Printf("[multicluster] super admin added: %s user=%q", name, actor)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(map[string]string{"username": name})
}

func (g *gateway) handleRemoveAdmin(w http.ResponseWriter, r *http.Request, rawName string) {
	actor := g.authorizedAdmin(w, r)
	if actor == "" {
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
	log.Printf("[multicluster] super admin removed: %s user=%q", name, actor)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{"removed": name})
}
