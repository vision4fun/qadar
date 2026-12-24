package main

// ACR connection persistence: one JSON blob in radar_mc_state, the same
// key/value table the session secret uses. No dedicated table — there is
// exactly one gateway-wide registry connection.

import (
	"database/sql"
	"encoding/json"
	"errors"
)

const acrStateKey = "acr_config"

// GetACRConfig returns the stored connection; the zero value means "not
// configured" (no row yet).
func (s *pgStore) GetACRConfig() (acrConfig, error) {
	var raw string
	err := s.db.QueryRow(`SELECT value FROM radar_mc_state WHERE key = $1`, acrStateKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return acrConfig{}, nil
	}
	if err != nil {
		return acrConfig{}, err
	}
	var cfg acrConfig
	if err := json.Unmarshal([]byte(raw), &cfg); err != nil {
		return acrConfig{}, err
	}
	return cfg, nil
}

func (s *pgStore) SetACRConfig(cfg acrConfig) error {
	raw, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(
		`INSERT INTO radar_mc_state (key, value) VALUES ($1, $2)
		 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, acrStateKey, string(raw))
	return err
}

func (s *pgStore) DeleteACRConfig() error {
	_, err := s.db.Exec(`DELETE FROM radar_mc_state WHERE key = $1`, acrStateKey)
	return err
}
