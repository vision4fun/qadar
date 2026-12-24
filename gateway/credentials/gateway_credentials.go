package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"

	pkgauth "github.com/skyhook-io/radar/pkg/auth"
)

// Credential (Secret) management API, consumed by the Applications page
// Credentials dialog and the create-Deployment form's Secret environment picker:
//
//	GET    /api/credentials?cluster=&namespace=  → Opaque Secrets of one
//	           namespace: names + keys for everyone with a grant on it;
//	           plaintext values only for super admins
//	POST   /api/credentials                      → create (manager only)
//	PUT    /api/credentials/<name>?cluster=&namespace= → replace data (manager);
//	           callers who cannot see values (ops) keep existing values by
//	           sending them blank — a blank never wipes a hidden value
//	DELETE /api/credentials/<name>?cluster=&namespace= → delete (manager)
//
// The Secret object in the cluster is the single source of truth — no gateway
// table mirrors it (same philosophy as node labels). Reads and writes go
// straight to the cluster with the gateway's managed kubeconfig: the readonly
// grant maps to ClusterRole view, which cannot read Secrets at all, so the
// keys-only projection is what lets view users see which environment keys a
// credential injects without ever seeing a value. Values never ride the
// Deployment manifest either — the form references Secrets by envFrom /
// secretKeyRef, so a readonly user reviewing a workload sees the reference,
// not the secret.

// secretKeyRE mirrors the Kubernetes Secret data-key rule.
var secretKeyRE = regexp.MustCompile(`^[-._a-zA-Z0-9]+$`)

// credentialKeyLimit caps one credential's key count — an env-injection
// Secret with dozens of entries is already exotic; this keeps bodies bounded.
const credentialKeyLimit = 64

// credentialEntry is one row of the credential table. Data is present only
// for super admins; Keys is always sorted so the UI renders deterministically.
type credentialEntry struct {
	Name              string            `json:"name"`
	Keys              []string          `json:"keys"`
	Data              map[string]string `json:"data,omitempty"`
	CreationTimestamp string            `json:"creationTimestamp,omitempty"`
}

func (g *gateway) serveCredentialsAPI(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if path == "/api/credentials" {
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleListCredentials(w, r)
		case http.MethodPost:
			if !credentialSameOrigin(w, r) {
				return
			}
			g.handleCreateCredential(w, r)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
		return
	}
	name := strings.TrimPrefix(path, "/api/credentials/")
	if name == "" || strings.Contains(name, "/") {
		http.NotFound(w, r)
		return
	}
	switch r.Method {
	case http.MethodPut:
		if !credentialSameOrigin(w, r) {
			return
		}
		g.handleUpdateCredential(w, r, name)
	case http.MethodDelete:
		if !credentialSameOrigin(w, r) {
			return
		}
		g.handleDeleteCredential(w, r, name)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// credentialSameOrigin rejects cross-site mutations, mirroring authorizedWrite
// (the session cookie is SameSite=Lax, so cross-site POSTs arrive without it
// and fail the session check anyway — this is the belt to that suspenders).
func credentialSameOrigin(w http.ResponseWriter, r *http.Request) bool {
	if origin := r.Header.Get("Origin"); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || u.Host != r.Host {
			http.Error(w, "cross-origin request rejected", http.StatusForbidden)
			return false
		}
	}
	return true
}

// credentialAccess resolves the caller's reach on (cluster, namespace):
// super admins manage and see values; ops grantees manage but never see
// values; readonly grantees see keys only; everyone else is 403. The same
// EffectiveGrants the RBAC sync uses, so this surface can never outrun the
// authorization model.
func (g *gateway) credentialAccess(w http.ResponseWriter, r *http.Request, cluster, ns string) (*pkgauth.User, bool, bool, bool) {
	session := pkgauth.ParseSessionCookie(r, g.secret)
	if session == nil || session.User == nil {
		g.unauthenticated(w, r)
		return nil, false, false, false
	}
	user := session.User
	if msg := g.validateGrantTarget(cluster, ns); msg != "" {
		http.Error(w, msg, http.StatusBadRequest)
		return nil, false, false, false
	}
	g.maybeBootstrap(user.Username)
	isAdmin, err := g.sup.repo.IsAdmin(user.Username)
	if err != nil {
		http.Error(w, "admin check failed: "+err.Error(), http.StatusInternalServerError)
		return nil, false, false, false
	}
	if isAdmin {
		return user, true, true, true
	}
	grants, err := g.sup.repo.EffectiveGrants(cluster)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return nil, false, false, false
	}
	for _, gr := range grants {
		if gr.Username == user.Username && gr.Namespace == ns {
			return user, gr.Role == roleOps, false, true
		}
	}
	http.Error(w, "no grant on namespace "+cluster+"/"+ns, http.StatusForbidden)
	return nil, false, false, false
}

// credentialClient resolves the gateway's own client for an adopted cluster.
func (g *gateway) credentialClient(w http.ResponseWriter, cluster string) (kubernetes.Interface, bool) {
	recs, err := g.sup.repo.ListClusters()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return nil, false
	}
	for i := range recs {
		if recs[i].Name != cluster {
			continue
		}
		client, err := g.sup.kubeClient(recs[i])
		if err != nil {
			http.Error(w, "cluster unreachable: "+err.Error(), http.StatusBadGateway)
			return nil, false
		}
		return client, true
	}
	http.Error(w, "unknown cluster: "+cluster, http.StatusNotFound)
	return nil, false
}

// credentialTarget reads and validates the (cluster, namespace) query pair.
func credentialTarget(w http.ResponseWriter, r *http.Request) (string, string, bool) {
	cluster := strings.TrimSpace(r.URL.Query().Get("cluster"))
	ns := strings.TrimSpace(r.URL.Query().Get("namespace"))
	if cluster == "" || ns == "" {
		http.Error(w, "cluster and namespace query parameters are required", http.StatusBadRequest)
		return "", "", false
	}
	return cluster, ns, true
}

func (g *gateway) handleListCredentials(w http.ResponseWriter, r *http.Request) {
	cluster, ns, ok := credentialTarget(w, r)
	if !ok {
		return
	}
	_, canManage, canSeeValues, ok := g.credentialAccess(w, r, cluster, ns)
	if !ok {
		return
	}
	client, ok := g.credentialClient(w, cluster)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	list, err := client.CoreV1().Secrets(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		http.Error(w, "list secrets: "+err.Error(), http.StatusBadGateway)
		return
	}
	out := make([]credentialEntry, 0, len(list.Items))
	for i := range list.Items {
		s := &list.Items[i]
		if s.Type != corev1.SecretTypeOpaque && s.Type != "" {
			continue // TLS / dockercfg / SA tokens are not env credentials
		}
		entry := credentialEntry{Name: s.Name, Keys: make([]string, 0, len(s.Data))}
		for key := range s.Data {
			entry.Keys = append(entry.Keys, key)
		}
		sort.Strings(entry.Keys)
		if canSeeValues {
			entry.Data = make(map[string]string, len(s.Data))
			for key, value := range s.Data {
				entry.Data[key] = string(value)
			}
		}
		if !s.CreationTimestamp.IsZero() {
			entry.CreationTimestamp = s.CreationTimestamp.UTC().Format(time.RFC3339)
		}
		out = append(out, entry)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	writeJSON(w, http.StatusOK, map[string]any{
		"cluster": cluster, "namespace": ns, "canManage": canManage, "canSeeValues": canSeeValues, "secrets": out,
	})
}

// credentialBody is the create/update payload. Values are never trimmed —
// passwords may legitimately carry leading/trailing whitespace.
type credentialBody struct {
	Cluster   string            `json:"cluster"`
	Namespace string            `json:"namespace"`
	Name      string            `json:"name"`
	Data      map[string]string `json:"data"`
}

func decodeCredentialBody(w http.ResponseWriter, r *http.Request) (credentialBody, bool) {
	var req credentialBody
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return req, false
	}
	return req, true
}

// validateCredentialData checks the key/value map shared by create and update.
func validateCredentialData(w http.ResponseWriter, data map[string]string) bool {
	if len(data) == 0 || len(data) > credentialKeyLimit {
		http.Error(w, fmt.Sprintf("data must carry 1-%d keys", credentialKeyLimit), http.StatusBadRequest)
		return false
	}
	for key := range data {
		if !secretKeyRE.MatchString(key) {
			http.Error(w, "invalid secret key: "+key+" (allowed: letters, digits, '-', '_', '.')", http.StatusBadRequest)
			return false
		}
	}
	return true
}

func (g *gateway) handleCreateCredential(w http.ResponseWriter, r *http.Request) {
	req, ok := decodeCredentialBody(w, r)
	if !ok {
		return
	}
	cluster := strings.TrimSpace(req.Cluster)
	ns := strings.TrimSpace(req.Namespace)
	name := strings.TrimSpace(req.Name)
	if errs := validation.IsDNS1123Subdomain(name); len(errs) > 0 {
		http.Error(w, "invalid credential name: "+strings.Join(errs, "; "), http.StatusBadRequest)
		return
	}
	if !validateCredentialData(w, req.Data) {
		return
	}
	_, canManage, _, ok := g.credentialAccess(w, r, cluster, ns)
	if !ok {
		return
	}
	if !canManage {
		http.Error(w, "managing credentials requires the ops role on namespace "+cluster+"/"+ns, http.StatusForbidden)
		return
	}
	client, ok := g.credentialClient(w, cluster)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	// Data (not StringData): the bytes ride client-go's base64 wire encoding,
	// and the value is identical against real and fake clientsets.
	data := make(map[string][]byte, len(req.Data))
	for key, value := range req.Data {
		data[key] = []byte(value)
	}
	_, err := client.CoreV1().Secrets(ns).Create(ctx, &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: ns,
			Labels:    map[string]string{managedByLabel: managedByValue},
		},
		Type: corev1.SecretTypeOpaque,
		Data: data,
	}, metav1.CreateOptions{})
	if apierrors.IsAlreadyExists(err) {
		http.Error(w, "a credential named "+name+" already exists in "+ns, http.StatusConflict)
		return
	}
	if err != nil {
		http.Error(w, "create secret: "+err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"name": name, "namespace": ns, "cluster": cluster})
}

// credentialOpaque fetches the named Secret and refuses non-Opaque types:
// this surface owns env credentials, never TLS material or SA tokens.
func credentialOpaque(ctx context.Context, client kubernetes.Interface, ns, name string) (*corev1.Secret, error) {
	s, err := client.CoreV1().Secrets(ns).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	if s.Type != corev1.SecretTypeOpaque && s.Type != "" {
		return nil, fmt.Errorf("credential %s is type %s, not Opaque; manage it with kubectl", name, s.Type)
	}
	return s, nil
}

func (g *gateway) handleUpdateCredential(w http.ResponseWriter, r *http.Request, name string) {
	cluster, ns, ok := credentialTarget(w, r)
	if !ok {
		return
	}
	req, ok := decodeCredentialBody(w, r)
	if !ok {
		return
	}
	if !validateCredentialData(w, req.Data) {
		return
	}
	_, canManage, canSeeValues, ok := g.credentialAccess(w, r, cluster, ns)
	if !ok {
		return
	}
	if !canManage {
		http.Error(w, "managing credentials requires the ops role on namespace "+cluster+"/"+ns, http.StatusForbidden)
		return
	}
	client, ok := g.credentialClient(w, cluster)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	s, err := credentialOpaque(ctx, client, ns, name)
	if apierrors.IsNotFound(err) {
		http.Error(w, "unknown credential: "+name, http.StatusNotFound)
		return
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	// The editor sends the full key/value map it loaded; replace, don't merge,
	// so removing a row in the dialog removes the key from the Secret. Callers
	// who cannot see values (ops) load blanks for existing keys — a blank on an
	// existing key keeps the hidden value instead of wiping it.
	next := make(map[string][]byte, len(req.Data))
	for key, value := range req.Data {
		if value == "" && !canSeeValues {
			if old, exists := s.Data[key]; exists {
				next[key] = old
				continue
			}
		}
		next[key] = []byte(value)
	}
	s.Data = next
	if _, err := client.CoreV1().Secrets(ns).Update(ctx, s, metav1.UpdateOptions{}); err != nil {
		http.Error(w, "update secret: "+err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"name": name, "namespace": ns, "cluster": cluster})
}

func (g *gateway) handleDeleteCredential(w http.ResponseWriter, r *http.Request, name string) {
	cluster, ns, ok := credentialTarget(w, r)
	if !ok {
		return
	}
	_, canManage, _, ok := g.credentialAccess(w, r, cluster, ns)
	if !ok {
		return
	}
	if !canManage {
		http.Error(w, "managing credentials requires the ops role on namespace "+cluster+"/"+ns, http.StatusForbidden)
		return
	}
	client, ok := g.credentialClient(w, cluster)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if _, err := credentialOpaque(ctx, client, ns, name); apierrors.IsNotFound(err) {
		http.Error(w, "unknown credential: "+name, http.StatusNotFound)
		return
	} else if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := client.CoreV1().Secrets(ns).Delete(ctx, name, metav1.DeleteOptions{}); err != nil && !apierrors.IsNotFound(err) {
		http.Error(w, "delete secret: "+err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": name})
}
