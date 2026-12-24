package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

// credentialsAPITest reuses the grants fixture (alice admin, cluster alpha
// adopted): bob holds ops on alpha/shop, carol readonly on the same namespace.
func credentialsAPITest(t *testing.T) (*gateway, *fake.Clientset) {
	t.Helper()
	gw, sup, repo := grantsAPITest(t)
	if err := repo.SetUserNamespace("bob@example.com", "alpha", "shop", roleOps); err != nil {
		t.Fatal(err)
	}
	if err := repo.SetUserNamespace("carol@example.com", "alpha", "shop", roleReadonly); err != nil {
		t.Fatal(err)
	}
	iface, err := sup.kubeClient(ClusterRecord{})
	if err != nil {
		t.Fatal(err)
	}
	return gw, iface.(*fake.Clientset)
}

func seedSecret(t *testing.T, cs *fake.Clientset, ns, name string, typ corev1.SecretType, data map[string]string) {
	t.Helper()
	s := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns},
		Type:       typ,
		Data:       map[string][]byte{},
	}
	for k, v := range data {
		s.Data[k] = []byte(v)
	}
	if _, err := cs.CoreV1().Secrets(ns).Create(context.Background(), s, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
}

type credentialsListResponse struct {
	Cluster      string            `json:"cluster"`
	Namespace    string            `json:"namespace"`
	CanManage    bool              `json:"canManage"`
	CanSeeValues bool              `json:"canSeeValues"`
	Secrets      []credentialEntry `json:"secrets"`
}

func listCredentials(t *testing.T, gw *gateway, username, query string) credentialsListResponse {
	t.Helper()
	rec := doJSON(gw, sessionRequestAs("GET", "/api/credentials?"+query, username, ""))
	if rec.Code != 200 {
		t.Fatalf("list code = %d body = %s", rec.Code, rec.Body.String())
	}
	var out credentialsListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestCredentialsVisibilityTiers(t *testing.T) {
	gw, cs := credentialsAPITest(t)
	seedSecret(t, cs, "shop", "db-creds", corev1.SecretTypeOpaque, map[string]string{"username": "admin", "password": "s3cret"})
	seedSecret(t, cs, "shop", "tls-cert", corev1.SecretTypeTLS, map[string]string{"tls.crt": "cert"})
	seedSecret(t, cs, "shop", "sa-token", corev1.SecretTypeServiceAccountToken, map[string]string{"token": "t"})

	// Anonymous is 401; an ungranted user is 403.
	if rec := doJSON(gw, httptest.NewRequest("GET", "/api/credentials?cluster=alpha&namespace=shop", nil)); rec.Code != 401 {
		t.Fatalf("anonymous code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/credentials?cluster=alpha&namespace=shop", "dave@example.com", "")); rec.Code != 403 {
		t.Fatalf("ungranted code = %d", rec.Code)
	}

	// carol (readonly): keys yes, values never; non-Opaque types excluded.
	carol := listCredentials(t, gw, "carol@example.com", "cluster=alpha&namespace=shop")
	if carol.CanManage || carol.CanSeeValues || len(carol.Secrets) != 1 || carol.Secrets[0].Name != "db-creds" {
		t.Fatalf("carol list = %+v", carol)
	}
	if carol.Secrets[0].Data != nil {
		t.Fatalf("readonly must not receive values: %+v", carol.Secrets[0])
	}
	if strings.Join(carol.Secrets[0].Keys, ",") != "password,username" {
		t.Fatalf("keys = %v, want sorted [password username]", carol.Secrets[0].Keys)
	}
	if raw, _ := json.Marshal(carol); strings.Contains(string(raw), "s3cret") {
		t.Fatal("value leaked into the keys-only projection")
	}

	// bob (ops): manages but never sees values — the projection strips them
	// server-side, exactly like for readonly.
	bob := listCredentials(t, gw, "bob@example.com", "cluster=alpha&namespace=shop")
	if !bob.CanManage || bob.CanSeeValues || len(bob.Secrets) != 1 || bob.Secrets[0].Data != nil {
		t.Fatalf("bob list = %+v", bob)
	}
	if raw, _ := json.Marshal(bob); strings.Contains(string(raw), "s3cret") {
		t.Fatal("value leaked into the ops projection")
	}

	// alice (super admin): the only role that receives values.
	alice := listCredentials(t, gw, "alice@example.com", "cluster=alpha&namespace=shop")
	if !alice.CanManage || !alice.CanSeeValues || len(alice.Secrets) != 1 || alice.Secrets[0].Data["password"] != "s3cret" {
		t.Fatalf("alice list = %+v", alice)
	}

	// Missing query parameters are a 400, not a cluster-wide dump.
	if rec := doJSON(gw, sessionRequestAs("GET", "/api/credentials", "alice@example.com", "")); rec.Code != 400 {
		t.Fatalf("missing params code = %d", rec.Code)
	}
}

func TestCredentialsCRUD(t *testing.T) {
	gw, cs := credentialsAPITest(t)

	// readonly cannot write.
	for _, r := range []*httptest.ResponseRecorder{
		doJSON(gw, sessionRequestAs("POST", "/api/credentials", "carol@example.com",
			`{"cluster":"alpha","namespace":"shop","name":"x","data":{"k":"v"}}`)),
		doJSON(gw, sessionRequestAs("PUT", "/api/credentials/db-creds?cluster=alpha&namespace=shop", "carol@example.com",
			`{"data":{"k":"v"}}`)),
		doJSON(gw, sessionRequestAs("DELETE", "/api/credentials/db-creds?cluster=alpha&namespace=shop", "carol@example.com", "")),
	} {
		if r.Code != 403 {
			t.Fatalf("readonly write code = %d body = %s", r.Code, r.Body.String())
		}
	}

	// bob creates; the Secret lands with the managed-by label and Opaque type.
	rec := doJSON(gw, sessionRequestAs("POST", "/api/credentials", "bob@example.com",
		`{"cluster":"alpha","namespace":"shop","name":"db-creds","data":{"username":"admin","password":" s3cret "}}`))
	if rec.Code != 201 {
		t.Fatalf("create code = %d body = %s", rec.Code, rec.Body.String())
	}
	s, err := cs.CoreV1().Secrets("shop").Get(context.Background(), "db-creds", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("secret not created: %v", err)
	}
	if s.Type != corev1.SecretTypeOpaque || s.Labels[managedByLabel] != managedByValue {
		t.Fatalf("secret meta = %+v", s.ObjectMeta)
	}
	// Values are byte-exact — whitespace is never trimmed off a password.
	if string(s.Data["password"]) != " s3cret " {
		t.Fatalf("password = %q, want untrimmed", s.Data["password"])
	}
	// Duplicate create is a conflict.
	if rec := doJSON(gw, sessionRequestAs("POST", "/api/credentials", "bob@example.com",
		`{"cluster":"alpha","namespace":"shop","name":"db-creds","data":{"k":"v"}}`)); rec.Code != 409 {
		t.Fatalf("duplicate code = %d", rec.Code)
	}

	// Update replaces the whole map: removed rows disappear from the Secret.
	// bob cannot see values, but non-blank entries still replace outright.
	rec = doJSON(gw, sessionRequestAs("PUT", "/api/credentials/db-creds?cluster=alpha&namespace=shop", "bob@example.com",
		`{"data":{"username":"root","api-key":"ak-123"}}`))
	if rec.Code != 200 {
		t.Fatalf("update code = %d body = %s", rec.Code, rec.Body.String())
	}
	s, err = cs.CoreV1().Secrets("shop").Get(context.Background(), "db-creds", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Data) != 2 || string(s.Data["username"]) != "root" || string(s.Data["api-key"]) != "ak-123" {
		t.Fatalf("updated data = %v", s.Data)
	}
	if _, ok := s.Data["password"]; ok {
		t.Fatal("removed key must disappear on replace")
	}

	// A blank value from a caller who cannot see values keeps the hidden
	// value; the super admin's blank wipes it (full replace semantics).
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/credentials/db-creds?cluster=alpha&namespace=shop", "bob@example.com",
		`{"data":{"username":"","api-key":"ak-456"}}`)); rec.Code != 200 {
		t.Fatalf("ops blank-keep code = %d body = %s", rec.Code, rec.Body.String())
	}
	s, err = cs.CoreV1().Secrets("shop").Get(context.Background(), "db-creds", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if string(s.Data["username"]) != "root" || string(s.Data["api-key"]) != "ak-456" {
		t.Fatalf("ops blank must keep the hidden value: %v", s.Data)
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/credentials/db-creds?cluster=alpha&namespace=shop", "alice@example.com",
		`{"data":{"username":"","api-key":"ak-456"}}`)); rec.Code != 200 {
		t.Fatalf("admin replace code = %d body = %s", rec.Code, rec.Body.String())
	}
	s, err = cs.CoreV1().Secrets("shop").Get(context.Background(), "db-creds", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if string(s.Data["username"]) != "" {
		t.Fatalf("admin blank must wipe: %v", s.Data)
	}

	// Delete removes it; a second delete is 404.
	if rec := doJSON(gw, sessionRequestAs("DELETE", "/api/credentials/db-creds?cluster=alpha&namespace=shop", "bob@example.com", "")); rec.Code != 200 {
		t.Fatalf("delete code = %d body = %s", rec.Code, rec.Body.String())
	}
	if _, err := cs.CoreV1().Secrets("shop").Get(context.Background(), "db-creds", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("secret still there: %v", err)
	}
	if rec := doJSON(gw, sessionRequestAs("DELETE", "/api/credentials/db-creds?cluster=alpha&namespace=shop", "bob@example.com", "")); rec.Code != 404 {
		t.Fatalf("re-delete code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/credentials/ghost?cluster=alpha&namespace=shop", "bob@example.com", `{"data":{"k":"v"}}`)); rec.Code != 404 {
		t.Fatalf("update unknown code = %d", rec.Code)
	}
}

func TestCredentialsValidation(t *testing.T) {
	gw, cs := credentialsAPITest(t)
	seedSecret(t, cs, "shop", "tls-cert", corev1.SecretTypeTLS, map[string]string{"tls.crt": "cert"})

	for _, body := range []string{
		`{"cluster":"ghost","namespace":"shop","name":"c","data":{"k":"v"}}`,
		`{"cluster":"alpha","namespace":"Bad_NS","name":"c","data":{"k":"v"}}`,
		`{"cluster":"alpha","namespace":"shop","name":"Bad_Name","data":{"k":"v"}}`,
		`{"cluster":"alpha","namespace":"shop","name":"c","data":{}}`,
		`{"cluster":"alpha","namespace":"shop","name":"c","data":{"bad key":"v"}}`,
	} {
		if rec := doJSON(gw, sessionRequestAs("POST", "/api/credentials", "bob@example.com", body)); rec.Code != 400 {
			t.Fatalf("validation %s: code = %d", body, rec.Code)
		}
	}

	// Non-Opaque secrets are never editable or deletable through this surface.
	if rec := doJSON(gw, sessionRequestAs("PUT", "/api/credentials/tls-cert?cluster=alpha&namespace=shop", "alice@example.com", `{"data":{"k":"v"}}`)); rec.Code != 400 {
		t.Fatalf("tls update code = %d", rec.Code)
	}
	if rec := doJSON(gw, sessionRequestAs("DELETE", "/api/credentials/tls-cert?cluster=alpha&namespace=shop", "alice@example.com", "")); rec.Code != 400 {
		t.Fatalf("tls delete code = %d", rec.Code)
	}
	if _, err := cs.CoreV1().Secrets("shop").Get(context.Background(), "tls-cert", metav1.GetOptions{}); err != nil {
		t.Fatalf("tls secret must survive: %v", err)
	}

	// Cross-origin mutations are rejected even with a valid session.
	r := sessionRequestAs("POST", "/api/credentials", "bob@example.com",
		`{"cluster":"alpha","namespace":"shop","name":"c","data":{"k":"v"}}`)
	r.Header.Set("Origin", "http://evil.example")
	if rec := doJSON(gw, r); rec.Code != 403 {
		t.Fatalf("cross-origin code = %d", rec.Code)
	}
}
