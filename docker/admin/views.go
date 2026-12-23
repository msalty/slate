package main

import (
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"
)

// What each page shows. The pages themselves are in assets/: shell.html is what
// they share, admin.html and account.html are the two portals.

// sectionOf is the entry in the navigation that a page belongs to.
var sectionOf = map[string]string{
	"overview": "home", "server": "server",
	"users": "users", "user": "users", "new-user": "users", "password": "users", "folder": "users",
	"reset": "users", "confirm": "users", "confirm-folder": "users", "removed": "users",
	"shares": "shared", "share": "shared", "new-share": "shared", "confirm-shared": "shared", "removed-shared": "shared",
	"archive": "archive", "archive-restore": "archive", "archive-delete": "archive",

	"ai": "ai", "ai-profile": "ai", "ai-remove": "ai",

	"account": "home", "account-device": "device", "account-welcome": "device",
	"account-shared": "shared", "account-share": "shared", "account-new-share": "shared",
	"account-leave": "shared", "account-remove": "shared",
	"account-profile": "profile", "account-password": "profile",
}

var sectionTitle = map[string]string{
	"users": "Users", "shared": "Shared folders", "archive": "Archive", "ai": "AI", "server": "Server",
	"device": "Devices", "profile": "Profile & password",
}

/* ------------------------------------------------------- searching a list */

// listQuery is the search box above a list. Every row that passes Show is on
// the page, those that Q leaves out hidden, so the script can search as
// somebody types and the page works without it.
type listQuery struct{ Q, Show, Sort string }

func readQuery(r *http.Request) listQuery {
	q := r.URL.Query()
	return listQuery{Q: strings.TrimSpace(q.Get("q")), Show: q.Get("show"), Sort: q.Get("sort")}
}

// matches: every word typed is somewhere in the row's text.
func (l listQuery) matches(text string) bool {
	text = strings.ToLower(text)
	for _, word := range strings.Fields(strings.ToLower(l.Q)) {
		if !strings.Contains(text, word) {
			return false
		}
	}
	return true
}

// listed is one row of a list, and what a search looks at in it.
type listed[T any] struct {
	Row    T
	Search string
	Hidden bool
}

type listing[T any] struct {
	Query listQuery
	Rows  []listed[T]
	Shown int
	All   int // before Show and Q
}

func newListing[T any](l listQuery, all []T, keep func(T) bool, text func(T) string, stats func(T) Stats) listing[T] {
	out := listing[T]{Query: l, All: len(all)}
	for _, row := range all {
		if !keep(row) {
			continue
		}
		t := text(row)
		hidden := !l.matches(t)
		if !hidden {
			out.Shown++
		}
		out.Rows = append(out.Rows, listed[T]{row, t, hidden})
	}
	// Both lists come in order of name, which a stable sort keeps among equals.
	switch l.Sort {
	case "size":
		sort.SliceStable(out.Rows, func(i, j int) bool { return stats(out.Rows[i].Row).Bytes > stats(out.Rows[j].Row).Bytes })
	case "changed":
		sort.SliceStable(out.Rows, func(i, j int) bool {
			return stats(out.Rows[i].Row).LastChange.After(stats(out.Rows[j].Row).LastChange)
		})
	}
	return out
}

const idleAfter = 90 * 24 * time.Hour

func (u UserRow) needsAttention() bool { return !u.SignIn || !u.Stats.Exists || u.StatsErr != "" }

func usersListing(l listQuery, users []UserRow, about map[string]profile, now time.Time) listing[UserRow] {
	return newListing(l, users, func(u UserRow) bool {
		switch l.Show {
		case "attention":
			return u.needsAttention()
		case "sharing":
			return u.Shares > 0
		case "idle":
			return now.Sub(u.Stats.LastChange) > idleAfter
		}
		return true
	}, func(u UserRow) string {
		text := u.Name + " " + about[u.Name].Full() + " " + about[u.Name].Email
		for _, f := range u.Folders {
			text += " " + f.Name
		}
		return text
	}, func(u UserRow) Stats { return u.Stats })
}

func sharesListing(l listQuery, shares []SharedRow, about map[string]profile) listing[SharedRow] {
	return newListing(l, shares, func(s SharedRow) bool {
		switch l.Show {
		case "invited":
			return len(s.Invites) > 0
		case "alone":
			return len(s.Members) == 1
		}
		return true
	}, func(s SharedRow) string {
		text := s.Name
		for _, m := range s.Members {
			text += " " + m.User + " " + about[m.User].Full()
		}
		for _, i := range s.Invites {
			text += " " + i.User + " " + about[i.User].Full()
		}
		return text
	}, func(s SharedRow) Stats { return s.Stats })
}

/* ---------------------------------------------------------- the dashboard */

// Issue is something the admin should look at, and where.
type Issue struct{ Text, Link, Label string }

func issues(o Overview, s Server, plain bool) []Issue {
	var out []Issue
	if s.Low {
		out = append(out, Issue{"The vault volume is nearly full: " + humanBytes(s.Free) + " left. When it runs out, syncs fail and Slate reports the server as out of space.", "/admin/server", "Server"})
	}
	for _, u := range o.Users {
		at := "/admin/user?name=" + url.QueryEscape(u.Name)
		switch {
		case !u.Stats.Exists:
			out = append(out, Issue{u.Name + "'s vault folder is missing on the server, so they cannot sync.", at, "Open"})
		case u.StatsErr != "":
			out = append(out, Issue{u.Name + "'s vault could not be read in full.", at, "Open"})
		case !u.SignIn:
			out = append(out, Issue{"There is a vault called " + u.Name + " with no sign-in.", at, "Open"})
		}
		for _, f := range u.Folders {
			if u.Stats.Exists && !f.Stats.Exists {
				out = append(out, Issue{"The vault folder " + f.Name + " is missing from " + u.Name + "'s vault.", at, "Open"})
			}
		}
	}
	for _, f := range o.Shared {
		if !f.Stats.Exists {
			out = append(out, Issue{"The files of the shared folder " + f.Name + " are missing on the server.", "/admin/share?id=" + f.ID, "Open"})
		}
	}
	if plain {
		out = append(out, Issue{"This page was opened over plain HTTP. Slate needs HTTPS to work offline, install and encrypt.", "/admin/server", "Server"})
	}
	return out
}

// top gives the first n users in some order, leaving out empty vaults.
func top(users []UserRow, n int, before func(a, b Stats) bool) []UserRow {
	var out []UserRow
	for _, u := range users {
		if u.Stats.Files > 0 {
			out = append(out, u)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return before(out[i].Stats, out[j].Stats) })
	return out[:min(n, len(out))]
}

/* ------------------------------------------------------- the admin's pages */

// adminPage answers a GET for one of the pages in the navigation. It reports
// false for an address that is none of them.
func (w *web) adminPage(rw http.ResponseWriter, r *http.Request, path, tok string) bool {
	switch path {
	case "/admin", "/admin/users", "/admin/users/new", "/admin/user", "/admin/shared", "/admin/shared/new", "/admin/share",
		"/admin/archive", "/admin/server", "/admin/ai", "/admin/ai/new", "/admin/ai/profile", "/admin/ai/remove":
	default:
		return false
	}
	if path == "/admin" && !strings.HasSuffix(r.URL.Path, "/") {
		http.Redirect(rw, r, "/admin/", http.StatusMovedPermanently)
		return true
	}
	if err := w.admin.RepairShared(); err != nil {
		w.fail(rw, err)
		return true
	}
	base := w.davBase(r)
	data := map[string]any{"Token": tok, "Base": base, "Plain": strings.HasPrefix(base, "http:")}
	name, err := w.adminData(r, path, data)
	if err != nil {
		w.refused(rw, r, err)
		return true
	}
	w.page(rw, http.StatusOK, name, data)
	return true
}

func (w *web) adminData(r *http.Request, path string, data map[string]any) (page string, err error) {
	switch path {
	case "/admin/users/new":
		return "new-user", nil
	case "/admin/server":
		data["Server"] = serverStatus(w.env)
		s, err := readSettings(w.env.settingsFile())
		data["SignUp"], data["Enforced"], data["Set"] = s.SignUp, w.enforced, w.public != ""
		return "server", err
	case "/admin/user":
		u, shares, err := w.admin.UserDetail(r.URL.Query().Get("name"))
		data["U"], data["Shares"] = u, shares
		data["Devices"] = w.devicesFor(u.Name)
		if err == nil {
			data["AI"], err = w.aiChoiceOf(u.Name)
		}
		return "user", err
	case "/admin/ai", "/admin/ai/new", "/admin/ai/profile", "/admin/ai/remove":
		return w.aiData(path, r.URL.Query().Get("id"), data)
	case "/admin/shared/new":
		users, err := readUsers(w.env.usersFile())
		all := names(users)
		sort.Strings(all)
		data["SignIns"] = all
		return "new-share", err
	case "/admin/share", "/admin/shared":
		rows, err := w.admin.SharedList()
		if err != nil {
			return "", err
		}
		if path == "/admin/shared" {
			data["L"] = sharesListing(readQuery(r), rows, w.profiles())
			return "shares", nil
		}
		for _, s := range rows {
			if s.ID == r.URL.Query().Get("id") {
				data["F"] = s
				return "share", nil
			}
		}
		return "", unknownShared()
	case "/admin/archive":
		rows, err := w.admin.ArchiveList()
		data["Archived"] = rows
		return "archive", err
	}
	o, err := w.admin.Overview()
	if err != nil {
		return "", err
	}
	if path == "/admin/users" {
		data["L"] = usersListing(readQuery(r), o.Users, w.profiles(), w.now())
		devices := map[string][]DeviceRow{}
		for _, u := range o.Users {
			devices[u.Name] = w.devicesFor(u.Name)
		}
		data["Devices"], data["SignUp"] = devices, w.signUpOpen()
		return "users", nil
	}
	s := serverStatus(w.env)
	data["O"], data["Server"] = o, s
	data["Issues"] = issues(o, s, data["Plain"].(bool))
	data["Largest"] = top(o.Users, 5, func(a, b Stats) bool { return a.Bytes > b.Bytes })
	data["Recent"] = top(o.Users, 5, func(a, b Stats) bool { return a.LastChange.After(b.LastChange) })
	return "overview", nil
}

// MemberOf is a shared folder as one of its members has it.
type MemberOf struct {
	SharedRow
	Path string
}

// UserDetail is everything the admin sees of one user.
func (a *Admin) UserDetail(name string) (UserRow, []MemberOf, error) {
	var none UserRow
	if validName(name) != nil {
		return none, nil, refuse("There is no user called %q.", name)
	}
	users, err := readUsers(a.env.usersFile())
	if err != nil {
		return none, nil, err
	}
	signIn := find(users, name) >= 0
	if _, err := os.Stat(a.env.vaultOf(name)); err != nil && !signIn {
		return none, nil, refuse("There is no user called %s.", name)
	}
	folders, err := readFolders(a.env.foldersFile())
	if err != nil {
		return none, nil, err
	}
	s, err := readShared(a.env.sharedFile())
	if err != nil {
		return none, nil, err
	}
	var in []MemberOf
	for _, f := range s.Folders {
		if m := f.member(name); m != nil && f.Removed == nil {
			in = append(in, MemberOf{a.sharedRow(f, nil), m.Path})
		}
	}
	u := a.userRow(name, signIn, folders)
	u.Shares = len(in)
	return u, in, nil
}

/* -------------------------------------------------------- a user's storage */

// Used is one line of what a user's notes take up.
type Used struct {
	Name, Link string
	Stats      Stats
	Pct        int  // of everything in the list
	Shared     bool // stored once, for everyone in it
}

type Storage struct {
	Own, Shared Stats
	Rows        []Used
}

// storageOf splits a user's storage into their vault folders, the rest of their
// vault, and the shared folders they are in.
func (w *web) storageOf(me string, vaults []string, shared []accountFolder) (Storage, error) {
	var s Storage
	own, err := vaultStats(w.env.vaultOf(me))
	if err != nil {
		return s, err
	}
	s.Own = own
	rest := own
	for _, v := range vaults {
		f, err := vaultStats(w.env.folderOf(me, v))
		if err != nil {
			return s, err
		}
		rest.Files, rest.Bytes = rest.Files-f.Files, rest.Bytes-f.Bytes
		s.Rows = append(s.Rows, Used{Name: v, Stats: f})
	}
	if len(vaults) == 0 {
		s.Rows = append(s.Rows, Used{Name: "Your vault", Stats: own})
	} else if rest.Files > 0 {
		s.Rows = append(s.Rows, Used{Name: "Outside your vault folders", Stats: Stats{Files: rest.Files, Bytes: rest.Bytes}})
	}
	for _, f := range shared {
		s.Shared.add(f.Stats)
		s.Rows = append(s.Rows, Used{Name: f.Name, Link: "/account/share?id=" + f.ID, Stats: f.Stats, Shared: true})
	}
	if all := s.Own.Bytes + s.Shared.Bytes; all > 0 {
		for i := range s.Rows {
			s.Rows[i].Pct = int(s.Rows[i].Stats.Bytes * 100 / all)
		}
	}
	return s, nil
}
