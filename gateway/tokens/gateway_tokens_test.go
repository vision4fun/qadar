package main

import (
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// --- memRepo token methods (mirror pgStore semantics) ----------------------

func (m *memRepo) CreateToken(username, name string, expiresAt time.Time) (APIToken, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.identities[username]; !ok || m.disabled[username] {
		return APIToken{}, "", sql.ErrNoRows
	}
	count := 0
	for _, t := range m.tokens {
		if t.rec.Username == username {
			count++
		}
	}
	if count >= maxTokensPerUser {
		return APIToken{}, "", errTokenLimit
	}
	plaintext, hash, id, err := newAPIToken()
	if err != nil {
		return APIToken{}, "", err
	}
	rec := APIToken{ID: id, Name: name, Username: username, CreatedAt: time.Now(), ExpiresAt: &expiresAt}
	m.tokens = append(m.tokens, memToken{rec: rec, hash: hash, plaintext: plaintext})
	return rec, plaintext, nil
}

func (m *memRepo) ListTokens(username string) ([]APIToken, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []APIToken{}
	for i := len(m.tokens) - 1; i >= 0; i-- { // newest first, like the SQL ORDER BY
		if username == "" || m.tokens[i].rec.Username == username {
			out = append(out, m.tokens[i].rec)
		}
	}
	return out, nil
}

func (m *memRepo) DeleteToken(id, username string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, t := range m.tokens {
		if t.rec.ID == id && (username == "" || t.rec.Username == username) {
			m.tokens = append(m.tokens[:i], m.tokens[i+1:]...)
			return nil
		}
	}
	return sql.ErrNoRows
}

func (m *memRepo) TokenByHash(hash string) (APIToken, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, t := range m.tokens {
		if t.hash != hash {
			continue
		}
		if t.rec.ExpiresAt == nil || !t.rec.ExpiresAt.After(time.Now()) {
			break // expired reads as unknown, like the SQL WHERE clause
		}
		return t.rec, nil
	}
	return APIToken{}, sql.ErrNoRows
}

func (m *memRepo) TouchToken(hash string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, t := range m.tokens {
		if t.hash == hash {
			now := time.Now()
			m.tokens[i].rec.LastUsedAt = &now
			return nil
		}
	}
	return sql.ErrNoRows
}

// --- management API ---------------------------------------------------------

func TestTokensAPILifecycle(t *testing.T) {
	gw, _, repo := grantsAPITest(t)

	// Anonymous management is refused.
	if rec := doJSON(gw, httptest.NewRequest("GET", "/api/me/tokens", nil)); rec.Code != 401 {
		t.Fatalf("anonymous list code = %d", rec.Code)
	}

	// Alice mints a token; the plaintext rides the create response only.
	rec2 := httptest.NewRecorder()
	r := sessionRequest("POST", "/api/me/tokens")
	r.Body = io.NopCloser(strings.NewReader(`{"name":"mcp-laptop","expiresInDays":90}`))
	gw.ServeHTTP(rec2, r)
	if rec2.Code != 201 {
		t.Fatalf("create code = %d body = %s", rec2.Code, rec2.Body.String())
	}
	var created struct {
		Token     APIToken `json:"token"`
		Plaintext string   `json:"plaintext"`
	}
	if err := json.Unmarshal(rec2.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(created.Plaintext, patPrefix) || created.Token.Name != "mcp-laptop" ||
		created.Token.Username != "alice@example.com" || created.Token.ExpiresAt == nil {
		t.Fatalf("unexpected create payload: %+v", created)
	}

	// The store keeps only the hash — never the plaintext.
	for _, tok := range repo.tokens {
		if tok.plaintext != created.Plaintext || tok.hash != hashAPIToken(created.Plaintext) {
			t.Fatalf("stored token mismatch: %+v", tok)
		}
	}

	// Own list shows it; bob's list stays empty.
	rec := doJSON(gw, sessionRequest("GET", "/api/me/tokens"))
	var mine struct {
		Tokens []APIToken `json:"tokens"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &mine); err != nil || len(mine.Tokens) != 1 {
		t.Fatalf("own list = %s (err %v)", rec.Body.String(), err)
	}
	rec = doJSON(gw, sessionRequestAs("GET", "/api/me/tokens", "bob@example.com", ""))
	mine.Tokens = nil
	if err := json.Unmarshal(rec.Body.Bytes(), &mine); err != nil || len(mine.Tokens) != 0 {
		t.Fatalf("bob list = %s", rec.Body.String())
	}

	// Bob cannot revoke alice's token; alice (admin) can revoke any.
	rec = doJSON(gw, sessionRequestAs("DELETE", "/api/me/tokens/"+created.Token.ID, "bob@example.com", ""))
	if rec.Code != 404 {
		t.Fatalf("bob foreign revoke code = %d", rec.Code)
	}
	rec = doJSON(gw, sessionRequestAs("GET", "/api/tokens", "bob@example.com", ""))
	if rec.Code != 403 {
		t.Fatalf("bob all-list code = %d", rec.Code)
	}
	rec = doJSON(gw, sessionRequest("GET", "/api/tokens"))
	if rec.Code != 200 {
		t.Fatalf("admin all-list code = %d", rec.Code)
	}
	rec = doJSON(gw, sessionRequest("DELETE", "/api/tokens/"+created.Token.ID))
	if rec.Code != 200 {
		t.Fatalf("admin revoke code = %d", rec.Code)
	}
	if toks, _ := repo.ListTokens(""); len(toks) != 0 {
		t.Fatalf("tokens after revoke = %+v", toks)
	}
}

func TestTokensAPIValidation(t *testing.T) {
	gw, _, repo := grantsAPITest(t)

	for _, body := range []string{`{}`, `{"name":""}`, `{"name":"x"}`, `{"name":"x","expiresInDays":0}`, `{"name":"x","expiresInDays":-1}`, `{"name":"x","expiresInDays":4000}`} {
		r := sessionRequest("POST", "/api/me/tokens")
		r.Body = io.NopCloser(strings.NewReader(body))
		if rec := doJSON(gw, r); rec.Code != 400 {
			t.Fatalf("body %s code = %d", body, rec.Code)
		}
	}
	// Cross-origin mutation is refused (CSRF).
	r := sessionRequest("POST", "/api/me/tokens")
	r.Header.Set("Origin", "http://evil.example.com")
	r.Body = io.NopCloser(strings.NewReader(`{"name":"x"}`))
	if rec := doJSON(gw, r); rec.Code != 403 {
		t.Fatalf("cross-origin code = %d", rec.Code)
	}
	// Per-user cap surfaces as 409.
	for i := 0; i < maxTokensPerUser; i++ {
		if _, _, err := repo.CreateToken("alice@example.com", "bulk", time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	r = sessionRequest("POST", "/api/me/tokens")
	r.Body = io.NopCloser(strings.NewReader(`{"name":"one-too-many","expiresInDays":30}`))
	if rec := doJSON(gw, r); rec.Code != 409 {
		t.Fatalf("over-cap code = %d", rec.Code)
	}
}

// --- data-plane authentication ----------------------------------------------

// patGateway builds the stub-child gateway with alice as super admin (so the
// cluster visibility gate passes without namespace grants).
func patGateway(t *testing.T) (*gateway, *supervisor, *memRepo, map[string]*childEcho) {
	t.Helper()
	gw, sup, echoes := testGateway(t)
	repo := sup.repo.(*memRepo)
	if err := repo.AddAdmin("alice@example.com"); err != nil {
		t.Fatal(err)
	}
	return gw, sup, repo, echoes
}

func patRequest(method, path, plaintext string) *http.Request {
	r := httptest.NewRequest(method, path, nil)
	r.Header.Set("Authorization", "Bearer "+plaintext)
	return r
}

func TestPATDataPlane(t *testing.T) {
	gw, _, repo, echoes := patGateway(t)
	_, plaintext, err := repo.CreateToken("alice@example.com", "mcp", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}

	rec := doJSON(gw, patRequest("POST", "/c/alpha/mcp", plaintext))
	if rec.Code != 200 {
		t.Fatalf("PAT forward code = %d body = %s", rec.Code, rec.Body.String())
	}
	e := echoes["alpha"]
	if e.path != "/c/alpha/mcp" || e.user != "alice@example.com" || e.groups != "devs,ops" {
		t.Fatalf("child saw path=%q user=%q groups=%q", e.path, e.user, e.groups)
	}
	// The gateway credential must never reach the child (it would read it
	// as a forwarded Kubernetes token), nor may a client-supplied cookie.
	if e.authz != "" || strings.Contains(e.cookie, "radar_session") {
		t.Fatalf("child saw authz=%q cookie=%q", e.authz, e.cookie)
	}
	// Use is recorded for the management panel.
	toks, _ := repo.ListTokens("alice@example.com")
	if len(toks) != 1 || toks[0].LastUsedAt == nil {
		t.Fatalf("last-used not recorded: %+v", toks)
	}
}

func TestPATRejectedCredentials(t *testing.T) {
	gw, _, repo, _ := patGateway(t)
	past := time.Now().Add(-time.Hour)
	_, expired, _ := repo.CreateToken("alice@example.com", "expired", past)
	_, revoked, _ := repo.CreateToken("alice@example.com", "revoked", time.Now().Add(time.Hour))
	toks, _ := repo.ListTokens("alice@example.com")
	for _, tok := range toks {
		if tok.Name == "revoked" {
			if err := repo.DeleteToken(tok.ID, ""); err != nil {
				t.Fatal(err)
			}
		}
	}

	for name, plaintext := range map[string]string{"expired": expired, "revoked": revoked, "unknown": patPrefix + "deadbeef"} {
		if rec := doJSON(gw, patRequest("GET", "/c/alpha/mcp", plaintext)); rec.Code != 401 {
			t.Fatalf("%s token code = %d", name, rec.Code)
		}
	}
	// A non-PAT bearer value is not a gateway credential either.
	r := httptest.NewRequest("GET", "/c/alpha/mcp", nil)
	r.Header.Set("Authorization", "Bearer some-k8s-token")
	if rec := doJSON(gw, r); rec.Code != 401 {
		t.Fatalf("foreign bearer code = %d", rec.Code)
	}
}

func TestPATScopeLimits(t *testing.T) {
	gw, _, repo, _ := patGateway(t)
	_, plaintext, _ := repo.CreateToken("alice@example.com", "mcp", time.Now().Add(time.Hour))

	// Management APIs stay session-only: a PAT alone gets 401.
	if rec := doJSON(gw, patRequest("GET", "/api/tokens", plaintext)); rec.Code != 401 {
		t.Fatalf("PAT management code = %d", rec.Code)
	}
	if rec := doJSON(gw, patRequest("GET", "/api/me/tokens", plaintext)); rec.Code != 401 {
		t.Fatalf("PAT self-list code = %d", rec.Code)
	}
	// Cluster visibility still applies: bob without grants is refused.
	_, bobToken, _ := repo.CreateToken("bob@example.com", "mcp", time.Now().Add(time.Hour))
	if rec := doJSON(gw, patRequest("GET", "/c/alpha/mcp", bobToken)); rec.Code != 403 {
		t.Fatalf("bob PAT code = %d", rec.Code)
	}
	// Connection retry stays a session + super-admin operator action.
	if rec := doJSON(gw, patRequest("POST", "/c/alpha/api/connection/retry", plaintext)); rec.Code != 401 {
		t.Fatalf("PAT retry code = %d", rec.Code)
	}
}

func TestPATNeverBootstraps(t *testing.T) {
	gw, sup, _ := testGateway(t) // fresh roster: no admins yet
	repo := sup.repo.(*memRepo)
	_, plaintext, _ := repo.CreateToken("alice@example.com", "mcp", time.Now().Add(time.Hour))
	// Visibility: a direct namespace grant lets the request reach the child
	// without admin status, exercising the bootstrap window with a live token.
	if err := repo.SetUserNamespace("alice@example.com", "alpha", "default", "readonly"); err != nil {
		t.Fatal(err)
	}
	if rec := doJSON(gw, patRequest("GET", "/c/alpha/mcp", plaintext)); rec.Code != 200 {
		t.Fatalf("PAT forward code = %d", rec.Code)
	}
	if admins, _ := repo.ListAdmins(); len(admins) != 0 {
		t.Fatalf("PAT bootstrapped admins: %v", admins)
	}
}

func TestSessionPathStripsAuthorization(t *testing.T) {
	gw, _, _, echoes := patGateway(t)
	r := sessionRequest("GET", "/c/alpha/api/pods")
	r.Header.Set("Authorization", "Bearer client-supplied-junk")
	if rec := doJSON(gw, r); rec.Code != 200 {
		t.Fatalf("session forward code = %d", rec.Code)
	}
	if echoes["alpha"].authz != "" {
		t.Fatalf("child saw Authorization %q", echoes["alpha"].authz)
	}
}
