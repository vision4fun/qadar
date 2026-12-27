package main

import (
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
)

// Offline break-glass for the super-admin roster:
//
//	multicluster admins list
//	multicluster admins add <username>
//	multicluster admins remove <username>
//
// The only credential is --postgres-dsn (or RADAR_TIMELINE_POSTGRES_DSN):
// the database is already the trust root of the gateway (it holds the
// session secret), so whoever can reach it is the operator. This recovers
// a gateway whose sole admin can no longer log in, without adding any
// HTTP surface. Gateway authorization reads the roster per request, so
// changes apply immediately; a running gateway watches the roster and
// reconciles the cluster-admin bindings within seconds (no restart).

const adminsUsage = `usage: multicluster admins <list|add|remove|disable|enable> [username] [--postgres-dsn DSN]

  list             print the super-admin roster
  add <username>   register a super admin (the OIDC username, usually an email)
  remove <username> revoke one (never the last)
  disable <username> deny login and new Cookie/PAT requests for any SSO account
  enable <username>  restore access for the account

The DSN may also come from RADAR_TIMELINE_POSTGRES_DSN. A running gateway
reconciles cluster-admin bindings automatically within seconds — no restart
needed.`

// runAdminsCommand parses the subcommand flags, opens the store and
// dispatches. Kept separate from main so the flag set never collides with
// the server flags.
func runAdminsCommand(args []string) error {
	fs := flag.NewFlagSet("admins", flag.ContinueOnError)
	fs.Usage = func() { fmt.Fprintln(fs.Output(), adminsUsage) }
	dsn := fs.String("postgres-dsn", os.Getenv("RADAR_TIMELINE_POSTGRES_DSN"),
		"PostgreSQL DSN of the gateway store. Env: RADAR_TIMELINE_POSTGRES_DSN")
	if err := fs.Parse(reorderAdminsArgs(args)); err != nil {
		return err
	}
	if *dsn == "" {
		return errors.New("--postgres-dsn is required (or RADAR_TIMELINE_POSTGRES_DSN)")
	}
	store, err := openClusterStore(*dsn)
	if err != nil {
		return err
	}
	defer store.Close()
	return adminsCommand(store, fs.Args(), os.Stdout)
}

// reorderAdminsArgs moves flags ahead of positional words so both
// "admins add bob --postgres-dsn X" and "admins --postgres-dsn X add bob"
// parse (the stdlib flag package stops at the first positional word).
func reorderAdminsArgs(args []string) []string {
	var flags, positional []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !strings.HasPrefix(a, "-") {
			positional = append(positional, a)
			continue
		}
		flags = append(flags, a)
		// A separated value belongs to its flag, not to the positional list.
		if !strings.Contains(a, "=") && strings.TrimLeft(a, "-") == "postgres-dsn" && i+1 < len(args) {
			i++
			flags = append(flags, args[i])
		}
	}
	return append(flags, positional...)
}

// adminsCommand executes one roster action against the store. The repo
// seam keeps it unit-testable with the in-memory fake.
func adminsCommand(repo clusterRepo, args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New(adminsUsage)
	}
	action := args[0]
	switch action {
	case "list":
		if len(args) != 1 {
			return errors.New("usage: admins list")
		}
		admins, err := repo.ListAdmins()
		if err != nil {
			return err
		}
		if len(admins) == 0 {
			fmt.Fprintln(out, "no super admins registered; provision one with admins add <username>")
			return nil
		}
		for _, name := range admins {
			fmt.Fprintln(out, name)
		}
		return nil

	case "add":
		if len(args) != 2 {
			return errors.New("usage: admins add <username>")
		}
		name := strings.TrimSpace(args[1])
		if name == "" || strings.ContainsAny(name, " \t\r\n") {
			return errors.New("username is required (the OIDC username, usually an email)")
		}
		if err := repo.AddAdmin(name); err != nil {
			if strings.Contains(err.Error(), "duplicate") {
				return fmt.Errorf("already a super admin: %s", name)
			}
			return err
		}
		fmt.Fprintf(out, "super admin added: %s\n", name)
		fmt.Fprintln(out, "note: a running gateway reconciles cluster-admin bindings automatically within seconds")
		return nil

	case "remove":
		if len(args) != 2 {
			return errors.New("usage: admins remove <username>")
		}
		name := strings.TrimSpace(args[1])
		if err := repo.RemoveAdmin(name); err != nil {
			switch {
			case errors.Is(err, errLastAdmin):
				return fmt.Errorf("%w (add a replacement first)", err)
			case errors.Is(err, sql.ErrNoRows):
				return fmt.Errorf("unknown admin: %s", name)
			default:
				return err
			}
		}
		fmt.Fprintf(out, "super admin removed: %s\n", name)
		fmt.Fprintln(out, "note: a running gateway reconciles cluster-admin bindings automatically within seconds")
		return nil

	case "disable", "enable":
		if len(args) != 2 {
			return fmt.Errorf("usage: admins %s <username>", action)
		}
		name := strings.TrimSpace(args[1])
		if name == "" || strings.ContainsAny(name, " \t\r\n") {
			return errors.New("username is required")
		}
		if err := repo.SetUserDisabled(name, action == "disable"); err != nil {
			return err
		}
		fmt.Fprintf(out, "account %sd: %s\n", action, name)
		return nil
	default:
		return fmt.Errorf("unknown admins action %q\n%s", action, adminsUsage)
	}
}
