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
		env:   env,
		hash:  func(name, pw string) (string, error) { return "hash(" + pw + ")", nil },
		check: func(u entry, pw string) (bool, error) { return u.Hash == "hash("+pw+")", nil },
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
	if _, err := renderUsersConf(Env{}, []string{"alice", `x">`}, nil, nil); err == nil {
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

// The default levels quieten what LogLevel cannot reach; a chosen level hides
// nothing.
func TestHttpdArgs(t *testing.T) {
	env := Env{HttpdConf: "/slate.conf"}
	if got := strings.Join(httpdArgs(env, defaultLogLevel), " "); got != "httpd -f /slate.conf -DFOREGROUND -e crit" {
		t.Errorf("at the default level: %s", got)
	}
	if got := strings.Join(httpdArgs(env, "info"), " "); got != "httpd -f /slate.conf -DFOREGROUND" {
		t.Errorf("at info: %s", got)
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

// --- vault folders ---

func TestFolderNames(t *testing.T) {
	for _, ok := range []string{"Work", "work", "My Notes", "notes.2026", "a", "x_y-z", strings.Repeat("a", 64)} {
		if err := validFolder(ok); err != nil {
			t.Errorf("%q refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"", ".hidden", "..", "a/b", "a\\b", "trailing ", "trailing.", " lead", "-x", `a"b`, "a'b", "a%b", "a$b", "é", "a\tb", strings.Repeat("a", 65)} {
		if err := validFolder(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestAddAndRemoveFolders(t *testing.T) {
	f := newFixture(t)
	f.admin.AddUser("alice", "")
	f.admin.AddUser("bob", "")
	kept, err := f.admin.AddFolder("alice", "Work")
	if err != nil || kept {
		t.Fatalf("AddFolder = %v, %v", kept, err)
	}
	if fi, err := os.Stat(f.env.folderOf("alice", "Work")); err != nil || !fi.IsDir() {
		t.Fatalf("no folder: %v", err)
	}
	conf, _ := os.ReadFile(f.env.usersConf())
	block := "<Location \"/dav/alice/Work\">\n    <RequireAll>\n        Require user alice\n        Require expr \"-d '" + f.env.folderOf("alice", "Work") + "'\""
	if !strings.Contains(string(conf), block) {
		t.Fatalf("users.conf:\n%s", conf)
	}
	// The folder's block comes after its user's, so it is the one that applies.
	if strings.Index(string(conf), `"/dav/alice/Work"`) < strings.Index(string(conf), `"/dav/alice"`) {
		t.Fatal("the folder's block comes before its user's")
	}

	os.Mkdir(f.env.folderOf("alice", "My Notes"), 0o755)
	os.WriteFile(filepath.Join(f.env.folderOf("alice", "My Notes"), "a.md"), []byte("hi"), 0o644)
	if kept, err := f.admin.AddFolder("alice", "My Notes"); err != nil || !kept {
		t.Fatalf("existing folder = %v, %v", kept, err)
	}
	for _, c := range []struct{ user, folder string }{
		{"alice", "Work"}, {"nobody", "Work"}, {"alice", "../bob"}, {"Alice", "x"},
	} {
		if _, err := f.admin.AddFolder(c.user, c.folder); !isRefusal(err) {
			t.Errorf("AddFolder(%q, %q) = %v", c.user, c.folder, err)
		}
	}
	os.WriteFile(filepath.Join(f.env.vaultOf("bob"), "file"), nil, 0o644)
	if _, err := f.admin.AddFolder("bob", "file"); !isRefusal(err) {
		t.Fatalf("a file as a folder: %v", err)
	}

	archived, err := f.admin.RemoveFolder("alice", "My Notes")
	if err != nil || archived != "alice.My Notes-20261211-093000" {
		t.Fatalf("RemoveFolder = %q, %v", archived, err)
	}
	if b, _ := os.ReadFile(filepath.Join(f.env.deletedDir(), archived, "a.md")); string(b) != "hi" {
		t.Fatal("the archived folder lost its note")
	}
	conf, _ = os.ReadFile(f.env.usersConf())
	if !strings.Contains(string(conf), "<Location \"/dav/alice/My Notes\">\n    Require all denied\n</Location>") {
		t.Fatalf("a removed folder is not refused:\n%s", conf)
	}
	if _, err := f.admin.RemoveFolder("alice", "My Notes"); !isRefusal(err) {
		t.Fatalf("second removal: %v", err)
	}
	// Added again, it works again, as a new empty folder.
	if kept, err := f.admin.AddFolder("alice", "My Notes"); err != nil || kept {
		t.Fatalf("re-add = %v, %v", kept, err)
	}
	conf, _ = os.ReadFile(f.env.usersConf())
	if strings.Contains(string(conf), "Require all denied") {
		t.Fatalf("a re-added folder is still refused:\n%s", conf)
	}

	o, _ := f.admin.Overview()
	if o.FolderCount != 2 || len(o.Users[0].Folders) != 2 || o.Users[0].Folders[0].Name != "My Notes" {
		t.Fatalf("overview = %+v", o.Users[0])
	}

	// Removing the user forgets their folders; their URL is refused as a whole.
	f.admin.RemoveUser("alice")
	if folders, _ := readFolders(f.env.foldersFile()); len(folders) != 0 {
		t.Fatalf("folders = %v", folders)
	}
}

func TestFolderReloadFailureLeavesNoTrace(t *testing.T) {
	f := newFixture(t)
	f.admin.AddUser("alice", "")
	f.admin.reload = func([]string) error { return errors.New("apache said no") }
	if _, err := f.admin.AddFolder("alice", "Work"); err == nil {
		t.Fatal("no error")
	}
	if folders, _ := readFolders(f.env.foldersFile()); len(folders) != 0 {
		t.Fatalf("the list kept a folder Apache never took: %v", folders)
	}
}

func TestReadFoldersRefusesGarbage(t *testing.T) {
	f := newFixture(t)
	for _, bad := range []string{"alice\n", "alice\t../x\n", "alice\tWork\tgone\n", "Alice\tWork\n", "alice\tWork\tremoved\textra\n"} {
		os.WriteFile(f.env.foldersFile(), []byte(bad), 0o600)
		if _, err := readFolders(f.env.foldersFile()); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestOverviewHidesUsersOwnFolders(t *testing.T) {
	f := newFixture(t)
	f.admin.AddUser("alice", "")
	f.admin.AddFolder("alice", "Work")
	os.Mkdir(filepath.Join(f.env.vaultOf("alice"), "Medical"), 0o755)
	o, _ := f.admin.Overview()
	if len(o.Users[0].Folders) != 1 || o.Users[0].Folders[0].Name != "Work" {
		t.Fatalf("folders = %+v", o.Users[0].Folders)
	}
}

func TestWebFolders(t *testing.T) {
	f, w, tok := newTestWeb(t)
	f.admin.AddUser("alice", "")
	origin := "https://notes.example.com"
	rec := post(w, "/admin/folder/add", url.Values{"token": {tok}, "name": {"alice"}, "folder": {"My Notes"}}, origin)
	body := rec.Body.String()
	if rec.Code != 200 || !strings.Contains(body, "https://notes.example.com/dav/alice/") || !strings.Contains(body, `data-copy="My Notes"`) {
		t.Fatalf("add: %d %s", rec.Code, body)
	}
	if rec := post(w, "/admin/folder/add", url.Values{"name": {"alice"}, "folder": {"Other"}}, origin); rec.Code != http.StatusForbidden {
		t.Fatalf("a post without the token: %d", rec.Code)
	}
	if rec := post(w, "/admin/folder/add", url.Values{"token": {tok}, "name": {"alice"}, "folder": {"../x"}}, origin); rec.Code != 400 {
		t.Fatalf("a bad folder: %d", rec.Code)
	}

	rec = get(w, "/admin/user?name=alice")
	body = rec.Body.String()
	for _, want := range []string{"My Notes", `data-copy="https://notes.example.com/dav/alice/"`, "/admin/folder/remove?name=alice&amp;folder=My%20Notes"} {
		if !strings.Contains(body, want) {
			t.Errorf("the user's page lacks %s", want)
		}
	}
	if rec := get(w, "/admin/folder/remove?name=alice&folder=My%20Notes"); rec.Code != 200 || !strings.Contains(rec.Body.String(), "Type My Notes to confirm") {
		t.Fatalf("confirm: %d", rec.Code)
	}
	rec = post(w, "/admin/folder/remove", url.Values{"token": {tok}, "name": {"alice"}, "folder": {"My Notes"}, "confirm": {"my notes"}}, origin)
	if rec.Code != 400 {
		t.Fatalf("remove without the right confirmation: %d", rec.Code)
	}
	rec = post(w, "/admin/folder/remove", url.Values{"token": {tok}, "name": {"alice"}, "folder": {"My Notes"}, "confirm": {"My Notes"}}, origin)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), ".deleted/alice.My Notes-") {
		t.Fatalf("remove: %d %s", rec.Code, rec.Body)
	}
}

var adminPages = []string{"/admin/", "/admin/users", "/admin/users/new", "/admin/user?name=alice", "/admin/shared", "/admin/shared/new",
	"/admin/share?id=family", "/admin/archive", "/admin/server"}

func TestWebAssetsAndNoInlineCode(t *testing.T) {
	f, w, _ := newTestWeb(t)
	f.admin.AddUser("alice", "")
	f.admin.CreateShared("Family", "", []string{"alice"})
	for path, ct := range map[string]string{"/admin/admin.css": "text/css", "/admin/admin.js": "text/javascript"} {
		rec := get(w, path)
		if rec.Code != 200 || !strings.HasPrefix(rec.Header().Get("Content-Type"), ct) || rec.Body.Len() < 100 {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Header().Get("Content-Type"))
		}
	}
	// The CSP allows no inline script or style, so the pages must have none.
	for _, path := range adminPages {
		rec := get(w, path)
		if rec.Code != 200 {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
		}
		for _, bad := range []string{"<style", "style=", "<script>", "onclick", "javascript:"} {
			if strings.Contains(rec.Body.String(), bad) {
				t.Errorf("%s has %s", path, bad)
			}
		}
	}
}

func TestCLIFolders(t *testing.T) {
	f := newFixture(t)
	f.admin.AddUser("alice", "")
	var out bytes.Buffer
	if err := folderCommand(f.admin, []string{"add", "alice", "My Notes"}, &out); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := folderCommand(f.admin, []string{"list"}, &out); err != nil || !strings.Contains(out.String(), "My Notes") {
		t.Fatalf("%v %s", err, out.String())
	}
	if err := folderCommand(f.admin, []string{"remove", "alice", "My Notes"}, &out); err != nil || !strings.Contains(out.String(), ".deleted/alice.My Notes-") {
		t.Fatalf("%v %s", err, out.String())
	}
	if err := folderCommand(f.admin, []string{"add", "alice"}, &out); !isRefusal(err) {
		t.Fatalf("a missing argument: %v", err)
	}
}

func TestWebResetWithChosenPassword(t *testing.T) {
	f, w, tok := newTestWeb(t)
	f.admin.AddUser("alice", "")
	origin := "https://notes.example.com"
	if rec := get(w, "/admin/reset?name=alice"); rec.Code != 200 || !strings.Contains(rec.Body.String(), "Set this password") || !strings.Contains(rec.Body.String(), "Generate a password") {
		t.Fatalf("reset page: %d", rec.Code)
	}
	rec := post(w, "/admin/reset", url.Values{"token": {tok}, "name": {"alice"}, "password": {"a password I chose"}}, origin)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "the one you chose") || strings.Contains(rec.Body.String(), "a password I chose") {
		t.Fatalf("chosen reset: %d %s", rec.Code, rec.Body)
	}
	if f.users(t)[0].Hash != "hash(a password I chose)" {
		t.Fatalf("users = %v", f.users(t))
	}
	if rec := post(w, "/admin/reset", url.Values{"token": {tok}, "name": {"alice"}, "password": {"too short"}}, origin); rec.Code != 400 || f.users(t)[0].Hash != "hash(a password I chose)" {
		t.Fatalf("a short password: %d", rec.Code)
	}
	// Without a password, one is generated, as before.
	rec = post(w, "/admin/reset", url.Values{"token": {tok}, "name": {"alice"}}, origin)
	if rec.Code != 200 || f.users(t)[0].Hash == "hash(a password I chose)" || !strings.Contains(rec.Body.String(), `class="secret"`) {
		t.Fatalf("generated reset: %d", rec.Code)
	}
}

// --- the Server panel ---

func TestLowSpace(t *testing.T) {
	for _, c := range []struct {
		free, total int64
		low         bool
	}{
		{100 << 30, 1000 << 30, false},
		{40 << 30, 1000 << 30, true}, // 4%
		{1 << 30, 10 << 30, true},    // under 2 GiB
		{3 << 30, 10 << 30, false},
	} {
		if got := lowSpace(c.free, c.total); got != c.low {
			t.Errorf("lowSpace(%d, %d) = %v", c.free, c.total, got)
		}
	}
}

func TestServerStatus(t *testing.T) {
	f := newFixture(t)
	s := serverStatus(f.env)
	if s.Err || s.Total <= 0 || s.Free < 0 || s.Free > s.Total || s.UsedPct < 0 || s.UsedPct > 100 || s.Version != version {
		t.Fatalf("status = %+v", s)
	}
	if s := serverStatus(Env{VaultDir: filepath.Join(f.env.VaultDir, "nothing here")}); !s.Err {
		t.Fatalf("a missing volume was measured: %+v", s)
	}
}

func TestWebServerPanelAndAppLink(t *testing.T) {
	_, w, _ := newTestWeb(t)
	body := get(w, "/admin/").Body.String()
	for _, want := range []string{`href="/" target="_blank" rel="noopener">Open Slate`, "Free space", `<progress`, `<a class="side-row" href="/admin/" aria-current="page">`} {
		if !strings.Contains(body, want) {
			t.Errorf("the overview lacks %s", want)
		}
	}
	if body := get(w, "/admin/server").Body.String(); !strings.Contains(body, ">"+version+"<") || !strings.Contains(body, `<progress`) {
		t.Error("the server page lacks the version or the free space")
	}
	// The link to the app is on every page, not only the overview.
	if !strings.Contains(get(w, "/admin/reset?name=alice").Body.String(), "Open Slate") {
		t.Error("the reset page has no link to the app")
	}
}

func TestCLIVersion(t *testing.T) {
	var out bytes.Buffer
	if err := run(Env{}, []string{"version"}, nil, &out); err != nil || strings.TrimSpace(out.String()) != version {
		t.Fatalf("%v %q", err, out.String())
	}
}

func TestDashboardIssues(t *testing.T) {
	low := Server{Version: "1.2.3", Free: 1 << 30, Total: 100 << 30, UsedPct: 99, Low: true}
	there := Stats{Exists: true}
	o := Overview{
		Users: []UserRow{
			{Name: "alice", SignIn: true, Stats: there, Folders: []FolderRow{{Name: "Work"}}},
			{Name: "bob", SignIn: true},
			{Name: "carol", Stats: there},
			{Name: "dave", SignIn: true, Stats: there},
		},
		Shared: []SharedRow{{ID: "family", Name: "Family"}, {ID: "home", Name: "Home", Stats: there}},
	}
	var b bytes.Buffer
	data := map[string]any{"O": o, "Now": time.Now(), "Server": low, "Issues": issues(o, low, true)}
	if err := pages.ExecuteTemplate(&b, "overview", data); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"nearly full: 1.0 GiB left", `<progress class="low"`, "Work is missing from alice", "bob&#39;s vault folder is missing",
		"called carol with no sign-in", "shared folder Family are missing", "plain HTTP"} {
		if !strings.Contains(b.String(), want) {
			t.Errorf("no word of: %s", want)
		}
	}
	if got := issues(o, low, true); len(got) != 6 {
		t.Errorf("issues = %+v", got)
	}
	if got := issues(Overview{Users: o.Users[3:]}, Server{}, false); got != nil {
		t.Errorf("nothing is wrong, yet %+v", got)
	}
}

func TestUsersSearch(t *testing.T) {
	f, w, _ := newTestWeb(t)
	for _, u := range []string{"alice", "bob", "carol"} {
		f.admin.AddUser(u, "")
	}
	f.admin.AddFolder("carol", "Work")
	f.admin.CreateShared("Family", "", []string{"alice", "bob"})
	f.admin.CreateShared("Trips", "", []string{"bob"})
	f.admin.InviteShared("trips", "carol")
	os.Mkdir(f.env.vaultOf("orphan"), 0o755)
	os.WriteFile(filepath.Join(f.env.vaultOf("bob"), "a.md"), []byte("12345"), 0o644)
	os.Chtimes(filepath.Join(f.env.vaultOf("bob"), "a.md"), w.now(), w.now())

	// In order, the rows on the page that are not hidden.
	shown := func(path string) string {
		body := get(w, path).Body.String()
		var out []string
		for _, row := range strings.Split(body, `<a class="row" id="`)[1:] {
			tag, _, _ := strings.Cut(row, ">")
			if id, _, _ := strings.Cut(tag, `"`); !strings.HasSuffix(tag, " hidden") {
				_, name, _ := strings.Cut(id, "-")
				out = append(out, name)
			}
		}
		if none := strings.Contains(body, "data-none>"); none != (len(out) == 0) {
			t.Errorf("%s: %v, and says nothing was found: %v", path, out, none)
		}
		return strings.Join(out, " ")
	}
	for path, want := range map[string]string{
		"/admin/users":                       "alice bob carol orphan",
		"/admin/users?q=AL":                  "alice",
		"/admin/users?q=work":                "carol", // by vault folder
		"/admin/users?q=carol+work":          "carol",
		"/admin/users?q=%3Cb%3E":             "",
		"/admin/users?show=attention":        "orphan",
		"/admin/users?show=sharing":          "alice bob",
		"/admin/users?show=sharing&q=bo":     "bob",
		"/admin/users?show=idle":             "alice carol orphan",
		"/admin/users?sort=size":             "bob alice carol orphan",
		"/admin/users?sort=changed":          "bob alice carol orphan",
		"/admin/shared":                      "family trips",
		"/admin/shared?q=fam":                "family",
		"/admin/shared?q=alice":              "family", // by member
		"/admin/shared?q=carol":              "trips",  // and by who is invited
		"/admin/shared?show=invited":         "trips",
		"/admin/shared?show=alone":           "trips",
		"/admin/shared?show=alone&q=nothing": "",
	} {
		if got := shown(path); got != want {
			t.Errorf("%s: %q, want %q", path, got, want)
		}
	}
	for path, want := range map[string]int{"/admin/user?name=nobody": 400, "/admin/user?name=../x": 400, "/admin/user": 400, "/admin/share?id=nope": 400,
		"/admin/user?name=orphan": 200, "/admin/nothing": 404} {
		if rec := get(w, path); rec.Code != want {
			t.Errorf("%s: %d, want %d", path, rec.Code, want)
		}
	}
}

// Back on a refusal goes to the form, and never to another site.
func TestBackAfterARefusal(t *testing.T) {
	_, w, tok := newTestWeb(t)
	for from, want := range map[string]string{
		"http://notes.example.com/admin/users/new":       "/admin/users/new",
		"http://notes.example.com/admin/user?name=alice": "/admin/user?name=alice",
		"http://notes.example.com/account/":              "/admin/",
		"https://evil.example/admin/users/new":           "/admin/",
		"":                                               "/admin/",
	} {
		r := httptest.NewRequest("POST", "http://notes.example.com/admin/add", strings.NewReader(url.Values{"token": {tok}, "name": {"Bad"}}.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r.Header.Set("Origin", "https://notes.example.com")
		r.Header.Set("Referer", from)
		rec := httptest.NewRecorder()
		w.ServeHTTP(rec, r)
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), `<a class="btn" href="`+want+`">Back</a>`) {
			t.Errorf("from %q: %d, no link to %s", from, rec.Code, want)
		}
	}
}

func TestSetupLink(t *testing.T) {
	for _, c := range []struct{ folder, want string }{
		{"", "https://notes.example.com/?connect=%2Fdav%2Falice%2F&user=alice"},
		{"My Notes", "https://notes.example.com/?connect=%2Fdav%2Falice%2F&folder=My%20Notes&user=alice"},
	} {
		if got := setupLink("https://notes.example.com", "alice", c.folder); got != c.want {
			t.Errorf("%q: %s", c.folder, got)
		}
	}
}

func TestWebQR(t *testing.T) {
	f, w, tok := newTestWeb(t)
	f.admin.AddUser("alice", "")
	f.admin.AddFolder("alice", "Work")
	f.admin.AddFolder("alice", "Old")
	f.admin.RemoveFolder("alice", "Old")
	for path, want := range map[string]int{
		"/admin/qr?name=alice":                200,
		"/admin/qr?name=alice&folder=Work":    200,
		"/admin/qr?name=bob":                  404,
		"/admin/qr?name=alice&folder=Missing": 404,
		"/admin/qr?name=alice&folder=Old":     404, // removed
		"/admin/qr?name=alice&folder=..":      404,
		"/admin/qr?name=../alice":             404,
	} {
		rec := get(w, path)
		if rec.Code != want {
			t.Errorf("%s: %d, want %d", path, rec.Code, want)
			continue
		}
		if want == 200 && (rec.Header().Get("Content-Type") != "image/png" || !bytes.HasPrefix(rec.Body.Bytes(), []byte("\x89PNG"))) {
			t.Errorf("%s: not a PNG (%s)", path, rec.Header().Get("Content-Type"))
		}
	}
	w.user = func(*http.Request) string { return "alice" }
	if rec := get(w, "/admin/qr?name=alice"); rec.Code != http.StatusForbidden {
		t.Errorf("a signed-in user who is not the admin got %d", rec.Code)
	}

	w.user = func(*http.Request) string { return "admin" }
	body := get(w, "/admin/user?name=alice").Body.String()
	for _, want := range []string{
		`src="/admin/qr?name=alice"`,
		`src="/admin/qr?name=alice&amp;folder=Work"`,
		`data-copy="https://notes.example.com/?connect=%2Fdav%2Falice%2F&amp;folder=Work&amp;user=alice"`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("the overview lacks %s", want)
		}
	}
	rec := post(w, "/admin/folder/add", url.Values{"token": {tok}, "name": {"alice"}, "folder": {"Home"}}, "https://notes.example.com")
	if !strings.Contains(rec.Body.String(), `src="/admin/qr?name=alice&amp;folder=Home"`) {
		t.Error("the new vault folder's page has no code")
	}
	rec = post(w, "/admin/add", url.Values{"token": {tok}, "name": {"bob"}}, "https://notes.example.com")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `src="/admin/qr?name=bob"`) || !strings.Contains(rec.Body.String(), `class="secret"`) {
		t.Errorf("the new user's page: %d, lacks its code or its password", rec.Code)
	}
	if strings.Contains(body, "folder=Old") {
		t.Error("the overview offers a code for a removed vault folder")
	}
}
