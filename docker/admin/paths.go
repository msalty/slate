package main

import (
	"os"
	"path/filepath"
)

// Env is where everything lives. The defaults are the container's layout; the
// tests point it at temporary folders.
type Env struct {
	VaultDir  string // one folder per user, plus .spaces/ and .deleted/
	ConfigDir string // users.htpasswd, vault-folders, shared-folders.json
	RunDir    string // files that live only as long as the container
	HttpdBin  string
	HttpdConf string
	Htpasswd  string
}

func loadEnv() Env {
	return Env{
		VaultDir:  getenv("SLATE_VAULT_DIR", "/vault"),
		ConfigDir: getenv("SLATE_CONFIG_DIR", "/config"),
		RunDir:    getenv("SLATE_RUN_DIR", "/tmp/slate"),
		HttpdBin:  getenv("SLATE_HTTPD", "/usr/local/apache2/bin/httpd"),
		HttpdConf: getenv("SLATE_HTTPD_CONF", "/usr/local/apache2/conf/slate.conf"),
		Htpasswd:  getenv("SLATE_HTPASSWD", "/usr/local/apache2/bin/htpasswd"),
	}
}

func getenv(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func (e Env) usersFile() string  { return filepath.Join(e.ConfigDir, "users.htpasswd") }
func (e Env) lockFile() string   { return filepath.Join(e.ConfigDir, ".users.lock") }
func (e Env) deletedDir() string { return filepath.Join(e.VaultDir, ".deleted") }
func (e Env) vaultOf(name string) string {
	return filepath.Join(e.VaultDir, name)
}
func (e Env) foldersFile() string { return filepath.Join(e.ConfigDir, "vault-folders") }
func (e Env) sharedFile() string  { return filepath.Join(e.ConfigDir, "shared-folders.json") }
func (e Env) spacesDir() string   { return filepath.Join(e.VaultDir, ".spaces") }
func (e Env) spaceOf(id string) string {
	return filepath.Join(e.spacesDir(), id)
}
func (e Env) usersConf() string   { return filepath.Join(e.RunDir, "users.conf") }
func (e Env) addressConf() string { return filepath.Join(e.RunDir, "address.conf") }
func (e Env) adminFile() string   { return filepath.Join(e.RunDir, "admin.htpasswd") }
func (e Env) secretFile() string  { return filepath.Join(e.RunDir, "secret") }
func (e Env) pidFile() string     { return filepath.Join(e.RunDir, "httpd.pid") }
