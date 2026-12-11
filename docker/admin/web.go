package main

import (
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

// web is the admin page. Apache runs slate-admin over CGI for each request to
// /admin, after checking the admin password; this checks again.
type web struct {
	env    Env
	admin  *Admin
	user   func(*http.Request) string // the signed-in user, from Apache
	public string                     // SLATE_URL, if set, for showing users their address
	now    func() time.Time
}

func newWeb(env Env, admin *Admin) *web {
	return &web{
		env:    env,
		admin:  admin,
		user:   func(*http.Request) string { return os.Getenv("REMOTE_USER") },
		public: publicOrEmpty(os.Getenv("SLATE_URL")),
		now:    time.Now,
	}
}

func (w *web) adminEnabled() bool {
	_, err := os.Stat(w.env.adminFile())
	return err == nil
}

// token is the value every form carries. A browser sends Basic auth
// credentials on its own, so without it another site could post a change as a
// signed-in admin. The secret is made at each container start.
func (w *web) token() (string, error) {
	secret, err := os.ReadFile(w.env.secretFile())
	if err != nil || len(secret) < 32 {
		return "", errors.New("the form secret is missing; restart the container")
	}
	m := hmac.New(sha256.New, secret)
	m.Write([]byte("slate-admin form v1"))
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
	if !w.adminEnabled() {
		w.page(rw, http.StatusServiceUnavailable, "off", nil)
		return
	}
	if w.user(r) != "admin" {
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
		switch path {
		case "/admin":
			if !strings.HasSuffix(r.URL.Path, "/") {
				http.Redirect(rw, r, "/admin/", http.StatusMovedPermanently)
				return
			}
			o, err := w.admin.Overview()
			if err != nil {
				w.fail(rw, err)
				return
			}
			w.page(rw, http.StatusOK, "overview", map[string]any{"O": o, "Token": tok})
		case "/admin/remove":
			name := r.URL.Query().Get("name")
			if validName(name) != nil {
				w.refused(rw, refuse("There is no user called %q.", name))
				return
			}
			w.page(rw, http.StatusOK, "confirm", map[string]any{"Name": name, "Token": tok})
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

	if !sameOrigin(r) || !hmac.Equal([]byte(r.PostFormValue("token")), []byte(tok)) {
		http.Error(rw, "This form did not come from this admin page. Reload the page and try again.", http.StatusForbidden)
		return
	}
	name := strings.TrimSpace(r.PostFormValue("name"))
	switch path {
	case "/admin/add":
		pw, kept, err := w.admin.AddUser(name, r.PostFormValue("password"))
		if err != nil {
			w.refused(rw, err)
			return
		}
		w.page(rw, http.StatusOK, "password", map[string]any{
			"Name": name, "Password": pw, "URL": w.davURL(r, name), "New": true, "Kept": kept,
			"Plain":  strings.HasPrefix(w.davURL(r, name), "http:"),
			"Chosen": r.PostFormValue("password") != "",
		})
	case "/admin/reset":
		pw, err := w.admin.ResetPassword(name, "")
		if err != nil {
			w.refused(rw, err)
			return
		}
		w.page(rw, http.StatusOK, "password", map[string]any{"Name": name, "Password": pw, "URL": w.davURL(r, name),
			"Plain": strings.HasPrefix(w.davURL(r, name), "http:")})
	case "/admin/remove":
		if r.PostFormValue("confirm") != name {
			w.refused(rw, refuse("To remove %s, type their name exactly.", name))
			return
		}
		archived, err := w.admin.RemoveUser(name)
		if err != nil {
			w.refused(rw, err)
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
	base := w.public
	if base == "" {
		scheme := "http"
		if p := strings.ToLower(r.Header.Get("X-Forwarded-Proto")); p == "https" || p == "http" {
			scheme = p
		}
		base = scheme + "://" + r.Host
	}
	return base + "/dav/" + name + "/"
}

func (w *web) refused(rw http.ResponseWriter, err error) {
	var ue userError
	if errors.As(err, &ue) {
		w.page(rw, http.StatusBadRequest, "error", map[string]any{"Message": ue.msg})
		return
	}
	w.fail(rw, err)
}

// fail logs the detail to Apache's error log and shows a plain message: the
// detail can name paths on the server.
func (w *web) fail(rw http.ResponseWriter, err error) {
	log.Printf("slate-admin: %v", err)
	w.page(rw, http.StatusInternalServerError, "error", map[string]any{
		"Message": "Something went wrong on the server. The container's log has the details.",
	})
}

func (w *web) page(rw http.ResponseWriter, status int, name string, data map[string]any) {
	if data == nil {
		data = map[string]any{}
	}
	data["Now"] = w.now()
	rw.Header().Set("Content-Type", "text/html; charset=utf-8")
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

var pages = template.Must(template.New("").Funcs(template.FuncMap{
	"bytes": humanBytes,
	"ago":   ago,
	"utc":   func(t time.Time) string { return t.UTC().Format("2006-01-02 15:04 UTC") },
}).Parse(`
{{define "head"}}<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Slate admin</title>
<style>
:root { color-scheme: light dark; --fg: #1d1d1f; --muted: #6e6e73; --line: #d2d2d7; --bg: #fff; --panel: #f5f5f7; --accent: #0a66c2; --danger: #b3261e; }
@media (prefers-color-scheme: dark) { :root { --fg: #f5f5f7; --muted: #a1a1a6; --line: #3a3a3c; --bg: #1c1c1e; --panel: #2c2c2e; --accent: #4da3ff; --danger: #ff6b5e; } }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
main { max-width: 860px; margin: 0 auto; padding: 32px 20px 64px; }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 16px; margin: 36px 0 8px; }
p { margin: 8px 0; }
.muted { color: var(--muted); }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 8px 8px; border-bottom: 1px solid var(--line); vertical-align: middle; }
th { font-weight: 600; font-size: 13px; color: var(--muted); }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
tfoot td { font-weight: 600; border-bottom: 0; }
.actions { white-space: nowrap; text-align: right; }
.actions form { display: inline; }
.tag { font-size: 12px; padding: 1px 6px; border-radius: 4px; background: var(--panel); color: var(--muted); margin-left: 6px; }
.tag.warn { color: var(--danger); }
button, .button { font: inherit; font-size: 14px; padding: 5px 12px; border-radius: 6px; border: 1px solid var(--line); background: var(--panel); color: var(--fg); cursor: pointer; text-decoration: none; display: inline-block; }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
button.danger { border-color: var(--danger); color: var(--danger); }
input { font: inherit; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); }
.panel { background: var(--panel); border-radius: 10px; padding: 16px 18px; margin: 16px 0; }
.field { display: flex; gap: 10px; flex-wrap: wrap; align-items: end; }
.field label { display: flex; flex-direction: column; font-size: 13px; color: var(--muted); gap: 4px; }
.secret { font: 20px/1.4 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: .5px; user-select: all; padding: 10px 12px; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; display: inline-block; }
code { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 13px; user-select: all; }
</style></head><body><main>{{end}}

{{define "foot"}}</main></body></html>{{end}}

{{define "off"}}{{template "head"}}
<h1>The admin page is off</h1>
<p>No admin password is set. Set <code>ADMIN_PASSWORD_FILE</code> (or <code>ADMIN_PASSWORD</code>) for the container and restart it.</p>
{{template "foot"}}{{end}}

{{define "overview"}}{{template "head"}}
<h1>Slate</h1>
<p class="muted">Each user has their own vault at <code>/dav/&lt;name&gt;/</code>. Sizes and dates are worked out when this page loads.</p>
<h2>Users</h2>
{{with .O.Users}}
<table>
<thead><tr><th>Name</th><th class="num">Files</th><th class="num">Size</th><th>Last change</th><th></th></tr></thead>
<tbody>
{{range .}}<tr>
<td>{{.Name}}{{if not .SignIn}}<span class="tag">no sign-in</span>{{end}}{{if not .Stats.Exists}}<span class="tag warn">folder missing</span>{{end}}{{if .StatsErr}}<span class="tag warn">could not be read</span>{{end}}</td>
<td class="num">{{.Stats.Files}}</td>
<td class="num">{{bytes .Stats.Bytes}}</td>
<td title="{{if not .Stats.LastChange.IsZero}}{{utc .Stats.LastChange}}{{end}}">{{ago .Stats.LastChange $.Now}}</td>
<td class="actions">
{{if .SignIn}}<form method="post" action="/admin/reset"><input type="hidden" name="token" value="{{$.Token}}"><input type="hidden" name="name" value="{{.Name}}"><button>Reset password</button></form>
{{else}}<form method="post" action="/admin/add"><input type="hidden" name="token" value="{{$.Token}}"><input type="hidden" name="name" value="{{.Name}}"><button>Give a sign-in</button></form>
{{end}}<a class="button" href="/admin/remove?name={{.Name}}">Remove…</a>
</td></tr>
{{end}}</tbody>
<tfoot><tr><td>All vaults</td><td class="num">{{$.O.Total.Files}}</td><td class="num">{{bytes $.O.Total.Bytes}}</td><td>{{ago $.O.Total.LastChange $.Now}}</td><td></td></tr></tfoot>
</table>
{{else}}<p class="muted">No users yet.</p>{{end}}

<div class="panel">
<form method="post" action="/admin/add" class="field" autocomplete="off">
<input type="hidden" name="token" value="{{.Token}}">
<label>Name<input name="name" required pattern="[a-z0-9][a-z0-9_\-]{0,31}" maxlength="32" placeholder="alice" autocapitalize="none" spellcheck="false"></label>
<label>Password <span>(leave empty to generate one)</span><input name="password" type="password" minlength="12" autocomplete="new-password"></label>
<button class="primary">Add user</button>
</form>
<p class="muted">Names use lowercase letters, digits, - and _. A name becomes part of the user's address, so it cannot be changed later.</p>
</div>

{{with .O.Archived}}
<h2>Removed users</h2>
<p class="muted">Removing a user moves their vault here, under <code>.deleted/</code> in the vault volume. Nothing is erased. To give a vault back, move its folder to <code>/vault/&lt;name&gt;</code> and add the user again. To free the space, delete the folder on the server.</p>
<table>
<thead><tr><th>Folder</th><th class="num">Files</th><th class="num">Size</th></tr></thead>
<tbody>{{range .}}<tr><td>{{.Name}}</td><td class="num">{{.Stats.Files}}</td><td class="num">{{bytes .Stats.Bytes}}</td></tr>{{end}}</tbody>
</table>
{{end}}
{{template "foot"}}{{end}}

{{define "password"}}{{template "head"}}
<h1>{{if .New}}{{.Name}} can sign in{{else}}New password for {{.Name}}{{end}}</h1>
{{if .Kept}}<p>A folder called {{.Name}} was already there. It is now {{.Name}}'s vault, as it was.</p>{{end}}
{{if .Chosen}}<p>The password is the one you chose.</p>{{else}}
<p>This password is shown once. Copy it now and give it to {{.Name}}.</p>
<p><span class="secret">{{.Password}}</span></p>{{end}}
<div class="panel">
<p>In Slate: Settings → Sync → WebDAV.</p>
<p>URL <code>{{.URL}}</code><br>User <code>{{.Name}}</code></p>
{{if .Plain}}<p class="muted">This page was opened over plain HTTP, so this address is too. Slate needs HTTPS to work offline, install and encrypt: use the address your HTTPS proxy serves, with the same <code>/dav/{{.Name}}/</code> at the end.</p>{{end}}
</div>
<p><a class="button" href="/admin/">Back to users</a></p>
{{template "foot"}}{{end}}

{{define "confirm"}}{{template "head"}}
<h1>Remove {{.Name}}?</h1>
<p>{{.Name}} will no longer be able to sign in, and their devices will stop syncing. The notes on those devices stay where they are.</p>
<p>Their vault is not erased: it moves to <code>.deleted/</code> in the vault volume, where it can be given back.</p>
<form method="post" action="/admin/remove" class="panel field" autocomplete="off">
<input type="hidden" name="token" value="{{.Token}}">
<input type="hidden" name="name" value="{{.Name}}">
<label>Type {{.Name}} to confirm<input name="confirm" required autocapitalize="none" spellcheck="false"></label>
<button class="danger">Remove {{.Name}}</button>
<a class="button" href="/admin/">Cancel</a>
</form>
{{template "foot"}}{{end}}

{{define "removed"}}{{template "head"}}
<h1>{{.Name}} has been removed</h1>
{{if .Archived}}<p>Their vault is now <code>.deleted/{{.Archived}}</code>.</p>{{end}}
<p><a class="button" href="/admin/">Back to users</a></p>
{{template "foot"}}{{end}}

{{define "error"}}{{template "head"}}
<h1>That did not work</h1>
<p>{{.Message}}</p>
<p><a class="button" href="/admin/">Back to users</a></p>
{{template "foot"}}{{end}}
`))
