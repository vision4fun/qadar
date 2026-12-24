package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

// Child launch parameters managed by the gateway, per adopted cluster.
// The catalog below is the whitelist: ONLY explicitly declared parameters
// are manageable — the API refuses any other key, and spawn only ever
// appends flags derived from this list. Adding a managed parameter means
// declaring it here (key = the Radar flag name, no leading dashes).
//
// Stored overrides live in radar_mc_cluster_params (store_childparams.go);
// an absent/empty override means the catalog default applies. The debug
// image default points at a China-reachable mirror because the upstream
// busybox:latest default rides Docker Hub.

// childParamSpec declares one managed Radar launch parameter. Kind selects
// the value domain: "image" = container image reference, "bool" = a Radar
// boolean flag accepting only "true"/"false" (rendered as --key=value).
type childParamSpec struct {
	Key         string `json:"key"`
	Kind        string `json:"kind"`
	Label       string `json:"label"`
	Description string `json:"description"`
	Default     string `json:"default"`
}

// childParamCatalog is the ordered whitelist of managed parameters.
var childParamCatalog = []childParamSpec{
	{
		Key:         "debug-image",
		Kind:        "image",
		Label:       "Debug image",
		Description: "Image for ephemeral debug containers and node debug pods (--debug-image).",
		Default:     "registry.cn-beijing.aliyuncs.com/acs/busybox:latest",
	},
	{
		Key:         "reachability-image",
		Kind:        "image",
		Label:       "Reachability probe image",
		Description: "Image for the in-cluster reachability probe Job (--reachability-image). Empty keeps Radar's own resolution: its pod image, RADAR_IMAGE, then the published release image.",
		Default:     "",
	},
	{
		Key:         "disable-exec",
		Kind:        "bool",
		Label:       "Disable exec",
		Description: "Turn off pod exec on this cluster's Radar instance: terminal, debug shells, pod file browsing, CloudNativePG sessions and MCP exec_pod (--disable-exec). Empty keeps exec enabled (Radar's default).",
		Default:     "",
	},
}

// childParamValueRE accepts a container image reference (registry host with
// optional port, repository path, tag or digest) and nothing else: no
// whitespace, no leading dash (flag injection), no shell metacharacters.
var childParamValueRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$`)

func childParamSpecFor(key string) *childParamSpec {
	for i := range childParamCatalog {
		if childParamCatalog[i].Key == key {
			return &childParamCatalog[i]
		}
	}
	return nil
}

// validateChildParamValue checks one override before it is persisted or
// reaches a command line. Empty is valid — it means "use the default".
func validateChildParamValue(spec *childParamSpec, value string) error {
	if value == "" {
		return nil
	}
	if spec.Kind == "bool" {
		if value != "true" && value != "false" {
			return fmt.Errorf("%s: value must be true or false", spec.Key)
		}
		return nil
	}
	if len(value) > 512 || !childParamValueRE.MatchString(value) {
		return fmt.Errorf("%s: value must be a container image reference like registry.example.com/ns/image:tag", spec.Key)
	}
	return nil
}

// normalizeChildParams validates a PUT payload and reduces it to the stored
// shape: only whitelisted keys, trimmed values, empty overrides dropped
// (absent = catalog default). Unknown keys are refused, never ignored.
func normalizeChildParams(in map[string]string) (map[string]string, error) {
	out := map[string]string{}
	for key, value := range in {
		spec := childParamSpecFor(key)
		if spec == nil {
			return nil, fmt.Errorf("unknown child parameter: %s (only declared parameters are managed)", key)
		}
		value = strings.TrimSpace(value)
		if err := validateChildParamValue(spec, value); err != nil {
			return nil, err
		}
		if value != "" {
			out[key] = value
		}
	}
	return out, nil
}

// childParamArgs renders the launch flags for one cluster: catalog order,
// override wins over the default, an empty effective value adds no flag
// (Radar's own built-in behavior applies).
func childParamArgs(stored map[string]string) []string {
	var args []string
	for _, spec := range childParamCatalog {
		value := stored[spec.Key]
		if value == "" {
			value = spec.Default
		}
		if value != "" {
			args = append(args, "--"+spec.Key+"="+value)
		}
	}
	return args
}

// sameChildParams reports whether two stored override sets render the same
// launch flags — an unchanged PUT must not restart the child.
func sameChildParams(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for key, value := range a {
		if b[key] != value {
			return false
		}
	}
	return true
}

// childParamView is one catalog row as the settings page sees it: the
// declaration, the stored override ("" = none) and the effective value.
type childParamView struct {
	childParamSpec
	Value     string `json:"value"`
	Effective string `json:"effective"`
}

func childParamViews(stored map[string]string) []childParamView {
	out := make([]childParamView, 0, len(childParamCatalog))
	for _, spec := range childParamCatalog {
		value := stored[spec.Key]
		effective := value
		if effective == "" {
			effective = spec.Default
		}
		out = append(out, childParamView{childParamSpec: spec, Value: value, Effective: effective})
	}
	return out
}

// isClusterChildParamsPath reports whether the tail of an /api/clusters/
// path is "<cluster>/child-params" — this route wins over cluster
// DELETE/PATCH, same contract as node-labels.
func isClusterChildParamsPath(rest string) bool {
	i := strings.Index(rest, "/")
	return i > 0 && rest[i+1:] == "child-params"
}

// handleChildParamCatalog serves the whitelist declaration itself (no
// cluster scope): the adopt form renders its parameter inputs from this
// list, so a newly declared parameter appears everywhere automatically.
// Super admin only, same gate as the per-cluster endpoints.
func (g *gateway) handleChildParamCatalog(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !g.authorizedWrite(w, r) {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"params": childParamCatalog})
}

// handleClusterChildParams serves GET (catalog + stored overrides) and PUT
// (replace the override set), super admin only (authorizedWrite). A PUT
// that changes the effective launch flags restarts the cluster's child on
// the same port; an unchanged PUT is a no-op.
func (g *gateway) handleClusterChildParams(w http.ResponseWriter, r *http.Request, rawCluster string) {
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

	if r.Method == http.MethodPut {
		var req struct {
			Params map[string]string `json:"params"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
			http.Error(w, "invalid JSON body: "+err.Error(), http.StatusBadRequest)
			return
		}
		params, err := normalizeChildParams(req.Params)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := g.sup.applyChildParams(*rec, params); err != nil {
			msg := err.Error()
			code := http.StatusBadRequest
			switch {
			case strings.Contains(msg, "unknown cluster"):
				code = http.StatusNotFound
			case strings.Contains(msg, "restart with new configuration"):
				code = http.StatusInternalServerError
			}
			http.Error(w, msg, code)
			return
		}
	}

	stored, err := g.sup.repo.ListClusterParams(cluster)
	if err != nil {
		http.Error(w, "load child parameters: "+err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"params": childParamViews(stored)})
}
