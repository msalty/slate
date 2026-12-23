package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"strconv"
	"strings"
	"syscall"
)

// defaultLogLevel quietens the modules whose messages name a request's path,
// which for WebDAV is a note's title. core is quietened everywhere, not only
// under /dav/: it logs a malformed address before any <Location> applies.
// mpm_event is quietened for one warning, "long lost child came home", which
// follows every reload the admin page triggers and means nothing. httpdArgs
// covers the messages LogLevel misses.
const defaultLogLevel = "warn core:crit dav:crit dav_fs:crit authz_core:crit auth_basic:crit mpm_event:error"

// start is the container's entrypoint. It runs as root when the container
// does, prepares what Apache needs, and then runs Apache as PUID/PGID. When
// the container is started as some other user (compose `user:`), it does the
// same without the ownership changes, and Apache runs as that user.
func start(env Env) error {
	puid, err := envID("PUID", 1000)
	if err != nil {
		return err
	}
	pgid, err := envID("PGID", 1000)
	if err != nil {
		return err
	}
	root := os.Geteuid() == 0
	if !root && os.Geteuid() != puid {
		log.Printf("running as uid %d, not PUID %d: files are written as uid %d", os.Geteuid(), puid, os.Geteuid())
	}

	if err := setApacheEnv(); err != nil {
		return err
	}

	own := func(path string) error {
		if !root {
			return nil
		}
		return os.Lchown(path, puid, pgid)
	}

	// The volumes. Only their top folders are handed to PUID/PGID, and only
	// when they are not already: a vault's own files are never touched.
	for _, dir := range []string{env.VaultDir, env.ConfigDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
		if root {
			if fi, err := os.Stat(dir); err == nil {
				if st, ok := fi.Sys().(*syscall.Stat_t); ok && (int(st.Uid) != puid || int(st.Gid) != pgid) {
					if err := own(dir); err != nil {
						return fmt.Errorf("giving %s to %d:%d: %w", dir, puid, pgid, err)
					}
				}
			}
		}
	}

	// Files that last as long as the container: rebuilt at every start.
	if err := os.RemoveAll(env.RunDir); err != nil {
		return err
	}
	if err := os.Mkdir(env.RunDir, 0o700); err != nil {
		return err
	}
	if err := own(env.RunDir); err != nil {
		return err
	}

	adminPassword, err := readAdminPassword()
	if err != nil {
		return err
	}
	os.Unsetenv("ADMIN_PASSWORD") // Apache and slate-admin's page never need it
	if adminPassword != "" {
		hash, err := htpasswdHasher(env.Htpasswd, adminCost)("admin", adminPassword)
		if err != nil {
			return err
		}
		if err := os.WriteFile(env.adminFile(), []byte("admin:"+hash+"\n"), 0o600); err != nil {
			return err
		}
		if err := own(env.adminFile()); err != nil {
			return err
		}
	} else {
		log.Print("No admin password is set (ADMIN_PASSWORD_FILE or ADMIN_PASSWORD), so the admin page is off.")
	}

	enforced := enforcedURL()
	if enforced != "" {
		log.Printf("Pages opened at any address but %s are sent there (SLATE_URL). SLATE_URL_ENFORCE=off stops that.", enforced)
	}
	if err := os.WriteFile(env.addressConf(), renderAddressConf(enforced), 0o600); err != nil {
		return err
	}
	if err := own(env.addressConf()); err != nil {
		return err
	}

	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return err
	}
	if err := os.WriteFile(env.secretFile(), []byte(hex.EncodeToString(secret)), 0o600); err != nil {
		return err
	}
	if err := own(env.secretFile()); err != nil {
		return err
	}

	// The password file: made empty if there is none, so Apache can open it.
	if _, err := os.Stat(env.usersFile()); errors.Is(err, os.ErrNotExist) {
		if err := os.WriteFile(env.usersFile(), nil, 0o600); err != nil {
			return err
		}
		if err := own(env.usersFile()); err != nil {
			return err
		}
	}
	users, err := readUsers(env.usersFile())
	if err != nil {
		return err
	}
	if err := applyUsers(env, names(users), false); err != nil {
		return err
	}
	if err := own(env.usersConf()); err != nil {
		return err
	}

	if root {
		// Apache opens its logs by path (/proc/self/fd/1 and 2), which checks
		// the owner of the container's stdout and stderr: root's, until now.
		for _, f := range []*os.File{os.Stdout, os.Stderr} {
			if err := f.Chown(puid, pgid); err != nil {
				log.Printf("could not hand %s to %d:%d, so Apache may not be able to log: %v", f.Name(), puid, pgid, err)
			}
		}
		if err := dropTo(puid, pgid); err != nil {
			return err
		}
	}
	// Checked as the user Apache will run as, since that is who has to write.
	for _, dir := range []string{env.VaultDir, env.ConfigDir} {
		if err := checkWritable(dir); err != nil {
			return fmt.Errorf("%s is not writable by uid %d, gid %d (PUID/PGID): %w", dir, os.Geteuid(), os.Getegid(), err)
		}
	}
	for _, u := range users {
		if _, err := os.Stat(env.vaultOf(u.Name)); err != nil {
			log.Printf("user %s has no folder at %s, so their URL answers 403 until one is made", u.Name, env.vaultOf(u.Name))
		}
	}

	admin := newAdmin(env, false)
	if err := admin.RepairShared(); err != nil {
		return err
	}
	admin.finishErasing()

	return syscall.Exec(env.HttpdBin, httpdArgs(env, os.Getenv("SLATE_LOG_LEVEL")), os.Environ())
}

// httpdArgs is the command line Apache runs with. LogLevel does not reach
// every message: one that mod_dav_fs logs without a request (AH10629 and
// AH10630, a COPY that cannot open a file, with its path) is held only to
// Apache's startup level, which is warn unless -e sets it. No directive can,
// and it lasts as long as the process, reloads included. So the default levels
// come with -e crit. The reasons Apache gives for not starting still show:
// they are logged at crit or above, or printed. A SLATE_LOG_LEVEL someone
// chose is left alone, so that it hides nothing.
func httpdArgs(env Env, logLevel string) []string {
	argv := []string{"httpd", "-f", env.HttpdConf, "-DFOREGROUND"}
	if logLevel == defaultLogLevel {
		argv = append(argv, "-e", "crit")
	}
	return argv
}

// setApacheEnv checks SLATE_URL and sets the variable slate.conf reads. start
// runs Apache with it; the CLI needs it too, to test the config before a
// reload.
func setApacheEnv() error {
	if _, err := publicURL(os.Getenv("SLATE_URL")); err != nil {
		return err
	}
	if os.Getenv("SLATE_LOG_LEVEL") == "" {
		os.Setenv("SLATE_LOG_LEVEL", defaultLogLevel)
	}
	return nil
}

func envID(name string, fallback int) (int, error) {
	v := os.Getenv(name)
	if v == "" {
		return fallback, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("%s must be a number, not %q", name, v)
	}
	return n, nil
}

// publicURL checks SLATE_URL, the address users are shown and sent to
// (address.go), and gives it as scheme://host[:port]. It is optional.
func publicURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" ||
		(u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return "", fmt.Errorf("SLATE_URL must be an address like https://notes.example.com, not %q", raw)
	}
	return u.Scheme + "://" + u.Host, nil
}

func readAdminPassword() (string, error) {
	if path := os.Getenv("ADMIN_PASSWORD_FILE"); path != "" {
		raw, err := os.ReadFile(path)
		if err != nil {
			return "", fmt.Errorf("ADMIN_PASSWORD_FILE: %w", err)
		}
		p := strings.TrimRight(string(raw), "\r\n")
		if p == "" {
			return "", fmt.Errorf("ADMIN_PASSWORD_FILE %s is empty", path)
		}
		return p, validAdminPassword(p)
	}
	p := os.Getenv("ADMIN_PASSWORD")
	if p == "" {
		return "", nil
	}
	return p, validAdminPassword(p)
}

func validAdminPassword(p string) error {
	if err := validPassword(p); err != nil {
		return fmt.Errorf("admin password: %w", err)
	}
	return nil
}

// dropTo gives up root for good. Go applies set*id to every thread.
func dropTo(uid, gid int) error {
	if err := syscall.Setgroups([]int{}); err != nil {
		return fmt.Errorf("setgroups: %w", err)
	}
	if err := syscall.Setgid(gid); err != nil {
		return fmt.Errorf("setgid %d: %w", gid, err)
	}
	if err := syscall.Setuid(uid); err != nil {
		return fmt.Errorf("setuid %d: %w", uid, err)
	}
	return nil
}

func checkWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".slate-write-check-*")
	if err != nil {
		return err
	}
	name := f.Name()
	f.Close()
	return os.Remove(name)
}
