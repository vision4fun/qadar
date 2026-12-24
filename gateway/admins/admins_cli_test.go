package main

import (
	"bytes"
	"strings"
	"testing"
)

// The offline break-glass subcommand shares the roster semantics of the
// HTTP API: duplicate add refused, last admin never removable, unknown
// removal reported. It must work on a roster whose only admin can no
// longer log in — that is the whole point.
func TestAdminsCLI(t *testing.T) {
	repo := newMemRepo()
	var out bytes.Buffer
	run := func(args ...string) error {
		out.Reset()
		return adminsCommand(repo, args, &out)
	}

	// Empty roster lists a hint, not an error.
	if err := run("list"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "no super admins") {
		t.Fatalf("empty list output = %q", out.String())
	}

	// add registers the replacement for the locked-out admin.
	if err := run("add", "new-admin@example.com"); err != nil {
		t.Fatal(err)
	}
	if ok, _ := repo.IsAdmin("new-admin@example.com"); !ok {
		t.Fatal("add did not register the admin")
	}
	if !strings.Contains(out.String(), "reconciles cluster-admin bindings automatically") {
		t.Fatalf("add output missing reconcile note: %q", out.String())
	}
	if err := run("list"); err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(out.String()) != "new-admin@example.com" {
		t.Fatalf("list output = %q", out.String())
	}

	// Duplicate add and invalid usernames are refused.
	if err := run("add", "new-admin@example.com"); err == nil || !strings.Contains(err.Error(), "already a super admin") {
		t.Fatalf("duplicate add err = %v", err)
	}
	for _, bad := range []string{"", "  ", "two words"} {
		if err := run("add", bad); err == nil {
			t.Fatalf("invalid username %q accepted", bad)
		}
	}

	// remove works while a replacement remains, then guards the last one.
	if err := run("add", "old-admin@example.com"); err != nil {
		t.Fatal(err)
	}
	if err := run("remove", "old-admin@example.com"); err != nil {
		t.Fatal(err)
	}
	if ok, _ := repo.IsAdmin("old-admin@example.com"); ok {
		t.Fatal("remove did not revoke")
	}
	if err := run("remove", "old-admin@example.com"); err == nil || !strings.Contains(err.Error(), "unknown admin") {
		t.Fatalf("unknown removal err = %v", err)
	}
	if err := run("remove", "new-admin@example.com"); err == nil || !strings.Contains(err.Error(), "last super admin") {
		t.Fatalf("last admin removal err = %v", err)
	}

	// Usage errors: no action, unknown action, wrong arity.
	for _, args := range [][]string{{}, {"promote", "x"}, {"add"}, {"remove"}, {"list", "extra"}} {
		if err := run(args...); err == nil {
			t.Fatalf("args %v accepted", args)
		}
	}
}

// Flags may sit before or after the positional action/username; the
// separated --postgres-dsn value must travel with its flag.
func TestAdminsArgsReorder(t *testing.T) {
	for _, tc := range []struct {
		in   []string
		want []string
	}{
		{
			in:   []string{"add", "bob", "--postgres-dsn", "postgres://x"},
			want: []string{"--postgres-dsn", "postgres://x", "add", "bob"},
		},
		{
			in:   []string{"--postgres-dsn", "postgres://x", "list"},
			want: []string{"--postgres-dsn", "postgres://x", "list"},
		},
		{
			in:   []string{"remove", "bob", "--postgres-dsn=postgres://x"},
			want: []string{"--postgres-dsn=postgres://x", "remove", "bob"},
		},
		{
			in:   []string{"list"},
			want: []string{"list"},
		},
	} {
		got := reorderAdminsArgs(tc.in)
		if strings.Join(got, "\x00") != strings.Join(tc.want, "\x00") {
			t.Fatalf("reorder(%v) = %v, want %v", tc.in, got, tc.want)
		}
	}
}
