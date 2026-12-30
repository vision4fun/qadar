package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// Personal access token API, consumed by the MCP setup dialog's token panel:
//
//	GET/POST   /api/me/tokens          → own tokens / mint one (login required)
//	DELETE     /api/me/tokens/<id>     → revoke one of your own
//	GET        /api/tokens             → every user's tokens (super admin)
//	DELETE     /api/tokens/<id>        → revoke any token (super admin)
//
// Tokens authenticate ONLY the cluster data plane (/c/<name>/...): serveCluster
// resolves Authorization: Bearer radar_pat_* back to the issuing user before
// the session-cookie check. Management APIs stay browser-session-only — a
// leaked machine credential must not be able to manage the gateway itself.

func (g *gateway) serveTokensAPI(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	switch {
	case path == "/api/me/tokens":
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleListMyTokens(w, r)
		case http.MethodPost:
			g.handleCreateToken(w, r)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	case strings.HasPrefix(path, "/api/me/tokens/") && r.Method == http.MethodDelete:
		g.handleDeleteMyToken(w, r, strings.TrimPrefix(path, "/api/me/tokens/"))
	case path == "/api/tokens":
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		g.handleListAllTokens(w, r)
	case strings.HasPrefix(path, "/api/tokens/") && r.Method == http.MethodDelete:
		g.handleDeleteAnyToken(w, r, strings.TrimPrefix(path, "/api/tokens/"))
	default:
		http.NotFound(w, r)
	}
}

// tokenSession resolves the browser session or answers 401 — token management
// is deliberately session-only (see the file comment).
func (g *gateway) tokenSession(w http.ResponseWriter, r *http.Request) *pkgauth.User {
	session := g.browserSession(r)
	if session == nil || session.User == nil {
		g.unauthenticated(w, r)
		return nil
	}
	g.maybeSlide(w, r, session)
	return session.User
}

// tokenSameOrigin rejects cross-site mutations when the browser sends an
// Origin — the same check authorizedWrite applies, minus the admin gate.
// The session cookie is SameSite=Lax, so cross-site POSTs arrive without it
// and fail the session check anyway; this covers the logged-in cross-site tab.
func tokenSameOrigin(w http.ResponseWriter, r *http.Request) bool {
	if origin := r.Header.Get("Origin"); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || u.Host != r.Host {
			http.Error(w, "cross-origin request rejected", http.StatusForbidden)
			return false
		}
	}
	return true
}

func (g *gateway) handleListMyTokens(w http.ResponseWriter, r *http.Request) {
	user := g.tokenSession(w, r)
	if user == nil {
		return
	}
	tokens, err := g.sup.repo.ListTokens(user.Username)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tokens": tokens})
}

// maxTokenExpiryDays 限制令牌的绝对生命周期。
const maxTokenExpiryDays = 3650

func (g *gateway) handleCreateToken(w http.ResponseWriter, r *http.Request) {
	user := g.tokenSession(w, r)
	if user == nil {
		return
	}
	if !tokenSameOrigin(w, r) {
		return
	}
	var req struct {
		Name          string `json:"name"`
		ExpiresInDays int    `json:"expiresInDays"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" || len(name) > 100 || strings.ContainsAny(name, "\r\n\t") {
		http.Error(w, "name is required (max 100 characters, single line)", http.StatusBadRequest)
		return
	}
	if req.ExpiresInDays < 1 || req.ExpiresInDays > maxTokenExpiryDays {
		http.Error(w, "expiresInDays must be between 1 and 3650", http.StatusBadRequest)
		return
	}
	expiresAt := time.Now().AddDate(0, 0, req.ExpiresInDays)
	rec, plaintext, err := g.sup.repo.CreateToken(user.Username, name, expiresAt)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			g.unauthenticated(w, r)
			return
		}
		if errors.Is(err, errTokenLimit) {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	// The plaintext rides this one response only — the store keeps the hash.
	writeJSON(w, http.StatusCreated, map[string]any{"token": rec, "plaintext": plaintext})
}

func (g *gateway) handleDeleteMyToken(w http.ResponseWriter, r *http.Request, id string) {
	user := g.tokenSession(w, r)
	if user == nil {
		return
	}
	if !tokenSameOrigin(w, r) {
		return
	}
	if err := g.sup.repo.DeleteToken(id, user.Username); err != nil {
		grantStoreError(w, err, "token", id)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"removed": id})
}

func (g *gateway) handleListAllTokens(w http.ResponseWriter, r *http.Request) {
	if !g.authorizedWrite(w, r) {
		return
	}
	tokens, err := g.sup.repo.ListTokens("")
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tokens": tokens})
}

func (g *gateway) handleDeleteAnyToken(w http.ResponseWriter, r *http.Request, id string) {
	if !g.authorizedWrite(w, r) {
		return
	}
	if err := g.sup.repo.DeleteToken(id, ""); err != nil {
		grantStoreError(w, err, "token", id)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"removed": id})
}
