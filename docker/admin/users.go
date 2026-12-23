package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
	"unicode"
)

// A user name is a folder name and part of a URL, so it is kept to characters
// that mean nothing special in either. It is also interpolated into Apache's
// config (apache.go), which is safe only because of this pattern. The same
// pattern appears in slate.conf's AliasMatch.
var nameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

// userError is a refusal worth showing as it is: a taken name, a short
// password. Anything else is reported as a failure of the server.
type userError struct{ msg string }

func (e userError) Error() string { return e.msg }

func refuse(format string, a ...any) error { return userError{fmt.Sprintf(format, a...)} }

func validName(name string) error {
	if !nameRE.MatchString(name) {
		return refuse("%q is not a valid user name: use 1 to 32 lowercase letters, digits, - and _, starting with a letter or digit.", name)
	}
	return nil
}

const minPasswordLen = 12

func validPassword(p string) error {
	if len([]rune(p)) < minPasswordLen {
		return refuse("A password needs at least %d characters.", minPasswordLen)
	}
	if len(p) > 256 {
		return refuse("That password is too long.")
	}
	for _, r := range p {
		if unicode.IsControl(r) {
			return refuse("A password cannot contain control characters or line breaks.")
		}
	}
	return nil
}

// generatePassword gives 20 characters from 31 that cannot be mistaken for one
// another (no 0/o, 1/l/i), in groups of four: about 99 bits.
func generatePassword() (string, error) {
	const alphabet = "abcdefghjkmnpqrstuvwxyz23456789"
	var b strings.Builder
	for i := 0; i < 20; i++ {
		if i > 0 && i%4 == 0 {
			b.WriteByte('-')
		}
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		if err != nil {
			return "", err
		}
		b.WriteByte(alphabet[n.Int64()])
	}
	return b.String(), nil
}

// Hasher turns a password into the hash Apache checks. In the container it is
// Apache's own htpasswd, so the format is whatever Apache expects.
type Hasher func(name, password string) (string, error)

// userCost is bcrypt's cost for vault users. Apache checks the hash on every
// request and a sync makes many, so the cost is kept low: cost 7 measured
// about 7 ms a request, cost 12 about 200. The strength of a generated
// password is in its length, not in the cost.
const (
	userCost  = 7
	adminCost = 10
)

func htpasswdHasher(bin string, cost int) Hasher {
	return func(name, password string) (string, error) {
		cmd := exec.Command(bin, "-B", "-C", fmt.Sprint(cost), "-i", "-n", name)
		cmd.Stdin = strings.NewReader(password)
		var out, errOut bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &errOut
		if err := cmd.Run(); err != nil {
			return "", fmt.Errorf("htpasswd: %v: %s", err, strings.TrimSpace(errOut.String()))
		}
		line, _, _ := strings.Cut(out.String(), "\n")
		got, hash, ok := strings.Cut(strings.TrimSpace(line), ":")
		if !ok || got != name || hash == "" {
			return "", errors.New("htpasswd gave an unexpected answer")
		}
		return hash, nil
	}
}

// htpasswdChecker asks the same program whether a password fits a hash.
func htpasswdChecker(bin string) func(entry, string) (bool, error) {
	return func(u entry, password string) (bool, error) {
		if strings.ContainsAny(password, "\r\n\x00") || len(password) > 256 {
			return false, nil
		}
		f, err := os.CreateTemp("", "check.*") // made readable only by its owner
		if err != nil {
			return false, err
		}
		defer os.Remove(f.Name())
		if _, err := fmt.Fprintf(f, "%s:%s\n", u.Name, u.Hash); err != nil {
			f.Close()
			return false, err
		}
		if err := f.Close(); err != nil {
			return false, err
		}
		cmd := exec.Command(bin, "-v", "-i", f.Name(), u.Name)
		cmd.Stdin = strings.NewReader(password)
		out, err := cmd.CombinedOutput()
		var exit *exec.ExitError
		switch {
		case err == nil:
			return true, nil
		case errors.As(err, &exit) && exit.ExitCode() == 3: // "password verification failed"
			return false, nil
		}
		return false, fmt.Errorf("htpasswd: %v: %s", err, strings.TrimSpace(string(out)))
	}
}

type entry struct{ Name, Hash string }

func readUsers(path string) ([]entry, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []entry
	sc := bufio.NewScanner(f)
	for n := 1; sc.Scan(); n++ {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		name, hash, ok := strings.Cut(line, ":")
		if !ok || validName(name) != nil || hash == "" {
			return nil, fmt.Errorf("%s line %d is not name:hash with a valid name", path, n)
		}
		out = append(out, entry{name, hash})
	}
	return out, sc.Err()
}

// writeUsers replaces the file in one step, so Apache, which reads it on every
// request, never sees half of it.
func writeUsers(path string, users []entry) error {
	var b bytes.Buffer
	for _, u := range users {
		fmt.Fprintf(&b, "%s:%s\n", u.Name, u.Hash)
	}
	return writeFileAtomic(path, b.Bytes(), 0o600)
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // a no-op once renamed
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func find(users []entry, name string) int {
	for i, u := range users {
		if u.Name == name {
			return i
		}
	}
	return -1
}

// Admin makes every change to users. The admin page and the CLI both go
// through it, and every change holds one lock, so a change from each at the
// same moment cannot interleave.
type Admin struct {
	env    Env
	hash   Hasher
	check  func(u entry, password string) (bool, error) // whether it is the user's password
	reload func(names []string) error                   // writes Apache's per-user config and reloads it
	now    func() time.Time
}

func (a *Admin) locked(fn func() error) error {
	f, err := os.OpenFile(a.env.lockFile(), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	defer syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return fn()
}

func names(users []entry) []string {
	out := make([]string, len(users))
	for i, u := range users {
		out[i] = u.Name
	}
	return out
}

// passwordOrNew checks a password the admin chose, or makes one.
func passwordOrNew(password string) (string, error) {
	if password == "" {
		return generatePassword()
	}
	return password, validPassword(password)
}

// AddUser creates the user's folder, if it is not there already, and their
// sign-in. A folder that is already there is kept as it is: that is how an
// vault put back by hand gets its user again, and how one made by hand gets one.
func (a *Admin) AddUser(name, password string) (pw string, keptFolder bool, err error) {
	if err := validName(name); err != nil {
		return "", false, err
	}
	if pw, err = passwordOrNew(password); err != nil {
		return "", false, err
	}
	err = a.locked(func() error {
		keptFolder, err = a.addUserLocked(name, pw)
		return err
	})
	return pw, keptFolder, err
}

func (a *Admin) addUserLocked(name, password string) (keptFolder bool, err error) {
	users, err := readUsers(a.env.usersFile())
	if err != nil {
		return false, err
	}
	if find(users, name) >= 0 {
		return false, refuse("There is already a user called %s.", name)
	}
	s, err := readShared(a.env.sharedFile())
	if err != nil {
		return false, err
	}
	hash, err := a.hash(name, password)
	if err != nil {
		return false, err
	}
	// The folder first: a sign-in with no folder behind it would only get
	// 403s until the folder appeared.
	switch err := os.Mkdir(a.env.vaultOf(name), 0o755); {
	case errors.Is(err, os.ErrExist):
		keptFolder = true
	case err != nil:
		return false, err
	}
	// Apache's block for the user before their password: if the reload
	// fails, nothing can sign in that Apache does not know about.
	users = append(users, entry{name, hash})
	if err := a.reload(names(users)); err != nil {
		return false, err
	}
	if err := writeUsers(a.env.usersFile(), users); err != nil {
		return false, err
	}
	a.writeRecords(s, s)
	return keptFolder, nil
}

// ResetPassword gives a user a new password. It takes effect on the next
// request: Apache reads the password file every time.
func (a *Admin) ResetPassword(name, password string) (string, error) {
	pw, err := passwordOrNew(password)
	if err != nil {
		return "", err
	}
	err = a.locked(func() error {
		users, err := readUsers(a.env.usersFile())
		if err != nil {
			return err
		}
		i := find(users, name)
		if i < 0 {
			return refuse("There is no user called %s.", name)
		}
		hash, err := a.hash(name, pw)
		if err != nil {
			return err
		}
		users[i].Hash = hash
		return writeUsers(a.env.usersFile(), users)
	})
	return pw, err
}

// RemoveUser archives the user's folder under .deleted/ and removes their
// sign-in. Only DeleteArchived erases.
//
// The folder moves first. From that moment the user's URL answers 403, because
// Apache refuses a user whose folder does not exist, and never 404: Slate reads
// a 404 on a folder as an empty folder, and a 404 at the top of a vault would
// look to a device still syncing like every note deleted elsewhere.
func (a *Admin) RemoveUser(name string) (archived string, err error) {
	if err := validName(name); err != nil {
		return "", err
	}
	err = a.locked(func() error {
		users, err := readUsers(a.env.usersFile())
		if err != nil {
			return err
		}
		i := find(users, name)
		_, statErr := os.Stat(a.env.vaultOf(name))
		hasFolder := statErr == nil
		if i < 0 && !hasFolder {
			return refuse("There is no user or folder called %s.", name)
		}
		// Their details, like their photo, are not archived. First, since a file
		// that cannot be read stops it here, with nothing changed yet.
		if err := a.writeProfile(name, profile{}); err != nil {
			return err
		}
		if err := a.dropAI(name); err != nil {
			return err
		}
		if err := a.writeDevices(name, nil); err != nil {
			return err
		}
		// Out of every shared folder first, while their vault is where it was.
		if err := a.dropFromShared(users, name); err != nil {
			return err
		}
		if hasFolder {
			if archived, err = a.archiveDir(a.env.vaultOf(name), name); err != nil {
				return err
			}
		}
		if err := a.dropFolders(name); err != nil {
			return err
		}
		// Not archived: whoever has the name next is somebody else.
		if err := a.dropPhoto(name); err != nil {
			return err
		}
		if i >= 0 {
			users = append(users[:i], users[i+1:]...)
			if err := writeUsers(a.env.usersFile(), users); err != nil {
				return err
			}
		}
		return a.reload(names(users))
	})
	return archived, err
}

// archiveDir moves a folder to .deleted/<label>-<time>, and gives the name it
// got there.
func (a *Admin) archiveDir(dir, label string) (string, error) {
	if err := os.MkdirAll(a.env.deletedDir(), 0o700); err != nil {
		return "", err
	}
	base := label + "-" + a.now().UTC().Format("20060102-150405")
	for n := 1; ; n++ {
		dest := base
		if n > 1 {
			dest = fmt.Sprintf("%s-%d", base, n)
		}
		target := filepath.Join(a.env.deletedDir(), dest)
		if _, err := os.Lstat(target); err == nil {
			continue
		}
		return dest, os.Rename(dir, target)
	}
}
