package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sync"
	"time"
)

// Feishu contacts client: resolves a login's open_id to the custom department
// IDs (department_id, 自定义部门ID) of the user's departments AND all their
// ancestors. The custom ID is the org-maintained mapping field (settable via
// the create/update department APIs or the dedicated update-department-id
// API; auto-generated when never customized, so unmaintained departments
// simply never match a project name) — Chinese display names never leak into
// Radar project names (which must match clusterNameRE).
//
// Chain (all server-to-server with the TENANT access token, not the user's
// login token):
//
//	/auth/v3/tenant_access_token/internal   app_id/app_secret → token (cached)
//	/contact/v3/users/<open_id>             → department_ids (custom IDs)
//	/contact/v3/departments/<id>            → department_id + parent_department_id
//	                                        (walk up to root "0"; entries cached)
//
// Requires the app's contacts read permissions (contact:user.base:readonly +
// contact:department.base:readonly, or the broader contact:contact.base:readonly)
// and a contacts authorization scope covering the user; outsiders fail the
// chain. The caller (feishu.go HandleCallback) treats ANY error as fail-closed:
// the login succeeds with zero department groups.

const (
	feishuTenantTokenURL = "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal"
	feishuContactUserURL = "https://open.feishu.cn/open-apis/contact/v3/users/"
	feishuContactDeptURL = "https://open.feishu.cn/open-apis/contact/v3/departments/"
)

type feishuContacts struct {
	appID     string
	appSecret string
	client    *http.Client

	tenantTokenURL string
	userURL        string // prefix; <open_id> + query appended
	deptURL        string // prefix; <department_id> + query appended

	mu       sync.Mutex
	token    string
	tokenExp time.Time
	depts    map[string]feishuDeptEntry
}

type feishuDeptEntry struct {
	id       string // custom department ID (the mapping key)
	parentID string
	at       time.Time
}

func newFeishuContacts(appID, appSecret string) *feishuContacts {
	return &feishuContacts{
		appID:          appID,
		appSecret:      appSecret,
		client:         &http.Client{Timeout: 10 * time.Second},
		tenantTokenURL: feishuTenantTokenURL,
		userURL:        feishuContactUserURL,
		deptURL:        feishuContactDeptURL,
		depts:          map[string]feishuDeptEntry{},
	}
}

// deptIdentifiers returns the deduplicated custom department IDs of the
// user's departments and every ancestor. department_id_type=department_id is
// pinned on both reads so the IDs and the parent chain stay in the custom-ID
// space (the API default is open_department_id, od-… values that can never
// match project names).
func (c *feishuContacts) deptIdentifiers(openID string) ([]string, error) {
	token, err := c.tenantToken()
	if err != nil {
		return nil, err
	}
	deptIDs, err := c.userDeptIDs(token, openID)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var out []string
	for _, id := range deptIDs {
		// Walk the ancestor chain inclusive of the user's own department:
		// mapping a parent department covers all its sub-departments.
		for depth := 0; id != "" && id != "0" && depth < deptWalkLimit; depth++ {
			entry, err := c.dept(token, id)
			if err != nil {
				return nil, err
			}
			if entry.id != "" && !seen[entry.id] {
				seen[entry.id] = true
				out = append(out, entry.id)
			}
			id = entry.parentID
		}
	}
	return out, nil
}

// tenantToken caches the tenant access token (Feishu TTL ~7200s) with a
// safety margin; concurrent logins share one fetch.
func (c *feishuContacts) tenantToken() (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.token != "" && time.Now().Before(c.tokenExp) {
		return c.token, nil
	}
	body, _ := json.Marshal(map[string]string{"app_id": c.appID, "app_secret": c.appSecret})
	resp, err := c.client.Post(c.tenantTokenURL, "application/json", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("tenant token: %s: %s", resp.Status, truncate(string(raw), 256))
	}
	var out struct {
		Code              int    `json:"code"`
		Msg               string `json:"msg"`
		TenantAccessToken string `json:"tenant_access_token"`
		Expire            int64  `json:"expire"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", err
	}
	if out.Code != 0 {
		return "", fmt.Errorf("tenant token: code %d: %s", out.Code, out.Msg)
	}
	if out.TenantAccessToken == "" {
		return "", fmt.Errorf("tenant token: no tenant_access_token in response")
	}
	ttl := time.Duration(out.Expire) * time.Second
	if ttl <= 0 {
		ttl = 7200 * time.Second
	}
	c.token = out.TenantAccessToken
	c.tokenExp = time.Now().Add(ttl - 5*time.Minute)
	return c.token, nil
}

// feishuEnvelope models the contact v3 envelope: code 0 = success, payload
// in data. Non-zero code carries Feishu's permission/scope errors.
type feishuEnvelope struct {
	Code int             `json:"code"`
	Msg  string          `json:"msg"`
	Data json.RawMessage `json:"data"`
}

func (c *feishuContacts) get(endpoint, token string) (json.RawMessage, error) {
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s: %s: %s", endpoint, resp.Status, truncate(string(raw), 256))
	}
	var env feishuEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, err
	}
	if env.Code != 0 {
		return nil, fmt.Errorf("%s: code %d: %s", endpoint, env.Code, env.Msg)
	}
	return env.Data, nil
}

func (c *feishuContacts) userDeptIDs(token, openID string) ([]string, error) {
	raw, err := c.get(c.userURL+url.PathEscape(openID)+"?user_id_type=open_id&department_id_type=department_id", token)
	if err != nil {
		return nil, err
	}
	var out struct {
		User struct {
			DepartmentIDs []string `json:"department_ids"`
		} `json:"user"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out.User.DepartmentIDs, nil
}

// dept fetches one department entry with a TTL cache (the ancestor walk
// re-reads shared parents across users and logins).
func (c *feishuContacts) dept(token, id string) (feishuDeptEntry, error) {
	c.mu.Lock()
	if e, ok := c.depts[id]; ok && time.Since(e.at) < deptCacheTTL {
		c.mu.Unlock()
		return e, nil
	}
	c.mu.Unlock()
	raw, err := c.get(c.deptURL+url.PathEscape(id)+"?department_id_type=department_id", token)
	if err != nil {
		return feishuDeptEntry{}, err
	}
	var out struct {
		Department struct {
			DepartmentID       string `json:"department_id"`
			ParentDepartmentID string `json:"parent_department_id"`
		} `json:"department"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return feishuDeptEntry{}, err
	}
	e := feishuDeptEntry{id: out.Department.DepartmentID, parentID: out.Department.ParentDepartmentID, at: time.Now()}
	c.mu.Lock()
	c.depts[id] = e
	c.mu.Unlock()
	return e, nil
}
