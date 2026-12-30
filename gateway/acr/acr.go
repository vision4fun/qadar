package main

// Alibaba Cloud Container Registry (ACR) Enterprise Edition client, built on
// the standard library only — the gateway compiles against Radar's go.mod
// via overlay, so no Aliyun SDK dependency may be added. Speaks the RPC
// style of cr/2018-12-01 with the ACS3-HMAC-SHA256 (v3) signature.
//
// Surface used by the image picker (gateway_acr.go), one drill-down level
// per call, always live — no inventory cache:
//   ListNamespace       → namespaces with their default repo visibility
//   ListRepository      → repos of one namespace, each PUBLIC or PRIVATE
//   ListRepoTag         → tags of one repo, newest push first
//   GetInstanceEndpoint → the instance's internet registry domain

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

// acrConfig is the gateway-wide ACR connection, persisted as JSON in
// radar_mc_state (store_acr.go). AccessKeySecret is write-only: the API
// never echoes it back, it can only be overwritten or cleared.
type acrConfig struct {
	Region          string `json:"region"`
	InstanceID      string `json:"instanceId"`
	AccessKeyID     string `json:"accessKeyId"`
	AccessKeySecret string `json:"accessKeySecret,omitempty"`
	// RegistryDomain optionally pins the domain suggested images are built
	// with (e.g. the VPC endpoint); empty resolves the internet endpoint.
	RegistryDomain string `json:"registryDomain,omitempty"`
}

func (c acrConfig) complete() bool {
	return c.Region != "" && c.InstanceID != "" && c.AccessKeyID != "" && c.AccessKeySecret != ""
}

type acrClient struct {
	cfg      acrConfig
	endpoint string // https://cr.<region>.aliyuncs.com; tests point at a stub
	http     *http.Client
}

func newAcrClient(cfg acrConfig) *acrClient {
	return &acrClient{
		cfg:      cfg,
		endpoint: fmt.Sprintf("https://cr.%s.aliyuncs.com", cfg.Region),
		http:     &http.Client{Timeout: 20 * time.Second},
	}
}

// acrPercentEncode follows the RFC3986 rules the v3 signature demands
// (url.QueryEscape is close, but space, '*' and '~' differ).
func acrPercentEncode(s string) string {
	s = url.QueryEscape(s)
	s = strings.ReplaceAll(s, "+", "%20")
	s = strings.ReplaceAll(s, "*", "%2A")
	s = strings.ReplaceAll(s, "%7E", "~")
	return s
}

// signAcrV3 computes the ACS3-HMAC-SHA256 Authorization header for a GET
// request with all parameters in the query string and an empty body.
// date/nonce are parameters so tests can pin them against a golden vector.
func signAcrV3(method, canonicalURI, host string, params map[string]string, ak, secret, date, nonce string) (authorization string, canonicalRequest string) {
	keys := make([]string, 0, len(params))
	for k := range params {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	pairs := make([]string, 0, len(keys))
	for _, k := range keys {
		pairs = append(pairs, acrPercentEncode(k)+"="+acrPercentEncode(params[k]))
	}
	canonicalQuery := strings.Join(pairs, "&")

	hashedPayload := sha256Hex([]byte(""))
	headers := map[string]string{
		"host":                  host,
		"x-acs-action":          params["Action"],
		"x-acs-content-sha256":  hashedPayload,
		"x-acs-date":            date,
		"x-acs-signature-nonce": nonce,
		"x-acs-version":         params["Version"],
	}
	return signAlibabaOpenAPIV3(method, canonicalURI, canonicalQuery, headers, hashedPayload, ak, secret)
}

func signAlibabaOpenAPIV3(method, canonicalURI, canonicalQuery string, headers map[string]string, hashedPayload, ak, secret string) (authorization, canonicalRequest string) {
	headerKeys := make([]string, 0, len(headers))
	for k := range headers {
		headerKeys = append(headerKeys, k)
	}
	sort.Strings(headerKeys)
	var canonicalHeaders strings.Builder
	for _, k := range headerKeys {
		canonicalHeaders.WriteString(k + ":" + headers[k] + "\n")
	}
	signedHeaders := strings.Join(headerKeys, ";")

	canonicalRequest = method + "\n" + canonicalURI + "\n" + canonicalQuery + "\n" +
		canonicalHeaders.String() + "\n" + signedHeaders + "\n" + hashedPayload
	stringToSign := "ACS3-HMAC-SHA256\n" + sha256Hex([]byte(canonicalRequest))
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(stringToSign))
	signature := hex.EncodeToString(mac.Sum(nil))
	authorization = fmt.Sprintf("ACS3-HMAC-SHA256 Credential=%s,SignedHeaders=%s,Signature=%s", ak, signedHeaders, signature)
	return authorization, canonicalRequest
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// call issues one signed RPC GET and decodes the JSON response into out.
// Action/Version ride the query string like every other parameter.
func (c *acrClient) call(ctx context.Context, action string, params map[string]string, out any) error {
	q := map[string]string{"Action": action, "Version": "2018-12-01"}
	for k, v := range params {
		q[k] = v
	}
	date := time.Now().UTC().Format("2006-01-02T15:04:05Z")
	nonce := strconv.FormatInt(time.Now().UnixNano(), 10)
	host := strings.TrimPrefix(strings.TrimPrefix(c.endpoint, "https://"), "http://")
	authorization, _ := signAcrV3(http.MethodGet, "/", host, q, c.cfg.AccessKeyID, c.cfg.AccessKeySecret, date, nonce)

	keys := make([]string, 0, len(q))
	for k := range q {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	pairs := make([]string, 0, len(keys))
	for _, k := range keys {
		pairs = append(pairs, acrPercentEncode(k)+"="+acrPercentEncode(q[k]))
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.endpoint+"/?"+strings.Join(pairs, "&"), nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", authorization)
	req.Header.Set("x-acs-action", action)
	req.Header.Set("x-acs-version", "2018-12-01")
	req.Header.Set("x-acs-date", date)
	req.Header.Set("x-acs-signature-nonce", nonce)
	req.Header.Set("x-acs-content-sha256", sha256Hex([]byte("")))
	req.Header.Set("Accept", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("acr %s: %w", action, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return fmt.Errorf("acr %s: read response: %w", action, err)
	}
	// 上游鉴权错误可能包含请求中的 AccessKey ID，不能将其回显给页面。
	redact := strings.NewReplacer(authorization, "[redacted]", c.cfg.AccessKeyID, "[redacted]", c.cfg.AccessKeySecret, "[redacted]")
	if resp.StatusCode != http.StatusOK {
		var e struct {
			Code      string `json:"Code"`
			Message   string `json:"Message"`
			RequestId string `json:"RequestId"`
		}
		_ = json.Unmarshal(body, &e)
		if e.Code != "" || e.Message != "" {
			return fmt.Errorf("acr %s: %s (request %s)", action, redact.Replace(e.Code+": "+e.Message), redact.Replace(e.RequestId))
		}
		return fmt.Errorf("acr %s: http %d", action, resp.StatusCode)
	}
	// Some cr APIs answer 200 with IsSuccess=false / an error Code.
	var probe struct {
		Code      string `json:"Code"`
		Message   string `json:"Message"`
		IsSuccess *bool  `json:"IsSuccess"`
	}
	_ = json.Unmarshal(body, &probe)
	if (probe.Code != "" && !strings.EqualFold(probe.Code, "success")) || (probe.IsSuccess != nil && !*probe.IsSuccess) {
		return fmt.Errorf("acr %s: %s", action, redact.Replace(probe.Code+": "+probe.Message))
	}
	if out != nil {
		if err := json.Unmarshal(body, out); err != nil {
			return fmt.Errorf("acr %s: decode response: %w", action, err)
		}
	}
	return nil
}

// --- typed wrappers ---------------------------------------------------------

type acrNamespace struct {
	NamespaceName   string `json:"NamespaceName"`
	NamespaceStatus string `json:"NamespaceStatus"`
	// DefaultRepoType is deprecated upstream in favor of
	// DefaultRepoConfiguration.RepoType; both are read, the new one wins.
	DefaultRepoType          string `json:"DefaultRepoType"`
	DefaultRepoConfiguration struct {
		RepoType string `json:"RepoType"`
	} `json:"DefaultRepoConfiguration"`
}

// public reports the namespace's default repository visibility — the
// "public namespace" the image picker is allowed to suggest from.
func (n acrNamespace) public() bool {
	t := n.DefaultRepoConfiguration.RepoType
	if t == "" {
		t = n.DefaultRepoType
	}
	return strings.EqualFold(t, "PUBLIC")
}

type acrRepository struct {
	RepoId            string `json:"RepoId"`
	RepoName          string `json:"RepoName"`
	RepoNamespaceName string `json:"RepoNamespaceName"`
	RepoType          string `json:"RepoType"`
	RepoStatus        string `json:"RepoStatus"`
}

type acrTag struct {
	Tag string `json:"Tag"`
	// ImageUpdate is a UNIX millisecond timestamp: the live API returns a
	// JSON number while some responses carry it as a string — json.Number
	// accepts both (a plain string field 502s on the numeric form).
	ImageUpdate json.Number `json:"ImageUpdate"`
}

func (t acrTag) updatedMillis() int64 {
	n, _ := strconv.ParseInt(t.ImageUpdate.String(), 10, 64)
	return n
}

// acrPageBounds caps pagination so a huge instance cannot stall the picker:
// 20 namespace pages, 10 repo pages per namespace, 3 tag pages per repo.
const (
	acrPageSize     = 100
	acrMaxNsPages   = 20
	acrMaxRepoPages = 10
	acrMaxTagPages  = 3
	acrTagsPerRepo  = 20
)

func (c *acrClient) listNamespaces(ctx context.Context) ([]acrNamespace, error) {
	var out []acrNamespace
	for page := 1; page <= acrMaxNsPages; page++ {
		var resp struct {
			Namespaces []acrNamespace `json:"Namespaces"`
		}
		if err := c.call(ctx, "ListNamespace", map[string]string{
			"InstanceId": c.cfg.InstanceID,
			"PageNo":     strconv.Itoa(page),
			"PageSize":   strconv.Itoa(acrPageSize),
		}, &resp); err != nil {
			return nil, err
		}
		out = append(out, resp.Namespaces...)
		if len(resp.Namespaces) < acrPageSize {
			break
		}
	}
	return out, nil
}

func (c *acrClient) listRepositories(ctx context.Context, namespace string) ([]acrRepository, error) {
	var out []acrRepository
	for page := 1; page <= acrMaxRepoPages; page++ {
		var resp struct {
			Repositories []acrRepository `json:"Repositories"`
		}
		if err := c.call(ctx, "ListRepository", map[string]string{
			"InstanceId":        c.cfg.InstanceID,
			"RepoNamespaceName": namespace,
			"RepoStatus":        "NORMAL",
			"PageNo":            strconv.Itoa(page),
			"PageSize":          strconv.Itoa(acrPageSize),
		}, &resp); err != nil {
			return nil, err
		}
		out = append(out, resp.Repositories...)
		if len(resp.Repositories) < acrPageSize {
			break
		}
	}
	return out, nil
}

func (c *acrClient) listRepoTags(ctx context.Context, repoID string) ([]acrTag, error) {
	var out []acrTag
	for page := 1; page <= acrMaxTagPages; page++ {
		var resp struct {
			Images []acrTag `json:"Images"`
		}
		if err := c.call(ctx, "ListRepoTag", map[string]string{
			"InstanceId": c.cfg.InstanceID,
			"RepoId":     repoID,
			"PageNo":     strconv.Itoa(page),
			"PageSize":   strconv.Itoa(acrPageSize),
		}, &resp); err != nil {
			return nil, err
		}
		out = append(out, resp.Images...)
		if len(resp.Images) < acrPageSize {
			break
		}
	}
	return out, nil
}

// ping is the settings page's "test connection": one cheap ListNamespace.
func (c *acrClient) ping(ctx context.Context) error {
	return c.call(ctx, "ListNamespace", map[string]string{
		"InstanceId": c.cfg.InstanceID,
		"PageNo":     "1",
		"PageSize":   "1",
	}, nil)
}

// registryDomain resolves the domain suggested image references carry: the
// configured override, else the instance's internet registry endpoint.
func (c *acrClient) registryDomain(ctx context.Context) (string, error) {
	if c.cfg.RegistryDomain != "" {
		return c.cfg.RegistryDomain, nil
	}
	var resp struct {
		Domains []struct {
			Domain string `json:"Domain"`
		} `json:"Domains"`
	}
	if err := c.call(ctx, "GetInstanceEndpoint", map[string]string{
		"InstanceId":   c.cfg.InstanceID,
		"EndpointType": "internet",
		"ModuleName":   "Registry",
	}, &resp); err != nil {
		return "", err
	}
	for _, d := range resp.Domains {
		if d.Domain != "" {
			return d.Domain, nil
		}
	}
	return "", fmt.Errorf("acr: instance %s has no internet registry domain; set a registry domain override", c.cfg.InstanceID)
}

// acrNewestTags sorts tags by push time (newest first), drops empty names
// and caps the list — the tag level of the picker serves exactly this.
func acrNewestTags(tags []acrTag) []string {
	sort.Slice(tags, func(i, j int) bool { return tags[i].updatedMillis() > tags[j].updatedMillis() })
	out := []string{}
	for _, t := range tags {
		if t.Tag == "" {
			continue
		}
		out = append(out, t.Tag)
		if len(out) >= acrTagsPerRepo {
			break
		}
	}
	return out
}
