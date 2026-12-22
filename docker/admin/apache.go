package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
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
// A user's vault folders (see folders.go) follow their block, each in a block
// of its own: the same check, for the folder, and for a folder the admin
// removed, a refusal. A later block replaces an earlier one's Require lines,
// so each repeats what still has to hold.
//
// The shared folders a user is in (see shared.go) come last, one block each
// per member, so the same check stands between two members of one folder.
//
// Names are interpolated as they are. That is safe only because every user
// name has passed nameRE, which allows nothing but [a-z0-9_-], every folder
// name folderRE, which adds only spaces and dots, every shared path the same
// for each of its parts, and every shared folder's id spaceRE.
func renderUsersConf(env Env, names []string, folders []folderEntry, shared *sharedState) ([]byte, error) {
	if shared == nil {
		shared = &sharedState{}
	}
	var b, blocks bytes.Buffer
	b.WriteString("# Written by slate-admin. Changes here are lost on the next one.\n")
	b.WriteString("RewriteEngine On\n")
	for _, n := range names {
		if err := validName(n); err != nil {
			return nil, err
		}
		u := userConf{env: env, name: n, mapped: shared.mappingsOf(n)}
		for _, f := range folders {
			if f.User == n {
				if err := validFolder(f.Name); err != nil {
					return nil, err
				}
				u.folders = append(u.folders, f)
			}
		}
		for _, m := range u.mapped {
			if err := validSharedPath(m.Path); err != nil {
				return nil, err
			}
			if !spaceRE.MatchString(m.ID) {
				return nil, fmt.Errorf("%q is not a shared folder's id", m.ID)
			}
			// A DELETE of the folder itself is its member leaving, and goes to
			// slate-admin (account.go). Everything else at or under the path
			// goes to the shared files.
			fmt.Fprintf(&b, `RewriteCond %%{REQUEST_METHOD} =DELETE
RewriteRule "^/dav/%s/%s/*$" "/account/dav-leave/%s/%s" [PT]
Alias "/dav/%s/%s" "%s"
`, n, regexp.QuoteMeta(m.Path), n, m.ID, n, m.Path, env.spaceOf(m.ID))
		}
		u.write(&blocks, refusedPaths(n, shared))
		if len(u.mapped) > 0 {
			fmt.Fprintf(&blocks, "<Location \"/account/dav-leave/%s\">\n    AuthzSendForbiddenOnFailure On\n    Require user %s\n</Location>\n", n, n)
		}
	}
	b.Write(blocks.Bytes())
	return b.Bytes(), nil
}

// refusedPaths are where a shared folder is not, in this user's vault, but
// could be looked for: where one used to be, and where one they are not a
// member of would be by default.
func refusedPaths(user string, shared *sharedState) []string {
	var out []string
	seen := map[string]bool{}
	for _, m := range shared.mappingsOf(user) {
		seen[m.Path] = true
	}
	add := func(p string) {
		if !seen[p] && validSharedPath(p) == nil {
			seen[p] = true
			out = append(out, p)
		}
	}
	for _, l := range shared.Left {
		if l.User == user {
			add(l.Path)
		}
	}
	for _, f := range shared.Folders {
		if f.Removed == nil && f.member(user) == nil {
			add(defaultSharedPath(f.Name))
		}
	}
	return out
}

type userConf struct {
	env     Env
	name    string
	folders []folderEntry
	mapped  []mapping
}

// requires are the lines that must hold for path in this user's vault: the
// user, their vault, the vault folder it is in, and the placeholder of every
// shared folder a listing from there down should show. A listing without one
// would read as every note in it deleted.
func (u userConf) requires(path string) []string {
	exists := func(dir string) string { return fmt.Sprintf(`Require expr "-d '%s'"`, dir) }
	lines := []string{"Require user " + u.name}
	scope := ""
	for _, f := range u.folders {
		if within(path, f.Name) {
			lines = append(lines, exists(u.env.folderOf(u.name, f.Name)))
			scope = f.Name
		}
	}
	if scope == "" {
		lines = append(lines, exists(u.env.vaultOf(u.name)))
	}
	for _, m := range u.mapped {
		if scope == "" || within(m.Path, scope) {
			lines = append(lines, exists(u.env.vaultOf(u.name)+"/"+m.Path))
		}
	}
	return lines
}

func (u userConf) write(b *bytes.Buffer, refused []string) {
	all := func(lines []string) string {
		return "    <RequireAll>\n        " + strings.Join(lines, "\n        ") + "\n    </RequireAll>\n"
	}
	fmt.Fprintf(b, `
<Location "/dav/%s">
    Dav On
    AuthType Basic
    AuthName "Slate"
    AuthBasicProvider file
    AuthUserFile "%s"
    AuthzSendForbiddenOnFailure On
%s</Location>
`, u.name, u.env.usersFile(), all(u.requires("")))

	for _, f := range u.folders {
		rule := "    Require all denied\n"
		if !f.Removed {
			rule = all(u.requires(f.Name))
		}
		fmt.Fprintf(b, "<Location \"/dav/%s/%s\">\n%s</Location>\n", u.name, f.Name, rule)
	}

	// Refused while nothing is there, so it is never a 404. Making a folder of
	// that name, or moving one there, is allowed: it is the user's own vault.
	for _, p := range refused {
		if u.inOrAtFolder(p) {
			continue
		}
		lines := append(u.requires(p), fmt.Sprintf(
			`Require expr "-d '%s/%s' || %%{REQUEST_METHOD} == 'MKCOL' || (%%{IS_SUBREQ} == 'true' && %%{REQUEST_URI} =~ m#^/dav/%s/%s/*$#)"`,
			u.env.vaultOf(u.name), p, u.name, regexp.QuoteMeta(p)))
		fmt.Fprintf(b, "<Location \"/dav/%s/%s\">\n%s</Location>\n", u.name, p, all(lines))
	}
	if len(u.mapped) == 0 {
		return
	}

	above := map[string]bool{"": true}
	for _, m := range u.mapped {
		lines := append(u.requires(m.Path), fmt.Sprintf(`Require expr "-d '%s'"`, u.env.spaceOf(m.ID)))
		fmt.Fprintf(b, "<Location \"/dav/%s/%s\">\n%s</Location>\n", u.name, m.Path, all(lines))
		fmt.Fprintf(b, "<LocationMatch \"^/dav/%s/%s/*$\">\n%s</LocationMatch>\n", u.name, regexp.QuoteMeta(m.Path), all(append(lines, keepLine)))
		for i := strings.LastIndex(m.Path, "/"); i > 0; i = strings.LastIndex(m.Path[:i], "/") {
			above[m.Path[:i]] = true
		}
	}
	// The folders above one, up to the vault itself: deleting, moving or
	// replacing one would take the placeholder with it.
	dirs := make([]string, 0, len(above))
	for p := range above {
		dirs = append(dirs, p)
	}
	sort.Strings(dirs)
	for _, p := range dirs {
		re := ""
		if p != "" {
			re = "/" + regexp.QuoteMeta(p)
		}
		fmt.Fprintf(b, "<LocationMatch \"^/dav/%s%s/*$\">\n%s</LocationMatch>\n", u.name, re, all(append(u.requires(p), keepLine)))
	}
}

// keepLine refuses whatever would remove or replace the folder itself. A MOVE
// or COPY's destination is checked by a sub-request with the same method, so a
// COPY is refused only as a destination: copying from it does no harm.
const keepLine = `Require expr "!(%{REQUEST_METHOD} in {'DELETE','MOVE'} || (%{REQUEST_METHOD} == 'COPY' && %{IS_SUBREQ} == 'true'))"`

// inOrAtFolder: a vault folder's own block already answers for this path, or
// the vault folder it is in has been removed.
func (u userConf) inOrAtFolder(path string) bool {
	for _, f := range u.folders {
		if path == f.Name || (f.Removed && within(path, f.Name)) {
			return true
		}
	}
	return false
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
	folders, err := readFolders(env.foldersFile())
	if err != nil {
		return err
	}
	shared, err := readShared(env.sharedFile())
	if err != nil {
		return err
	}
	conf, err := renderUsersConf(env, names, folders, shared)
	if err != nil {
		return err
	}
	mark, err := generation()
	if err != nil {
		return err
	}
	conf = append(conf, fmt.Sprintf(generationBlock, mark)...)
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
	if err := gracefulReload(env); err != nil {
		return err
	}
	waitForGeneration(mark)
	return nil
}

// Each config carries a random mark, which Apache gives back at an address of
// its own. A graceful reload answers at once and takes effect a moment later;
// waiting for the mark means that "done" is true when it is said, so a device
// that syncs right after its user left a shared folder sees the new listing.
const (
	generationPath  = "/.slate-config"
	generationBlock = `
<Location "` + generationPath + `">
    Require expr "false"
    ErrorDocument 403 "%s"
</Location>
`
)

func generation() (string, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw), nil
}

// waitForGeneration gives up quietly after a few seconds: the change is made,
// and Apache will come to it.
func waitForGeneration(mark string) {
	c := http.Client{Timeout: time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		req, err := http.NewRequest("GET", "http://127.0.0.1:8080"+generationPath, nil)
		if err != nil {
			return
		}
		req.Header.Set("User-Agent", "slate-healthcheck") // kept out of the access log
		res, err := c.Do(req)
		if err != nil {
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(res.Body, 200))
		res.Body.Close()
		if strings.TrimSpace(string(body)) == mark {
			return
		}
	}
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
