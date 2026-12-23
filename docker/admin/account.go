package main

import (
	"crypto/hmac"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
)

// byScript sends a request to the page Apache ran this program for. Where
// Apache has checked a password it was for that address and no other, so the choice is made
// on what Apache matched (SCRIPT_NAME and PATH_INFO), never on the address as
// the client wrote it: a vault user may be called "admin", and
// /admin/../account/ is not the admin page.
func byScript(w *web) http.Handler {
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		// Whatever is left of the body is read before this program ends. A
		// request refused without reading it left Apache holding the rest, and
		// it cut the connection five seconds later, before the answer was
		// complete.
		body := r.Body
		defer io.Copy(io.Discard, io.LimitReader(body, drainLimit))
		script, info := os.Getenv("SCRIPT_NAME"), os.Getenv("PATH_INFO")
		asked := r.URL.RequestURI()
		r.URL.Path = script + info
		if w.sendToAddress(rw, r, asked) {
			return
		}
		switch script {
		case "/admin":
			w.ServeHTTP(rw, r)
		case "/account":
			w.serveAccount(rw, r)
		default:
			http.NotFound(rw, r)
		}
	})
}

// Slate and the page may read a request of this size and no more.
const maxBody = 64 << 10

/* ------------------------------------------------ shared folders, for admins */

func seeOther(rw http.ResponseWriter, r *http.Request, where string) {
	http.Redirect(rw, r, where, http.StatusSeeOther)
}

// toShare goes to a shared folder's page, or to the list when the change took
// it away: the last member has gone, or this user has.
func (w *web) toShare(rw http.ResponseWriter, r *http.Request, portal, id string) {
	s, err := readShared(w.env.sharedFile())
	if err == nil {
		if f := s.find(id); f != nil && (!w.account || f.member(w.me) != nil) {
			seeOther(rw, r, portal+"share?id="+url.QueryEscape(id))
			return
		}
	}
	seeOther(rw, r, portal+"shared")
}

func (w *web) confirmShared(rw http.ResponseWriter, r *http.Request, tok string) {
	rows, err := w.admin.SharedList()
	if err != nil {
		w.fail(rw, err)
		return
	}
	for _, s := range rows {
		if s.ID == r.URL.Query().Get("id") {
			w.page(rw, http.StatusOK, "confirm-shared", map[string]any{"F": s, "Token": tok})
			return
		}
	}
	w.refused(rw, r, unknownShared())
}

func (w *web) adminShared(rw http.ResponseWriter, r *http.Request, action string) {
	id, user := r.PostFormValue("id"), strings.TrimSpace(r.PostFormValue("user"))
	var err error
	switch action {
	case "create":
		id, err = w.admin.CreateShared(strings.TrimSpace(r.PostFormValue("folder")), "", r.PostForm["member"])
	case "member-add":
		err = w.admin.JoinShared(id, user, "")
	case "member-remove":
		err = w.admin.LeaveShared(id, user)
	case "owner":
		err = w.admin.SetSharedOwner(id, user)
	case "remove":
		if err = w.confirmed(r, id); err != nil {
			break
		}
		var archived string
		if archived, err = w.admin.RemoveShared(id); err == nil {
			w.page(rw, http.StatusOK, "removed-shared", map[string]any{"Name": r.PostFormValue("confirm"), "Archived": archived})
			return
		}
	default:
		http.NotFound(rw, r)
		return
	}
	if err != nil {
		w.refused(rw, r, err)
		return
	}
	w.toShare(rw, r, "/admin/", id)
}

// confirmed: the shared folder's name was typed.
func (w *web) confirmed(r *http.Request, id string) error {
	s, err := readShared(w.env.sharedFile())
	if err != nil {
		return err
	}
	f := s.find(id)
	if f == nil {
		return unknownShared()
	}
	if r.PostFormValue("confirm") != f.Name {
		return refuse("To remove %s, type its name exactly.", f.Name)
	}
	return nil
}

/* ----------------------------------------------------------- a user's page */

// serveAccount is /account/: what a user does for themselves, signed in with
// the password of their own vault, on the sign-in page (session.go) or, for
// what Slate and WebDAV send here, by Apache.
// Everything below acts as that user, and on nobody else's behalf.
func (w *web) serveAccount(rw http.ResponseWriter, r *http.Request) {
	w.account = true
	rw.Header().Set("Cache-Control", "no-store")
	body := r.Body
	r.Body = http.MaxBytesReader(rw, body, maxBody)
	switch r.URL.Path { // what needs no sign-in
	case "/account/account.css":
		asset(rw, "text/css; charset=utf-8", adminCSS)
		return
	case "/account/account.js":
		asset(rw, "text/javascript; charset=utf-8", adminJS)
		return
	case "/account/server":
		w.serverInfo(rw)
		return
	case "/account/sign-in":
		w.serveSignIn(rw, r)
		return
	case "/account/sign-up":
		w.serveSignUp(rw, r)
		return
	}
	me := w.user(r)
	if me == "" && !checkedByApache(r.URL.Path) {
		w.askToSignIn(rw, r)
		return
	}
	users, err := readUsers(w.env.usersFile())
	if err != nil {
		w.fail(rw, err)
		return
	}
	if validName(me) != nil || find(users, me) < 0 {
		http.Error(rw, "Forbidden", http.StatusForbidden)
		return
	}
	w.me = me
	path := strings.TrimSuffix(r.URL.Path, "/")
	switch {
	case strings.HasPrefix(path, "/account/dav-leave/"):
		w.davLeave(rw, r, me, strings.TrimPrefix(path, "/account/dav-leave/"))
		return
	case strings.HasPrefix(path, relayBase):
		w.relayAI(rw, r, me, body)
		return
	case strings.HasPrefix(path, "/account/api/"):
		w.accountAPI(rw, r, me, path)
		return
	}
	if shared, err := readShared(w.env.sharedFile()); err == nil {
		w.invites = 0
		for _, f := range shared.Folders {
			if f.Removed == nil && f.invited(me) {
				w.invites++
			}
		}
	}
	tok, err := w.tokenFor("slate account form v1 " + me)
	if err != nil {
		w.fail(rw, err)
		return
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		switch path {
		case "/account/devices.json":
			w.devicesJSON(rw)
		case "/account/photo":
			w.servePhoto(rw, r)
		case "/account/qr":
			w.serveQR(rw, r, me)
		case "/account":
			if !strings.HasSuffix(r.URL.Path, "/") {
				http.Redirect(rw, r, "/account/", http.StatusMovedPermanently)
				return
			}
			w.accountPage(rw, r, path, users, tok)
		case "/account/shared", "/account/shared/new", "/account/share", "/account/device", "/account/profile", "/account/welcome":
			w.accountPage(rw, r, path, users, tok)
		case "/account/remove", "/account/leave":
			f, err := w.mine(me, r.URL.Query().Get("id"), path == "/account/remove")
			if err != nil {
				w.refused(rw, r, err)
				return
			}
			w.page(rw, http.StatusOK, "account-"+strings.TrimPrefix(path, "/account/"), map[string]any{
				"F": w.admin.sharedRow(f, nil), "Path": f.member(me).Path, "Token": tok})
		default:
			http.NotFound(rw, r)
		}
	case http.MethodPost:
		if path == "/account/photo" && sameOrigin(r) {
			if err := w.readPhotoForm(rw, r, body); err != nil {
				w.refused(rw, r, err)
				return
			}
		}
		if !sameOrigin(r) || !hmac.Equal([]byte(r.PostFormValue("token")), []byte(tok)) {
			http.Error(rw, "This form did not come from this page. Reload the page and try again.", http.StatusForbidden)
			return
		}
		if path == "/account/sign-out" {
			w.serveSignOut(rw, r)
			return
		}
		if path == "/account/photo" || path == "/account/photo/remove" {
			w.postPhoto(rw, r, me, "/account/profile", path != "/account/photo")
			return
		}
		if path == "/account/profile" {
			w.postProfile(rw, r, me, path)
			return
		}
		w.accountForm(rw, r, me, strings.TrimPrefix(path, "/account/"))
	default:
		rw.Header().Set("Allow", "GET, HEAD, POST")
		http.Error(rw, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// mine gives a shared folder this user is in, or owns. To anyone else it does
// not exist.
func (w *web) mine(me, id string, own bool) (*sharedFolder, error) {
	s, err := readShared(w.env.sharedFile())
	if err != nil {
		return nil, err
	}
	f := s.find(id)
	if f == nil || f.member(me) == nil {
		return nil, unknownShared()
	}
	if own && f.Owner != me {
		return nil, refuse("Only %s, who owns %s, can do that.", f.Owner, f.Name)
	}
	return f, nil
}

type accountFolder struct {
	SharedRow
	Path string
	Mine bool
	Link string // where to send someone who is invited

	In      string // the vault folder it is in, "" for none
	Within  string // its path inside that
	Outside bool   // the user has vault folders, and it is in none of them
}

// vaultFoldersOf lists the vault folders a user has now.
func (w *web) vaultFoldersOf(user string) ([]string, error) {
	all, err := readFolders(w.env.foldersFile())
	if err != nil {
		return nil, err
	}
	var out []string
	for _, f := range all {
		if f.User == user && !f.Removed {
			out = append(out, f.Name)
		}
	}
	return out, nil
}

// placeIn is a path inside the vault folder chosen beside it on the form. The
// folder's name typed in front of the path as well is not doubled.
func placeIn(vault, path string) string {
	if vault == "" || path == "" || within(path, vault) {
		return path
	}
	return vault + "/" + path
}

type accountInvite struct{ ID, Name, Owner, Path string }

func (w *web) accountPage(rw http.ResponseWriter, r *http.Request, path string, users []entry, tok string) {
	me := w.me
	s, err := readShared(w.env.sharedFile())
	if err != nil {
		w.fail(rw, err)
		return
	}
	vaults, err := w.vaultFoldersOf(me)
	if err != nil {
		w.fail(rw, err)
		return
	}
	var folders []accountFolder
	var invites []accountInvite
	for _, f := range s.Folders {
		if f.Removed != nil {
			continue
		}
		if m := f.member(me); m != nil {
			// Measured only for the pages that show it.
			if path == "/account/share" && f.ID != r.URL.Query().Get("id") || path == "/account/device" || path == "/account/profile" || path == "/account/welcome" {
				continue
			}
			row := w.admin.sharedRow(f, users)
			if w.hideUsers {
				row.Others = nil
			}
			af := accountFolder{SharedRow: row, Path: m.Path, Mine: f.Owner == me,
				Link: w.davBase(r) + "/account/#invite-" + f.ID, Within: m.Path}
			for _, v := range vaults {
				if within(m.Path, v) {
					af.In, af.Within = v, strings.TrimPrefix(m.Path, v+"/")
				}
			}
			af.Outside = len(vaults) > 0 && af.In == ""
			folders = append(folders, af)
		} else if f.invited(me) {
			invites = append(invites, accountInvite{f.ID, f.Name, f.Owner, defaultSharedPath(f.Name)})
		}
	}
	sort.SliceStable(folders, func(i, j int) bool {
		return strings.ToLower(folders[i].Name) < strings.ToLower(folders[j].Name)
	})
	base := w.davBase(r)
	data := map[string]any{
		"Folders": folders, "Invites": invites, "Token": tok, "Listed": !w.hideUsers, "Vaults": vaults,
		"Base": base, "URL": w.davURL(r, me), "Plain": strings.HasPrefix(base, "http:"),
	}
	if path == "/account/device" || path == "/account/welcome" || path == "/account" {
		data["Devices"] = w.devicesFor(me)
		data["On"] = platformOf(r.UserAgent())
	}
	if path == "/account/device" {
		// The page works without it, so a file that cannot be read is only logged.
		if ai, err := readAI(w.env.aiFile()); err != nil {
			log.Printf("slate-admin: %v", err)
		} else if p := ai.of(me); p != nil {
			data["AI"] = ai.view(p, nil)
		}
	}
	page := map[string]string{"/account/shared": "account-shared", "/account/shared/new": "account-new-share",
		"/account/share": "account-share", "/account/device": "account-device", "/account/profile": "account-profile",
		"/account/welcome": "account-welcome"}[path]
	switch page {
	case "account-share":
		if len(folders) == 0 {
			w.refused(rw, r, unknownShared())
			return
		}
		data["F"] = folders[0]
	case "":
		page = "account"
		if data["Storage"], err = w.storageOf(me, vaults, folders); err != nil {
			w.fail(rw, err)
			return
		}
	}
	w.page(rw, http.StatusOK, page, data)
}

func (w *web) accountForm(rw http.ResponseWriter, r *http.Request, me, action string) {
	id, user := r.PostFormValue("id"), strings.TrimSpace(r.PostFormValue("user"))
	place := cleanPlace(r.PostFormValue("path"))
	name := strings.TrimSpace(r.PostFormValue("folder"))
	// "." is the form's "none": the path counts from the top of the user's vault.
	if vault := r.PostFormValue("vault"); vault != "" && vault != "." {
		if !w.admin.isVaultFolder(me, vault) {
			w.refused(rw, r, refuse("You have no vault folder called %s.", vault))
			return
		}
		if place == "" && action == "create" && validSharedName(name) == nil {
			place = defaultSharedPath(name)
		}
		place = placeIn(vault, place)
	}
	// What only the owner may do.
	switch action {
	case "invite", "uninvite", "member-remove", "rename", "remove":
		if _, err := w.mine(me, id, true); err != nil {
			w.refused(rw, r, err)
			return
		}
	}
	var err error
	where := "" // the shared folder's own page
	switch action {
	case "create":
		id, err = w.admin.CreateShared(name, place, []string{me})
	case "invite":
		err = w.admin.InviteShared(id, user)
	case "uninvite":
		err = w.admin.CancelInvite(id, user)
	case "member-remove":
		err = w.admin.LeaveShared(id, user)
	case "rename":
		err = w.admin.RenameShared(id, name)
	case "remove":
		if err = w.confirmed(r, id); err == nil {
			_, err = w.admin.RemoveShared(id)
			where = "/account/shared"
		}
	case "leave":
		err = w.admin.LeaveShared(id, me)
		where = "/account/shared"
	case "move":
		if err = validSharedPath(place); err == nil {
			err = w.admin.MoveShared(id, me, place)
		}
	case "accept":
		err = w.admin.AcceptInvite(id, me, place)
	case "decline":
		err = w.admin.CancelInvite(id, me)
		where = "/account/"
	case "device/forget":
		err = w.admin.ForgetDevice(me, id)
		where = "/account/device"
	case "password":
		if r.PostFormValue("password") == "" {
			err = refuse("Type the new password.")
		} else if r.PostFormValue("password") != r.PostFormValue("again") {
			err = refuse("The two passwords are not the same.")
		} else if err = w.currentPassword(me, r.PostFormValue("current")); err != nil {
			// Said as it is: a browser left signed in is not enough to lock
			// its owner out.
		} else if _, err = w.admin.ResetPassword(me, r.PostFormValue("password")); err == nil {
			// Every session went with the old password. This one goes on.
			if u, ok, err := w.signInOf("account", me); err == nil && ok {
				if err := w.startSession(rw, r, u); err != nil {
					log.Printf("slate-admin: %v", err)
				}
			}
			w.page(rw, http.StatusOK, "account-password", nil)
			return
		}
	default:
		http.NotFound(rw, r)
		return
	}
	if err != nil {
		w.refused(rw, r, err)
		return
	}
	if where == "" {
		w.toShare(rw, r, "/account/", id)
		return
	}
	seeOther(rw, r, where)
}

// currentPassword refuses unless the password given is the one the user has.
func (w *web) currentPassword(me, password string) error {
	users, err := readUsers(w.env.usersFile())
	if err != nil {
		return err
	}
	i := find(users, me)
	if i < 0 {
		return refuse("There is no user called %s.", me)
	}
	ok, err := w.admin.check(users[i], password)
	if err == nil && !ok {
		err = refuse("That is not your current password.")
	}
	return err
}

// cleanPlace takes the slashes and spaces people put around a path.
func cleanPlace(p string) string { return strings.Trim(strings.TrimSpace(p), "/") }

// davLeave answers a WebDAV DELETE of the shared folder itself, sent here by
// the rewrite in users.conf as <member>/<id>. Deleting it means leaving it.
func (w *web) davLeave(rw http.ResponseWriter, r *http.Request, me, rest string) {
	owner, id, _ := strings.Cut(rest, "/")
	// The rewrite comes before the check that this is the user's own address,
	// so it is made here as well as by the block for it in users.conf.
	if owner != me {
		http.Error(rw, "Forbidden", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodDelete {
		rw.Header().Set("Allow", "DELETE")
		http.Error(rw, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	err := w.admin.LeaveShared(id, me)
	var ue userError
	switch {
	case errors.As(err, &ue): // left already
		http.Error(rw, "Forbidden", http.StatusForbidden)
	case err != nil:
		log.Printf("slate-admin: %v", err)
		http.Error(rw, "Something went wrong on the server.", http.StatusInternalServerError)
	default:
		rw.WriteHeader(http.StatusNoContent)
	}
}

/* ------------------------------------------------------ the actions for Slate */

// actionHeader must be on every request to /account/api/, with any value. It
// stands in for the form token. A page on another site can make a browser post
// a form here with the user's saved Basic auth, but it cannot add a header of
// its own without the browser first asking this server for permission (a CORS
// preflight), which nothing here ever gives. The Origin check is the second
// lock on the same door. A token would add nothing to that, and Slate, which
// has the password and no page to read one from, would have to fetch it first.
const actionHeader = "X-Slate-Action"

type actionRequest struct {
	ID   string `json:"id"`
	Root string `json:"root"` // the record's root: the folder of the vault that Slate syncs
	Path string `json:"path"` // for a move, where to, counted from root

	Name  string   `json:"name"`  // for create
	User  string   `json:"user"`  // for uninvite and member-remove
	Users []string `json:"users"` // for create and invite
	Avoid []string `json:"avoid"` // for create and accept: names under Shared/ not synced yet

	Platform string `json:"platform"` // for device, with id and name
	App      bool   `json:"app"`
	Build    string `json:"build"`
}

// slateActions are the names under actionBase, and whether only the owner of
// the folder may use them.
var slateActions = map[string]bool{
	"leave": false, "move": false, "people": false, "create": false, "accept": false, "decline": false,
	"ai": false, "device": false,
	"invite": true, "uninvite": true, "member-remove": true,
}

func answer(rw http.ResponseWriter, status int, v any) {
	rw.Header().Set("Content-Type", "application/json")
	rw.Header().Set("X-Content-Type-Options", "nosniff")
	rw.WriteHeader(status)
	_ = json.NewEncoder(rw).Encode(v)
}

func (w *web) accountAPI(rw http.ResponseWriter, r *http.Request, me, path string) {
	deny := func(status int, code, message string) {
		answer(rw, status, map[string]string{"error": code, "message": message})
	}
	action := strings.TrimPrefix(path, actionBase)
	ownerOnly, known := slateActions[action]
	if !known {
		deny(http.StatusNotFound, "not-found", "There is no such action.")
		return
	}
	if r.Method != http.MethodPost {
		rw.Header().Set("Allow", "POST")
		deny(http.StatusMethodNotAllowed, "method", "This action is a POST.")
		return
	}
	if r.Header.Get(actionHeader) == "" || !sameOrigin(r) {
		deny(http.StatusForbidden, "forbidden", "This request did not come from Slate at this address.")
		return
	}
	var q actionRequest
	raw, err := io.ReadAll(r.Body)
	if err == nil {
		err = json.Unmarshal(raw, &q)
	}
	if err != nil {
		deny(http.StatusBadRequest, "invalid", "The request could not be read.")
		return
	}
	done := map[string]any{"ok": true}
	if ownerOnly {
		_, err = w.mine(me, q.ID, true)
	}
	switch {
	case err != nil:
	case action == "ai":
		// Which AI this server offers them; null for none. See ai.go.
		done["ai"], err = w.aiOffer(me)
	case action == "device":
		err = w.admin.CheckIn(me, q.ID, device{Name: q.Name, Platform: q.Platform, App: q.App, Build: q.Build})
	case action == "people":
		// Who could be invited, unless the names are kept to the admin.
		done["listed"] = !w.hideUsers
		others := []string{}
		if !w.hideUsers {
			var users []entry
			users, err = readUsers(w.env.usersFile())
			for _, u := range users {
				if u.Name != me {
					others = append(others, u.Name)
				}
			}
		}
		done["users"] = others
	case action == "create":
		if q.Root != "" {
			err = validSharedPath(q.Root)
		}
		if err == nil {
			done["id"], done["path"], err = w.admin.CreateSharedIn(me, q.Root, strings.TrimSpace(q.Name), q.Users, q.Avoid)
		}
	case action == "accept":
		if q.Root != "" {
			err = validSharedPath(q.Root)
		}
		if err == nil {
			done["path"], err = w.admin.AcceptInviteIn(q.ID, me, q.Root, q.Avoid)
		}
	case action == "decline":
		err = w.admin.CancelInvite(q.ID, me)
	case action == "invite":
		if len(q.Users) == 0 {
			err = refuse("Choose someone to invite.")
		}
		for _, u := range q.Users {
			if err == nil {
				err = w.admin.InviteShared(q.ID, u)
			}
		}
	case action == "uninvite":
		err = w.admin.CancelInvite(q.ID, q.User)
	case action == "member-remove":
		if q.User == me {
			err = refuse("To take yourself out, leave the folder.")
		} else {
			err = w.admin.LeaveShared(q.ID, q.User)
		}
	case action == "leave":
		err = w.admin.LeaveShared(q.ID, me)
	default: // move
		to := cleanPlace(q.Path)
		if q.Root != "" && to != "" {
			to = q.Root + "/" + to
		}
		if err = validSharedPath(to); err == nil {
			err = w.admin.MoveShared(q.ID, me, to)
		}
	}
	var ce codedError
	var ue userError
	switch {
	case err == nil:
		if p, is := done["path"].(string); is && q.Root != "" {
			done["path"] = strings.TrimPrefix(p, q.Root+"/")
		}
		answer(rw, http.StatusOK, done)
	case errors.As(err, &ce):
		status := map[string]int{"clash": http.StatusConflict, "unknown": http.StatusNotFound}[ce.code]
		if status == 0 {
			status = http.StatusBadRequest
		}
		deny(status, ce.code, ce.Error())
	case errors.As(err, &ue):
		deny(http.StatusBadRequest, "refused", ue.msg)
	default:
		log.Printf("slate-admin: %v", err)
		deny(http.StatusInternalServerError, "failed", "Something went wrong on the server. The container's log has the details.")
	}
}
