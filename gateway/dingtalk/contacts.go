package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"
)

// DingTalk contacts client: resolves a login's unionId to the department
// codes (code, 部门编码) of the user's departments AND all their ancestors.
// The department code is the org-maintained mapping field (editable via the
// admin console / department update API, ≤30 chars), returned by
// department/get once set — so Chinese display names never leak into Radar
// project names (which must match clusterNameRE).
//
// Chain (all server-to-server with the ENTERPRISE access token, not the
// user's login token):
//
//	/v1.0/oauth2/accessToken        appKey/appSecret → corp token (cached)
//	/topapi/user/getbyunionid       unionId → userid
//	/topapi/v2/user/get             userid → dept_id_list
//	/topapi/v2/department/get       dept_id → code + parent_id
//	                                (walk up to the root; entries cached)
//
// Requires the app's contacts read permissions and an authorized scope
// covering the user; outsiders have no userid and fail the chain. The caller
// (dingtalk.go HandleCallback) treats ANY error as fail-closed: the login
// succeeds with zero department groups.

const (
	dingtalkCorpTokenURL  = "https://api.dingtalk.com/v1.0/oauth2/accessToken"
	dingtalkGetByUnionURL = "https://oapi.dingtalk.com/topapi/user/getbyunionid"
	dingtalkUserGetURL    = "https://oapi.dingtalk.com/topapi/v2/user/get"
	dingtalkDeptGetURL    = "https://oapi.dingtalk.com/topapi/v2/department/get"

	// deptCacheTTL bounds department-entry staleness; the tree changes rarely
	// and groups are a login-time snapshot anyway.
	deptCacheTTL = 10 * time.Minute
	// deptWalkLimit guards against parent cycles in a misbehaving upstream.
	deptWalkLimit = 32
)

type dingtalkContacts struct {
	appKey    string
	appSecret string
	client    *http.Client

	corpTokenURL  string
	getByUnionURL string
	userGetURL    string
	deptGetURL    string

	mu       sync.Mutex
	token    string
	tokenExp time.Time
	depts    map[int64]deptEntry
}

type deptEntry struct {
	code     string
	parentID int64
	at       time.Time
}

func newDingTalkContacts(appKey, appSecret string) *dingtalkContacts {
	return &dingtalkContacts{
		appKey:        appKey,
		appSecret:     appSecret,
		client:        &http.Client{Timeout: 10 * time.Second},
		corpTokenURL:  dingtalkCorpTokenURL,
		getByUnionURL: dingtalkGetByUnionURL,
		userGetURL:    dingtalkUserGetURL,
		deptGetURL:    dingtalkDeptGetURL,
		depts:         map[int64]deptEntry{},
	}
}

// deptIdentifiers returns the deduplicated department codes (code) of the
// user's departments and every ancestor, skipping departments without one.
func (c *dingtalkContacts) deptIdentifiers(unionID string) ([]string, error) {
	token, err := c.corpToken()
	if err != nil {
		return nil, err
	}
	userid, err := c.useridByUnionID(token, unionID)
	if err != nil {
		return nil, err
	}
	deptIDs, err := c.userDeptIDs(token, userid)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var out []string
	for _, id := range deptIDs {
		// Walk the ancestor chain inclusive of the user's own department:
		// mapping a parent department covers all its sub-departments.
		for depth := 0; id > 1 && depth < deptWalkLimit; depth++ {
			entry, err := c.dept(token, id)
			if err != nil {
				return nil, err
			}
			if entry.code != "" && !seen[entry.code] {
				seen[entry.code] = true
				out = append(out, entry.code)
			}
			id = entry.parentID
		}
	}
	return out, nil
}

// corpToken caches the enterprise access token (DingTalk TTL 7200s) with a
// safety margin; concurrent logins share one fetch.
func (c *dingtalkContacts) corpToken() (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.token != "" && time.Now().Before(c.tokenExp) {
		return c.token, nil
	}
	body, _ := json.Marshal(map[string]string{"appKey": c.appKey, "appSecret": c.appSecret})
	resp, err := c.client.Post(c.corpTokenURL, "application/json", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("corp token: %s: %s", resp.Status, truncate(string(raw), 256))
	}
	var out struct {
		AccessToken string `json:"accessToken"`
		ExpireIn    int64  `json:"expireIn"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", err
	}
	if out.AccessToken == "" {
		return "", fmt.Errorf("corp token: no accessToken in response")
	}
	ttl := time.Duration(out.ExpireIn) * time.Second
	if ttl <= 0 {
		ttl = 7200 * time.Second
	}
	c.token = out.AccessToken
	c.tokenExp = time.Now().Add(ttl - 5*time.Minute)
	return c.token, nil
}

// topapiResult models the legacy oapi envelope: errcode 0 = success, payload
// in result. Non-zero errcode carries DingTalk's permission/scope errors.
type topapiResult struct {
	ErrCode int             `json:"errcode"`
	ErrMsg  string          `json:"errmsg"`
	Result  json.RawMessage `json:"result"`
}

func (c *dingtalkContacts) topapiPost(endpoint, token string, form url.Values) (json.RawMessage, error) {
	req, err := http.NewRequest(http.MethodPost, endpoint+"?access_token="+url.QueryEscape(token), bytes.NewReader([]byte(form.Encode())))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := c.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s: %s: %s", endpoint, resp.Status, truncate(string(raw), 256))
	}
	var env topapiResult
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, err
	}
	if env.ErrCode != 0 {
		return nil, fmt.Errorf("%s: errcode %d: %s", endpoint, env.ErrCode, env.ErrMsg)
	}
	return env.Result, nil
}

func (c *dingtalkContacts) useridByUnionID(token, unionID string) (string, error) {
	raw, err := c.topapiPost(c.getByUnionURL, token, url.Values{"unionid": {unionID}})
	if err != nil {
		return "", err
	}
	var out struct {
		UserID string `json:"userid"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", err
	}
	if out.UserID == "" {
		return "", fmt.Errorf("getbyunionid: no userid (user outside the organization?)")
	}
	return out.UserID, nil
}

// orgEmail resolves the login's unionId to the preferred username email
// from the org address book (org-maintained, stable across personal
// rebinds). org_email (the DingTalk-hosted org mailbox) wins over email (the
// admin-maintained contact email); both are absent when the org never filled
// one — the caller then falls back to the personal users/me email. Requires
// the contacts read permission plus 「邮箱等个人信息」 for the email field.
func (c *dingtalkContacts) orgEmail(unionID string) (string, error) {
	token, err := c.corpToken()
	if err != nil {
		return "", err
	}
	userid, err := c.useridByUnionID(token, unionID)
	if err != nil {
		return "", err
	}
	raw, err := c.topapiPost(c.userGetURL, token, url.Values{"userid": {userid}, "language": {"zh_CN"}})
	if err != nil {
		return "", err
	}
	var out struct {
		OrgEmail *string `json:"org_email"`
		Email    *string `json:"email"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", err
	}
	if out.OrgEmail != nil && *out.OrgEmail != "" {
		return *out.OrgEmail, nil
	}
	if out.Email != nil && *out.Email != "" {
		return *out.Email, nil
	}
	// Pointers tell "field absent" (permission not granted) apart from
	// "field present but empty" (no mailbox maintained) in the refusal log.
	return "", fmt.Errorf("v2/user/get has no usable email (org_email present=%t, email present=%t): "+
		"grant the 「邮箱等个人信息」 contacts permission or maintain the email in the address book",
		out.OrgEmail != nil, out.Email != nil)
}

func (c *dingtalkContacts) userDeptIDs(token, userid string) ([]int64, error) {
	raw, err := c.topapiPost(c.userGetURL, token, url.Values{"userid": {userid}})
	if err != nil {
		return nil, err
	}
	var out struct {
		DeptIDList []int64 `json:"dept_id_list"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out.DeptIDList, nil
}

// dept fetches one department entry with a TTL cache (the ancestor walk
// re-reads shared parents across users and logins).
func (c *dingtalkContacts) dept(token string, id int64) (deptEntry, error) {
	c.mu.Lock()
	if e, ok := c.depts[id]; ok && time.Since(e.at) < deptCacheTTL {
		c.mu.Unlock()
		return e, nil
	}
	c.mu.Unlock()
	raw, err := c.topapiPost(c.deptGetURL, token, url.Values{
		"dept_id":  {strconv.FormatInt(id, 10)},
		"language": {"zh_CN"},
	})
	if err != nil {
		return deptEntry{}, err
	}
	var out struct {
		DeptID   int64  `json:"dept_id"`
		Name     string `json:"name"`
		ParentID int64  `json:"parent_id"`
		Code     string `json:"code"` // 部门编码; absent until the org sets one
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return deptEntry{}, err
	}
	e := deptEntry{code: out.Code, parentID: out.ParentID, at: time.Now()}
	c.mu.Lock()
	c.depts[id] = e
	c.mu.Unlock()
	return e, nil
}

// deptProjectGroups is the same-name convention: a department code grants
// readonly membership in every EXISTING project of that name, as
// radar:<cluster>:<project> groups the existing sso_sync reconciles.
// Only existing projects match — sso_sync auto-creates projects from groups,
// and emitting every dept×cluster pair would spam empty ones. Codes that are
// not valid project names (e.g. Chinese department codes) are skipped. A
// store error propagates: the caller fails closed.
func deptProjectGroups(repo clusterRepo, idents []string, prefix string) ([]string, error) {
	if len(idents) == 0 || prefix == "" {
		return nil, nil
	}
	valid := map[string]bool{}
	for _, id := range idents {
		if clusterNameRE.MatchString(id) {
			valid[id] = true
		}
	}
	if len(valid) == 0 {
		return nil, nil
	}
	projects, err := repo.ListProjects()
	if err != nil {
		return nil, fmt.Errorf("list projects for department mapping: %w", err)
	}
	var groups []string
	for _, p := range projects {
		if valid[p.Name] {
			groups = append(groups, prefix+p.Cluster+":"+p.Name)
		}
	}
	return groups, nil
}
