package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
)

// Namespace management for the capacity page's quota panel (super admin only):
//
//	GET  /api/clusters/<name>/namespaces          → live list + PSA enforce
//	                                                  levels (grant dropdowns
//	                                                  read the same response)
//	POST /api/clusters/<name>/namespaces          → create a namespace with the
//	                                                  baseline PSA label and an
//	                                                  optional radar-quota
//	PUT  /api/clusters/<name>/namespaces/<ns>/psa → set or clear the enforce
//	                                                  label (one-click toggle)
//
// PodSecurity admission is the real node-root boundary: an ops user's edit
// role cannot express "no privileged pods", so tenant namespaces get the
// baseline enforce label at creation and the API server refuses privileged /
// hostPath / host-namespace pods for every client, gateway or kubectl alike.
// System namespaces (kube-system, arms-prom, ...) are simply never labeled.

// psaEnforceLabel is the PodSecurity admission enforce-level label.
const psaEnforceLabel = "pod-security.kubernetes.io/enforce"

// psaBaseline is the only enforce level this surface sets: restricted breaks
// too many legitimate workloads, privileged would defeat the purpose.
const psaBaseline = "baseline"

// serveClusterNamespacesAPI dispatches the namespaces collection and the
// per-namespace PSA toggle. The collection GET stays the grant dropdowns'
// live list (handleListClusterNamespaces); creation and the toggle are the
// quota panel's management surface.
func (g *gateway) serveClusterNamespacesAPI(w http.ResponseWriter, r *http.Request, rawCluster, rest string) {
	if rest == "namespaces" {
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			g.handleListClusterNamespaces(w, r, rawCluster)
		case http.MethodPost:
			g.handleCreateNamespace(w, r, rawCluster)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
		return
	}
	tail := strings.TrimPrefix(rest, "namespaces/")
	if strings.HasSuffix(tail, "/psa") && r.Method == http.MethodPut {
		g.handleNamespacePSA(w, r, rawCluster, strings.TrimSuffix(tail, "/psa"))
		return
	}
	http.NotFound(w, r)
}

// namespaceAdminClient resolves the cluster record and the gateway's own
// kubeconfig client, writing the shared error shapes (400 bad name, 404
// unknown cluster, 502 unreachable) itself.
func (g *gateway) namespaceAdminClient(w http.ResponseWriter, rawCluster string) (kubernetes.Interface, bool) {
	cluster, err := url.PathUnescape(rawCluster)
	if err != nil || !clusterNameRE.MatchString(cluster) {
		http.Error(w, "invalid cluster name", http.StatusBadRequest)
		return nil, false
	}
	recs, err := g.sup.repo.ListClusters()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return nil, false
	}
	var rec *ClusterRecord
	for i := range recs {
		if recs[i].Name == cluster {
			rec = &recs[i]
			break
		}
	}
	if rec == nil {
		http.Error(w, "unknown cluster: "+cluster, http.StatusNotFound)
		return nil, false
	}
	client, err := g.sup.kubeClient(*rec)
	if err != nil {
		http.Error(w, "cluster unreachable: "+err.Error(), http.StatusBadGateway)
		return nil, false
	}
	return client, true
}

// handleCreateNamespace creates a namespace that is baseline-enforced from
// birth and optionally seeded with a radar-quota ResourceQuota, so a tenant
// namespace never exists in an unprotected window. Writes go through the
// gateway's own kubeconfig (the requester's edit role cannot create
// namespaces or resourcequotas — that is the point of the management surface).
func (g *gateway) handleCreateNamespace(w http.ResponseWriter, r *http.Request, rawCluster string) {
	if !g.authorizedWrite(w, r) {
		return
	}
	client, ok := g.namespaceAdminClient(w, rawCluster)
	if !ok {
		return
	}
	var req struct {
		Name string            `json:"name"`
		Hard map[string]string `json:"hard"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return
	}
	name := strings.TrimSpace(req.Name)
	if !namespaceNameRE.MatchString(name) {
		http.Error(w, "namespace name must be a DNS-1123 label (lowercase letters, digits, hyphens)", http.StatusBadRequest)
		return
	}
	if len(req.Hard) > quotaHardLimit {
		http.Error(w, "hard carries too many resource entries", http.StatusBadRequest)
		return
	}
	hard := corev1.ResourceList{}
	for resName, value := range req.Hard {
		resName = strings.TrimSpace(resName)
		value = strings.TrimSpace(value)
		if resName == "" || strings.ContainsAny(resName, " \t\r\n") {
			http.Error(w, "invalid resource name in hard", http.StatusBadRequest)
			return
		}
		quantity, err := resource.ParseQuantity(value)
		if err != nil {
			http.Error(w, "invalid quantity for "+resName+": "+value, http.StatusBadRequest)
			return
		}
		hard[corev1.ResourceName(resName)] = quantity
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	_, err := client.CoreV1().Namespaces().Create(ctx, &corev1.Namespace{
		ObjectMeta: metav1.ObjectMeta{
			Name: name,
			Labels: map[string]string{
				"app.kubernetes.io/managed-by": "radar-multicluster",
				psaEnforceLabel:                psaBaseline,
			},
		},
	}, metav1.CreateOptions{})
	if err != nil {
		if apierrors.IsAlreadyExists(err) {
			http.Error(w, "namespace already exists: "+name, http.StatusConflict)
			return
		}
		http.Error(w, "create namespace: "+err.Error(), http.StatusBadGateway)
		return
	}
	if len(hard) > 0 {
		if _, err := client.CoreV1().ResourceQuotas(name).Create(ctx, &corev1.ResourceQuota{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "radar-quota",
				Namespace: name,
				Labels:    map[string]string{"app.kubernetes.io/managed-by": "radar-multicluster"},
			},
			Spec: corev1.ResourceQuotaSpec{Hard: hard},
		}, metav1.CreateOptions{}); err != nil {
			// The namespace exists and is protected; surface the partial
			// success so the operator can retry the quota from the panel.
			http.Error(w, "namespace created, but quota failed: "+err.Error(), http.StatusBadGateway)
			return
		}
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"name": name, "psaEnforce": psaBaseline, "quota": len(hard) > 0,
	})
}

// handleNamespacePSA sets or clears the enforce label on one namespace —
// the panel's one-click toggle. Only "" (clear) and "baseline" are accepted;
// letting this surface write "privileged" would hand out the very escape
// hatch the label exists to close.
func (g *gateway) handleNamespacePSA(w http.ResponseWriter, r *http.Request, rawCluster, rawNS string) {
	if !g.authorizedWrite(w, r) {
		return
	}
	client, ok := g.namespaceAdminClient(w, rawCluster)
	if !ok {
		return
	}
	ns, err := url.PathUnescape(rawNS)
	if err != nil || !namespaceNameRE.MatchString(ns) {
		http.Error(w, "invalid namespace name", http.StatusBadRequest)
		return
	}
	var req struct {
		Enforce string `json:"enforce"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10)).Decode(&req); err != nil {
		http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
		return
	}
	level := strings.TrimSpace(req.Enforce)
	if level != "" && level != psaBaseline {
		http.Error(w, `enforce must be "baseline" or empty (clear)`, http.StatusBadRequest)
		return
	}
	// Merge patch: a value sets the label, null removes the key. Other PSA
	// labels (warn/audit) and any foreign labels stay untouched.
	var labelValue any
	if level != "" {
		labelValue = level
	}
	patch, err := json.Marshal(map[string]any{
		"metadata": map[string]any{"labels": map[string]any{psaEnforceLabel: labelValue}},
	})
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if _, err := client.CoreV1().Namespaces().Patch(ctx, ns, types.MergePatchType, patch, metav1.PatchOptions{}); err != nil {
		if apierrors.IsNotFound(err) {
			http.Error(w, "unknown namespace: "+ns, http.StatusNotFound)
			return
		}
		http.Error(w, "patch namespace: "+err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"namespace": ns, "enforce": level})
}
