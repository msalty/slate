package main

import (
	"embed"

	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"html/template"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// web is the two portals. Apache runs slate-admin over CGI for each request to
// /admin and /account. Who is asking is decided in session.go.
type web struct {
	env       Env
	admin     *Admin
	user      func(*http.Request) string // the signed-in user, "" for none (session.go)
	public    string                     // SLATE_URL, if set, for showing users their address
	enforced  string                     // the same, when pages opened elsewhere are sent there (address.go)
	now       func() time.Time
	account   bool // serving /account/, a user's own page (account.go), not /admin/
	hideUsers bool // SLATE_ACCOUNT_USER_LIST=off

	// On /account/, for the navigation: who is signed in, and how many
	// invitations wait for them.
	me      string
	invites int
}

func newWeb(env Env, admin *Admin) *web {
	w := &web{
		env:       env,
		admin:     admin,
		enforced:  enforcedURL(),
		public:    publicOrEmpty(os.Getenv("SLATE_URL")),
		now:       time.Now,
		hideUsers: strings.EqualFold(strings.TrimSpace(os.Getenv("SLATE_ACCOUNT_USER_LIST")), "off"),
	}
	w.user = w.signedIn
	return w
}

func (w *web) adminEnabled() bool {
	_, err := os.Stat(w.env.adminFile())
	return err == nil
}

// token is the value every form carries. A browser sends Basic auth
// credentials on its own, so without it another site could post a change as a
// signed-in admin. The secret is made at each container start.
func (w *web) token() (string, error) { return w.tokenFor("slate-admin form v1") }

func (w *web) tokenFor(what string) (string, error) {
	secret, err := os.ReadFile(w.env.secretFile())
	if err != nil || len(secret) < 32 {
		return "", errors.New("the form secret is missing; restart the container")
	}
	m := hmac.New(sha256.New, secret)
	m.Write([]byte(what))
	return hex.EncodeToString(m.Sum(nil)), nil
}

// sameOrigin requires the Origin header, or failing that the Referer, to name
// the host the request was sent to. Browsers send Origin with every POST.
func sameOrigin(r *http.Request) bool {
	for _, h := range []string{r.Header.Get("Origin"), r.Header.Get("Referer")} {
		if h == "" || h == "null" {
			continue
		}
		u, err := url.Parse(h)
		return err == nil && u.Host != "" && strings.EqualFold(u.Host, r.Host)
	}
	return false
}

func (w *web) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	rw.Header().Set("Cache-Control", "no-store")
	switch r.URL.Path { // the sign-in page needs these too
	case "/admin/admin.css":
		asset(rw, "text/css; charset=utf-8", adminCSS)
		return
	case "/admin/admin.js":
		asset(rw, "text/javascript; charset=utf-8", adminJS)
		return
	}
	if !w.adminEnabled() {
		w.page(rw, http.StatusServiceUnavailable, "off", map[string]any{"Bare": true})
		return
	}
	if r.URL.Path == "/admin/sign-in" {
		w.serveSignIn(rw, r)
		return
	}
	switch w.user(r) {
	case adminName:
	case "":
		w.askToSignIn(rw, r)
		return
	default:
		http.Error(rw, "Forbidden", http.StatusForbidden)
		return
	}
	tok, err := w.token()
	if err != nil {
		w.fail(rw, err)
		return
	}

	path := strings.TrimSuffix(r.URL.Path, "/")
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		if w.adminPage(rw, r, path, tok) {
			return
		}
		switch path {
		case "/admin/photo":
			w.servePhoto(rw, r)
		case "/admin/qr":
			w.serveQR(rw, r, r.URL.Query().Get("name"))
		case "/admin/remove":
			name := r.URL.Query().Get("name")
			if validName(name) != nil {
				w.refused(rw, r, refuse("There is no user called %q.", name))
				return
			}
			w.page(rw, http.StatusOK, "confirm", map[string]any{"Name": name, "Token": tok})
		case "/admin/reset":
			name := r.URL.Query().Get("name")
			if validName(name) != nil {
				w.refused(rw, r, refuse("There is no user called %q.", name))
				return
			}
			w.page(rw, http.StatusOK, "reset", map[string]any{"Name": name, "Token": tok})
		case "/admin/folder/remove":
			name, folder := r.URL.Query().Get("name"), r.URL.Query().Get("folder")
			if validName(name) != nil || validFolder(folder) != nil {
				w.refused(rw, r, refuse("There is no such vault folder."))
				return
			}
			w.page(rw, http.StatusOK, "confirm-folder", map[string]any{"Name": name, "Folder": folder, "Token": tok})
		case "/admin/shared/remove":
			w.confirmShared(rw, r, tok)
		case "/admin/archive/restore", "/admin/archive/delete":
			w.archivePage(rw, r, strings.TrimPrefix(path, "/admin/archive/"), tok)
		default:
			http.NotFound(rw, r)
		}
		return
	}
	if r.Method != http.MethodPost {
		rw.Header().Set("Allow", "GET, HEAD, POST")
		http.Error(rw, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	if path == "/admin/photo" && sameOrigin(r) {
		if err := w.readPhotoForm(rw, r, r.Body); err != nil {
			w.refused(rw, r, err)
			return
		}
	}
	if !sameOrigin(r) || !hmac.Equal([]byte(r.PostFormValue("token")), []byte(tok)) {
		http.Error(rw, "This form did not come from this admin page. Reload the page and try again.", http.StatusForbidden)
		return
	}
	if strings.HasPrefix(path, "/admin/shared/") {
		w.adminShared(rw, r, strings.TrimPrefix(path, "/admin/shared/"))
		return
	}
	if strings.HasPrefix(path, "/admin/archive/") {
		w.adminArchive(rw, r, strings.TrimPrefix(path, "/admin/archive/"))
		return
	}
	if strings.HasPrefix(path, "/admin/ai/") {
		w.adminAI(rw, r, strings.TrimPrefix(path, "/admin/ai/"), tok)
		return
	}
	name := strings.TrimSpace(r.PostFormValue("name"))
	switch path {
	case "/admin/sign-out":
		w.serveSignOut(rw, r)
	case "/admin/sign-up":
		if err := w.admin.SetSignUp(r.PostFormValue("open") == "on"); err != nil {
			w.refused(rw, r, err)
			return
		}
		seeOther(rw, r, "/admin/server#accounts")
	case "/admin/device/forget":
		if err := w.admin.ForgetDevice(name, r.PostFormValue("id")); err != nil {
			w.refused(rw, r, err)
			return
		}
		seeOther(rw, r, "/admin/user?name="+url.QueryEscape(name)+"#devices")
	case "/admin/photo", "/admin/photo/remove":
		w.postPhoto(rw, r, name, "/admin/user?name="+url.QueryEscape(name), path != "/admin/photo")
	case "/admin/profile":
		w.postProfile(rw, r, name, "/admin/user?name="+url.QueryEscape(name))
	case "/admin/add":
		// Refused before there is a user, rather than after.
		about, err := profileIn(r).clean()
		if err == nil {
			err = notReserved(name)
		}
		if err != nil {
			w.refused(rw, r, err)
			return
		}
		pw, kept, err := w.admin.AddUser(name, r.PostFormValue("password"))
		if err != nil {
			w.refused(rw, r, err)
			return
		}
		if about != (profile{}) {
			// The password is shown only once, so this must not hide it.
			if err := w.admin.SetProfile(name, about); err != nil {
				log.Printf("slate-admin: the details of %s were not saved: %v", name, err)
			}
		}
		w.page(rw, http.StatusOK, "password", map[string]any{
			"Name": name, "Password": pw, "URL": w.davURL(r, name), "Base": w.davBase(r), "New": true, "Kept": kept,
			"Plain":  strings.HasPrefix(w.davURL(r, name), "http:"),
			"Chosen": r.PostFormValue("password") != "",
		})
	case "/admin/folder/add":
		folder := strings.TrimSpace(r.PostFormValue("folder"))
		kept, err := w.admin.AddFolder(name, folder)
		if err != nil {
			w.refused(rw, r, err)
			return
		}
		w.page(rw, http.StatusOK, "folder", map[string]any{
			"Name": name, "Folder": folder, "URL": w.davURL(r, name), "Base": w.davBase(r), "Kept": kept,
			"Plain": strings.HasPrefix(w.davURL(r, name), "http:"),
		})
	case "/admin/folder/remove":
		folder := r.PostFormValue("folder")
		if r.PostFormValue("confirm") != folder {
			w.refused(rw, r, refuse("To remove %s, type its name exactly.", folder))
			return
		}
		archived, err := w.admin.RemoveFolder(name, folder)
		if err != nil {
			w.refused(rw, r, err)
			return
		}
		w.page(rw, http.StatusOK, "removed", map[string]any{"Name": name, "Folder": folder, "Archived": archived})
	case "/admin/reset":
		// Empty generates one; anything else is the admin's choice, held to the
		// same rules as when adding a user.
		chosen := r.PostFormValue("password")
		pw, err := w.admin.ResetPassword(name, chosen)
		if err != nil {
			w.refused(rw, r, err)
			return
		}
		w.page(rw, http.StatusOK, "password", map[string]any{"Name": name, "Password": pw, "URL": w.davURL(r, name), "Base": w.davBase(r),
			"Plain": strings.HasPrefix(w.davURL(r, name), "http:"), "Chosen": chosen != ""})
	case "/admin/remove":
		if r.PostFormValue("confirm") != name {
			w.refused(rw, r, refuse("To remove %s, type their name exactly.", name))
			return
		}
		archived, err := w.admin.RemoveUser(name)
		if err != nil {
			w.refused(rw, r, err)
			return
		}
		w.page(rw, http.StatusOK, "removed", map[string]any{"Name": name, "Archived": archived})
	default:
		http.NotFound(rw, r)
	}
}

func publicOrEmpty(raw string) string {
	u, err := publicURL(raw)
	if err != nil {
		return ""
	}
	return u
}

// davURL is the address a user enters in Slate: SLATE_URL when it is set,
// otherwise the address this page was reached at, with the scheme the proxy
// reports (Nginx Proxy Manager, Caddy and Traefik send X-Forwarded-Proto).
func (w *web) davURL(r *http.Request, name string) string {
	return w.davBase(r) + "/dav/" + name + "/"
}

func (w *web) davBase(r *http.Request) string {
	if w.public != "" {
		return w.public
	}
	scheme := "http"
	if p := strings.ToLower(r.Header.Get("X-Forwarded-Proto")); p == "https" || p == "http" {
		scheme = p
	}
	return scheme + "://" + r.Host
}

// asset serves the page's stylesheet and script, which are part of this
// program. The page's CSP allows them, and nothing inline.
func asset(rw http.ResponseWriter, contentType string, body []byte) {
	rw.Header().Set("Content-Type", contentType)
	rw.Header().Set("Cache-Control", "no-cache")
	rw.Header().Set("X-Content-Type-Options", "nosniff")
	rw.Write(body)
}

func (w *web) refused(rw http.ResponseWriter, r *http.Request, err error) {
	var ue userError
	if errors.As(err, &ue) {
		w.page(rw, http.StatusBadRequest, "error", map[string]any{"Message": ue.msg, "Back": w.cameFrom(r)})
		return
	}
	w.fail(rw, err)
}

// cameFrom is the page of this portal that a refused form was on, so Back goes
// there. Browsers send it to this server only (Referrer-Policy).
func (w *web) cameFrom(r *http.Request) string {
	home := "/admin/"
	if w.account {
		home = "/account/"
	}
	u, err := url.Parse(r.Header.Get("Referer"))
	if err != nil || !strings.EqualFold(u.Host, r.Host) || !strings.HasPrefix(u.Path, home) || r.Method != http.MethodPost {
		return home
	}
	return u.RequestURI()
}

// fail logs the detail to Apache's error log and shows a plain message: the
// detail can name paths on the server.
func (w *web) fail(rw http.ResponseWriter, err error) {
	log.Printf("slate-admin: %v", err)
	w.page(rw, http.StatusInternalServerError, "error", map[string]any{
		"Message": "Something went wrong on the server. The container's log has the details.",
		"Back":    map[bool]string{false: "/admin/", true: "/account/"}[w.account],
	})
}

func (w *web) page(rw http.ResponseWriter, status int, name string, data map[string]any) {
	if data == nil {
		data = map[string]any{}
	}
	data["Now"] = w.now()
	data["Account"] = w.account
	if tok, ok := data["Token"]; ok {
		data["Out"] = tok
	} else if w.account {
		data["Out"], _ = w.tokenFor("slate account form v1 " + w.me)
	} else {
		data["Out"], _ = w.token()
	}
	data["Me"], data["InviteCount"] = w.me, w.invites
	data["Section"] = sectionOf[name]
	data["Photos"] = w.photoURLs()
	data["Profiles"] = w.profiles()
	data["Title"] = sectionTitle[sectionOf[name]]
	rw.Header().Set("Content-Type", "text/html; charset=utf-8")
	rw.WriteHeader(status)
	if err := pages.ExecuteTemplate(rw, name, data); err != nil {
		log.Printf("slate-admin: rendering %s: %v", name, err)
	}
}

// authPage is a page for somebody who is not signed in: no navigation, and
// nothing of anybody's on it.
func (w *web) authPage(rw http.ResponseWriter, status int, name string, data map[string]any) {
	if data == nil {
		data = map[string]any{}
	}
	data["Account"] = w.account
	rw.Header().Set("Content-Type", "text/html; charset=utf-8")
	rw.Header().Set("Cache-Control", "no-store")
	rw.WriteHeader(status)
	if err := pages.ExecuteTemplate(rw, name, data); err != nil {
		log.Printf("slate-admin: rendering %s: %v", name, err)
	}
}

func humanBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for m := n / unit; m >= unit; m /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %ciB", float64(n)/float64(div), "KMGTPE"[exp])
}

func ago(t, now time.Time) string {
	if t.IsZero() {
		return "—"
	}
	d := now.Sub(t)
	switch {
	case d < time.Minute:
		return "just now"
	case d < time.Hour:
		return plural(int(d/time.Minute), "minute") + " ago"
	case d < 48*time.Hour:
		return plural(int(d/time.Hour), "hour") + " ago"
	case d < 60*24*time.Hour:
		return plural(int(d/(24*time.Hour)), "day") + " ago"
	}
	return t.UTC().Format("2 Jan 2006")
}

func plural(n int, word string) string {
	if n == 1 {
		return "1 " + word
	}
	return fmt.Sprintf("%d %ss", n, word)
}

//go:embed assets/*.html
var pagesHTML embed.FS

//go:embed assets/admin.css
var adminCSS []byte

//go:embed assets/admin.js
var adminJS []byte

var pages = template.Must(template.New("").Funcs(template.FuncMap{
	"bytes":   humanBytes,
	"ago":     ago,
	"utc":     func(t time.Time) string { return t.UTC().Format("2006-01-02 15:04 UTC") },
	"day":     func(t time.Time) string { return t.UTC().Format("2 Jan 2006") },
	"count":   plural,
	"initial": func(name string) string { return strings.ToUpper(name[:1]) },
	"setup":   setupLink,
	"dict": func(kv ...any) map[string]any {
		m := map[string]any{}
		for i := 0; i+1 < len(kv); i += 2 {
			m[kv[i].(string)] = kv[i+1]
		}
		return m
	},
}).ParseFS(pagesHTML, "assets/*.html"))
