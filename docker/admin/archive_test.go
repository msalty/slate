package main

import (
	"bytes"
	"errors"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func (f *fixture) deleted(t *testing.T) []string {
	t.Helper()
	dirs, _ := os.ReadDir(f.env.deletedDir())
	var out []string
	for _, d := range dirs {
		out = append(out, d.Name())
	}
	return out
}

func write(t *testing.T, path, text string) {
	t.Helper()
	must(t, os.MkdirAll(filepath.Dir(path), 0o755))
	must(t, os.WriteFile(path, []byte(text), 0o644))
}

func text(path string) string { b, _ := os.ReadFile(path); return string(b) }

func TestArchivedNames(t *testing.T) {
	gone := time.Now()
	s := &sharedState{Folders: []*sharedFolder{
		{ID: "family", Name: "Family", Removed: &gone, Archived: "space.family-20261211-093000"},
		{ID: "trips", Name: "Trips"},
	}}
	for name, want := range map[string]ArchivedRow{
		"alice-20261211-093000":             {Kind: archivedUser, Label: "alice", User: "alice"},
		"alice-20261211-093000-2":           {Kind: archivedUser, Label: "alice", User: "alice"},
		"a-20250101-000000-20261211-093000": {Kind: archivedUser, Label: "a-20250101-000000", User: "a-20250101-000000"},
		"alice.My Notes-20261211-093000":    {Kind: archivedFolder, Label: "My Notes", User: "alice"},
		"alice.v1.2-20261211-093000":        {Kind: archivedFolder, Label: "v1.2", User: "alice"},
		"space.family-20261211-093000":      {Kind: archivedShared, Label: "Family"},
		"space.trips-20261211-093000":       {Kind: archivedOther},
		"alice":                             {Kind: archivedOther},
		"Not A User-20261211-093000":        {Kind: archivedOther},
		"alice-20261399-093000":             {Kind: archivedOther},
	} {
		if want.Kind == archivedOther {
			want.Label = name
		}
		got := archivedRow(name, nil, s)
		if got.Kind != want.Kind || got.Label != want.Label || got.User != want.User {
			t.Errorf("%s = %+v", name, got)
		}
	}
	// A user really called space has vault folders like anybody else.
	if r := archivedRow("space.trips-20261211-093000", []entry{{"space", "x"}}, s); r.Kind != archivedFolder {
		t.Errorf("%+v", r)
	}
}

func TestRestoreUser(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	write(t, filepath.Join(f.env.vaultOf("alice"), "n.md"), "hers")
	item, err := f.admin.RemoveUser("alice")
	must(t, err)
	name, pw, err := f.admin.RestoreUser(item)
	must(t, err)
	u := f.users(t)
	if name != "alice" || find(u, "alice") < 0 || u[find(u, "alice")].Hash != "hash("+pw+")" || text(filepath.Join(f.env.vaultOf("alice"), "n.md")) != "hers" {
		t.Errorf("%s %v", name, u)
	}
	if len(f.deleted(t)) != 0 {
		t.Errorf("still in the archive: %v", f.deleted(t))
	}
	if _, _, err := f.admin.RestoreUser(item); !isRefusal(err) {
		t.Errorf("twice: %v", err)
	}

	// Not over somebody who is there now, and their vault is left alone.
	item, _ = f.admin.RemoveUser("alice")
	f.admin.AddUser("alice", "")
	write(t, filepath.Join(f.env.vaultOf("alice"), "n.md"), "the new one's")
	if _, _, err := f.admin.RestoreUser(item); !isRefusal(err) || text(filepath.Join(f.env.vaultOf("alice"), "n.md")) != "the new one's" {
		t.Errorf("over another alice: %v", err)
	}

	// Apache refusing leaves it archived, with no sign-in.
	item, _ = f.admin.RemoveUser("bob")
	reload := f.admin.reload
	f.admin.reload = func([]string) error { return errors.New("no") }
	if _, _, err := f.admin.RestoreUser(item); err == nil {
		t.Error("no error")
	}
	f.admin.reload = reload
	if find(f.users(t), "bob") >= 0 || isDir(f.env.vaultOf("bob")) || !isDir(filepath.Join(f.env.deletedDir(), item)) {
		t.Error("a failed restore left something behind")
	}
}

func TestRestoreFolder(t *testing.T) {
	f := sharedFixture(t, "alice")
	f.admin.AddFolder("alice", "Work")
	note := filepath.Join(f.env.folderOf("alice", "Work"), "n.md")
	write(t, note, "work")
	item, err := f.admin.RemoveFolder("alice", "Work")
	must(t, err)
	if user, name, err := f.admin.RestoreFolder(item); err != nil || user != "alice" || name != "Work" || text(note) != "work" {
		t.Fatalf("%s %s %v", user, name, err)
	}
	folders, _ := readFolders(f.env.foldersFile())
	if len(folders) != 1 || folders[0].Removed {
		t.Errorf("%+v", folders)
	}
	item, _ = f.admin.RemoveFolder("alice", "Work")
	f.admin.AddFolder("alice", "Work")
	if _, _, err := f.admin.RestoreFolder(item); !isRefusal(err) || !isDir(filepath.Join(f.env.deletedDir(), item)) {
		t.Errorf("over a new one: %v", err)
	}
	f.admin.RemoveUser("alice")
	if _, _, err := f.admin.RestoreFolder(item); !isRefusal(err) {
		t.Errorf("for a user who has gone: %v", err)
	}
	if isDir(f.env.vaultOf("alice")) {
		t.Error("it made a vault")
	}
}

func TestRestoreShared(t *testing.T) {
	f := sharedFixture(t, "alice", "bob", "carol")
	f.admin.AddFolder("bob", "Home")
	must(t, func() error { _, err := f.admin.CreateShared("Family", "", []string{"alice", "bob"}); return err }())
	must(t, f.admin.MoveShared("family", "bob", "Home/Us"))
	must(t, f.admin.SetSharedOwner("family", "bob"))
	write(t, filepath.Join(f.env.spaceOf("family"), "n.md"), "ours")
	item, err := f.admin.RemoveShared("family")
	must(t, err)
	r, err := f.admin.archivedItem(item)
	must(t, err)
	if r.Kind != archivedShared || len(r.Was) != 2 || r.Was[0].User != "bob" || r.Was[0].Path != "Home/Us" {
		t.Fatalf("%+v", r)
	}
	// Alice has something of her own there by now; bob's place is free.
	write(t, filepath.Join(f.env.vaultOf("alice"), "Shared", "Family", "own.md"), "hers")
	for _, bad := range [][]string{nil, {"nobody"}, {"bob", "../x"}} {
		if _, err := f.admin.RestoreShared(item, bad); !isRefusal(err) {
			t.Errorf("%v: %v", bad, err)
		}
	}

	reload := f.admin.reload
	f.admin.reload = func([]string) error { return errors.New("no") }
	if _, err := f.admin.RestoreShared(item, []string{"bob"}); err == nil {
		t.Error("no error")
	}
	f.admin.reload = reload
	if f.shared(t).find("family") != nil || !reflect.DeepEqual(f.deleted(t), []string{item}) || isDir(f.env.spaceOf("family")) {
		t.Error("a failed restore left something behind")
	}

	id, err := f.admin.RestoreShared(item, []string{"bob", "alice", "bob"})
	must(t, err)
	s := f.shared(t).find(id)
	if id != "family" || s.Owner != "bob" || s.member("bob").Path != "Home/Us" || s.member("alice").Path != "Shared/Family 2" || len(s.Members) != 2 || s.Was != nil {
		t.Errorf("%s %+v", id, s)
	}
	if text(filepath.Join(f.env.spaceOf("family"), "n.md")) != "ours" || !strings.Contains(f.conf(t), "/dav/bob/Home/Us") {
		t.Error("its files, or bob's address, are not back")
	}
	if len(f.deleted(t)) != 0 {
		t.Errorf("still in the archive: %v", f.deleted(t))
	}
}

func TestDeleteArchived(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	f.admin.CreateShared("Family", "", []string{"alice"})
	write(t, filepath.Join(f.env.spaceOf("family"), "a", "n.md"), "x")
	shared, _ := f.admin.RemoveShared("family")
	// A link inside goes; what it points to does not.
	outside := filepath.Join(f.env.vaultOf("bob"), "keep.md")
	write(t, outside, "bob's")
	must(t, os.Symlink(f.env.vaultOf("bob"), filepath.Join(f.env.vaultOf("alice"), "link")))
	alice, _ := f.admin.RemoveUser("alice")

	for _, bad := range []string{"", ".", "..", "../bob", "../../config", alice + "/", alice + "/link", "nope", ".erasing-x"} {
		if err := f.admin.DeleteArchived(bad); !isRefusal(err) {
			t.Errorf("%q: %v", bad, err)
		}
	}
	must(t, f.admin.DeleteArchived(alice))
	if got := f.deleted(t); !reflect.DeepEqual(got, []string{shared}) {
		t.Errorf("left: %v", got)
	}
	if text(outside) != "bob's" {
		t.Error("it followed a link out of the archive")
	}
	must(t, f.admin.DeleteArchived(shared))
	if got := f.deleted(t); len(got) != 0 {
		t.Errorf("left: %v", got)
	}
	// The id is not given out again.
	if id, _ := f.admin.CreateShared("Family", "", []string{"bob"}); id != "family-2" {
		t.Errorf("id %s", id)
	}

	// Cut short: not listed, and gone at the next start.
	write(t, filepath.Join(f.env.deletedDir(), ".erasing-1", "x-20261211-093000", "n.md"), "x")
	if rows, err := f.admin.ArchiveList(); err != nil || len(rows) != 0 {
		t.Errorf("%v %v", rows, err)
	}
	f.admin.finishErasing()
	if got := f.deleted(t); len(got) != 0 {
		t.Errorf("left: %v", got)
	}
}

func TestWebArchive(t *testing.T) {
	f, w, tok := newTestWeb(t)
	for _, u := range []string{"alice", "bob", "carol"} {
		f.admin.AddUser(u, "")
	}
	f.admin.AddFolder("bob", "Work")
	write(t, filepath.Join(f.env.folderOf("bob", "Work"), "Diary.md"), "x")
	f.admin.CreateShared("Family", "", []string{"bob", "alice"})
	shared, _ := f.admin.RemoveShared("family")
	folder, _ := f.admin.RemoveFolder("bob", "Work")
	alice, _ := f.admin.RemoveUser("alice")
	must(t, os.Mkdir(filepath.Join(f.env.deletedDir(), "by hand"), 0o755))

	do := func(action, item string, form url.Values) *httptest.ResponseRecorder {
		form.Set("token", tok)
		form.Set("item", item)
		return post(w, "/admin/archive/"+action, form, testOrigin)
	}
	page := func(action, item string) string {
		return get(w, "/admin/archive/"+action+"?item="+url.QueryEscape(item)).Body.String()
	}
	b := get(w, "/admin/archive").Body.String()
	for _, want := range []string{"Vault folder of bob", "Shared folder", "Not archived by Slate", `restore?item=` + alice, `delete?item=by%20hand`} {
		if !strings.Contains(b, want) {
			t.Errorf("the archive lacks %s", want)
		}
	}
	if strings.Contains(b, "Diary") || strings.Contains(b, `restore?item=by`) {
		t.Error("it names a file, or offers to restore what it cannot")
	}
	// Those who had it are ticked, those who have gone left out.
	if b := page("restore", shared); !strings.Contains(b, `value="bob" checked>`) || !strings.Contains(b, `value="carol">`) || strings.Contains(b, `value="alice"`) {
		t.Error("the wrong members are offered")
	}
	if b := page("delete", folder); !strings.Contains(b, "cannot be undone") || !strings.Contains(b, "Type Work to confirm") {
		t.Error("the delete page does not say what it does")
	}
	if rec := post(w, "/admin/archive/delete", url.Values{"item": {alice}, "confirm": {"alice"}}, testOrigin); rec.Code != 403 {
		t.Errorf("without the token: %d", rec.Code)
	}
	if rec := do("delete", alice, url.Values{"confirm": {"Alice"}}); rec.Code != 400 || !isDir(filepath.Join(f.env.deletedDir(), alice)) {
		t.Errorf("unconfirmed: %d", rec.Code)
	}
	if rec := do("restore", "by hand", url.Values{}); rec.Code != 400 {
		t.Errorf("by hand: %d", rec.Code)
	}
	if rec := do("restore", alice, url.Values{}); rec.Code != 200 || !strings.Contains(rec.Body.String(), "alice can sign in") || !strings.Contains(rec.Body.String(), `class="secret"`) {
		t.Errorf("alice: %d %s", rec.Code, rec.Body)
	}
	if rec := do("restore", folder, url.Values{}); rec.Header().Get("Location") != "/admin/user?name=bob" {
		t.Errorf("Work: %d %s", rec.Code, rec.Body)
	}
	if rec := do("restore", shared, url.Values{"member": {"bob", "alice"}}); rec.Header().Get("Location") != "/admin/share?id=family" {
		t.Errorf("Family: %d %s", rec.Code, rec.Body)
	}
	if rec := do("delete", "by hand", url.Values{"confirm": {"by hand"}}); rec.Code != 303 || len(f.deleted(t)) != 0 {
		t.Errorf("delete: %d, left %v", rec.Code, f.deleted(t))
	}
}

func TestCLIArchive(t *testing.T) {
	f := sharedFixture(t, "alice", "bob")
	f.admin.CreateShared("Family", "", []string{"alice"})
	shared, _ := f.admin.RemoveShared("family")
	bob, _ := f.admin.RemoveUser("bob")
	run := func(args ...string) string {
		var out bytes.Buffer
		if err := archiveCommand(f.admin, args, &out); err != nil {
			return "error: " + err.Error()
		}
		return out.String()
	}
	if got := run("list"); !strings.Contains(got, bob+"  ") || !strings.Contains(got, "shared  Family") {
		t.Errorf("list: %s", got)
	}
	for _, c := range []struct{ want, args string }{
		{"error: Choose at least one member.", "restore|" + shared},
		{"Shared Family with alice again. Its id is family.\n", "restore|" + shared + "|alice"},
		{"error: " + usage, "restore|" + bob + "|alice"},
		{"Deleted " + bob + " for good.\n", "delete|" + bob},
		{"error: That is no longer in the archive.", "delete|" + bob},
		{"error: " + usage, "delete"},
	} {
		if got := run(strings.Split(c.args, "|")...); got != c.want {
			t.Errorf("%s: %q", c.args, got)
		}
	}
}
