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

// Offline management of the user–project–namespace authorization model.
// Projects are cluster-scoped — pick the cluster first:
//
//	multicluster projects list [cluster]
//	multicluster projects create <cluster> <name> [description]
//	multicluster projects delete <cluster> <name>
//	multicluster projects members <cluster> <name>
//	multicluster projects add-member <cluster> <name> <username> <readonly|ops>
//	multicluster projects remove-member <cluster> <name> <username>
//	multicluster projects namespaces <cluster> <name>
//	multicluster projects grant-ns <cluster> <name> <namespace>
//	multicluster projects revoke-ns <cluster> <name> <namespace>
//	multicluster grants list [cluster]
//	multicluster grants user <username>
//	multicluster grants grant <username> <cluster> <namespace> <readonly|ops>
//	multicluster grants revoke <username> <cluster> <namespace>
//
// Same trust model as the admins subcommand: the DSN is the only credential
// (the database already holds the session secret). A running gateway watches
// the grant fingerprint and reconciles the cluster RoleBindings within
// seconds — no restart needed.

const projectsUsage = `usage: multicluster projects <action> [args] [--postgres-dsn DSN]

Projects live inside one cluster — pick the cluster first.

  list [cluster]                                print projects (all clusters or one)
  create <cluster> <name> [description]         create a project in the cluster
  delete <cluster> <name>                       delete it (members/grants cascade)
  members <cluster> <name>                      list project members
  add-member <cluster> <name> <username> <readonly|ops>
                                                add or re-role a member
  remove-member <cluster> <name> <username>     remove a member
  namespaces <cluster> <name>                   list the project's namespace associations
  grant-ns <cluster> <name> <namespace>         associate a namespace of that cluster
                                                (pure scope — members access it at their own role)
  revoke-ns <cluster> <name> <namespace>        revoke one

The DSN may also come from RADAR_TIMELINE_POSTGRES_DSN. A running gateway
reconciles namespace RoleBindings automatically within seconds.`

const grantsUsage = `usage: multicluster grants <action> [args] [--postgres-dsn DSN]

  list [cluster]                                effective grants (all clusters or one)
  user <username>                               one user's direct namespace grants
  grant <username> <cluster> <namespace> <readonly|ops>
                                                grant a user a (cluster, namespace) pair
  revoke <username> <cluster> <namespace>       revoke one

The DSN may also come from RADAR_TIMELINE_POSTGRES_DSN. A running gateway
reconciles namespace RoleBindings automatically within seconds.`

// runGrantsCommand parses the subcommand flags, opens the store and
// dispatches. kind is "projects" or "grants"; kept separate from main so the
// flag set never collides with the server flags.
func runGrantsCommand(kind string, args []string) error {
	usage := projectsUsage
	if kind == "grants" {
		usage = grantsUsage
	}
	fs := flag.NewFlagSet(kind, flag.ContinueOnError)
	fs.Usage = func() { fmt.Fprintln(fs.Output(), usage) }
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
	if kind == "grants" {
		return grantsCommand(store, fs.Args(), os.Stdout)
	}
	return projectsCommand(store, fs.Args(), os.Stdout)
}

// projectsCommand executes one project action against the store. The repo
// seam keeps it unit-testable with the in-memory fake.
func projectsCommand(repo clusterRepo, args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New(projectsUsage)
	}
	action := args[0]
	switch action {
	case "list":
		if len(args) > 2 {
			return errors.New("usage: projects list [cluster]")
		}
		projects, err := repo.ListProjects()
		if err != nil {
			return err
		}
		if len(args) == 2 {
			filtered := projects[:0]
			for _, p := range projects {
				if p.Cluster == args[1] {
					filtered = append(filtered, p)
				}
			}
			projects = filtered
		}
		if len(projects) == 0 {
			fmt.Fprintln(out, "no projects")
			return nil
		}
		for _, p := range projects {
			fmt.Fprintf(out, "%s/%s\t%s\n", p.Cluster, p.Name, p.Description)
		}
		return nil

	case "create":
		if len(args) < 3 || len(args) > 4 {
			return errors.New("usage: projects create <cluster> <name> [description]")
		}
		if err := validateCLICluster(repo, args[1]); err != nil {
			return err
		}
		name := strings.TrimSpace(args[2])
		if !clusterNameRE.MatchString(name) {
			return fmt.Errorf("project name must match %s", clusterNameRE)
		}
		desc := ""
		if len(args) == 4 {
			desc = strings.TrimSpace(args[3])
		}
		if err := repo.CreateProject(args[1], name, desc); err != nil {
			if strings.Contains(err.Error(), "duplicate") {
				return fmt.Errorf("project already exists: %s/%s", args[1], name)
			}
			return err
		}
		fmt.Fprintf(out, "project created: %s/%s\n", args[1], name)
		return nil

	case "delete":
		if len(args) != 3 {
			return errors.New("usage: projects delete <cluster> <name>")
		}
		if err := repo.DeleteProject(args[1], args[2]); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return fmt.Errorf("unknown project: %s/%s", args[1], args[2])
			}
			return err
		}
		fmt.Fprintf(out, "project deleted: %s/%s (members and namespace grants cascaded)\n", args[1], args[2])
		fmt.Fprintln(out, reconcileNote)
		return nil

	case "members":
		if len(args) != 3 {
			return errors.New("usage: projects members <cluster> <name>")
		}
		members, err := repo.ListProjectMembers(args[1], args[2])
		if err != nil {
			return err
		}
		if len(members) == 0 {
			fmt.Fprintln(out, "no members")
			return nil
		}
		for _, m := range members {
			fmt.Fprintf(out, "%s\t%s\t%s\n", m.Username, m.Role, m.Source)
		}
		return nil

	case "add-member":
		if len(args) != 5 {
			return errors.New("usage: projects add-member <cluster> <name> <username> <readonly|ops>")
		}
		user := strings.TrimSpace(args[3])
		if !validGrantUsername(user) {
			return errors.New("username is required (the OIDC username, usually an email)")
		}
		if !validRole(args[4]) {
			return errors.New("role must be readonly or ops")
		}
		if err := repo.SetProjectMember(args[1], args[2], user, args[4], sourceManual); err != nil {
			return grantCLIStoreError(err, "project", args[1]+"/"+args[2])
		}
		fmt.Fprintf(out, "member set: %s → %s/%s (%s)\n", user, args[1], args[2], args[4])
		fmt.Fprintln(out, reconcileNote)
		return nil

	case "remove-member":
		if len(args) != 4 {
			return errors.New("usage: projects remove-member <cluster> <name> <username>")
		}
		if err := repo.RemoveProjectMember(args[1], args[2], args[3]); err != nil {
			return grantCLIStoreError(err, "member", args[3])
		}
		fmt.Fprintf(out, "member removed: %s from %s/%s\n", args[3], args[1], args[2])
		fmt.Fprintln(out, reconcileNote)
		return nil

	case "namespaces":
		if len(args) != 3 {
			return errors.New("usage: projects namespaces <cluster> <name>")
		}
		nss, err := repo.ListProjectNamespaces(args[1], args[2])
		if err != nil {
			return err
		}
		if len(nss) == 0 {
			fmt.Fprintln(out, "no namespace associations")
			return nil
		}
		for _, ns := range nss {
			fmt.Fprintln(out, ns)
		}
		return nil

	case "grant-ns":
		if len(args) != 4 {
			return errors.New("usage: projects grant-ns <cluster> <name> <namespace>")
		}
		if err := validateCLIGrantTarget(repo, args[1], args[3]); err != nil {
			return err
		}
		if err := repo.SetProjectNamespace(args[1], args[2], args[3]); err != nil {
			return grantCLIStoreError(err, "project", args[1]+"/"+args[2])
		}
		fmt.Fprintf(out, "namespace associated: %s/%s → %s (members access it at their own role)\n", args[1], args[2], args[3])
		fmt.Fprintln(out, reconcileNote)
		return nil

	case "revoke-ns":
		if len(args) != 4 {
			return errors.New("usage: projects revoke-ns <cluster> <name> <namespace>")
		}
		if err := repo.RemoveProjectNamespace(args[1], args[2], args[3]); err != nil {
			return grantCLIStoreError(err, "namespace grant", args[3])
		}
		fmt.Fprintf(out, "namespace revoked: %s/%s → %s\n", args[1], args[2], args[3])
		fmt.Fprintln(out, reconcileNote)
		return nil

	default:
		return fmt.Errorf("unknown projects action %q\n%s", action, projectsUsage)
	}
}

// grantsCommand executes one direct-user-grant action against the store.
func grantsCommand(repo clusterRepo, args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New(grantsUsage)
	}
	action := args[0]
	switch action {
	case "list":
		if len(args) > 2 {
			return errors.New("usage: grants list [cluster]")
		}
		clusters := []string{}
		if len(args) == 2 {
			clusters = append(clusters, args[1])
		} else {
			recs, err := repo.ListClusters()
			if err != nil {
				return err
			}
			for _, rec := range recs {
				clusters = append(clusters, rec.Name)
			}
		}
		any := false
		for _, cluster := range clusters {
			grants, err := repo.EffectiveGrants(cluster)
			if err != nil {
				return err
			}
			for _, g := range grants {
				fmt.Fprintf(out, "%s\t%s/%s\t%s\n", g.Username, g.Cluster, g.Namespace, g.Role)
				any = true
			}
		}
		if !any {
			fmt.Fprintln(out, "no effective grants (super admins are excluded — they hold cluster-admin)")
		}
		return nil

	case "user":
		if len(args) != 2 {
			return errors.New("usage: grants user <username>")
		}
		grants, err := repo.ListUserNamespaces(args[1])
		if err != nil {
			return err
		}
		printNamespaceGrants(out, grants)
		return nil

	case "grant":
		if len(args) != 5 {
			return errors.New("usage: grants grant <username> <cluster> <namespace> <readonly|ops>")
		}
		user := strings.TrimSpace(args[1])
		if !validGrantUsername(user) {
			return errors.New("username is required (the OIDC username, usually an email)")
		}
		if err := validateCLIGrantTarget(repo, args[2], args[3]); err != nil {
			return err
		}
		if !validRole(args[4]) {
			return errors.New("role must be readonly or ops")
		}
		if err := repo.SetUserNamespace(user, args[2], args[3], args[4]); err != nil {
			return err
		}
		fmt.Fprintf(out, "namespace granted: %s → %s/%s (%s)\n", user, args[2], args[3], args[4])
		fmt.Fprintln(out, reconcileNote)
		return nil

	case "revoke":
		if len(args) != 4 {
			return errors.New("usage: grants revoke <username> <cluster> <namespace>")
		}
		if err := repo.RemoveUserNamespace(args[1], args[2], args[3]); err != nil {
			return grantCLIStoreError(err, "namespace grant", args[2]+"/"+args[3])
		}
		fmt.Fprintf(out, "namespace revoked: %s → %s/%s\n", args[1], args[2], args[3])
		fmt.Fprintln(out, reconcileNote)
		return nil

	default:
		return fmt.Errorf("unknown grants action %q\n%s", action, grantsUsage)
	}
}

const reconcileNote = "note: a running gateway reconciles namespace RoleBindings automatically within seconds"

// validateCLICluster checks the cluster name and adoption before it reaches
// the store, so FK violations surface as friendly errors.
func validateCLICluster(repo clusterRepo, cluster string) error {
	if !clusterNameRE.MatchString(cluster) {
		return fmt.Errorf("cluster name must match %s", clusterNameRE)
	}
	recs, err := repo.ListClusters()
	if err != nil {
		return err
	}
	for _, rec := range recs {
		if rec.Name == cluster {
			return nil
		}
	}
	return fmt.Errorf("unknown cluster: %s (adopt it first)", cluster)
}

// validateCLIGrantTarget checks the (cluster, namespace) pair before it
// reaches the store, so FK violations surface as friendly errors.
func validateCLIGrantTarget(repo clusterRepo, cluster, namespace string) error {
	if err := validateCLICluster(repo, cluster); err != nil {
		return err
	}
	if !namespaceNameRE.MatchString(namespace) {
		return errors.New("namespace must be a DNS-1123 label (lowercase letters, digits, hyphens)")
	}
	return nil
}

func printNamespaceGrants(out io.Writer, grants []NamespaceGrant) {
	if len(grants) == 0 {
		fmt.Fprintln(out, "no namespace grants")
		return
	}
	for _, g := range grants {
		fmt.Fprintf(out, "%s/%s\t%s\n", g.Cluster, g.Namespace, g.Role)
	}
}

// grantCLIStoreError maps the not-found sentinel to a friendly message; FK
// violations (unknown project) arrive as store errors mentioning the key.
func grantCLIStoreError(err error, kind, name string) error {
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("unknown %s: %s", kind, name)
	}
	if strings.Contains(err.Error(), "foreign key") || strings.Contains(err.Error(), "violates") {
		return fmt.Errorf("unknown %s: %s", kind, name)
	}
	return err
}
