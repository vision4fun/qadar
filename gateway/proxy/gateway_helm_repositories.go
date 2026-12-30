package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"helm.sh/helm/v3/pkg/helmpath"
	"helm.sh/helm/v3/pkg/repo"
)

const helmReposPath = "/api/helm/repositories"
const maxHelmRepoIndex = 32 << 20

var helmRepoName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)
var helmRepoSharedNetwork = netip.MustParsePrefix("100.64.0.0/10")
var managedHelmIndexClient = newManagedHelmIndexClient()

// 与 Helm 的默认 HOME 路径一致，保留已有的每集群仓库。显式传给子进程，
// 避免继承的 HELM_REPOSITORY_*、HELM_*_HOME 或 XDG_* 将兄弟实例指向同一文件。
func (c *child) helmRepoPaths() (config, cache string) {
	home := filepath.Join(c.dir, "home")
	if runtime.GOOS == "darwin" {
		return filepath.Join(home, "Library", "Preferences", "helm", "repositories.yaml"), filepath.Join(home, "Library", "Caches", "helm", "repository")
	}
	return filepath.Join(home, ".config", "helm", "repositories.yaml"), filepath.Join(home, ".cache", "helm", "repository")
}

func helmRepoRefreshPath(path string) bool {
	name, ok := strings.CutPrefix(path, helmReposPath+"/")
	name, suffix := strings.CutSuffix(name, "/update")
	return ok && suffix && name != "" && !strings.Contains(name, "/")
}

type helmRepoMutation struct {
	Name string `json:"name"`
	URL  string `json:"url"`
}

// 只接管仓库配置写入。查询、现有索引刷新和 Release 操作仍走子进程，
// 不能借此修改 Release 的 source 或写入 Kubernetes。
func (g *gateway) interceptHelmRepositoryWrite(w http.ResponseWriter, r *http.Request, c *child) bool {
	if r.URL.Path != c.base+helmReposPath || (r.Method != http.MethodPost && r.Method != http.MethodDelete) {
		return false
	}
	actor := g.authorizedAdmin(w, r)
	if actor == "" {
		return true
	}
	if !c.helmReposMu.TryLock() {
		writeHelmRepoError(w, http.StatusConflict, "Another repository operation is in progress. Try again.")
		return true
	}
	defer c.helmReposMu.Unlock()
	var input helmRepoMutation
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&input); err != nil || dec.Decode(new(any)) != io.EOF {
		writeHelmRepoError(w, http.StatusBadRequest, "Invalid repository request.")
		return true
	}
	input.Name = strings.TrimSpace(input.Name)
	if !helmRepoName.MatchString(input.Name) || (r.Method == http.MethodPost && input.Name == "all") {
		writeHelmRepoError(w, http.StatusBadRequest, "Invalid repository name.")
		return true
	}

	config, cache := c.helmRepoPaths()
	var staged string
	if r.Method == http.MethodPost {
		repoURL, err := parseManagedHelmRepoURL(strings.TrimSpace(input.URL))
		if err != nil {
			writeHelmRepoError(w, http.StatusBadRequest, err.Error())
			return true
		}
		repoURL.Path = strings.TrimRight(repoURL.Path, "/")
		repoURL.RawPath = strings.TrimRight(repoURL.RawPath, "/")
		input.URL = repoURL.String()
		// 先预检重名，避免为重复保存发起下载；提交时重新读文件。
		if !g.checkHelmRepoMutation(w, c, config, cache, r, input, "", actor) {
			return true
		}
		client := g.helmIndexClient
		if client == nil {
			client = managedHelmIndexClient
		}
		staged, err = stageHelmRepoIndex(r.Context(), client, input.URL)
		if err != nil {
			log.Printf("[multicluster] helm repo index cluster=%q name=%q: %v user=%q", c.name, input.Name, err, actor)
			writeHelmRepoError(w, http.StatusBadGateway, "Could not download a valid Helm repository index. Check the address and try again.")
			return true
		}
		defer os.Remove(staged)
	}
	if g.checkHelmRepoMutation(w, c, config, cache, r, input, staged, actor) {
		log.Printf("[multicluster] helm repo %s cluster=%q name=%q user=%q", r.Method, c.name, input.Name, actor)
		writeJSON(w, http.StatusOK, map[string]string{"name": input.Name})
	}
	return true
}

// 只有本地文件提交进生命周期锁，避免下载索引时阻塞纳管或集群移除。
// POST 未带 staged 时只预检，不写入磁盘。
func (g *gateway) checkHelmRepoMutation(w http.ResponseWriter, c *child, config, cache string, r *http.Request, input helmRepoMutation, staged, actor string) bool {
	g.sup.lifecycleMu.Lock()
	defer g.sup.lifecycleMu.Unlock()
	if r.Context().Err() != nil || c.removing.Load() || g.sup.find(c.name) != c {
		writeHelmRepoError(w, http.StatusConflict, "The managed cluster changed. Reload the page and try again.")
		return false
	}
	f, err := repo.LoadFile(config)
	if errors.Is(err, os.ErrNotExist) {
		f, err = repo.NewFile(), nil
	}
	if err != nil {
		return reportHelmRepoStorageError(w, c, err, actor)
	}
	index := filepath.Join(cache, helmpath.CacheIndexFile(input.Name))
	if r.Method == http.MethodDelete {
		entry := f.Get(input.Name)
		if entry == nil {
			writeHelmRepoError(w, http.StatusNotFound, "Helm repository not found.")
			return false
		}
		if entry.URL != input.URL {
			writeHelmRepoError(w, http.StatusConflict, "The repository changed. Refresh the list and try again.")
			return false
		}
		f.Remove(input.Name)
		if err := saveHelmRepoConfig(f, config); err != nil {
			return reportHelmRepoStorageError(w, c, err, actor)
		}
		for _, path := range []string{index, filepath.Join(cache, helmpath.CacheChartsFile(input.Name))} {
			if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
				log.Printf("[multicluster] helm repo cache cleanup cluster=%q name=%q: %v user=%q", c.name, input.Name, err, actor)
			}
		}
		return true
	}
	if f.Get(input.Name) != nil {
		writeHelmRepoError(w, http.StatusConflict, "A Helm repository with this name already exists.")
		return false
	}
	if staged == "" {
		return true
	}
	if err := publishHelmRepoIndex(staged, index); err != nil {
		return reportHelmRepoStorageError(w, c, err, actor)
	}
	f.Update(&repo.Entry{Name: input.Name, URL: input.URL})
	if err := saveHelmRepoConfig(f, config); err != nil {
		_ = os.Remove(index)
		return reportHelmRepoStorageError(w, c, err, actor)
	}
	return true
}

func writeHelmRepoError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func reportHelmRepoStorageError(w http.ResponseWriter, c *child, err error, actor string) bool {
	log.Printf("[multicluster] helm repo storage cluster=%q: %v user=%q", c.name, err, actor)
	writeHelmRepoError(w, http.StatusInternalServerError, "Could not save Helm repository configuration.")
	return false
}

func saveHelmRepoConfig(f *repo.File, target string) error {
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	staged, err := os.CreateTemp(dir, ".repositories-*.yaml")
	if err != nil {
		return err
	}
	defer os.Remove(staged.Name())
	if err := staged.Close(); err != nil {
		return err
	}
	if err := f.WriteFile(staged.Name(), 0o600); err != nil {
		return err
	}
	return os.Rename(staged.Name(), target)
}

func publishHelmRepoIndex(source, target string) error {
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	staged, err := os.CreateTemp(dir, ".index-*.yaml")
	if err != nil {
		return err
	}
	defer os.Remove(staged.Name())
	_, copyErr := io.Copy(staged, in)
	if err := errors.Join(copyErr, staged.Close()); err != nil {
		return err
	}
	return os.Rename(staged.Name(), target)
}

func parseManagedHelmRepoURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil || u.ForceQuery || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("Enter a public HTTP(S) repository address without credentials, a query, or a fragment.")
	}
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil && !publicHelmRepoIP(ip) {
		return nil, errors.New("Helm repository address must be public.")
	}
	return u, nil
}

func publicHelmRepoIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsGlobalUnicast() && !ip.IsPrivate() && !helmRepoSharedNetwork.Contains(ip)
}

func newManagedHelmIndexClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	dialer := net.Dialer{Timeout: 8 * time.Second}
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		// 校验实际拨号 IP，不在校验后再把主机名交给第二次 DNS 解析。
		for _, ip := range ips {
			if !publicHelmRepoIP(ip) {
				return nil, errors.New("repository host resolves to a non-public address")
			}
		}
		var dialErr error
		for _, ip := range ips {
			conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if err == nil {
				return conn, nil
			}
			dialErr = err
		}
		return nil, errors.Join(errors.New("cannot connect to repository host"), dialErr)
	}
	return &http.Client{Transport: transport, Timeout: 25 * time.Second, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 || (via[len(via)-1].URL.Scheme == "https" && req.URL.Scheme != "https") {
			return errors.New("repository redirect refused")
		}
		_, err := parseManagedHelmRepoURL(req.URL.String())
		return err
	}}
}

func stageHelmRepoIndex(ctx context.Context, client *http.Client, base string) (string, error) {
	target, err := repo.ResolveReferenceURL(base, "index.yaml")
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("index request returned HTTP %d", resp.StatusCode)
	}
	staged, err := os.CreateTemp("", "radar-helm-index-*.yaml")
	if err != nil {
		return "", err
	}
	name := staged.Name()
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(name)
		}
	}()
	n, copyErr := io.Copy(staged, io.LimitReader(resp.Body, maxHelmRepoIndex+1))
	if err := errors.Join(copyErr, staged.Close()); err != nil {
		return "", err
	}
	if n > maxHelmRepoIndex {
		return "", errors.New("repository index exceeds size limit")
	}
	index, err := repo.LoadIndexFile(name)
	if err != nil || index.APIVersion != repo.APIVersionV1 || index.Entries == nil {
		return "", errors.New("invalid Helm repository index")
	}
	keep = true
	return name, nil
}
