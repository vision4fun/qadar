package main

import (
	"context"
	"time"
)

// Per-cluster child launch parameter overrides (childparams.go catalog).
// Only non-empty overrides are stored; an absent key means the catalog
// default applies. Cluster removal cascades the rows.

func (s *pgStore) ListClusterParams(cluster string) (map[string]string, error) {
	rows, err := s.db.Query(`SELECT key, value FROM radar_mc_cluster_params WHERE cluster = $1`, cluster)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var key, value string
		if err := rows.Scan(&key, &value); err != nil {
			return nil, err
		}
		out[key] = value
	}
	return out, rows.Err()
}

// SetClusterParams replaces the cluster's override set in one transaction:
// a PUT is a full replacement, empty values drop their row (back to the
// catalog default). The caller has already whitelisted and validated keys.
func (s *pgStore) SetClusterParams(cluster string, params map[string]string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM radar_mc_cluster_params WHERE cluster = $1`, cluster); err != nil {
		return err
	}
	for key, value := range params {
		if value == "" {
			continue
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO radar_mc_cluster_params (cluster, key, value) VALUES ($1, $2, $3)`,
			cluster, key, value); err != nil {
			return err
		}
	}
	return tx.Commit()
}
