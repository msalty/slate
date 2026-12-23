package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
)

// What the admin chooses for the server as a whole, on the Server page.
type serverSettings struct {
	Version int  `json:"version"`
	SignUp  bool `json:"signUp"` // anyone who can open the sign-in page may make an account
}

func (e Env) settingsFile() string { return filepath.Join(e.ConfigDir, "settings.json") }

func readSettings(path string) (serverSettings, error) {
	s := serverSettings{Version: 1}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return s, err
	}
	if err := json.Unmarshal(raw, &s); err != nil {
		return serverSettings{}, fmt.Errorf("%s: %w", path, err)
	}
	if s.Version != 1 {
		return serverSettings{}, fmt.Errorf("%s is version %d, which this slate-admin does not know", path, s.Version)
	}
	return s, nil
}

func (a *Admin) SetSignUp(on bool) error {
	return a.locked(func() error {
		s, err := readSettings(a.env.settingsFile())
		if err != nil {
			return err
		}
		s.SignUp = on
		raw, err := json.MarshalIndent(s, "", "  ")
		if err != nil {
			return err
		}
		return writeFileAtomic(a.env.settingsFile(), append(raw, '\n'), 0o600)
	})
}

// signUpOpen is false when it cannot be told.
func (w *web) signUpOpen() bool {
	s, err := readSettings(w.env.settingsFile())
	if err != nil {
		log.Printf("slate-admin: %v", err)
	}
	return err == nil && s.SignUp
}
