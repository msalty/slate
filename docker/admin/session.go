package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// Signing in to the portals. Apache checks a password on every WebDAV request
// and on what Slate itself calls (/account/api/, /account/ai/), as before. The
// pages people open have a sign-in form instead, and a session: a random value
// in a cookie, whose record is a file here. Nothing in the record or its name
// can be used as the cookie.
//
// Sessions last as long as the container at most, since everything in the run
// folder does, and end with the password they were made with.

const (
	accountSession = 30 * 24 * time.Hour
	adminSession   = 12 * time.Hour
	adminName      = "admin"
)

type session struct {
	Portal string    `json:"portal"`
	Name   string    `json:"name"`
	Until  time.Time `json:"until"`
	Proof  string    `json:"proof"` // of the password hash it was made with
}

func (e Env) sessionsDir() string { return filepath.Join(e.RunDir, "sessions") }

func (w *web) portal() string {
	if w.account {
		return "account"
	}
	return "admin"
}

func cookieName(portal string) string { return "slate_" + portal }

func proofOf(u entry) string {
	sum := sha256.Sum256([]byte("slate session v1\n" + u.Name + "\n" + u.Hash))
	return hex.EncodeToString(sum[:])
}

// signInOf is the password entry behind a name on one of the portals. The two
// are separate: a vault user may be called "admin".
func (w *web) signInOf(portal, name string) (entry, bool, error) {
	file := w.env.usersFile()
	if portal == "admin" {
		file = w.env.adminFile()
	}
	users, err := readUsers(file)
	if err != nil {
		return entry{}, false, err
	}
	if i := find(users, name); i >= 0 {
		return users[i], true, nil
	}
	return entry{}, false, nil
}

func sessionFile(env Env, id string) string {
	sum := sha256.Sum256([]byte(id))
	return filepath.Join(env.sessionsDir(), hex.EncodeToString(sum[:]))
}

func (w *web) startSession(rw http.ResponseWriter, r *http.Request, u entry) error {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return err
	}
	id, portal := hex.EncodeToString(raw), w.portal()
	life := accountSession
	if portal == "admin" {
		life = adminSession
	}
	if err := os.MkdirAll(w.env.sessionsDir(), 0o700); err != nil {
		return err
	}
	w.sweepSessions()
	rec, err := json.Marshal(session{portal, u.Name, w.now().Add(life), proofOf(u)})
	if err != nil {
		return err
	}
	if err := writeFileAtomic(sessionFile(w.env, id), rec, 0o600); err != nil {
		return err
	}
	http.SetCookie(rw, w.cookie(r, id, int(life/time.Second)))
	return nil
}

// cookie is only ever sent to its own portal's addresses. Lax, not Strict, so
// that a link to the portal from the installed app or a message arrives signed
// in; every change is a POST, which another site cannot send with it.
func (w *web) cookie(r *http.Request, value string, age int) *http.Cookie {
	return &http.Cookie{
		Name: cookieName(w.portal()), Value: value, Path: "/" + w.portal(), MaxAge: age,
		HttpOnly: true, SameSite: http.SameSiteLaxMode,
		Secure: strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https"),
	}
}

// sweepSessions erases records that have run out. Only a sign-in makes one, so
// that is when it is worth looking.
func (w *web) sweepSessions() {
	files, _ := os.ReadDir(w.env.sessionsDir())
	for _, f := range files {
		at := filepath.Join(w.env.sessionsDir(), f.Name())
		var s session
		if raw, err := os.ReadFile(at); err == nil && json.Unmarshal(raw, &s) == nil && w.now().After(s.Until) {
			os.Remove(at)
		}
	}
}

// sessionUser is who the cookie says is signed in to this portal, or "".
func (w *web) sessionUser(r *http.Request) string {
	c, err := r.Cookie(cookieName(w.portal()))
	if err != nil || len(c.Value) != 64 {
		return ""
	}
	raw, err := os.ReadFile(sessionFile(w.env, c.Value))
	if err != nil {
		return ""
	}
	var s session
	if json.Unmarshal(raw, &s) != nil || s.Portal != w.portal() || !w.now().Before(s.Until) {
		return ""
	}
	u, ok, err := w.signInOf(s.Portal, s.Name)
	if err != nil || !ok || proofOf(u) != s.Proof {
		return ""
	}
	return s.Name
}

func (w *web) endSession(rw http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(cookieName(w.portal())); err == nil && len(c.Value) == 64 {
		os.Remove(sessionFile(w.env, c.Value))
	}
	http.SetCookie(rw, w.cookie(r, "", -1))
}

// checkedByApache: the addresses where Apache asks for the password itself
// (slate.conf has the same list). There, and only there, the name it passes on
// is who this is. A cookie means nothing to them, nor their password to a page.
func checkedByApache(path string) bool {
	for _, p := range []string{actionBase, relayBase, "/account/dav-leave/"} {
		if strings.HasPrefix(path, p) {
			return true
		}
	}
	return false
}

func (w *web) signedIn(r *http.Request) string {
	if w.account && checkedByApache(r.URL.Path) {
		return os.Getenv("REMOTE_USER")
	}
	return w.sessionUser(r)
}

/* ------------------------------------------------------- slowing down guesses */

// attempts counts what somebody could try over and over, in windows of time.
// It is kept in one small file, held under a lock while it is read and written,
// since every request is a process of its own.
type attempt struct {
	N     int       `json:"n"`
	Until time.Time `json:"until"`
}

type limit struct {
	key    string
	max    int
	window time.Duration
}

// More keys than this at once is somebody trying to fill it.
const maxAttemptKeys = 5000

func (w *web) withAttempts(fn func(map[string]attempt)) error {
	f, err := os.OpenFile(filepath.Join(w.env.RunDir, "attempts.json"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	all := map[string]attempt{}
	_ = json.NewDecoder(f).Decode(&all) // empty the first time
	for k, a := range all {
		if !w.now().Before(a.Until) {
			delete(all, k)
		}
	}
	fn(all)
	raw, err := json.Marshal(all)
	if err != nil {
		return err
	}
	if err := f.Truncate(0); err != nil {
		return err
	}
	_, err = f.WriteAt(raw, 0)
	return err
}

// allow counts one attempt against each limit, unless one is used up. It is
// counted before the password is looked at, so that many at once are too.
func (w *web) allow(limits ...limit) (bool, error) {
	ok := true
	err := w.withAttempts(func(all map[string]attempt) {
		for _, l := range limits {
			if all[l.key].N >= l.max {
				ok = false
			}
		}
		if !ok || len(all) > maxAttemptKeys {
			ok = false
			return
		}
		for _, l := range limits {
			a := all[l.key]
			if a.N == 0 {
				a.Until = w.now().Add(l.window)
			}
			a.N++
			all[l.key] = a
		}
	})
	return ok && err == nil, err
}

func (w *web) forgive(limits ...limit) error {
	return w.withAttempts(func(all map[string]attempt) {
		for _, l := range limits {
			if a := all[l.key]; a.N > 1 {
				a.N--
				all[l.key] = a
			} else {
				delete(all, l.key)
			}
		}
	})
}

// client is where a request came from: what the nearest proxy says, which is
// the last address in X-Forwarded-For. Without a proxy a client can write that
// header itself, so nothing rests on this alone.
func client(r *http.Request) string {
	all := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
	if ip := net.ParseIP(strings.TrimSpace(all[len(all)-1])); ip != nil {
		return ip.String()
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

/* --------------------------------------------------------------- the sign-in */

// nobody's hash, checked when there is no such user, so that an answer takes
// as long as for one that exists.
const nobodyHash = "$2y$07$uiazdELHfSoRHiIeLnsBh.keQSzVe6K4tNXrSpYjxU/4SK3E/kuZm"

// backTo is where to go after signing in: an address on this portal, or its
// front page. Anything else could be made to send somebody elsewhere.
func (w *web) backTo(next string) string {
	home := "/" + w.portal() + "/"
	u, err := url.Parse(next)
	if err != nil || !localPath(next) || !strings.HasPrefix(u.Path, home) || strings.Contains(u.Path, "..") {
		return home
	}
	for _, not := range []string{"sign-in", "sign-up", "sign-out", "arrive", "elsewhere"} {
		if strings.HasPrefix(u.Path, home+not) {
			return home
		}
	}
	return next
}

// localPath: a path on this server and nothing else. "//host" and "/\host"
// are other servers to a browser.
func localPath(p string) bool {
	if !strings.HasPrefix(p, "/") || strings.HasPrefix(p, "//") || strings.Contains(p, "\\") {
		return false
	}
	return !strings.ContainsFunc(p, func(c rune) bool { return c < ' ' || c == 0x7f })
}

// askToSignIn answers a request from somebody who is not signed in.
func (w *web) askToSignIn(rw http.ResponseWriter, r *http.Request) {
	at := "/" + w.portal() + "/sign-in"
	switch strings.TrimPrefix(r.URL.Path, "/"+w.portal()) {
	case "/qr", "/photo", "/devices.json": // parts of a page, not pages
		http.Error(rw, "Sign in first.", http.StatusUnauthorized)
		return
	}
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		if next := r.URL.RequestURI(); w.backTo(next) == next && next != "/"+w.portal()+"/" {
			at += "?next=" + url.QueryEscape(next)
		}
	}
	seeOther(rw, r, at)
}

func (w *web) signInPage(rw http.ResponseWriter, status int, name, next, message string) {
	w.authPage(rw, status, "sign-in", map[string]any{
		"Name": name, "Next": next, "Message": message, "SignUp": w.signUpOpen()})
}

// serveSignIn is the sign-in form, on both portals. They look the same, and
// either sends a name on to the portal it belongs to, with the form still
// filled in (307). The admin's password is looked at only under /admin/: a
// proxy that keeps that address to the local network keeps everybody else from
// trying passwords there too.
func (w *web) serveSignIn(rw http.ResponseWriter, r *http.Request) {
	home := "/" + w.portal() + "/"
	if r.Method != http.MethodPost {
		if w.user(r) != "" {
			seeOther(rw, r, w.backTo(r.URL.Query().Get("next")))
			return
		}
		w.signInPage(rw, http.StatusOK, "", w.backTo(r.URL.Query().Get("next")), "")
		return
	}
	r.Body = http.MaxBytesReader(rw, r.Body, maxBody)
	name := strings.ToLower(strings.TrimSpace(r.PostFormValue("name")))
	password, next := r.PostFormValue("password"), r.PostFormValue("next")
	if !sameOrigin(r) {
		w.signInPage(rw, http.StatusForbidden, name, home, "That form did not come from this page. Please try again.")
		return
	}
	if !w.account && name != adminName {
		http.Redirect(rw, r, "/account/sign-in", http.StatusTemporaryRedirect)
		return
	}
	u, known, err := entry{}, false, error(nil)
	if validName(name) == nil {
		if u, known, err = w.signInOf(w.portal(), name); err != nil {
			w.fail(rw, err)
			return
		}
	}

	// Few from one place, and more from everywhere together: that one is also
	// what a stranger could use up to keep somebody out of this page, and for
	// that reason it is generous. Sync does not come through here.
	from := client(r)
	if len(name) > 32 {
		name = name[:32]
	}
	limits := []limit{
		{"in|" + w.portal() + "|" + name + "|" + from, 10, 5 * time.Minute},
		{"in|" + from, 50, 5 * time.Minute},
		{"in|" + w.portal() + "|" + name, 200, 15 * time.Minute},
	}
	ok, err := w.allow(limits...)
	if err != nil {
		w.fail(rw, err)
		return
	}
	if !ok {
		rw.Header().Set("Retry-After", "300")
		w.signInPage(rw, http.StatusTooManyRequests, name, w.backTo(next), "Too many attempts. Wait a few minutes, then try again.")
		return
	}
	if !known {
		u = entry{"nobody", nobodyHash}
	}
	right, err := w.admin.check(u, password)
	if err != nil {
		w.fail(rw, err)
		return
	}
	if w.account && name == adminName && (!right || !known) {
		http.Redirect(rw, r, "/admin/sign-in", http.StatusTemporaryRedirect)
		return
	}
	if !right || !known {
		w.signInPage(rw, http.StatusForbidden, name, w.backTo(next), "That user name and password don't match. Try again.")
		return
	}
	if err := errors.Join(w.forgive(limits...), w.startSession(rw, r, u)); err != nil {
		w.fail(rw, err)
		return
	}
	to := w.backTo(next)
	if w.account && to == home && !w.hasDevices(name) {
		to = "/account/welcome"
	}
	seeOther(rw, r, to)
}

func (w *web) serveSignOut(rw http.ResponseWriter, r *http.Request) {
	w.endSession(rw, r)
	seeOther(rw, r, "/"+w.portal()+"/sign-in")
}

/* ------------------------------------------------------- creating an account */

func (w *web) serveSignUp(rw http.ResponseWriter, r *http.Request) {
	if !w.signUpOpen() {
		w.authPage(rw, http.StatusForbidden, "sign-up-off", nil)
		return
	}
	if r.Method != http.MethodPost {
		if w.user(r) != "" {
			seeOther(rw, r, "/account/")
			return
		}
		w.authPage(rw, http.StatusOK, "sign-up", nil)
		return
	}
	r.Body = http.MaxBytesReader(rw, r.Body, maxBody)
	name, password := strings.ToLower(strings.TrimSpace(r.PostFormValue("name"))), r.PostFormValue("password")
	again := func(status int, message string) {
		w.authPage(rw, status, "sign-up", map[string]any{"Name": name, "Message": message})
	}
	if !sameOrigin(r) {
		again(http.StatusForbidden, "That form did not come from this page. Please try again.")
		return
	}
	// What is only a mistake in the form costs no attempt.
	err := errors.Join(validName(name), notReserved(name), validPassword(password))
	if err == nil && password != r.PostFormValue("again") {
		err = refuse("The two passwords are not the same.")
	}
	var ue userError
	if errors.As(err, &ue) {
		again(http.StatusBadRequest, ue.msg)
		return
	}
	ok, err := w.allow(limit{"up|" + client(r), 10, time.Hour}, limit{"up", 100, 24 * time.Hour})
	if err != nil {
		w.fail(rw, err)
		return
	}
	if !ok {
		again(http.StatusTooManyRequests, "Too many accounts have been asked for. Try again later.")
		return
	}
	if err := w.admin.SignUp(name, password); errors.As(err, &ue) {
		again(http.StatusBadRequest, ue.msg)
		return
	} else if err != nil {
		w.fail(rw, err)
		return
	}
	u, known, err := w.signInOf("account", name)
	if err == nil && !known {
		err = errors.New("the user just made is not there")
	}
	if err == nil {
		err = w.startSession(rw, r, u)
	}
	if err != nil {
		w.fail(rw, err)
		return
	}
	seeOther(rw, r, "/account/welcome")
}

// notReserved: "admin" at the sign-in form is the admin.
func notReserved(name string) error {
	if name == adminName {
		return refuse("The name %s is kept for the admin page. Choose another.", adminName)
	}
	return nil
}

// SignUp makes an account for somebody nobody vouches for. Unlike the admin,
// they never get a folder that is there already: it is somebody's notes.
func (a *Admin) SignUp(name, password string) error {
	if err := errors.Join(validName(name), notReserved(name), validPassword(password)); err != nil {
		return err
	}
	return a.locked(func() error {
		if s, err := readSettings(a.env.settingsFile()); err != nil {
			return err
		} else if !s.SignUp {
			return refuse("New accounts are made by whoever runs this server.")
		}
		if _, err := os.Lstat(a.env.vaultOf(name)); !errors.Is(err, os.ErrNotExist) {
			if err != nil {
				return err
			}
			return refuse("The name %s is taken. Choose another.", name)
		}
		_, err := a.addUserLocked(name, password)
		var ue userError
		if err != nil && !errors.As(err, &ue) {
			os.Remove(a.env.vaultOf(name)) // only if it is empty, so the name is free again
		}
		return err
	})
}
