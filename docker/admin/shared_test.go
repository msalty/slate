package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func sharedFixture(t *testing.T, users ...string) *fixture {
	t.Helper()
	f := newFixture(t)
	at := f.admin.now()
	var mu sync.Mutex
	f.admin.now = func() time.Time { // every change a second later
		mu.Lock()
		defer mu.Unlock()
		at = at.Add(time.Second)
		return at
	}
	for _, u := range users {
		if _, _, err := f.admin.AddUser(u, ""); err != nil {
			t.Fatal(err)
		}
	}
	return f
}

func (f *fixture) shared(t *testing.T) *sharedState {
	t.Helper()
	s, err := readShared(f.env.sharedFile())
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func (f *fixture) conf(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(f.env.usersConf())
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func (f *fixture) record(t *testing.T, user, root string) (r record) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(f.env.vaultOf(user), root, ".backstage", recordName))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func isDir(p string) bool { fi, err := os.Stat(p); return err == nil && fi.IsDir() }

func TestCreateShared(t *testing.T) {
	f := sharedFixture(t, "alice", "bob", "carol")
	id, err := f.admin.CreateShared("Our Family", "", []string{"alice", "bob"})
	if err != nil || id != "our-family" {
		t.Fatalf("CreateShared = %q, %v", id, err)
	}
	conf := f.conf(t)
	for _, u := range []string{"alice", "bob"} {
		if !isDir(f.admin.placeholder(u, "Shared/Our Family")) {
			t.Errorf("%s has no placeholder", u)
		}
		// One block and one mapping per member, never one for all.
		for _, want := range []string{
			`<Location "/dav/` + u + `/Shared/Our Family">`,
			`Alias "/dav/` + u + `/Shared/Our Family" "` + f.env.spaceOf(id) + `"`,
			`RewriteRule "^/dav/` + u + `/Shared/Our Family/*$" "/account/dav-leave/` + u + `/our-family" [PT]`,
			`<LocationMatch "^/dav/` + u + `/*$">`,
			`<LocationMatch "^/dav/` + u + `/Shared/*$">`,
		} {
			if strings.Count(conf, want) != 1 {
				t.Errorf("%d of %s in:\n%s", strings.Count(conf, want), want, conf)
			}
		}
		r := f.record(t, u, "")
		want := recordFolder{id, "Our Family", "Shared/Our Family", "alice", []string{"alice", "bob"}, nil, leaveAction, moveAction}
		if len(r.Folders) != 1 || !reflect.DeepEqual(r.Folders[0], want) || r.User != u {
			t.Errorf("%s's record = %+v", u, r)
		}
	}
	if strings.Contains(conf, `Alias "/dav/carol`) || len(f.record(t, "carol", "").Folders) != 0 {
		t.Error("carol, who is not a member, got something")
	}
	if !strings.Contains(conf, `<Location "/dav/carol/Shared/Our Family">`) {
		t.Error("the address carol would look at is not refused")
	}

	// A second of the same name has an id, and so files, of its own.
	id2, err := f.admin.CreateShared("Our Family", "", []string{"carol"})
	if err != nil || id2 != "our-family-2" {
		t.Fatalf("second = %q, %v", id2, err)
	}
	for _, c := range []struct {
		name    string
		members []string
	}{{"../x", []string{"alice"}}, {".hidden", []string{"alice"}}, {`a"b`, []string{"alice"}}, {"Fine", nil}, {"Fine", []string{"nobody"}}} {
		if _, err := f.admin.CreateShared(c.name, "", c.members); !isRefusal(err) {
			t.Errorf("CreateShared(%q, %v) = %v", c.name, c.members, err)
		}
	}
}

func TestSharedPathRules(t *testing.T) {
	for _, bad := range []string{"", "/", "a//b", "../x", "a/../b", ".backstage/x", "a/.b", `a"b`, "a\nb", "a'b", "a$b", "a%{b}", "a ", strings.Repeat("a/", 9) + "a"} {
		if validSharedPath(bad) == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	for _, ok := range []string{"Family", "Shared/Our Family", "a/b.c/d-e_f"} {
		if err := validSharedPath(ok); err != nil {
			t.Errorf("%q refused: %v", ok, err)
		}
	}
	// And the renderer checks for itself.
	bad := &sharedState{Folders: []*sharedFolder{{ID: "x", Name: "x", Members: []sharedMember{{User: "alice", Path: `a"b`}}}}}
	if _, err := renderUsersConf(Env{}, []string{"alice"}, nil, bad); err == nil {
		t.Error("a bad path was rendered")
	}
	bad.Folders[0].ID, bad.Folders[0].Members[0].Path = "../x", "fine"
	if _, err := renderUsersConf(Env{}, []string{"alice"}, nil, bad); err == nil {
		t.Error("a bad id was rendered")
	}
}

func TestSharedClashes(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	own := filepath.Join(f.env.vaultOf("bob"), "Shared", "Family")
	must(t, os.MkdirAll(own, 0o755))
	must(t, os.WriteFile(filepath.Join(own, "mine.md"), []byte("mine"), 0o644))
	before := f.conf(t)
	if _, err := f.admin.CreateShared("Family", "", []string{"alice", "bob"}); !isRefusal(err) {
		t.Fatalf("bob's own folder was hidden: %v", err)
	}
	// Refused for one is refused for all, and leaves nothing behind.
	if f.conf(t) != before || len(f.shared(t).Folders) != 0 || isDir(f.env.spaceOf("family")) || isDir(f.admin.placeholder("alice", "Shared")) {
		t.Fatal("a refused shared folder left something behind")
	}
	id, err := f.admin.CreateShared("Family", "", []string{"alice"})
	must(t, err)
	var ce codedError
	if err := f.admin.JoinShared(id, "bob", ""); !errors.As(err, &ce) || ce.code != "clash" {
		t.Fatalf("join = %v", err)
	}
	must(t, f.admin.JoinShared(id, "bob", "Team/Family"))

	// Not at, in or around another one, whatever the case.
	other, err := f.admin.CreateShared("Other", "", []string{"alice"})
	must(t, err)
	for _, p := range []string{"Shared/Family", "Shared/Family/In", "Shared", "shared/family"} {
		if err := f.admin.MoveShared(other, "alice", p); !errors.As(err, &ce) || ce.code != "clash" {
			t.Errorf("move to %s = %v", p, err)
		}
	}
	// Nor in place of a vault folder; inside one is fine, and holds it there.
	f.admin.AddFolder("alice", "Work")
	if err := f.admin.MoveShared(other, "alice", "Work"); !isRefusal(err) {
		t.Errorf("over a vault folder: %v", err)
	}
	must(t, f.admin.MoveShared(other, "alice", "Work/Other"))
	if _, err := f.admin.RemoveFolder("alice", "Work"); !isRefusal(err) {
		t.Errorf("a vault folder with a shared one in it was removed: %v", err)
	}
	if r := f.record(t, "alice", "Work"); r.Root != "Work" || len(r.Folders) != 1 || r.Folders[0].Path != "Other" {
		t.Errorf("Work's own record = %+v", r)
	}
	must(t, f.admin.MoveShared(other, "alice", "Top"))
	if r := f.record(t, "alice", "Work"); len(r.Folders) != 0 {
		t.Errorf("Work's record kept %+v", r.Folders)
	}
	if _, err := f.admin.AddFolder("alice", "Top"); !isRefusal(err) {
		t.Errorf("a vault folder in place of a shared one: %v", err)
	}
}

func TestLeaveOwnerAndLastMember(t *testing.T) {
	f := sharedFixture(t, "alice", "bob", "carol", "dave")
	id, err := f.admin.CreateShared("Family", "", []string{"alice"})
	must(t, err)
	must(t, f.admin.JoinShared(id, "carol", ""))
	must(t, f.admin.JoinShared(id, "bob", ""))
	must(t, f.admin.InviteShared(id, "dave"))
	note := filepath.Join(f.env.spaceOf(id), "a.md")
	must(t, os.WriteFile(note, []byte("hi"), 0o644))

	// The owner leaves: carol joined first of those who stay.
	must(t, f.admin.LeaveShared(id, "alice"))
	s := f.shared(t).find(id)
	if s.Owner != "carol" || s.member("alice") != nil {
		t.Fatalf("after alice left: %+v", s)
	}
	if isDir(f.admin.placeholder("alice", "Shared")) {
		t.Error("alice's placeholder is still there")
	}
	if b, _ := os.ReadFile(note); string(b) != "hi" {
		t.Error("leaving touched the shared files")
	}
	if r := f.record(t, "alice", ""); len(r.Folders) != 0 {
		t.Errorf("alice's record = %+v", r)
	}
	if r := f.record(t, "bob", ""); r.Folders[0].Owner != "carol" || !reflect.DeepEqual(r.Folders[0].Members, []string{"bob", "carol"}) {
		t.Errorf("bob's record = %+v", r)
	}
	if err := f.admin.LeaveShared(id, "alice"); !isRefusal(err) {
		t.Errorf("leaving twice = %v", err)
	}

	must(t, f.admin.LeaveShared(id, "carol"))
	must(t, f.admin.LeaveShared(id, "bob"))
	s = f.shared(t).Folders[0]
	if s.Removed == nil || len(s.Invites) != 0 || isDir(f.env.spaceOf(id)) {
		t.Fatalf("after the last left: %+v", s)
	}
	if b, _ := os.ReadFile(filepath.Join(f.env.deletedDir(), s.Archived, "a.md")); string(b) != "hi" || !strings.HasPrefix(s.Archived, "space.family-") {
		t.Errorf("archived as %q, note %q", s.Archived, b)
	}
	if err := f.admin.AcceptInvite(id, "dave", ""); !isRefusal(err) {
		t.Errorf("an invitation outlived the folder: %v", err)
	}
	conf := f.conf(t)
	if strings.Contains(conf, "Alias") {
		t.Errorf("still mapped:\n%s", conf)
	}
	for _, u := range []string{"alice", "bob", "carol"} {
		if !strings.Contains(conf, `<Location "/dav/`+u+`/Shared/Family">`) {
			t.Errorf("%s's old address is not refused", u)
		}
	}
	// A new one of the same name does not take up the old one's files.
	if id, err := f.admin.CreateShared("Family", "", []string{"alice"}); err != nil || id != "family-2" {
		t.Errorf("again = %q, %v", id, err)
	}
}

func TestRemoveUserLeavesSharedFolders(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	both, _ := f.admin.CreateShared("Both", "", []string{"alice", "bob"})
	hers, _ := f.admin.CreateShared("Hers", "", []string{"alice"})
	theirs, _ := f.admin.CreateShared("Theirs", "", []string{"bob"})
	must(t, f.admin.InviteShared(theirs, "alice"))
	archived, err := f.admin.RemoveUser("alice")
	must(t, err)
	s := f.shared(t)
	if b := s.find(both); b == nil || b.Owner != "bob" || len(b.Members) != 1 {
		t.Errorf("both = %+v", b)
	}
	if s.find(hers) != nil {
		t.Error("the folder only alice was in is still there")
	}
	if s.find(theirs).invited("alice") {
		t.Error("alice is still invited")
	}
	for _, l := range s.Left {
		if l.User == "alice" {
			t.Errorf("remembered %+v", l)
		}
	}
	if isDir(filepath.Join(f.env.deletedDir(), archived, "Shared")) {
		t.Error("the archived vault kept a placeholder")
	}
	if strings.Contains(f.conf(t), "/dav/alice") {
		t.Error("alice is still in Apache's config")
	}
}

func TestSharedReloadFailureLeavesNoTrace(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	id, _ := f.admin.CreateShared("Family", "", []string{"alice"})
	os.WriteFile(filepath.Join(f.env.spaceOf(id), "a.md"), []byte("hi"), 0o644)
	was := f.shared(t)
	f.admin.reload = func([]string) error { return errors.New("apache said no") }
	for name, change := range map[string]func() error{
		"create": func() error { _, err := f.admin.CreateShared("New", "", []string{"bob"}); return err },
		"join":   func() error { return f.admin.JoinShared(id, "bob", "") },
		"leave":  func() error { return f.admin.LeaveShared(id, "alice") },
		"move":   func() error { return f.admin.MoveShared(id, "alice", "Else") },
	} {
		if change() == nil {
			t.Errorf("%s: no error", name)
		}
		if !reflect.DeepEqual(f.shared(t), was) {
			t.Errorf("%s changed the list", name)
		}
		if b, _ := os.ReadFile(filepath.Join(f.env.spaceOf(id), "a.md")); string(b) != "hi" {
			t.Errorf("%s moved the files", name)
		}
		if !isDir(f.admin.placeholder("alice", "Shared/Family")) || isDir(f.admin.placeholder("bob", "Shared")) || isDir(f.admin.placeholder("alice", "Else")) {
			t.Errorf("%s: the placeholders are not as they were", name)
		}
	}
}

func TestConcurrentSharedChanges(t *testing.T) {
	var users []string
	for i := 0; i < 12; i++ {
		users = append(users, fmt.Sprintf("u%d", i))
	}
	f := sharedFixture(t, users...)
	id, err := f.admin.CreateShared("All", "", users[:1])
	must(t, err)
	var wg sync.WaitGroup
	for i, u := range users[1:] {
		wg.Add(2)
		go func() {
			defer wg.Done()
			if err := f.admin.JoinShared(id, u, ""); err != nil {
				t.Error(err)
			}
			if i%2 == 0 {
				if err := f.admin.LeaveShared(id, u); err != nil {
					t.Error(err)
				}
			}
		}()
		go func() {
			defer wg.Done()
			if _, err := f.admin.CreateShared("Own", "Own", []string{u}); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	s := f.shared(t)
	if got := len(s.find(id).Members); got != 6 {
		t.Errorf("%d members", got)
	}
	if len(s.Folders) != 12 {
		t.Errorf("%d folders", len(s.Folders))
	}
	if got := strings.Count(f.conf(t), "\nAlias "); got != 6+11 {
		t.Errorf("%d mappings", got)
	}
}

func TestRepairShared(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	f.admin.CreateShared("Family", "", []string{"alice", "bob"})
	os.RemoveAll(f.admin.placeholder("alice", "Shared"))
	os.RemoveAll(f.env.vaultOf("bob"))
	must(t, f.admin.RepairShared())
	if !isDir(f.admin.placeholder("alice", "Shared/Family")) {
		t.Error("not put back")
	}
	if isDir(f.env.vaultOf("bob")) {
		t.Error("a missing vault was made, empty")
	}
}

func TestReadSharedRefusesGarbage(t *testing.T) {
	f := newFixture(t)
	for _, bad := range []string{"{", `{"version":2}`, `{"version":1,"folders":[{"id":"../x","name":"x"}]}`,
		`{"version":1,"folders":[{"id":"x","name":"x","members":[{"user":"alice","path":"a\"b"}]}]}`,
		`{"version":1,"left":[{"user":"A","path":"x"}]}`} {
		os.WriteFile(f.env.sharedFile(), []byte(bad), 0o600)
		if _, err := readShared(f.env.sharedFile()); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}

/* ----------------------------------------------------------------- the pages */

const testOrigin = "https://notes.example.com"

func (f *fixture) as(name string) (http.Handler, string) {
	os.WriteFile(f.env.secretFile(), []byte(strings.Repeat("ab", 32)), 0o600)
	h := http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		w := &web{env: f.env, admin: f.admin, user: func(*http.Request) string { return name }, public: testOrigin, now: f.admin.now}
		w.serveAccount(rw, r)
	})
	tok, _ := (&web{env: f.env}).tokenFor("slate account form v1 " + name)
	return h, tok
}

func (f *fixture) act(name, action string, form url.Values) *httptest.ResponseRecorder {
	h, tok := f.as(name)
	form.Set("token", tok)
	return post(h, "/account/"+action, form, testOrigin)
}

func TestAccountInviteAndAccept(t *testing.T) {
	f := sharedFixture(t, "alice", "bob", "carol")
	if rec := f.act("alice", "create", url.Values{"folder": {"Family"}}); rec.Code != 303 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	if rec := f.act("alice", "invite", url.Values{"id": {"family"}, "user": {"bob"}}); rec.Code != 303 {
		t.Fatalf("invite: %d %s", rec.Code, rec.Body)
	}
	if isDir(filepath.Join(f.env.vaultOf("bob"), "Shared")) || strings.Contains(f.conf(t), `Alias "/dav/bob`) {
		t.Fatal("something reached bob's vault before he accepted")
	}
	page := func(u string) string {
		h, _ := f.as(u)
		return get(h, "/account/").Body.String() + get(h, "/account/shared").Body.String() + get(h, "/account/share?id=family").Body.String()
	}
	if b := page("bob"); !strings.Contains(b, "alice wants to share Family with you") {
		t.Fatal("bob does not see the invitation")
	}
	if b := page("carol"); strings.Contains(b, "Family with you") || strings.Contains(b, "shared-family") {
		t.Fatal("carol sees what is not hers")
	}
	if b := page("alice"); !strings.Contains(b, testOrigin+"/account/#invite-family") {
		t.Fatal("alice gets no link to send")
	}
	// Not invited, not theirs: it does not exist.
	for _, c := range []struct{ who, action string }{{"carol", "accept"}, {"carol", "leave"}, {"carol", "decline"}, {"carol", "remove"}, {"carol", "invite"}, {"bob", "rename"}, {"bob", "invite"}} {
		if rec := f.act(c.who, c.action, url.Values{"id": {"family"}, "user": {"carol"}, "folder": {"X"}, "confirm": {"Family"}}); rec.Code != 400 {
			t.Errorf("%s %s: %d", c.who, c.action, rec.Code)
		}
	}
	os.MkdirAll(filepath.Join(f.env.vaultOf("bob"), "Shared", "Family", "x"), 0o755)
	if rec := f.act("bob", "accept", url.Values{"id": {"family"}, "path": {"Shared/Family"}}); rec.Code != 400 || !strings.Contains(rec.Body.String(), "already has a folder") {
		t.Errorf("a clash: %d", rec.Code)
	}
	if rec := f.act("bob", "accept", url.Values{"id": {"family"}, "path": {"/Team/Family/"}}); rec.Code != 303 {
		t.Fatalf("accept: %d %s", rec.Code, rec.Body)
	}
	if m := f.shared(t).find("family").member("bob"); m == nil || m.Path != "Team/Family" {
		t.Fatalf("bob = %+v", m)
	}
	// A member who does not own it can leave and move it, and no more.
	for _, a := range []string{"rename", "remove", "invite", "member-remove"} {
		if rec := f.act("bob", a, url.Values{"id": {"family"}, "user": {"alice"}, "folder": {"X"}, "confirm": {"Family"}}); rec.Code != 400 {
			t.Errorf("bob %s: %d", a, rec.Code)
		}
	}
	if rec := f.act("alice", "rename", url.Values{"id": {"family"}, "folder": {"Home"}}); rec.Code != 303 {
		t.Errorf("rename: %d", rec.Code)
	}
	if r := f.record(t, "bob", "").Folders[0]; r.Name != "Home" || r.Path != "Team/Family" {
		t.Errorf("after the rename bob's record says %+v", r)
	}
	f.act("alice", "invite", url.Values{"id": {"family"}, "user": {"carol"}})
	if rec := f.act("carol", "decline", url.Values{"id": {"family"}}); rec.Code != 303 || f.shared(t).find("family").invited("carol") {
		t.Errorf("decline: %d", rec.Code)
	}
	if rec := f.act("alice", "remove", url.Values{"id": {"family"}, "confirm": {"home"}}); rec.Code != 400 {
		t.Errorf("remove without the name: %d", rec.Code)
	}
	if rec := f.act("alice", "remove", url.Values{"id": {"family"}, "confirm": {"Home"}}); rec.Code != 303 || f.shared(t).find("family") != nil {
		t.Errorf("remove: %d", rec.Code)
	}
}

func TestAccountVaultFolders(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	page := func(u string) string {
		h, _ := f.as(u)
		return get(h, "/account/").Body.String() + get(h, "/account/shared/new").Body.String() + get(h, "/account/share?id=family").Body.String()
	}
	if strings.Contains(page("alice"), `name="vault"`) {
		t.Fatal("a vault is asked for with no vault folders")
	}
	for _, v := range []string{"Personal", "Work"} {
		if _, err := f.admin.AddFolder("alice", v); err != nil {
			t.Fatal(err)
		}
	}
	at := func(id, user string) string { return f.shared(t).find(id).member(user).Path }

	if rec := f.act("alice", "create", url.Values{"folder": {"Family"}, "vault": {"Personal"}}); rec.Code != 303 || at("family", "alice") != "Personal/Shared/Family" {
		t.Fatalf("create in a vault folder: %d %s", rec.Code, rec.Body)
	}
	if r := f.record(t, "alice", "Personal"); len(r.Folders) != 1 || r.Folders[0].Path != "Shared/Family" {
		t.Errorf("Personal's record: %+v", r)
	}
	if b := page("alice"); strings.Contains(b, "none of your vault folders") || !strings.Contains(b, `<option value="Personal" selected>`) || !strings.Contains(b, `value="Shared/Family" aria-label`) {
		t.Error("the page does not show it inside Personal")
	}
	for _, c := range []struct{ vault, path, want string }{
		{"Work", "Family", "Work/Family"},
		{"Personal", "/Personal/Family/", "Personal/Family"}, // typed as well as chosen
		{".", "Shared/Family", "Shared/Family"},
	} {
		if rec := f.act("alice", "move", url.Values{"id": {"family"}, "vault": {c.vault}, "path": {c.path}}); rec.Code != 303 || at("family", "alice") != c.want {
			t.Errorf("move to %q in %q: %d, at %s", c.path, c.vault, rec.Code, at("family", "alice"))
		}
	}
	if b := page("alice"); !strings.Contains(b, "none of your vault folders") || !strings.Contains(b, `<option value="" selected disabled>`) {
		t.Error("no warning for a folder outside every vault folder, or no choice asked for a new one")
	}
	if rec := f.act("alice", "move", url.Values{"id": {"family"}, "vault": {"Work"}, "path": {""}}); rec.Code != 400 {
		t.Errorf("a move to nowhere: %d", rec.Code)
	}
	f.act("alice", "invite", url.Values{"id": {"family"}, "user": {"bob"}})
	// Alice's vault folder is no vault folder of bob's.
	if rec := f.act("bob", "accept", url.Values{"id": {"family"}, "vault": {"Personal"}, "path": {"Shared/Family"}}); rec.Code != 400 {
		t.Errorf("accept into another user's vault folder: %d", rec.Code)
	}
	if strings.Contains(page("bob"), "Personal") {
		t.Error("bob sees alice's vault folders")
	}
	// The only one is the one offered; between several nothing is guessed.
	if _, err := f.admin.AddFolder("bob", "Notes"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(page("bob"), `<option value="Notes" selected>`) {
		t.Error("bob's one vault folder is not chosen for them")
	}
	if rec := f.act("bob", "accept", url.Values{"id": {"family"}, "vault": {"Notes"}, "path": {"Shared/Family"}}); rec.Code != 303 || at("family", "bob") != "Notes/Shared/Family" {
		t.Errorf("accept into a vault folder: %d", rec.Code)
	}
}

func TestAccountRefusesForeignPosts(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	h, tok := f.as("alice")
	_, bobs := f.as("bob")
	form := func(tok string) url.Values { return url.Values{"token": {tok}, "folder": {"Family"}} }
	for name, rec := range map[string]*httptest.ResponseRecorder{
		"another origin":  post(h, "/account/create", form(tok), "https://evil.example"),
		"no origin":       post(h, "/account/create", form(tok), ""),
		"no token":        post(h, "/account/create", form(""), testOrigin),
		"bob's own token": post(h, "/account/create", form(bobs), testOrigin),
	} {
		if rec.Code != 403 {
			t.Errorf("%s: %d", name, rec.Code)
		}
	}
	h, _ = f.as("nobody")
	if rec := get(h, "/account/"); rec.Code != 403 {
		t.Errorf("a removed user: %d", rec.Code)
	}
	if len(f.shared(t).Folders) != 0 {
		t.Error("something was created")
	}
}

func TestAccountActionsForSlate(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	id, _ := f.admin.CreateShared("Family", "", []string{"alice", "bob"})
	f.admin.AddFolder("alice", "Work")
	os.MkdirAll(filepath.Join(f.env.vaultOf("alice"), "Mine", "x"), 0o755)
	call := func(who, path, body, origin, header string) (int, string) {
		h, _ := f.as(who)
		r := httptest.NewRequest("POST", testOrigin+path, strings.NewReader(body))
		r.Header.Set("Origin", origin)
		if header != "" {
			r.Header.Set(actionHeader, header)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		var got struct{ Error string }
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Errorf("not JSON: %s", rec.Body)
		}
		return rec.Code, got.Error
	}
	for _, c := range []struct {
		name, who, path, body, origin, header string
		code                                  int
		err                                   string
	}{
		{"no header", "alice", leaveAction, `{"id":"family"}`, testOrigin, "", 403, "forbidden"},
		{"another origin", "alice", leaveAction, `{"id":"family"}`, "https://evil.example", "1", 403, "forbidden"},
		{"no origin", "alice", leaveAction, `{"id":"family"}`, "", "1", 403, "forbidden"},
		{"garbage", "alice", leaveAction, `{`, testOrigin, "1", 400, "invalid"},
		{"unknown", "alice", leaveAction, `{"id":"x"}`, testOrigin, "1", 404, "unknown"},
		{"clash", "alice", moveAction, `{"id":"family","path":"Mine"}`, testOrigin, "1", 409, "clash"},
		{"bad path", "alice", moveAction, `{"id":"family","path":"../bob"}`, testOrigin, "1", 400, "invalid"},
		{"no path", "alice", moveAction, `{"id":"family"}`, testOrigin, "1", 400, "invalid"},
		{"move", "alice", moveAction, `{"id":"family","root":"Work","path":"Us"}`, testOrigin, "1", 200, ""},
		{"no such action", "alice", "/account/api/x", `{}`, testOrigin, "1", 404, "not-found"},
	} {
		if code, e := call(c.who, c.path, c.body, c.origin, c.header); code != c.code || e != c.err {
			t.Errorf("%s: %d %q", c.name, code, e)
		}
	}
	s := f.shared(t).find(id)
	if s.member("alice").Path != "Work/Us" || s.member("bob").Path != "Shared/Family" {
		t.Errorf("after the move: %+v", s.Members)
	}
	if code, _ := call("alice", leaveAction, `{"id":"family"}`, testOrigin, "1"); code != 200 || f.shared(t).find(id).member("alice") != nil {
		t.Errorf("leave: %d", code)
	}
}

func TestSharingFromSlate(t *testing.T) {
	f := sharedFixture(t, "alice", "bob", "carol")
	if _, err := f.admin.AddFolder("bob", "Notes"); err != nil {
		t.Fatal(err)
	}
	hide := false
	call := func(who, action, body string) (int, map[string]any) {
		h := http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
			w := &web{env: f.env, admin: f.admin, user: func(*http.Request) string { return who }, public: testOrigin, now: f.admin.now, hideUsers: hide}
			w.serveAccount(rw, r)
		})
		r := httptest.NewRequest("POST", testOrigin+actionBase+action, strings.NewReader(body))
		r.Header.Set("Origin", testOrigin)
		r.Header.Set(actionHeader, "1")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		var got map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatalf("not JSON: %s", rec.Body)
		}
		return rec.Code, got
	}
	ok := func(who, action, body string) map[string]any {
		t.Helper()
		code, got := call(who, action, body)
		if code != 200 {
			t.Fatalf("%s %s %s: %d %v", who, action, body, code, got)
		}
		return got
	}

	// Every vault says that this server can share, before anything is shared.
	for _, at := range [][2]string{{"alice", ""}, {"bob", ""}, {"bob", "Notes"}} {
		if r := f.record(t, at[0], at[1]); r.Actions != actionBase || r.Root != at[1] || len(r.Folders)+len(r.Invites) != 0 {
			t.Errorf("record of %v: %+v", at, r)
		}
	}
	if s, _ := vaultStats(f.env.vaultOf("alice")); s.Files != 0 {
		t.Errorf("an unused vault counts %d files", s.Files)
	}

	if got := ok("alice", "people", `{}`); fmt.Sprint(got["users"]) != "[bob carol]" || got["listed"] != true {
		t.Errorf("people: %v", got)
	}
	hide = true
	if got := ok("alice", "people", `{}`); fmt.Sprint(got["users"]) != "[]" || got["listed"] != false {
		t.Errorf("people, hidden: %v", got)
	}
	hide = false

	if code, _ := call("alice", "create", `{"name":"Family","users":["nobody"]}`); code != 400 || len(f.shared(t).Folders) != 0 {
		t.Errorf("create with an unknown user: %d", code)
	}
	if code, got := call("alice", "create", `{"name":"a/b"}`); code != 400 || got["error"] != "invalid" {
		t.Errorf("a bad name: %d %v", code, got)
	}
	if code, _ := call("alice", "create", `{"name":"Family","root":"../bob"}`); code != 400 {
		t.Errorf("a bad root: %d", code)
	}
	if got := ok("alice", "create", `{"name":"Family","users":["bob","carol"]}`); got["path"] != "Shared/Family" || got["id"] != "family" {
		t.Errorf("create: %v", got)
	}
	if r := f.record(t, "alice", ""); fmt.Sprint(r.Folders[0].Invited) != "[bob carol]" || len(r.Invites) != 0 {
		t.Errorf("alice's record: %+v", r)
	}
	for _, root := range []string{"", "Notes"} {
		if r := f.record(t, "bob", root); len(r.Folders) != 0 || len(r.Invites) != 1 || r.Invites[0] != (recordInvite{"family", "Family", "alice"}) {
			t.Errorf("bob's record in %q: %+v", root, r)
		}
	}

	// A name that is taken, on the server or only in Slate, is stepped over.
	os.MkdirAll(filepath.Join(f.env.vaultOf("bob"), "Notes/Shared/Family/x"), 0o755)
	if got := ok("bob", "accept", `{"id":"family","root":"Notes","avoid":["family 2"]}`); got["path"] != "Shared/Family 3" {
		t.Errorf("accept: %v", got)
	}
	if r := f.record(t, "bob", "Notes"); len(r.Invites) != 0 || len(r.Folders) != 1 || r.Folders[0].Path != "Shared/Family 3" || r.Folders[0].Invited != nil {
		t.Errorf("bob's record after: %+v", r)
	}
	if code, _ := call("bob", "accept", `{"id":"family"}`); code != 404 {
		t.Errorf("accepting twice: %d", code)
	}

	// Only the owner decides who is in it.
	for _, a := range []string{"invite", "uninvite", "member-remove"} {
		if code, _ := call("bob", a, `{"id":"family","user":"carol","users":["carol"]}`); code != 400 {
			t.Errorf("bob %s: %d", a, code)
		}
		if code, _ := call("carol", a, `{"id":"family","user":"bob","users":["bob"]}`); code != 404 {
			t.Errorf("carol, only invited, %s: %d", a, code)
		}
	}
	ok("carol", "decline", `{"id":"family"}`)
	if r := f.record(t, "carol", ""); len(r.Invites) != 0 {
		t.Errorf("carol after declining: %+v", r)
	}
	if code, _ := call("carol", "accept", `{"id":"family"}`); code != 404 {
		t.Errorf("accepting what was declined: %d", code)
	}
	ok("alice", "invite", `{"id":"family","users":["carol"]}`)
	ok("alice", "uninvite", `{"id":"family","user":"carol"}`)
	if code, _ := call("alice", "invite", `{"id":"family"}`); code != 400 {
		t.Errorf("inviting nobody: %d", code)
	}
	if code, _ := call("alice", "member-remove", `{"id":"family","user":"alice"}`); code != 400 {
		t.Errorf("removing oneself: %d", code)
	}
	ok("alice", "member-remove", `{"id":"family","user":"bob"}`)
	if m := f.shared(t).find("family"); len(m.Members) != 1 || len(m.Invites) != 0 {
		t.Errorf("at the end: %+v", m)
	}

	// Written again only when it says something else.
	file := filepath.Join(f.env.vaultOf("alice"), ".backstage", recordName)
	long := time.Now().Add(-time.Hour)
	os.Chtimes(file, long, long)
	must(t, f.admin.RepairShared())
	if fi, _ := os.Stat(file); fi.ModTime().After(long.Add(time.Minute)) {
		t.Error("an unchanged record was written again")
	}
	os.RemoveAll(filepath.Join(f.env.vaultOf("alice"), ".backstage"))
	must(t, f.admin.RepairShared())
	if r := f.record(t, "alice", ""); len(r.Folders) != 1 {
		t.Errorf("the record put back: %+v", r)
	}
}

func TestDavLeave(t *testing.T) {
	f := sharedFixture(t, "alice", "bob", "carol")
	id, _ := f.admin.CreateShared("Family", "", []string{"alice", "bob"})
	del := func(who, rest string) int {
		h, _ := f.as(who)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("DELETE", testOrigin+"/account/dav-leave/"+rest, nil))
		return rec.Code
	}
	for _, who := range []string{"bob", "carol"} {
		if c := del(who, "alice/family"); c != 403 {
			t.Errorf("%s removed alice: %d", who, c)
		}
	}
	if c := del("carol", "carol/family"); c != 403 {
		t.Errorf("carol, not a member: %d", c)
	}
	if len(f.shared(t).find(id).Members) != 2 {
		t.Fatal("someone was removed")
	}
	if c := del("alice", "alice/family"); c != 204 || f.shared(t).find(id).member("alice") != nil {
		t.Errorf("alice: %d", c)
	}
}

func TestAccountPrivacyAndPassword(t *testing.T) {
	f := sharedFixture(t, "alice", "bob", "zed")
	f.admin.CreateShared("Family", "", []string{"alice"})
	secret, _ := f.admin.CreateShared("Secret", "", []string{"zed"})
	os.WriteFile(filepath.Join(f.env.spaceOf("family"), "Diary.md"), []byte("x"), 0o644)
	os.WriteFile(filepath.Join(f.env.spaceOf(secret), "s.md"), []byte("x"), 0o644)
	h, _ := f.as("alice")
	var b string
	for _, p := range []string{"/account/", "/account/shared", "/account/shared/new", "/account/share?id=family", "/account/device", "/account/profile"} {
		rec := get(h, p)
		if rec.Code != 200 {
			t.Errorf("%s: %d", p, rec.Code)
		}
		b += rec.Body.String()
	}
	if rec := get(h, "/account/share?id="+secret); rec.Code != 400 || strings.Contains(rec.Body.String(), "Secret") {
		t.Errorf("a shared folder of zed's: %d", rec.Code)
	}
	if !strings.Contains(b, "<option>bob</option>") || !strings.Contains(b, "1 file") {
		t.Error("the page lacks the users to invite, or the count")
	}
	for _, bad := range []string{"Diary", "Secret", "<style", "style=", "<script>", "onclick", "/admin/"} {
		if strings.Contains(b, bad) {
			t.Errorf("the page has %s", bad)
		}
	}
	quiet := &web{env: f.env, admin: f.admin, user: func(*http.Request) string { return "alice" }, now: f.admin.now, hideUsers: true}
	b = get(http.HandlerFunc(quiet.serveAccount), "/account/share?id=family").Body.String()
	if strings.Contains(b, "bob") || strings.Contains(b, "zed") || !strings.Contains(b, `placeholder="User name"`) {
		t.Error("with the list off the page still names users, or has nowhere to type one")
	}
	f.admin.ResetPassword("alice", "the one she has")
	for _, c := range []struct {
		current, pw, again string
		code               int
	}{
		{"the one she has", "", "", 400}, {"the one she has", "short", "short", 400}, {"the one she has", "a long password", "another password", 400},
		{"", "a long password", "a long password", 400}, {"not the one", "a long password", "a long password", 400},
		{"the one she has", "a long password", "a long password", 200},
	} {
		if rec := f.act("alice", "password", url.Values{"current": {c.current}, "password": {c.pw}, "again": {c.again}, "name": {"bob"}}); rec.Code != c.code {
			t.Errorf("%q, %q/%q: %d", c.current, c.pw, c.again, rec.Code)
		}
	}
	u := f.users(t)
	if u[find(u, "alice")].Hash != "hash(a long password)" || u[find(u, "bob")].Hash == "hash(a long password)" {
		t.Error("the wrong password changed")
	}
}

// What Apache matched decides which page answers, not what the client wrote.
func TestByScript(t *testing.T) {
	f := sharedFixture(t, "admin")
	os.WriteFile(f.env.adminFile(), []byte("admin:x\n"), 0o600)
	os.WriteFile(f.env.secretFile(), []byte(strings.Repeat("ab", 32)), 0o600)
	w := &web{env: f.env, admin: f.admin, user: func(*http.Request) string { return "admin" }, public: testOrigin, now: f.admin.now}
	t.Setenv("SCRIPT_NAME", "/account")
	t.Setenv("PATH_INFO", "/")
	if b := get(byScript(w), "/admin/").Body.String(); !strings.Contains(b, "Your Slate account") || strings.Contains(b, "Dashboard") {
		t.Error("a vault user called admin reached the admin page")
	}

	// Refused before its body is read, and the body is read all the same.
	t.Setenv("PATH_INFO", leaveAction)
	body := strings.NewReader(`{"id":"home"}`)
	rec := httptest.NewRecorder()
	byScript(w).ServeHTTP(rec, httptest.NewRequest("POST", "/", body))
	if rec.Code != http.StatusForbidden || body.Len() != 0 {
		t.Errorf("a refused action: %d, %d bytes of its body left unread", rec.Code, body.Len())
	}
}

func TestWebShared(t *testing.T) {
	f, w, tok := newTestWeb(t)
	for _, u := range []string{"alice", "bob", "carol"} {
		f.admin.AddUser(u, "")
	}
	do := func(action string, form url.Values) *httptest.ResponseRecorder {
		form.Set("token", tok)
		return post(w, "/admin/shared/"+action, form, testOrigin)
	}
	if rec := do("create", url.Values{"folder": {"Family"}, "member": {"alice", "bob"}}); rec.Code != 303 || rec.Header().Get("Location") != "/admin/share?id=family" {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	os.WriteFile(filepath.Join(f.env.spaceOf("family"), "Diary.md"), []byte("x"), 0o644)
	b := get(w, "/admin/shared").Body.String() + get(w, "/admin/share?id=family").Body.String()
	if !strings.Contains(b, `id="shared-family"`) || !strings.Contains(b, "at Shared/Family") || strings.Contains(b, "Diary") {
		t.Error("the admin page does not show it, or names a file")
	}
	for action, form := range map[string]url.Values{
		"member-add": {"id": {"family"}, "user": {"carol"}}, "owner": {"id": {"family"}, "user": {"bob"}}, "member-remove": {"id": {"family"}, "user": {"alice"}},
	} {
		if rec := do(action, form); rec.Code != 303 {
			t.Errorf("%s: %d %s", action, rec.Code, rec.Body)
		}
	}
	if s := f.shared(t).find("family"); s.Owner != "bob" || !reflect.DeepEqual(s.memberNames(), []string{"bob", "carol"}) {
		t.Errorf("%+v", s)
	}
	if rec := get(w, "/admin/shared/remove?id=family"); rec.Code != 200 || !strings.Contains(rec.Body.String(), "bob, carol") {
		t.Errorf("confirm page: %d", rec.Code)
	}
	if rec := do("remove", url.Values{"id": {"family"}, "confirm": {"x"}}); rec.Code != 400 {
		t.Errorf("remove unconfirmed: %d", rec.Code)
	}
	if rec := do("remove", url.Values{"id": {"family"}, "confirm": {"Family"}}); rec.Code != 200 || !strings.Contains(rec.Body.String(), ".deleted/space.family-") {
		t.Errorf("remove: %d", rec.Code)
	}
	if rec := post(w, "/admin/shared/create", url.Values{"folder": {"X"}, "member": {"alice"}}, testOrigin); rec.Code != 403 {
		t.Errorf("without the token: %d", rec.Code)
	}
}

func TestCLIShared(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	for _, args := range [][]string{{"add", "Our Family", "alice"}, {"member-add", "our-family", "bob", "Team"}} {
		must(t, sharedCommand(f.admin, args, &strings.Builder{}))
	}
	var out strings.Builder
	must(t, sharedCommand(f.admin, []string{"list"}, &out))
	if !strings.Contains(out.String(), "alice,bob") {
		t.Errorf("list: %s", out.String())
	}
	must(t, sharedCommand(f.admin, []string{"member-remove", "our-family", "alice"}, &out))
	must(t, sharedCommand(f.admin, []string{"remove", "our-family"}, &out))
	if !strings.Contains(out.String(), ".deleted/space.our-family-") {
		t.Errorf("remove: %s", out.String())
	}
	if err := sharedCommand(f.admin, []string{"add", "x"}, &out); !isRefusal(err) {
		t.Errorf("no members: %v", err)
	}
}

func TestAccountStorageAndSetup(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	write := func(path string, n int) {
		t.Helper()
		must(t, os.WriteFile(path, []byte(strings.Repeat("x", n)), 0o644))
	}
	write(filepath.Join(f.env.vaultOf("alice"), "top.md"), 100)
	f.admin.AddFolder("alice", "Work")
	write(filepath.Join(f.env.folderOf("alice", "Work"), "w.md"), 300)
	f.admin.CreateShared("Family", "", []string{"bob", "alice"})
	write(filepath.Join(f.env.spaceOf("family"), "f.md"), 600)
	w := &web{env: f.env, admin: f.admin}
	s, err := w.storageOf("alice", []string{"Work"}, []accountFolder{{SharedRow: w.admin.sharedRow(f.shared(t).find("family"), nil)}})
	must(t, err)
	if s.Own.Bytes != 400 || s.Shared.Bytes != 600 || len(s.Rows) != 3 {
		t.Fatalf("%+v", s)
	}
	for i, want := range []Used{{Name: "Work", Pct: 30}, {Name: "Outside your vault folders", Pct: 10}, {Name: "Family", Pct: 60, Shared: true}} {
		if r := s.Rows[i]; r.Name != want.Name || r.Pct != want.Pct || r.Shared != want.Shared {
			t.Errorf("row %d = %+v", i, r)
		}
	}
	h, _ := f.as("alice")
	if b := get(h, "/account/").Body.String(); !strings.Contains(b, "400 B") || !strings.Contains(b, "600 B") {
		t.Error("the overview lacks the sizes")
	}
	b := get(h, "/account/device").Body.String()
	for _, want := range []string{testOrigin + "/dav/alice/", `src="/account/qr"`, `src="/account/qr?folder=Work"`} {
		if !strings.Contains(b, want) {
			t.Errorf("the setup page lacks %s", want)
		}
	}
	// A code is only ever for whoever is signed in.
	if rec := get(h, "/account/qr?folder=Work&name=bob"); rec.Code != 200 || rec.Header().Get("Content-Type") != "image/png" {
		t.Errorf("her code: %d", rec.Code)
	}
	h, _ = f.as("bob")
	if rec := get(h, "/account/qr?folder=Work&name=alice"); rec.Code != 404 {
		t.Errorf("alice's code, for bob: %d", rec.Code)
	}
}
