package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// site is both portals as Apache runs them, for one browser with its cookies.
type site struct {
	t        *testing.T
	f        *fixture
	enforced string
	basic    string // who Apache says it is, where it asks
	jar      map[string]*http.Cookie
}

func newSite(t *testing.T, users ...string) *site {
	f := sharedFixture(t, users...)
	os.WriteFile(f.env.secretFile(), []byte(strings.Repeat("ab", 32)), 0o600)
	os.WriteFile(f.env.adminFile(), []byte("admin:hash(the-admin-password)\n"), 0o600)
	return &site{t: t, f: f, jar: map[string]*http.Cookie{}}
}

func (s *site) do(method, path string, form url.Values, change ...func(*http.Request)) *httptest.ResponseRecorder {
	s.t.Helper()
	r := httptest.NewRequest(method, testOrigin+path, strings.NewReader(form.Encode()))
	if method == "POST" {
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r.Header.Set("Origin", testOrigin)
	}
	r.Header.Set("X-Forwarded-Proto", "https")
	for _, c := range s.jar {
		if strings.HasPrefix(r.URL.Path, c.Path) {
			r.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
		}
	}
	for _, fn := range change {
		fn(r)
	}
	script, info := "/account", strings.TrimPrefix(r.URL.Path, "/account")
	if strings.HasPrefix(r.URL.Path, "/admin") {
		script, info = "/admin", strings.TrimPrefix(r.URL.Path, "/admin")
	}
	s.t.Setenv("SCRIPT_NAME", script)
	s.t.Setenv("PATH_INFO", info)
	s.t.Setenv("REMOTE_USER", s.basic)
	w := &web{env: s.f.env, admin: s.f.admin, public: testOrigin, enforced: s.enforced, now: s.f.admin.now}
	w.user = w.signedIn
	rec := httptest.NewRecorder()
	byScript(w).ServeHTTP(rec, r)
	for _, c := range rec.Result().Cookies() {
		if c.MaxAge < 0 {
			delete(s.jar, c.Name)
		} else {
			s.jar[c.Name] = c
		}
	}
	return rec
}

func (s *site) signIn(portal, name, password, next string) *httptest.ResponseRecorder {
	s.t.Helper()
	return s.do("POST", "/"+portal+"/sign-in", url.Values{"name": {name}, "password": {password}, "next": {next}})
}

func (s *site) want(rec *httptest.ResponseRecorder, code int, where string) {
	s.t.Helper()
	if rec.Code != code || rec.Header().Get("Location") != where {
		s.t.Fatalf("got %d to %q, want %d to %q\n%s", rec.Code, rec.Header().Get("Location"), code, where, rec.Body)
	}
}

func (s *site) password(name string) {
	s.t.Helper()
	if _, err := s.f.admin.ResetPassword(name, name+"-has-a-password"); err != nil {
		s.t.Fatal(err)
	}
}

func TestSignIn(t *testing.T) {
	s := newSite(t, "alice")
	s.password("alice")
	s.want(s.do("GET", "/account/", nil), 303, "/account/sign-in")
	s.want(s.do("GET", "/account/share?id=x", nil), 303, "/account/sign-in?next=%2Faccount%2Fshare%3Fid%3Dx")
	s.want(s.do("POST", "/account/password", nil), 303, "/account/sign-in")
	for _, p := range []string{"/account/qr", "/account/photo?name=alice", "/account/devices.json"} {
		if rec := s.do("GET", p, nil); rec.Code != 401 {
			t.Errorf("%s signed out: %d", p, rec.Code)
		}
	}
	for _, p := range []string{"/account/account.css", "/account/account.js", "/account/sign-in", "/admin/sign-in", "/admin/admin.css"} {
		if rec := s.do("GET", p, nil); rec.Code != 200 {
			t.Errorf("%s signed out: %d", p, rec.Code)
		}
	}
	if rec := s.signIn("account", "alice", "wrong", ""); rec.Code != 403 || len(s.jar) != 0 || strings.Contains(rec.Body.String(), "wrong") {
		t.Fatalf("a wrong password: %d", rec.Code)
	}
	if rec := s.signIn("account", "nobody", "hash", ""); rec.Code != 403 {
		t.Fatalf("an unknown user: %d", rec.Code)
	}

	// Nothing syncs yet, so they are shown how.
	s.want(s.signIn("account", " Alice ", "alice-has-a-password", ""), 303, "/account/welcome")
	c := s.jar["slate_account"]
	if c == nil || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteLaxMode || c.Path != "/account" {
		t.Fatalf("cookie: %+v", c)
	}
	if rec := s.do("GET", "/account/", nil); rec.Code != 200 || !strings.Contains(rec.Body.String(), "Welcome, alice") {
		t.Fatalf("signed in: %d", rec.Code)
	}
	s.want(s.do("GET", "/account/sign-in", nil), 303, "/account/")
	s.want(s.do("GET", "/admin/", nil), 303, "/admin/sign-in")

	// Her cookie is nobody at the admin page, even renamed.
	s.jar["slate_admin"] = &http.Cookie{Name: "slate_admin", Value: c.Value, Path: "/admin"}
	s.want(s.do("GET", "/admin/", nil), 303, "/admin/sign-in")
	delete(s.jar, "slate_admin")

	// The session is on the server under a name that is not the cookie.
	files, _ := os.ReadDir(s.f.env.sessionsDir())
	if len(files) != 1 || files[0].Name() == c.Value {
		t.Fatalf("sessions: %v", files)
	}

	tok, _ := (&web{env: s.f.env}).tokenFor("slate account form v1 alice")
	if rec := s.do("POST", "/account/sign-out", url.Values{"token": {"no"}}); rec.Code != 403 {
		t.Fatalf("sign out without a token: %d", rec.Code)
	}
	s.want(s.do("POST", "/account/sign-out", url.Values{"token": {tok}}), 303, "/account/sign-in")
	s.jar["slate_account"] = c // a copy somebody kept
	s.want(s.do("GET", "/account/", nil), 303, "/account/sign-in")
}

func TestSessionsEnd(t *testing.T) {
	s := newSite(t, "alice", "bob")
	s.password("alice")
	s.password("bob")
	s.signIn("account", "alice", "alice-has-a-password", "")
	old := s.jar["slate_account"]
	tok, _ := (&web{env: s.f.env}).tokenFor("slate account form v1 alice")
	rec := s.do("POST", "/account/password", url.Values{"token": {tok}, "current": {"alice-has-a-password"},
		"password": {"alice-has-another"}, "again": {"alice-has-another"}})
	if rec.Code != 200 {
		t.Fatalf("change: %d", rec.Code)
	}
	if rec := s.do("GET", "/account/", nil); rec.Code != 200 {
		t.Errorf("the browser that changed it: %d", rec.Code)
	}
	s.jar["slate_account"] = old
	s.want(s.do("GET", "/account/", nil), 303, "/account/sign-in")

	s.signIn("account", "bob", "bob-has-a-password", "")
	now := s.f.admin.now()
	s.f.admin.now = func() time.Time { return now.Add(accountSession + time.Second) }
	s.want(s.do("GET", "/account/", nil), 303, "/account/sign-in")
	s.f.admin.now = func() time.Time { return now }
	if _, err := s.f.admin.RemoveUser("bob"); err != nil {
		t.Fatal(err)
	}
	s.want(s.do("GET", "/account/", nil), 303, "/account/sign-in")
}

func TestSignInAsAdmin(t *testing.T) {
	s := newSite(t, "alice")
	// The admin's password is only ever looked at under /admin/, where a proxy
	// may let in only the local network.
	s.want(s.signIn("account", "admin", "the-admin-password", ""), 307, "/admin/sign-in")
	s.want(s.signIn("account", "Admin", "not it", ""), 307, "/admin/sign-in")
	if len(s.jar) != 0 {
		t.Fatal("signed in at /account/")
	}
	s.want(s.signIn("admin", "alice", "x", ""), 307, "/account/sign-in")
	if rec := s.signIn("admin", "admin", "not it", ""); rec.Code != 403 {
		t.Fatalf("a wrong password: %d", rec.Code)
	}
	s.want(s.signIn("admin", "admin", "the-admin-password", "/admin/user?name=alice"), 303, "/admin/user?name=alice")
	if rec := s.do("GET", "/admin/", nil); rec.Code != 200 {
		t.Fatalf("/admin/: %d", rec.Code)
	}
	s.want(s.do("GET", "/account/", nil), 303, "/account/sign-in")
}

func TestVaultUserCalledAdmin(t *testing.T) {
	s := newSite(t, "admin") // from before the name was kept
	s.password("admin")
	s.want(s.signIn("account", "admin", "the-admin-password", ""), 307, "/admin/sign-in")
	s.want(s.signIn("account", "admin", "admin-has-a-password", "/account/shared"), 303, "/account/shared")
	s.want(s.do("GET", "/admin/", nil), 303, "/admin/sign-in")
}

func TestAfterSignIn(t *testing.T) {
	w := &web{account: true}
	for next, want := range map[string]string{
		"/account/share?id=a": "/account/share?id=a", "": "/account/", "/admin/": "/account/", "//evil.example/account/": "/account/",
		"https://evil.example/account/": "/account/", "/account/../admin/": "/account/", "/account/%2e%2e/admin/": "/account/",
		"/\\evil.example": "/account/", "/account/\n": "/account/", "/account/sign-in": "/account/", "/account/arrive?to=/": "/account/",
	} {
		if got := w.backTo(next); got != want {
			t.Errorf("backTo(%q) = %q, want %q", next, got, want)
		}
	}
}

func TestGuessing(t *testing.T) {
	s := newSite(t, "alice")
	s.password("alice")
	from := func(ip string) func(*http.Request) {
		return func(r *http.Request) { r.Header.Set("X-Forwarded-For", "1.2.3.4, "+ip) }
	}
	try := func(password, ip string) int {
		return s.do("POST", "/account/sign-in", url.Values{"name": {"alice"}, "password": {password}}, from(ip)).Code
	}
	for i := 0; i < 10; i++ {
		if c := try("wrong", "10.0.0.1"); c != 403 {
			t.Fatalf("try %d: %d", i, c)
		}
	}
	if c := try("alice-has-a-password", "10.0.0.1"); c != 429 {
		t.Fatalf("the right one after ten wrong: %d", c)
	}
	if c := try("alice-has-a-password", "10.0.0.2"); c != 303 {
		t.Fatalf("from elsewhere: %d", c)
	}
	now := s.f.admin.now()
	s.f.admin.now = func() time.Time { return now.Add(6 * time.Minute) }
	if c := try("alice-has-a-password", "10.0.0.1"); c != 303 {
		t.Fatalf("after waiting: %d", c)
	}
	// Signing in, over and over, uses nothing up.
	for i := 0; i < 30; i++ {
		if c := try("alice-has-a-password", "10.0.0.3"); c != 303 {
			t.Fatalf("signing in, time %d: %d", i, c)
		}
	}
	if rec := s.do("POST", "/account/sign-in", url.Values{"name": {"alice"}, "password": {"alice-has-a-password"}},
		func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }); rec.Code != 403 {
		t.Errorf("from another site: %d", rec.Code)
	}
}

func TestOnlyApacheNamesWhoCalls(t *testing.T) {
	s := newSite(t, "alice", "bob")
	s.password("alice")
	s.signIn("account", "alice", "alice-has-a-password", "")
	call := func(r *http.Request) { r.Header.Set(actionHeader, "1") }
	// A cookie does nothing where Slate calls, and Apache's name nothing on a page.
	if rec := s.do("POST", "/account/api/people", nil, call); rec.Code != 403 {
		t.Errorf("an action with only a cookie: %d", rec.Code)
	}
	delete(s.jar, "slate_account")
	s.basic = "bob"
	s.want(s.do("GET", "/account/", nil), 303, "/account/sign-in")
	s.basic = "admin"
	s.want(s.do("GET", "/admin/", nil), 303, "/admin/sign-in")
}

func TestSignUp(t *testing.T) {
	s := newSite(t, "alice")
	form := func(name, pw, again string) url.Values {
		return url.Values{"name": {name}, "password": {pw}, "again": {again}}
	}
	good := "twelve or more"
	if rec := s.do("GET", "/account/sign-in", nil); strings.Contains(rec.Body.String(), "sign-up") {
		t.Error("the sign-in page offers it while it is off")
	}
	if rec := s.do("POST", "/account/sign-up", form("carol", good, good)); rec.Code != 403 || find(s.f.users(t), "carol") >= 0 {
		t.Fatalf("while it is off: %d", rec.Code)
	}
	if err := s.f.admin.SignUp("carol", good); !isRefusal(err) {
		t.Fatalf("SignUp while it is off: %v", err)
	}

	s.signIn("admin", "admin", "the-admin-password", "")
	tok, _ := (&web{env: s.f.env}).token()
	s.want(s.do("POST", "/admin/sign-up", url.Values{"token": {tok}, "open": {"on"}}), 303, "/admin/server#accounts")
	if rec := s.do("GET", "/account/sign-in", nil); !strings.Contains(rec.Body.String(), "/account/sign-up") {
		t.Error("the sign-in page does not offer it")
	}

	// Somebody's folder with no sign-in is theirs, whoever asks for the name.
	os.MkdirAll(filepath.Join(s.f.env.vaultOf("dave"), "Private"), 0o755)
	for _, c := range []struct{ name, pw, again, says string }{
		{"alice", good, good, "taken"}, {"dave", good, good, "taken"}, {"admin", good, good, "kept"},
		{"a b", good, good, "not a valid"}, {"carol", "short", "short", "at least 12"}, {"carol", good, "different one", "not the same"},
	} {
		rec := s.do("POST", "/account/sign-up", form(c.name, c.pw, c.again))
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), c.says) {
			t.Errorf("%s: %d, lacks %q", c.name, rec.Code, c.says)
		}
	}
	if len(s.f.users(t)) != 1 {
		t.Fatalf("users: %v", s.f.users(t))
	}
	s.want(s.do("POST", "/account/sign-up", form("Carol", good, good)), 303, "/account/welcome")
	if rec := s.do("GET", "/account/welcome", nil); rec.Code != 200 || !strings.Contains(rec.Body.String(), "Your account is ready") {
		t.Fatalf("welcome: %d", rec.Code)
	}
	for i := 0; i < 12; i++ {
		s.do("POST", "/account/sign-up", form("alice", good, good))
	}
	if rec := s.do("POST", "/account/sign-up", form("erin", good, good)); rec.Code != 429 {
		t.Errorf("after a dozen: %d", rec.Code)
	}
}

func TestDevices(t *testing.T) {
	s := newSite(t, "alice", "bob")
	check := func(user, body string) int {
		s.basic = user
		r := s.do("POST", "/account/api/device", nil, func(r *http.Request) {
			*r = *httptest.NewRequest("POST", testOrigin+"/account/api/device", strings.NewReader(body))
			r.Header.Set("Origin", testOrigin)
			r.Header.Set(actionHeader, "1")
		})
		return r.Code
	}
	if c := check("alice", `{"id":"phone1","name":"Alice’s \u202e iPhone\n","platform":"iPhone","app":true,"build":"abc"}`); c != 200 {
		t.Fatalf("check in: %d", c)
	}
	for _, bad := range []string{`{"id":"../x","name":"x"}`, `{"name":"x"}`} {
		if c := check("alice", bad); c != 400 {
			t.Errorf("%s: %d", bad, c)
		}
	}
	// One from an older Slate, one that is both, and things that are not records.
	dir := filepath.Join(s.f.env.vaultOf("alice"), ".backstage", "devices")
	os.MkdirAll(dir, 0o755)
	rec := func(name, device string, at int64) {
		raw, _ := json.Marshal(map[string]any{"id": "x", "name": device, "updatedAt": at, "writes": map[string]int{}})
		os.WriteFile(filepath.Join(dir, name), raw, 0o644)
	}
	rec("old1.json", "Old Mac", s.f.admin.now().Add(-time.Hour).UnixMilli())
	rec("phone1.json", "Stale name", 5)
	os.WriteFile(filepath.Join(dir, "junk.json"), []byte("{"), 0o644)
	os.WriteFile(filepath.Join(s.f.env.ConfigDir, "x"), []byte(`{"name":"SECRET","updatedAt":5}`), 0o600)
	os.Symlink(filepath.Join(s.f.env.ConfigDir, "x"), filepath.Join(dir, "link.json"))

	rows, err := s.f.admin.Devices("alice")
	if err != nil || len(rows) != 2 || rows[0].Name != "Alice’s iPhone" || rows[0].Older || rows[1].Name != "Old Mac" || !rows[1].Older {
		t.Fatalf("devices: %+v, %v", rows, err)
	}
	if rows, _ := s.f.admin.Devices("bob"); len(rows) != 0 {
		t.Fatalf("bob has %v", rows)
	}
	if err := s.f.admin.ForgetDevice("bob", "phone1"); !isRefusal(err) {
		t.Errorf("bob took alice's off: %v", err)
	}
	for _, id := range []string{"phone1", "old1"} {
		if err := s.f.admin.ForgetDevice("alice", id); err != nil {
			t.Fatal(err)
		}
	}
	if rows, _ := s.f.admin.Devices("alice"); len(rows) != 0 {
		t.Fatalf("after taking both off: %+v", rows)
	}
	now := s.f.admin.now()
	s.f.admin.now = func() time.Time { return now.Add(time.Minute) }
	check("alice", `{"id":"phone1","name":"Phone"}`)
	if rows, _ := s.f.admin.Devices("alice"); len(rows) != 1 || rows[0].Name != "Phone" {
		t.Fatalf("after it synced again: %+v", rows)
	}
	for i := 0; i < maxDevices+5; i++ {
		s.f.admin.CheckIn("alice", "d"+strings.Repeat("x", i), device{Name: "n"})
	}
	if all, _ := readDevices(s.f.env.devicesFile()); len(all["alice"]) != maxDevices {
		t.Errorf("%d kept", len(all["alice"]))
	}
	if _, err := s.f.admin.RemoveUser("alice"); err != nil {
		t.Fatal(err)
	}
	if all, _ := readDevices(s.f.env.devicesFile()); all["alice"] != nil {
		t.Error("a removed user's devices stayed")
	}
}

func TestOneAddress(t *testing.T) {
	s := newSite(t, "alice")
	s.password("alice")
	lan := func(r *http.Request) {
		r.Host = "umbrel.local:1124"
		r.Header.Set("Origin", "http://umbrel.local:1124")
	}
	if rec := s.do("GET", "/account/sign-in", nil, lan); rec.Code != 200 {
		t.Fatalf("not enforced: %d", rec.Code)
	}
	s.enforced = testOrigin
	s.want(s.do("GET", "/admin/user?name=alice", nil, lan), 302, testOrigin+"/account/arrive?to=%2Fadmin%2Fuser%3Fname%3Dalice")
	s.want(s.do("GET", "/account/elsewhere", nil, lan), 302, testOrigin+"/account/arrive?to=%2F")
	if rec := s.do("POST", "/account/sign-in", url.Values{"name": {"alice"}, "password": {"alice-has-a-password"}}, lan); rec.Code != 403 || len(s.jar) != 0 {
		t.Errorf("signing in elsewhere: %d", rec.Code)
	}
	s.want(s.do("GET", "/account/arrive?to=%2Fadmin%2Fuser%3Fname%3Dalice", nil), 302, "/admin/user?name=alice")
	for _, bad := range []string{"//evil.example", "https://evil.example", "/\\evil.example", ""} {
		s.want(s.do("GET", "/account/arrive?to="+url.QueryEscape(bad), nil), 302, "/")
	}
	// A proxy that hides the address: an answer, not a loop.
	if rec := s.do("GET", "/account/arrive?to=%2F", nil, lan); rec.Code != 502 || !strings.Contains(rec.Body.String(), "SLATE_URL_ENFORCE=off") {
		t.Errorf("a proxy that hides the address: %d", rec.Code)
	}
	for _, h := range []string{"NOTES.example.com", "notes.example.com:443"} {
		if rec := s.do("GET", "/account/sign-in", nil, func(r *http.Request) { r.Host = h }); rec.Code != 200 {
			t.Errorf("%s: %d", h, rec.Code)
		}
	}
	// What a Slate installed from there still needs.
	rec := s.do("GET", "/account/server", nil, lan)
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"signUp":false,"slate":1,"url":"https://notes.example.com"}` {
		t.Errorf("server: %d %s", rec.Code, rec.Body)
	}
	s.basic = "alice"
	rec = s.do("POST", "/account/api/people", nil, func(r *http.Request) {
		*r = *httptest.NewRequest("POST", "http://umbrel.local:1124/account/api/people", strings.NewReader("{}"))
		r.Header.Set("Origin", "http://umbrel.local:1124")
		r.Header.Set(actionHeader, "1")
	})
	if rec.Code != 200 {
		t.Errorf("an action from there: %d", rec.Code)
	}
}

func TestEnforcedURL(t *testing.T) {
	for _, c := range []struct{ url, enforce, want string }{
		{"", "", ""}, {"https://Notes.example.com:443/", "", "https://notes.example.com"}, {"https://notes.example.com", "off", ""},
		{"http://192.168.1.2:8390", "", "http://192.168.1.2:8390"}, {"https://nötes.example", "", ""},
	} {
		t.Setenv("SLATE_URL", c.url)
		t.Setenv("SLATE_URL_ENFORCE", c.enforce)
		if got := enforcedURL(); got != c.want {
			t.Errorf("%q, %q: %q, want %q", c.url, c.enforce, got, c.want)
		}
	}
}
