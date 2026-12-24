package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"

	"github.com/skyhook-io/radar/pkg/health"
)

// nodeNamespaceLabel marks a Node as belonging to one namespace. The label
// lives on the real Node object (kubectl-visible, survives everything), and
// it is the single source of truth — no gateway table mirrors it. The proxy
// filter (node_visibility.go) shows a node to a non-admin only when this
// label's value is a namespace the user holds a grant on; unlabeled nodes
// stay super-admin-only. Bare key by product decision: the earlier
// radar.qadar.io/namespace key is NOT read anymore (hard switch) — nodes
// carrying only the old label stay super-admin-only until re-labeled.
const nodeNamespaceLabel = "namespace"

// isClusterNodeLabelsPath reports whether the tail of an /api/clusters/ path
// is "<cluster>/node-labels" — this route wins over cluster DELETE/PATCH.
func isClusterNodeLabelsPath(rest string) bool {
	i := strings.Index(rest, "/")
	return i > 0 && rest[i+1:] == "node-labels"
}

// nodeLabelEntry is one row of the node-label management table. Namespace is
// the ownership label's value ("" = unlabeled); Labels carries the node's
// full label set so the editor can manage every label, not just ownership.
type nodeLabelEntry struct {
	Name         string            `json:"name"`
	Namespace    string            `json:"namespace"`
	Labels       map[string]string `json:"labels"`
	Ready        bool              `json:"ready"`
	Cordoned     bool              `json:"cordoned"`
	InstanceType string            `json:"instanceType,omitempty"`
}

// handleClusterNodeLabels serves GET (list nodes + their labels) and PUT
// (merge-patch one node's labels: a string value sets the key, null removes
// it), super admin only (authorizedWrite, same-origin included). Reads and
// writes go straight to the cluster with the gateway's managed kubeconfig —
// an unreachable cluster is a 502, never a silently empty list.
func (g *gateway) handleClusterNodeLabels(w http.ResponseWriter, r *http.Request, rawCluster string) {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodPut:
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !g.authorizedWrite(w, r) {
		return
	}
	cluster, err := url.PathUnescape(rawCluster)
	if err != nil || !clusterNameRE.MatchString(cluster) {
		http.Error(w, "invalid cluster name", http.StatusBadRequest)
		return
	}
	recs, err := g.sup.repo.ListClusters()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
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
		return
	}
	client, err := g.sup.kubeClient(*rec)
	if err != nil {
		http.Error(w, "cluster unreachable: "+err.Error(), http.StatusBadGateway)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	nodes := client.CoreV1().Nodes()

	if r.Method == http.MethodPut {
		var req struct {
			Node   string             `json:"node"`
			Labels map[string]*string `json:"labels"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
			http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
			return
		}
		node := strings.TrimSpace(req.Node)
		if errs := validation.IsDNS1123Subdomain(node); len(errs) > 0 {
			http.Error(w, "invalid node name: "+strings.Join(errs, "; "), http.StatusBadRequest)
			return
		}
		if len(req.Labels) == 0 {
			http.Error(w, "no labels to apply", http.StatusBadRequest)
			return
		}
		// Merge patch: a string sets the key, null removes it. Keys and values
		// must be valid Kubernetes labels; the namespace-ownership label keeps
		// its stricter DNS-1123 guard so a typo can never mint an ownership
		// marker no grant could ever match. Sorted keys make the first
		// validation error deterministic.
		keys := make([]string, 0, len(req.Labels))
		for k := range req.Labels {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		patchLabels := make(map[string]any, len(req.Labels))
		for _, k := range keys {
			if errs := validation.IsQualifiedName(k); len(errs) > 0 {
				http.Error(w, "invalid label key "+k+": "+strings.Join(errs, "; "), http.StatusBadRequest)
				return
			}
			v := req.Labels[k]
			if v == nil {
				patchLabels[k] = nil
				continue
			}
			if errs := validation.IsValidLabelValue(*v); len(errs) > 0 {
				http.Error(w, "invalid value for label "+k+": "+strings.Join(errs, "; "), http.StatusBadRequest)
				return
			}
			if k == nodeNamespaceLabel && !namespaceNameRE.MatchString(*v) {
				http.Error(w, "namespace must be a DNS-1123 label (lowercase letters, digits, hyphens)", http.StatusBadRequest)
				return
			}
			patchLabels[k] = *v
		}
		patch, err := json.Marshal(map[string]any{
			"metadata": map[string]any{"labels": patchLabels},
		})
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if _, err := nodes.Patch(ctx, node, types.MergePatchType, patch, metav1.PatchOptions{}); err != nil {
			if apierrors.IsNotFound(err) {
				http.Error(w, "unknown node: "+node, http.StatusNotFound)
				return
			}
			http.Error(w, "patch node: "+err.Error(), http.StatusBadGateway)
			return
		}
		// The visibility filter must observe the new ownership on its very
		// next read, not up to a TTL later.
		g.invalidateNodeCache(cluster)
		writeJSON(w, http.StatusOK, map[string]any{"node": node, "labels": req.Labels})
		return
	}

	list, err := nodes.List(ctx, metav1.ListOptions{})
	if err != nil {
		http.Error(w, "list nodes: "+err.Error(), http.StatusBadGateway)
		return
	}
	out := make([]nodeLabelEntry, 0, len(list.Items))
	for i := range list.Items {
		n := &list.Items[i]
		h := health.Node(n)
		labels := n.Labels
		if labels == nil {
			labels = map[string]string{}
		}
		out = append(out, nodeLabelEntry{
			Name:         n.Name,
			Namespace:    n.Labels[nodeNamespaceLabel],
			Labels:       labels,
			Ready:        h.Ready,
			Cordoned:     n.Spec.Unschedulable,
			InstanceType: n.Labels[corev1.LabelInstanceTypeStable],
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	writeJSON(w, http.StatusOK, map[string]any{"nodes": out})
}
