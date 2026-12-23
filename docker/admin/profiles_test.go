package main

import (
	"net/url"
	"os"
	"strings"
	"testing"
)

func TestCleanProfile(t *testing.T) {
	p, err := profile{First: "  Zoë   Ann ", Last: "O'Neil", Email: " zoe@example.com "}.clean()
	if must(t, err); p != (profile{"Zoë Ann", "O'Neil", "zoe@example.com"}) || p.Full() != "Zoë Ann O'Neil" {
		t.Errorf("%+v", p)
	}
	if p, err := (profile{}).clean(); err != nil || p.Full() != "" {
		t.Errorf("empty: %+v %v", p, err)
	}
	long := strings.Repeat("é", maxPersonName)
	if _, err := (profile{First: long}).clean(); err != nil {
		t.Error(err)
	}
	for _, bad := range []profile{{First: long + "é"}, {Last: "a\u202eb"}, {First: "a\x00b"}, {First: "\xff"},
		{Email: "zoe"}, {Email: "Zoe <zoe@example.com>"}, {Email: "a@b.c\r\nBcc: d@e.f"}, {Email: strings.Repeat("a", 250) + "@b.cd"}} {
		if _, err := bad.clean(); !isRefusal(err) {
			t.Errorf("%+q: %v", bad, err)
		}
	}
}

func TestProfiles(t *testing.T) {
	f, w, tok := newTestWeb(t)
	for _, u := range []string{"alice", "bob", "carol"} {
		f.admin.AddUser(u, "")
	}
	f.admin.CreateShared("Family", "", []string{"alice", "bob"})
	f.admin.InviteShared("family", "carol")
	page := func(who, path string) string {
		h, _ := f.as(who)
		return get(h, path).Body.String()
	}
	if b := page("alice", "/account/"); !strings.Contains(b, "<h1>Welcome, alice</h1>") {
		t.Error("without a name, the user name should greet her")
	}

	// The name in the form is not whose details they are.
	rec := f.act("alice", "profile", url.Values{"name": {"bob"}, "first": {"Alice"}, "last": {"<b>Smith"}, "email": {"alice@example.com"}})
	if rec.Code != 303 || rec.Header().Get("Location") != "/account/profile" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	all, err := readProfiles(f.env.profilesFile())
	if must(t, err); len(all) != 1 || all["alice"].First != "Alice" {
		t.Fatalf("%+v", all)
	}
	if fi, err := os.Stat(f.env.profilesFile()); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("%v %v", fi, err)
	}
	if b := page("alice", "/account/"); !strings.Contains(b, "<h1>Welcome, Alice</h1>") || strings.Contains(b, "<b>Smith") {
		t.Error("she is not greeted by name, or it is not escaped")
	}
	if b := page("alice", "/account/profile"); !strings.Contains(b, `value="alice@example.com"`) {
		t.Error("her form lacks her email address")
	}

	// Bob is in a folder with her: her name, and not her address. Carol is only invited.
	for _, p := range []string{"/account/shared", "/account/share?id=family"} {
		if b := page("bob", p); !strings.Contains(b, "Alice &lt;b&gt;Smith") || strings.Contains(b, "alice@") {
			t.Errorf("bob at %s", p)
		}
	}
	for _, p := range []string{"/account/", "/account/shared", "/account/profile"} {
		if b := page("carol", p); strings.Contains(b, "Alice") || strings.Contains(b, "alice@") {
			t.Errorf("carol sees alice's details at %s", p)
		}
	}

	// The admin sees, finds and changes them, and can give them with a new user.
	for path, want := range map[string]string{"/admin/user?name=alice": `value="alice@example.com"`, "/admin/users": "Alice &lt;b&gt;Smith",
		"/admin/": "Dashboard", "/admin/users/new": `name="first"`, "/admin/share?id=family": "Alice &lt;b&gt;Smith"} {
		if b := get(w, path).Body.String(); !strings.Contains(b, want) || !strings.Contains(b, "</html>") {
			t.Errorf("%s lacks %s, or was cut short", path, want)
		}
	}
	if b := get(w, "/admin/users?q=smith").Body.String(); strings.Contains(b, "data-none>") {
		t.Error("the search does not find a user by their name")
	}
	if rec := post(w, "/admin/profile", url.Values{"token": {tok}, "name": {"bob"}, "first": {"Bob"}}, testOrigin); rec.Header().Get("Location") != "/admin/user?name=bob" {
		t.Errorf("bob's, by the admin: %d %s", rec.Code, rec.Body)
	}
	if rec := post(w, "/admin/add", url.Values{"token": {tok}, "name": {"dan"}, "email": {"nope"}}, testOrigin); rec.Code != 400 || find(f.users(t), "dan") >= 0 {
		t.Errorf("a bad address: %d, or dan was made", rec.Code)
	}
	if rec := post(w, "/admin/add", url.Values{"token": {tok}, "name": {"dan"}, "first": {"Dan"}}, testOrigin); rec.Code != 200 {
		t.Errorf("dan: %d", rec.Code)
	}
	all, _ = readProfiles(f.env.profilesFile())
	if all["bob"].First != "Bob" || all["dan"].First != "Dan" {
		t.Errorf("%+v", all)
	}

	h, aliceTok := f.as("alice")
	for what, code := range map[string]int{
		"another origin": post(w, "/admin/profile", url.Values{"token": {tok}, "name": {"bob"}}, "https://evil.example").Code,
		"no token":       post(h, "/account/profile", url.Values{}, testOrigin).Code,
		"alice's token":  post(w, "/admin/profile", url.Values{"token": {aliceTok}, "name": {"bob"}}, testOrigin).Code,
	} {
		if code != 403 {
			t.Errorf("%s: %d", what, code)
		}
	}
	for _, name := range []string{"nobody", "../x"} {
		if rec := post(w, "/admin/profile", url.Values{"token": {tok}, "name": {name}, "first": {"X"}}, testOrigin); rec.Code != 400 {
			t.Errorf("%s: %d", name, rec.Code)
		}
	}

	// Cleared, or gone with the user: whoever has the name next is somebody else.
	f.act("alice", "profile", url.Values{})
	f.admin.RemoveUser("bob")
	all, _ = readProfiles(f.env.profilesFile())
	if len(all) != 1 || all["dan"].First != "Dan" {
		t.Errorf("left: %+v", all)
	}

	// A file that cannot be read costs the names, not the pages, and is not written over.
	os.WriteFile(f.env.profilesFile(), []byte("{"), 0o600)
	if b := page("alice", "/account/"); !strings.Contains(b, "Welcome, alice") {
		t.Error("the page needs the file")
	}
	if rec := f.act("alice", "profile", url.Values{"first": {"A"}}); rec.Code != 500 {
		t.Errorf("a broken file was written over: %d", rec.Code)
	}
}
