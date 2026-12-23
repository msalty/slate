package main

import (
	"net/http"
	"net/url"
	"strings"

	"rsc.io/qr"
)

// A setup link opens Slate with Settings → Sync filled in for one vault:
// the WebDAV address, the user and the vault folder, never the password.
// Slate reads it from its own address (src/core/connectlink.ts in the app),
// and takes only a path, resolved against the origin it was opened from — so
// the link only ever works for the server that serves both, as this one does.
//
// The admin page, and each user's own, shows each link as a QR code, so a phone can be set up by
// pointing its camera at the screen and typing the password.

// setupLink is the link for user's vault, or for one vault folder in it.
func setupLink(base, user, folder string) string {
	q := url.Values{"connect": {"/dav/" + user + "/"}, "user": {user}}
	if folder != "" {
		q.Set("folder", folder)
	}
	// %20 rather than +: the same to the app, and plain in the page's HTML.
	return base + "/?" + strings.ReplaceAll(q.Encode(), "+", "%20")
}

// HasVault reports whether user has a sign-in and, when folder is not empty,
// a vault folder of that name that has not been removed.
func (a *Admin) HasVault(user, folder string) (bool, error) {
	if validName(user) != nil || (folder != "" && validFolder(folder) != nil) {
		return false, nil
	}
	users, err := readUsers(a.env.usersFile())
	if err != nil || find(users, user) < 0 {
		return false, err
	}
	if folder == "" {
		return true, nil
	}
	folders, err := readFolders(a.env.foldersFile())
	if err != nil {
		return false, err
	}
	i := findFolder(folders, user, folder)
	return i >= 0 && !folders[i].Removed, nil
}

// serveQR answers GET /admin/qr?name=alice&folder=Work with the setup link
// for that vault as a PNG.
//
// On /account/qr it is a code for one of the signed-in user's own vaults.
func (w *web) serveQR(rw http.ResponseWriter, r *http.Request, name string) {
	folder := r.URL.Query().Get("folder")
	ok, err := w.admin.HasVault(name, folder)
	if err != nil {
		w.fail(rw, err)
		return
	}
	if !ok {
		http.NotFound(rw, r)
		return
	}
	code, err := qr.Encode(setupLink(w.davBase(r), name, folder), qr.M)
	if err != nil {
		w.fail(rw, err)
		return
	}
	code.Scale = 6
	rw.Header().Set("Content-Type", "image/png")
	rw.Header().Set("X-Content-Type-Options", "nosniff")
	rw.Write(code.PNG())
}
