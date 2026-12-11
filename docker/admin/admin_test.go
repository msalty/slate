package main

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type fixture struct {
	env     Env
	admin   *Admin
	reloads [][]string
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	root := t.TempDir()
	env := Env{
		VaultDir:  filepath.Join(root, "vault"),
		ConfigDir: filepath.Join(root, "config"),
		RunDir:    filepath.Join(root, "run"),
	}
	for _, d := range []string{env.VaultDir, env.ConfigDir, env.RunDir} {
		if err := os.Mkdir(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	f := &fixture{env: env}
	var mu sync.Mutex
	f.admin = &Admin{
		env:  env,
		hash: func(name, pw string) (string, error) { return "hash(" + pw + ")", nil },
		reload: func(names []string) error {
			mu.Lock()
			defer mu.Unlock()
			f.reloads = append(f.reloads, append([]string(nil), names...))
			return applyUsers(env, names, false)
		},
		now: func() time.Time { return time.Date(2026, 12, 11, 9, 30, 0, 0, time.UTC) },
	}
	return f
}

func (f *fixture) users(t *testing.T) []entry {
	t.Helper()
	u, err := readUsers(f.env.usersFile())
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func isRefusal(err error) bool {
	var ue userError
	return errors.As(err, &ue)
}

func TestNames(t *testing.T) {
	for _, ok := range []string{"a", "alice", "bob-2", "x_y", "0", strings.Repeat("a", 32)} {
		if err := validName(ok); err != nil {
			t.Errorf("%q refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"", "Alice", ".deleted", "-x", "_x", "a/b", "..", "a b", "a:b", "é", strings.Repeat("a", 33), "a\n"} {
		if err := validName(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestPasswords(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 50; i++ {
		p, err := generatePassword()
		if err != nil {
			t.Fatal(err)
		}
		if len(p) != 24 || strings.Count(p, "-") != 4 || seen[p] {
			t.Fatalf("bad or repeated password %q", p)
		}
		if err := validPassword(p); err != nil {
			t.Fatalf("generated password refused: %v", err)
		}
		seen[p] = true
	}
	for _, bad := range []string{"short", "eleven char", "twelve chars\n", "tab\there-and-more"} {
		if err := validPassword(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	if err := validPassword("a:colon:is:fine"); err != nil {
		t.Errorf("colon refused: %v", err)
	}
}

func TestAddUser(t *testing.T) {
	f := newFixture(t)
	pw, kept, err := f.admin.AddUser("alice", "")
	if err != nil || kept || len(pw) != 24 {
		t.Fatalf("AddUser = %q, %v, %v", pw, kept, err)
	}
	if fi, err := os.Stat(f.env.vaultOf("alice")); err != nil || !fi.IsDir() {
		t.Fatalf("no folder: %v", err)
	}
	if u := f.users(t); len(u) != 1 || u[0] != (entry{"alice", "hash(" + pw + ")"}) {
		t.Fatalf("users = %v", u)
	}
	conf, _ := os.ReadFile(f.env.usersConf())
	if !strings.Contains(string(conf), `<Location "/dav/alice">`) || !strings.Contains(string(conf), "Require user alice") {
		t.Fatalf("users.conf:\n%s", conf)
	}
	if len(f.reloads) != 1 {
		t.Fatalf("reloads = %v", f.reloads)
	}

	if _, _, err := f.admin.AddUser("alice", ""); !isRefusal(err) {
		t.Fatalf("second alice: %v", err)
	}
	if _, _, err := f.admin.AddUser("Bob", ""); !isRefusal(err) {
		t.Fatalf("Bob: %v", err)
	}
	if _, _, err := f.admin.AddUser("bob", "too short"); !isRefusal(err) {
		t.Fatalf("short password: %v", err)
	}
	if _, err := os.Stat(f.env.vaultOf("bob")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a refused add left a folder")
	}

	// A folder already there is kept, contents and all.
	os.MkdirAll(filepath.Join(f.env.vaultOf("carol"), "Notes"), 0o755)
	os.WriteFile(filepath.Join(f.env.vaultOf("carol"), "Notes", "a.md"), []byte("hi"), 0o644)
	pw, kept, err = f.admin.AddUser("carol", "chosen password")
	if err != nil || !kept || pw != "chosen password" {
		t.Fatalf("carol = %q, %v, %v", pw, kept, err)
	}
	if b, _ := os.ReadFile(filepath.Join(f.env.vaultOf("carol"), "Notes", "a.md")); string(b) != "hi" {
		t.Fatal("carol's note changed")
	}
}

func TestResetPassword(t *testing.T) {
	f := newFixture(t)
	f.admin.AddUser("alice", "first password")
	f.admin.AddUser("bob", "bobs password")
	pw, err := f.admin.ResetPassword("alice", "")
	if err != nil {
		t.Fatal(err)
	}
	u := f.users(t)
	if u[0].Hash != "hash("+pw+")" || u[1].Hash != "hash(bobs password)" {
		t.Fatalf("users = %v", u)
	}
	if len(f.reloads) != 2 {
		t.Fatal("a reset reloaded Apache; it only needs the password file")
	}
	if _, err := f.admin.ResetPassword("nobody", ""); !isRefusal(err) {
		t.Fatalf("nobody: %v", err)
	}
}

func TestRemoveUser(t *testing.T) {
	f := newFixture(t)
	f.admin.AddUser("alice", "")
	f.admin.AddUser("bob", "")
	os.WriteFile(filepath.Join(f.env.vaultOf("alice"), "a.md"), []byte("keep me"), 0o644)

	archived, err := f.admin.RemoveUser("alice")
	if err != nil || archived != "alice-20261211-093000" {
		t.Fatalf("RemoveUser = %q, %v", archived, err)
	}
	if b, err := os.ReadFile(filepath.Join(f.env.deletedDir(), archived, "a.md")); err != nil || string(b) != "keep me" {
		t.Fatalf("archived note: %q, %v", b, err)
	}
	if _, err := os.Stat(f.env.vaultOf("alice")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("alice's folder is still in place")
	}
	if u := f.users(t); len(u) != 1 || u[0].Name != "bob" {
		t.Fatalf("users = %v", u)
	}
	conf, _ := os.ReadFile(f.env.usersConf())
	if strings.Contains(string(conf), "alice") {
		t.Fatalf("alice is still in users.conf:\n%s", conf)
	}

	// The same name removed twice in one second gets a second archive.
	f.admin.AddUser("alice", "")
	if archived, err := f.admin.RemoveUser("alice"); err != nil || archived != "alice-20261211-093000-2" {
		t.Fatalf("second removal = %q, %v", archived, err)
	}
	if _, err := f.admin.RemoveUser("alice"); !isRefusal(err) {
		t.Fatalf("third removal: %v", err)
	}
	if _, err := f.admin.RemoveUser("../config"); !isRefusal(err) {
		t.Fatalf("path as a name: %v", err)
	}
}

func TestRemoveFolderOnly(t *testing.T) {
	f := newFixture(t)
	os.Mkdir(f.env.vaultOf("orphan"), 0o755)
	if archived, err := f.admin.RemoveUser("orphan"); err != nil || archived == "" {
		t.Fatalf("RemoveUser = %q, %v", archived, err)
	}
}

func TestOverview(t *testing.T) {
	f := newFixture(t)
	f.admin.AddUser("alice", "")
	f.admin.AddUser("bob", "")
	os.MkdirAll(filepath.Join(f.env.vaultOf("alice"), "Notes"), 0o755)
	os.WriteFile(filepath.Join(f.env.vaultOf("alice"), "Notes", "a.md"), []byte("12345"), 0o644)
	os.WriteFile(filepath.Join(f.env.vaultOf("alice"), "b.md"), []byte("123"), 0o644)
	os.WriteFile(filepath.Join(f.env.vaultOf("alice"), ".davfs.tmp123"), []byte("partial"), 0o644)
	old := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	os.Chtimes(filepath.Join(f.env.vaultOf("alice"), "b.md"), old, old)
	os.RemoveAll(f.env.vaultOf("bob"))
	os.Mkdir(f.env.vaultOf("orphan"), 0o755)
	os.Mkdir(filepath.Join(f.env.VaultDir, "Not A User"), 0o755)

	o, err := f.admin.Overview()
	if err != nil {
		t.Fatal(err)
	}
	if len(o.Users) != 3 {
		t.Fatalf("users = %+v", o.Users)
	}
	a, b, orphan := o.Users[0], o.Users[1], o.Users[2]
	if a.Name != "alice" || !a.SignIn || a.Stats.Files != 2 || a.Stats.Bytes != 8 || !a.Stats.Exists {
		t.Fatalf("alice = %+v", a)
	}
	if b.Name != "bob" || b.Stats.Exists {
		t.Fatalf("bob = %+v", b)
	}
	if orphan.Name != "orphan" || orphan.SignIn {
		t.Fatalf("orphan = %+v", orphan)
	}
	if o.Total.Files != 2 || o.Total.Bytes != 8 {
		t.Fatalf("total = %+v", o.Total)
	}
}

func TestConcurrentChanges(t *testing.T) {
	f := newFixture(t)
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if _, _, err := f.admin.AddUser("user"+string(rune('a'+i)), ""); err != nil {
				t.Error(err)
			}
		}(i)
	}
	wg.Wait()
	if u := f.users(t); len(u) != 20 {
		t.Fatalf("%d users after 20 concurrent adds", len(u))
	}
}

func TestUsersConfRefusesBadNames(t *testing.T) {
	if _, err := renderUsersConf(Env{}, []string{"alice", `x">`}); err == nil {
		t.Fatal("a bad name reached the Apache config")
	}
}

func TestReadUsersRefusesGarbage(t *testing.T) {
	f := newFixture(t)
	os.WriteFile(f.env.usersFile(), []byte("alice:h\n\n# comment\nBad Name:h\n"), 0o600)
	if _, err := readUsers(f.env.usersFile()); err == nil {
		t.Fatal("a bad line was accepted")
	}
}

func TestPublicURL(t *testing.T) {
	for in, want := range map[string]string{
		"":                               "",
		"https://notes.example.com":      "https://notes.example.com",
		"https://notes.example.com/":     "https://notes.example.com",
		"http://192.168.1.5:8390":        "http://192.168.1.5:8390",
		" https://notes.example.com:443": "https://notes.example.com:443",
	} {
		if got, err := publicURL(in); err != nil || got != want {
			t.Errorf("publicURL(%q) = %q, %v", in, got, err)
		}
	}
	for _, bad := range []string{"notes.example.com", "ftp://x", "https://x/notes", "https://u:p@x", "https://x/?a=b"} {
		if _, err := publicURL(bad); err == nil {
			t.Errorf("publicURL(%q) accepted", bad)
		}
	}
}

// --- the admin page ---

func newTestWeb(t *testing.T) (*fixture, *web, string) {
	t.Helper()
	f := newFixture(t)
	os.WriteFile(f.env.adminFile(), []byte("admin:x\n"), 0o600)
	os.WriteFile(f.env.secretFile(), []byte(strings.Repeat("ab", 32)), 0o600)
	w := &web{env: f.env, admin: f.admin, user: func(*http.Request) string { return "admin" },
		public: "https://notes.example.com", now: f.admin.now}
	tok, err := w.token()
	if err != nil {
		t.Fatal(err)
	}
	return f, w, tok
}

func post(w http.Handler, path string, form url.Values, origin string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "http://notes.example.com"+path, strings.NewReader(form.Encode()))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	rec := httptest.NewRecorder()
	w.ServeHTTP(rec, r)
	return rec
}

func get(w http.Handler, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	w.ServeHTTP(rec, httptest.NewRequest("GET", "http://notes.example.com"+path, nil))
	return rec
}

func TestWebOffWithoutAdminPassword(t *testing.T) {
	f, w, _ := newTestWeb(t)
	os.Remove(f.env.adminFile())
	if rec := get(w, "/admin/"); rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "ADMIN_PASSWORD_FILE") {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

func TestWebNeedsAdmin(t *testing.T) {
	_, w, _ := newTestWeb(t)
	w.user = func(*http.Request) string { return "alice" }
	if rec := get(w, "/admin/"); rec.Code != http.StatusForbidden {
		t.Fatalf("alice got %d", rec.Code)
	}
}

func TestWebAddResetRemove(t *testing.T) {
	f, w, tok := newTestWeb(t)
	rec := post(w, "/admin/add", url.Values{"token": {tok}, "name": {"alice"}}, "https://notes.example.com")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "https://notes.example.com/dav/alice/") {
		t.Fatalf("add: %d %s", rec.Code, rec.Body)
	}
	pw := strings.TrimPrefix(f.users(t)[0].Hash, "hash(")
	pw = strings.TrimSuffix(pw, ")")
	if !strings.Contains(rec.Body.String(), pw) || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("the page did not show the password, or let it be cached")
	}

	rec = post(w, "/admin/reset", url.Values{"token": {tok}, "name": {"alice"}}, "https://notes.example.com")
	if rec.Code != 200 || strings.Contains(rec.Body.String(), pw) {
		t.Fatalf("reset: %d", rec.Code)
	}

	rec = post(w, "/admin/remove", url.Values{"token": {tok}, "name": {"alice"}, "confirm": {"alic"}}, "https://notes.example.com")
	if rec.Code != 400 || len(f.users(t)) != 1 {
		t.Fatalf("remove without the right confirmation: %d", rec.Code)
	}
	rec = post(w, "/admin/remove", url.Values{"token": {tok}, "name": {"alice"}, "confirm": {"alice"}}, "https://notes.example.com")
	if rec.Code != 200 || len(f.users(t)) != 0 {
		t.Fatalf("remove: %d %s", rec.Code, rec.Body)
	}
}

func TestWebRefusesForeignPosts(t *testing.T) {
	f, w, tok := newTestWeb(t)
	for _, c := range []struct {
		name, origin, token string
	}{
		{"other origin", "https://evil.example", tok},
		{"no origin", "", tok},
		{"null origin", "null", tok},
		{"no token", "https://notes.example.com", ""},
		{"wrong token", "https://notes.example.com", strings.Repeat("0", 64)},
	} {
		rec := post(w, "/admin/add", url.Values{"token": {c.token}, "name": {"mallory"}}, c.origin)
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s: %d", c.name, rec.Code)
		}
	}
	if len(f.users(t)) != 0 {
		t.Fatal("a refused post added a user")
	}
}

func TestWebShowsCountsNotNames(t *testing.T) {
	f, w, _ := newTestWeb(t)
	f.admin.AddUser("alice", "")
	os.WriteFile(filepath.Join(f.env.vaultOf("alice"), "Secret plans.md"), []byte("x"), 0o644)
	rec := get(w, "/admin/")
	body := rec.Body.String()
	if rec.Code != 200 || !strings.Contains(body, "alice") {
		t.Fatalf("%d %s", rec.Code, body)
	}
	if strings.Contains(body, "Secret plans") {
		t.Fatal("the overview shows a file name")
	}
	if rec := get(w, "/admin"); rec.Code != http.StatusMovedPermanently {
		t.Fatalf("/admin: %d", rec.Code)
	}
}

func TestDavURL(t *testing.T) {
	_, w, _ := newTestWeb(t)
	r := httptest.NewRequest("GET", "http://umbrel.local:1124/admin/", nil)
	w.public = ""
	if got := w.davURL(r, "alice"); got != "http://umbrel.local:1124/dav/alice/" {
		t.Errorf("plain: %s", got)
	}
	r.Host = "notes.example.com"
	r.Header.Set("X-Forwarded-Proto", "https")
	if got := w.davURL(r, "alice"); got != "https://notes.example.com/dav/alice/" {
		t.Errorf("behind a proxy: %s", got)
	}
	r.Header.Set("X-Forwarded-Proto", "javascript")
	if got := w.davURL(r, "alice"); got != "http://notes.example.com/dav/alice/" {
		t.Errorf("odd proto: %s", got)
	}
	w.public = "https://notes.example.com"
	if got := w.davURL(r, "alice"); got != "https://notes.example.com/dav/alice/" {
		t.Errorf("SLATE_URL: %s", got)
	}
}

func TestCLI(t *testing.T) {
	f := newFixture(t)
	var out bytes.Buffer
	if err := userCommand(f.admin, []string{"add", "alice"}, nil, &out); err != nil || !strings.Contains(out.String(), "Password (shown once)") {
		t.Fatalf("%v %s", err, out.String())
	}
	out.Reset()
	if err := userCommand(f.admin, []string{"reset", "alice", "--password-stdin"}, strings.NewReader("a long new password\n"), &out); err != nil {
		t.Fatal(err)
	}
	if f.users(t)[0].Hash != "hash(a long new password)" {
		t.Fatalf("users = %v", f.users(t))
	}
	out.Reset()
	if err := userCommand(f.admin, []string{"list"}, nil, &out); err != nil || !strings.Contains(out.String(), "alice") {
		t.Fatalf("%v %s", err, out.String())
	}
	if err := userCommand(f.admin, []string{"remove", "alice", "--password-stdin"}, nil, &out); !isRefusal(err) {
		t.Fatalf("remove with a password flag: %v", err)
	}
	if err := userCommand(f.admin, []string{"remove", "alice"}, nil, &out); err != nil {
		t.Fatal(err)
	}
}
