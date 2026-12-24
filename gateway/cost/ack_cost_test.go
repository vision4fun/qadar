package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func TestACKNodeInfoFromNode(t *testing.T) {
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: "node-a", Labels: map[string]string{
			"beta.kubernetes.io/instance-type":         "ecs.g7.large",
			"failure-domain.beta.kubernetes.io/region": "cn-beijing",
		}},
		Spec: corev1.NodeSpec{ProviderID: "cn-beijing.i-abc"},
		Status: corev1.NodeStatus{Capacity: corev1.ResourceList{
			corev1.ResourceCPU:    resource.MustParse("4"),
			corev1.ResourceMemory: resource.MustParse("8Gi"),
		}},
	}
	info := ackNodeInfoFromNode(node)
	if info.cpuCapacity != 4 || info.memoryCapacity != 8*1024*1024*1024 {
		t.Fatalf("capacity = %+v", info)
	}
	if info.providerID != "cn-beijing.i-abc" || info.instanceType != "ecs.g7.large" || info.region != "cn-beijing" {
		t.Fatalf("identity = %+v", info)
	}
	// Standard topology labels win over the beta spellings.
	node.Labels["node.kubernetes.io/instance-type"] = "ecs.g8i.xlarge"
	node.Labels["topology.kubernetes.io/region"] = "cn-hangzhou"
	info = ackNodeInfoFromNode(node)
	if info.instanceType != "ecs.g8i.xlarge" || info.region != "cn-hangzhou" {
		t.Fatalf("standard labels = %+v", info)
	}
	// A bare node degrades to zero capacity, never a panic.
	if info := ackNodeInfoFromNode(&corev1.Node{}); info.cpuCapacity != 0 || info.memoryCapacity != 0 {
		t.Fatalf("bare node = %+v", info)
	}
}

func TestDetectACKCostWeightsSource(t *testing.T) {
	ctx := context.Background()
	t.Run("args", func(t *testing.T) {
		cs := fake.NewSimpleClientset(&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: ackAdapterName, Namespace: ackCostNamespace},
			Spec: appsv1.DeploymentSpec{Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{
				Args: []string{"--cost-weights={\"cpu\":\"0.6\",\"memory\":\"0.4\"}"},
			}}}}},
		})
		cpu, memory, source := detectACKCostWeightsSource(ctx, cs)
		if cpu != 0.6 || memory != 0.4 || source != "args" {
			t.Fatalf("= (%v,%v,%q)", cpu, memory, source)
		}
	})
	t.Run("helm", func(t *testing.T) {
		payload := helmReleaseFixture(t, map[string]any{"config": map[string]any{"costWeights": map[string]any{"cpu": "0.0", "memory": "1.0"}}})
		cs := fake.NewSimpleClientset(&corev1.Secret{ObjectMeta: metav1.ObjectMeta{
			Name: "sh.helm.release.v1." + ackAdapterName + ".v1", Namespace: ackCostNamespace,
			Labels: map[string]string{"owner": "helm", "name": ackAdapterName},
		}, Data: map[string][]byte{"release": payload}})
		cpu, memory, source := detectACKCostWeightsSource(ctx, cs)
		if cpu != 0 || memory != 1 || source != "helm" {
			t.Fatalf("= (%v,%v,%q)", cpu, memory, source)
		}
	})
	t.Run("default", func(t *testing.T) {
		cpu, memory, source := detectACKCostWeightsSource(ctx, fake.NewSimpleClientset())
		if cpu != 1 || memory != 0 || source != "default" {
			t.Fatalf("= (%v,%v,%q)", cpu, memory, source)
		}
	})
}

func TestParseACKWeights(t *testing.T) {
	// Documented default spells the weights as strings.
	cpu, memory, ok := parseACKWeightsJSON(`{"cpu":"1.0","memory":"0.0"}`)
	if !ok || cpu != 1 || memory != 0 {
		t.Fatalf("string weights = (%v,%v,%v)", cpu, memory, ok)
	}
	cpu, memory, ok = parseACKWeightsJSON(`{"cpu":0.6,"memory":0.4}`)
	if !ok || cpu != 0.6 || memory != 0.4 {
		t.Fatalf("numeric weights = (%v,%v,%v)", cpu, memory, ok)
	}
	for _, bad := range []string{`{"cpu":"1.0"}`, `{"cpu":"x","memory":"0"}`, `[]`, `null`, `not json`} {
		if _, _, ok := parseACKWeightsJSON(bad); ok {
			t.Errorf("parseACKWeightsJSON(%q) accepted", bad)
		}
	}
}

// helmReleaseFixture packs a release JSON the way Helm stores it:
// base64(gzip(json)).
func helmReleaseFixture(t *testing.T, release map[string]any) []byte {
	t.Helper()
	raw, err := json.Marshal(release)
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return []byte(base64.StdEncoding.EncodeToString(buf.Bytes()))
}

func TestDecodeHelmRelease(t *testing.T) {
	payload := helmReleaseFixture(t, map[string]any{"config": map[string]any{"costWeights": map[string]any{"cpu": "0.0", "memory": "1.0"}}})
	release, err := decodeHelmRelease(payload)
	if err != nil {
		t.Fatal(err)
	}
	cpu, memory, ok := parseACKWeights(release["config"].(map[string]any)["costWeights"])
	if !ok || cpu != 0 || memory != 1 {
		t.Fatalf("weights = (%v,%v,%v)", cpu, memory, ok)
	}
	if _, err := decodeHelmRelease([]byte("not base64!")); err == nil {
		t.Fatal("garbage payload accepted")
	}
	if _, err := decodeHelmRelease(nil); err == nil {
		t.Fatal("empty payload accepted")
	}
}

func TestHelmReleaseVersion(t *testing.T) {
	if v := helmReleaseVersion("sh.helm.release.v1.ack-alibaba-cloud-metrics-adapter.v12"); v != 12 {
		t.Fatalf("version = %d", v)
	}
	if v := helmReleaseVersion("no-version"); v != 0 {
		t.Fatalf("version = %d", v)
	}
}

func TestDetectACKCostWeights(t *testing.T) {
	ctx := context.Background()
	t.Run("deployment args win", func(t *testing.T) {
		cs := fake.NewSimpleClientset(&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: ackAdapterName, Namespace: ackCostNamespace},
			Spec: appsv1.DeploymentSpec{Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{
				Args: []string{"--cost-weights={\"cpu\":\"0.0\",\"memory\":\"1.0\"}"},
			}}}}},
		})
		cpu, memory := detectACKCostWeights(ctx, cs)
		if cpu != 0 || memory != 1 {
			t.Fatalf("weights = (%v,%v)", cpu, memory)
		}
	})
	t.Run("helm values fallback, newest revision, config over chart", func(t *testing.T) {
		old := helmReleaseFixture(t, map[string]any{"config": map[string]any{"costWeights": map[string]any{"cpu": "1.0", "memory": "0.0"}}})
		newer := helmReleaseFixture(t, map[string]any{
			"config": map[string]any{"costWeights": map[string]any{"cpu": "0.0", "memory": "1.0"}},
			"chart":  map[string]any{"values": map[string]any{"costWeights": map[string]any{"cpu": "1.0", "memory": "0.0"}}},
		})
		cs := fake.NewSimpleClientset(
			&corev1.Secret{ObjectMeta: metav1.ObjectMeta{
				Name: "sh.helm.release.v1." + ackAdapterName + ".v1", Namespace: ackCostNamespace,
				Labels: map[string]string{"owner": "helm", "name": ackAdapterName},
			}, Data: map[string][]byte{"release": old}},
			&corev1.Secret{ObjectMeta: metav1.ObjectMeta{
				Name: "sh.helm.release.v1." + ackAdapterName + ".v2", Namespace: ackCostNamespace,
				Labels: map[string]string{"owner": "helm", "name": ackAdapterName},
			}, Data: map[string][]byte{"release": newer}},
		)
		cpu, memory := detectACKCostWeights(ctx, cs)
		if cpu != 0 || memory != 1 {
			t.Fatalf("weights = (%v,%v)", cpu, memory)
		}
	})
	t.Run("documented default when nothing found", func(t *testing.T) {
		cpu, memory := detectACKCostWeights(ctx, fake.NewSimpleClientset())
		if cpu != 1 || memory != 0 {
			t.Fatalf("weights = (%v,%v)", cpu, memory)
		}
	})
}
