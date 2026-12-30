package main

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"time"
)

// Personal access tokens (gateway_tokens.go): long-lived bearer credentials
// for API/MCP clients that cannot ride the browser's 4h sliding session
// cookie. A token maps back to its issuing user — the child still enforces
// that user's Kubernetes RBAC — and revocation is immediate (row delete),
// which the self-contained session cookie cannot offer. Only the SHA-256
// hash is stored; the plaintext is shown exactly once at creation.

// patPrefix marks gateway personal access tokens apart from other bearer
// credentials (the child would treat a stray Authorization header as a
// forwarded Kubernetes token — injectIdentity strips it before forwarding).
const patPrefix = "radar_pat_"

// maxTokensPerUser bounds one user's live credentials.
const maxTokensPerUser = 20

var errTokenLimit = errors.New("token limit reached — revoke an unused token first")

// APIToken 是供管理 API 使用的记录，不含令牌哈希或明文。
type APIToken struct {
	ID         string     `json:"id"`
	Name       string     `json:"name"`
	Username   string     `json:"username"`
	CreatedAt  time.Time  `json:"createdAt"`
	ExpiresAt  *time.Time `json:"expiresAt,omitempty"`
	LastUsedAt *time.Time `json:"lastUsedAt,omitempty"`
}

// newAPIToken mints a fresh credential: 32 random bytes, hex-encoded behind
// the prefix. The public id is the hash's first 12 hex chars — enough to
// address a row without exposing the full lookup key.
func newAPIToken() (plaintext, hash, id string, err error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", "", err
	}
	plaintext = patPrefix + hex.EncodeToString(buf)
	hash = hashAPIToken(plaintext)
	return plaintext, hash, hash[:12], nil
}

func hashAPIToken(plaintext string) string {
	sum := sha256.Sum256([]byte(plaintext))
	return hex.EncodeToString(sum[:])
}

// CreateToken 签发绑定账号且有固定到期时间的令牌，明文仅在签发时返回。
func (s *pgStore) CreateToken(username, name string, expiresAt time.Time) (APIToken, string, error) {
	if !expiresAt.After(time.Now()) {
		return APIToken{}, "", errors.New("token expiry must be in the future")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return APIToken{}, "", err
	}
	defer tx.Rollback()
	// 与删除用户串行化：身份不存在或已停用时不得签发令牌。
	var active string
	if err := tx.QueryRow(`SELECT username FROM radar_mc_users
		WHERE username = $1 AND NOT disabled AND identity_groups IS NOT NULL
		FOR UPDATE`, username).Scan(&active); err != nil {
		return APIToken{}, "", err
	}
	var count int
	if err := tx.QueryRow(`SELECT count(*) FROM radar_mc_tokens WHERE username = $1`, username).Scan(&count); err != nil {
		return APIToken{}, "", err
	}
	if count >= maxTokensPerUser {
		return APIToken{}, "", errTokenLimit
	}
	plaintext, hash, id, err := newAPIToken()
	if err != nil {
		return APIToken{}, "", err
	}
	rec := APIToken{ID: id, Name: name, Username: username, ExpiresAt: &expiresAt}
	err = tx.QueryRow(
		`INSERT INTO radar_mc_tokens (token_hash, id, username, name, expires_at)
		 VALUES ($1, $2, $3, $4, $5) RETURNING created_at`,
		hash, id, username, name, expiresAt,
	).Scan(&rec.CreatedAt)
	if err != nil {
		return APIToken{}, "", err
	}
	if err := tx.Commit(); err != nil {
		return APIToken{}, "", err
	}
	return rec, plaintext, nil
}

// ListTokens returns tokens newest first. An empty username lists everything
// (the super-admin overview); otherwise only that user's own tokens.
func (s *pgStore) ListTokens(username string) ([]APIToken, error) {
	rows, err := s.db.Query(
		`SELECT id, name, username, created_at, expires_at, last_used_at
		 FROM radar_mc_tokens
		 WHERE $1 = '' OR username = $1
		 ORDER BY created_at DESC, id`, username)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []APIToken{}
	for rows.Next() {
		var rec APIToken
		if err := rows.Scan(&rec.ID, &rec.Name, &rec.Username, &rec.CreatedAt, &rec.ExpiresAt, &rec.LastUsedAt); err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// DeleteToken revokes one token by public id. A non-empty username restricts
// the delete to that user's own rows (self-service); empty means any row
// (super admin). sql.ErrNoRows means unknown id or not the caller's token.
func (s *pgStore) DeleteToken(id, username string) error {
	res, err := s.db.Exec(
		`DELETE FROM radar_mc_tokens WHERE id = $1 AND ($2 = '' OR username = $2)`,
		id, username)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// TokenByHash resolves a presented credential on the auth path. Expired rows
// read as unknown (sql.ErrNoRows) — expiry is enforced here, in SQL, so a
// stale token can never slip through between check and use.
func (s *pgStore) TokenByHash(hash string) (APIToken, error) {
	var rec APIToken
	err := s.db.QueryRow(
		`SELECT id, name, username, created_at, expires_at, last_used_at
		 FROM radar_mc_tokens
		 WHERE token_hash = $1 AND expires_at > now()`, hash,
	).Scan(&rec.ID, &rec.Name, &rec.Username, &rec.CreatedAt, &rec.ExpiresAt, &rec.LastUsedAt)
	return rec, err
}

// TouchToken records use, throttled to one write per token per 5 minutes so
// a busy MCP client doesn't turn every call into a database write.
func (s *pgStore) TouchToken(hash string) error {
	_, err := s.db.Exec(
		`UPDATE radar_mc_tokens SET last_used_at = now()
		 WHERE token_hash = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')`, hash)
	return err
}
