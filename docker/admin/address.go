package main

import (
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
)

// Keeping everybody at SLATE_URL.
//
// A browser keeps an app and its notes apart by address, so a Slate installed
// from http://umbrel.local:1124 is another app than the one at
// https://notes.example.com, and it cannot sync with the server at the other
// address. So with SLATE_URL set, a page opened anywhere else is sent there:
// the app's own page (by Apache, with the config below) and both portals.
//
// Left alone: WebDAV and what Slate calls, since a device that syncs through
// another address today must go on doing so, and the app's files, since a copy
// installed from there still gets its updates, which is how it learns to tell
// its owner (GET /account/server).
//
// Only the host is compared. Behind a proxy, what this server knows of the
// scheme is what the proxy says, and one wrong word there would shut everybody
// out. Sending http to https is the proxy's own job.

var plainHost = regexp.MustCompile(`^[a-z0-9._\-]+(:[0-9]+)?$|^\[[0-9a-f:.]+\](:[0-9]+)?$`)

// enforcedURL is SLATE_URL, unless it is not set, or not to be enforced.
func enforcedURL() string {
	if strings.EqualFold(strings.TrimSpace(os.Getenv("SLATE_URL_ENFORCE")), "off") {
		return ""
	}
	scheme, host, _ := strings.Cut(publicOrEmpty(os.Getenv("SLATE_URL")), "://")
	host = bareHost(scheme, host) // as a browser spells it
	if !plainHost.MatchString(host) {
		return "" // a name in another script: browsers send it spelled differently
	}
	return scheme + "://" + host
}

func bareHost(scheme, host string) string {
	host = strings.ToLower(host)
	switch scheme {
	case "https":
		return strings.TrimSuffix(host, ":443")
	case "http":
		return strings.TrimSuffix(host, ":80")
	}
	return host
}

// renderAddressConf sends the app's own page to slate-admin, below, when it is
// opened at another address. Only when somebody opens it: a service worker
// fetching the same file for an installed copy says so in Sec-Fetch-Mode, or,
// in older browsers, by the revision it asks for.
func renderAddressConf(enforced string) []byte {
	if enforced == "" {
		return []byte("# SLATE_URL is not set, or not enforced.\n")
	}
	scheme, host, _ := strings.Cut(enforced, "://")
	port := map[string]string{"https": "(:443)?", "http": "(:80)?"}[scheme]
	return []byte(fmt.Sprintf(`RewriteEngine On
RewriteCond %%{REQUEST_METHOD} ^(GET|HEAD)$
RewriteCond %%{HTTP_HOST} "!^%s%s$" [NC]
RewriteCond %%{HTTP:Sec-Fetch-Mode} ^(navigate)?$
RewriteCond %%{QUERY_STRING} !__WB_REVISION__
RewriteCond %%{HTTP_USER_AGENT} !^slate-healthcheck$
RewriteRule "^/(index\.html)?$" "/account/elsewhere" [PT,L]
`, regexp.QuoteMeta(host), port))
}

func (w *web) atItsAddress(r *http.Request) bool {
	if w.enforced == "" {
		return true
	}
	scheme, host, _ := strings.Cut(w.enforced, "://")
	return bareHost(scheme, r.Host) == host
}

// sendToAddress answers a request made at another address, and reports whether
// it did. asked is the address as the client sent it. The way there goes by
// /account/arrive, so that a proxy that hides the address it was reached at is
// found out there, rather than sending the browser round in circles.
func (w *web) sendToAddress(rw http.ResponseWriter, r *http.Request, asked string) bool {
	path := r.URL.Path
	switch path {
	case "/account/arrive":
		if !w.atItsAddress(r) {
			w.account = true
			w.authPage(rw, http.StatusBadGateway, "wrong-address", map[string]any{"Want": w.enforced, "Got": r.Host})
			return true
		}
		to := r.URL.Query().Get("to")
		if !localPath(to) {
			to = "/"
		}
		http.Redirect(rw, r, to, http.StatusFound)
		return true
	case "/account/elsewhere":
		if !localPath(asked) || strings.HasPrefix(asked, "/account/") {
			asked = "/"
		}
		if w.atItsAddress(r) {
			http.Redirect(rw, r, "/", http.StatusFound)
			return true
		}
	case "/account/server", "/account/account.css", "/account/account.js", "/admin/admin.css", "/admin/admin.js":
		return false
	}
	if w.atItsAddress(r) || checkedByApache(path) {
		return false
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(rw, "This server is used at "+w.enforced+". Open it there and try again.", http.StatusForbidden)
		return true
	}
	if !localPath(asked) {
		asked = "/"
	}
	http.Redirect(rw, r, w.enforced+"/account/arrive?to="+url.QueryEscape(asked), http.StatusFound)
	return true
}

// serverInfo is how Slate, before it is signed in to anything, knows that this
// is a server it can sync with. No password is needed, so it says nothing that
// the sign-in page does not.
func (w *web) serverInfo(rw http.ResponseWriter) {
	info := map[string]any{"slate": 1, "signUp": w.signUpOpen()}
	if w.enforced != "" {
		info["url"] = w.enforced
	}
	answer(rw, http.StatusOK, info)
}
