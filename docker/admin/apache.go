package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
)

// renderUsersConf writes one <Location> per user.
//
// One block per user, and not one regex block for all of them, is a security
// requirement rather than a style. A MOVE or COPY names its destination in a
// header, and Apache checks access to it with a sub-request; it skips that
// check when the sub-request lands in the same merged config as the request
// itself. Under a single regex block every user's URL is the same config, so
// Alice could MOVE a file into Bob's vault. With a block each, Bob's URL is a
// different config, the check runs, and it fails.
//
// Each block also requires the folder to exist, so the URL of a user whose
// folder has been archived answers 403 at once, never 404 (see RemoveUser).
//
// Names are interpolated as they are. That is safe only because every name has
// passed nameRE, which allows nothing but [a-z0-9_-].
func renderUsersConf(env Env, names []string) ([]byte, error) {
	var b bytes.Buffer
	b.WriteString("# Written by slate-admin. Changes here are lost on the next one.\n")
	for _, n := range names {
		if err := validName(n); err != nil {
			return nil, err
		}
		fmt.Fprintf(&b, `
<Location "/dav/%[1]s">
    Dav On
    AuthType Basic
    AuthName "Slate"
    AuthBasicProvider file
    AuthUserFile "%[2]s"
    AuthzSendForbiddenOnFailure On
    <RequireAll>
        Require user %[1]s
        Require expr "-d '%[3]s'"
    </RequireAll>
</Location>
`, n, env.usersFile(), env.vaultOf(n))
	}
	return b.Bytes(), nil
}

// renderAdminConf protects /admin/ with the admin password, or, when none is
// set, lets requests through to slate-admin, which answers 503 and says why.
func renderAdminConf(env Env, enabled bool) []byte {
	if !enabled {
		return []byte("<Location \"/admin\">\n    Require all granted\n</Location>\n")
	}
	return []byte(fmt.Sprintf(`<Location "/admin">
    AuthType Basic
    AuthName "Slate admin"
    AuthBasicProvider file
    AuthUserFile "%s"
    Require user admin
</Location>
`, env.adminFile()))
}

// applyUsers writes the per-user config and, when Apache is running, has it
// reload gracefully: requests in flight finish, new ones get the new config.
// The new config is tested first, and the old one put back if the test fails,
// because a reload into a broken config would stop the server.
func applyUsers(env Env, names []string, running bool) error {
	conf, err := renderUsersConf(env, names)
	if err != nil {
		return err
	}
	old, err := os.ReadFile(env.usersConf())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := writeFileAtomic(env.usersConf(), conf, 0o600); err != nil {
		return err
	}
	if !running {
		return nil
	}
	if out, err := exec.Command(env.HttpdBin, "-t", "-f", env.HttpdConf).CombinedOutput(); err != nil {
		if old != nil {
			_ = writeFileAtomic(env.usersConf(), old, 0o600)
		}
		return fmt.Errorf("Apache refused the new user config, so nothing was reloaded: %s", strings.TrimSpace(string(out)))
	}
	return gracefulReload(env)
}

func gracefulReload(env Env) error {
	raw, err := os.ReadFile(env.pidFile())
	if err != nil {
		return fmt.Errorf("reading Apache's pid: %w", err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 {
		return fmt.Errorf("Apache's pid file holds %q", raw)
	}
	return syscall.Kill(pid, syscall.SIGUSR1)
}
