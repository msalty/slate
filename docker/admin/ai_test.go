package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
)

const testKey = "sk-very-secret"

func relayProfile(name string) aiProfile {
	return aiProfile{Name: name, Provider: "custom", Mode: aiRelay, URL: "http://192.168.1.20:11434", Key: testKey, Text: "small", Vision: "seer"}
}

func (f *fixture) ai(t *testing.T) *aiState {
	t.Helper()
	s, err := readAI(f.env.aiFile())
	must(t, err)
	return s
}

func (f *fixture) offer(t *testing.T, who string) map[string]any {
	t.Helper()
	h, _ := f.as(who)
	r := httptest.NewRequest("POST", "/account/api/ai", strings.NewReader("{}"))
	r.Header.Set("Origin", testOrigin)
	r.Host = strings.TrimPrefix(strings.TrimPrefix(testOrigin, "https://"), "http://")
	r.Header.Set(actionHeader, "1")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	var got struct {
		OK bool           `json:"ok"`
		AI map[string]any `json:"ai"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || !got.OK || rec.Code != 200 {
		t.Fatalf("%s: %d %s", who, rec.Code, rec.Body)
	}
	return got.AI
}

func TestCleanAIProfile(t *testing.T) {
	with := func(change func(p *aiProfile)) aiProfile {
		p := relayProfile("Home")
		change(&p)
		return p
	}
	for raw, want := range map[string]string{
		"http://192.168.1.20:11434":   "http://192.168.1.20:11434/v1",
		"http://192.168.1.20:11434/":  "http://192.168.1.20:11434/v1",
		" https://a.example/openai/ ": "https://a.example/openai",
	} {
		p := with(func(p *aiProfile) { p.URL = raw })
		if err := p.clean(); err != nil || p.URL != want || p.Context != defaultContext {
			t.Errorf("%q: %q %v", raw, p.URL, err)
		}
	}
	g := with(func(p *aiProfile) { p.Provider, p.URL, p.Text = "gemini", "", "models/gemini-x" })
	if err := g.clean(); err != nil || g.URL != providerOf("gemini").URL || g.Text != "gemini-x" {
		t.Errorf("%+v %v", g, err)
	}
	// On each device itself is a fine place for a direct one.
	d := with(func(p *aiProfile) { p.Mode, p.URL = aiDirect, "http://localhost:11434" })
	must(t, d.clean())

	for what, change := range map[string]func(p *aiProfile){
		"no name":        func(p *aiProfile) { p.Name = " " },
		"provider":       func(p *aiProfile) { p.Provider = "x" },
		"mode":           func(p *aiProfile) { p.Mode = "" },
		"no address":     func(p *aiProfile) { p.URL = "" },
		"scheme":         func(p *aiProfile) { p.URL = "file:///etc/passwd" },
		"no scheme":      func(p *aiProfile) { p.URL = "localhost:11434" },
		"password":       func(p *aiProfile) { p.URL = "http://a:b@c.example" },
		"query":          func(p *aiProfile) { p.URL = "http://c.example/?a=b" },
		"localhost":      func(p *aiProfile) { p.URL = "http://localhost:11434" },
		"loopback":       func(p *aiProfile) { p.URL = "http://127.0.0.2:1" },
		"loopback 6":     func(p *aiProfile) { p.URL = "http://[::1]:1" },
		"mapped":         func(p *aiProfile) { p.URL = "http://[::ffff:127.0.0.1]:1" },
		"every address":  func(p *aiProfile) { p.URL = "http://0.0.0.0:1" },
		"key with break": func(p *aiProfile) { p.Key = "a\r\nX: y" },
		"key with space": func(p *aiProfile) { p.Key = "a b" },
		"no key":         func(p *aiProfile) { p.Provider, p.Key = "openai", "" },
		"no model":       func(p *aiProfile) { p.Text, p.Vision = "", "" },
		"model":          func(p *aiProfile) { p.Text = "a b" },
		"context":        func(p *aiProfile) { p.Context = 5 },
	} {
		p := with(change)
		if err := p.clean(); !isRefusal(err) {
			t.Errorf("%s: %v", what, err)
		}
	}
}

func TestAIProfiles(t *testing.T) {
	f, w, tok := newTestWeb(t)
	for _, u := range []string{"alice", "bob"} {
		f.admin.AddUser(u, "")
	}
	if f.offer(t, "alice") != nil {
		t.Error("something is offered with no profiles")
	}
	home, err := f.admin.SaveAI(relayProfile("Home"), false, false)
	must(t, err)
	if f.offer(t, "alice") != nil {
		t.Error("a profile that is not the default is offered")
	}
	direct := relayProfile("Paid")
	direct.Mode = aiDirect
	paid, err := f.admin.SaveAI(direct, false, true)
	must(t, err)
	must(t, f.admin.GiveAI("bob", home))

	// A direct one carries what a device needs; a relayed one neither key nor address.
	if o := f.offer(t, "alice"); o["name"] != "Paid" || o["apiKey"] != testKey || o["baseUrl"] != "http://192.168.1.20:11434/v1" {
		t.Errorf("%v", o)
	}
	o := f.offer(t, "bob")
	if s := fmt.Sprint(o); o["name"] != "Home" || o["path"] != "/account/ai/openai" || strings.Contains(s, testKey) || strings.Contains(s, "192.168") {
		t.Errorf("%v", o)
	}
	if fi, err := os.Stat(f.env.aiFile()); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("%v %v", fi, err)
	}

	// No page shows the key.
	alice, _ := f.as("alice")
	for path, want := range map[string]string{"/admin/ai": "Paid", "/admin/ai/new": "New AI profile", "/admin/ai/profile?id=" + paid: "Remove the key",
		"/admin/ai/remove?id=" + paid: "have its key", "/admin/user?name=bob": `value="` + home + `" selected`} {
		if b := get(w, path).Body.String(); !strings.Contains(b, want) || !strings.Contains(b, "</html>") || strings.Contains(b, testKey) {
			t.Errorf("%s lacks %q, was cut short, or shows the key", path, want)
		}
	}
	if b := get(alice, "/account/device").Body.String(); !strings.Contains(b, "<b>Paid</b>") || strings.Contains(b, testKey) || !strings.Contains(b, "</html>") {
		t.Error("her page does not name it, or shows the key")
	}

	// Saving again keeps the key, but never for another server.
	form := func(more url.Values) url.Values {
		v := url.Values{"token": {tok}, "id": {home}, "profile": {"Home"}, "provider": {"custom"}, "mode": {"relay"},
			"url": {"http://192.168.1.20:11434/v1"}, "text": {"tiny"}, "context": {"8000"}}
		for k := range more {
			v[k] = more[k]
		}
		return v
	}
	if rec := post(w, "/admin/ai/save", form(nil), testOrigin); rec.Code != 303 || f.ai(t).find(home).Key != testKey || f.ai(t).find(home).Text != "tiny" {
		t.Errorf("%d %s", rec.Code, rec.Body)
	}
	for what, more := range map[string]url.Values{"another server": {"url": {"http://evil.example/v1"}}, "a taken name": {"profile": {"paid"}},
		"an unknown id": {"id": {"000000000000"}}, "no number": {"context": {"x"}}} {
		if rec := post(w, "/admin/ai/save", form(more), testOrigin); rec.Code != 400 {
			t.Errorf("%s: %d", what, rec.Code)
		}
	}
	post(w, "/admin/ai/save", form(url.Values{"dropkey": {"1"}}), testOrigin)
	if f.ai(t).find(home).Key != "" {
		t.Error("the key is still there")
	}
	for _, action := range []string{"save", "test", "remove", "give"} {
		if rec := post(w, "/admin/ai/"+action, url.Values{"id": {home}}, testOrigin); rec.Code != 403 {
			t.Errorf("%s without a token: %d", action, rec.Code)
		}
	}

	post(w, "/admin/ai/give", url.Values{"token": {tok}, "name": {"alice"}, "ai": {"none"}}, testOrigin)
	if f.offer(t, "alice") != nil {
		t.Error("none is not none")
	}
	if rec := post(w, "/admin/ai/give", url.Values{"token": {tok}, "name": {"alice"}, "ai": {"nope"}}, testOrigin); rec.Code != 400 {
		t.Errorf("an unknown profile: %d", rec.Code)
	}
	// Removed, whoever had it by name gets nothing, not the default.
	must(t, f.admin.RemoveAI(home))
	if f.offer(t, "bob") != nil {
		t.Error("bob was moved to the default")
	}
	// Whoever has the name next is somebody else.
	f.admin.RemoveUser("alice")
	f.admin.AddUser("alice", "")
	if f.offer(t, "alice") == nil {
		t.Error("the new alice has the old one's choice")
	}

	os.WriteFile(f.env.aiFile(), []byte(`{"key":"`+testKey), 0o600)
	if _, err := readAI(f.env.aiFile()); err == nil || strings.Contains(err.Error(), testKey) {
		t.Errorf("%v", err)
	}
	if rec := get(alice, "/account/device"); rec.Code != 200 {
		t.Error("the device page needs the file")
	}
}

// relayTo sends every connection the relay makes to one test server, so that a
// profile can have the kind of address the form accepts.
func relayTo(t *testing.T, up *httptest.Server) {
	old := aiClient.Transport
	aiClient.Transport = &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", up.Listener.Addr().String())
	}, DisableKeepAlives: true}
	t.Cleanup(func() { aiClient.Transport = old })
}

func TestRelay(t *testing.T) {
	var got *http.Request
	var sent map[string]any
	status, reply := 200, `{"ok":1}`
	up := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		got, sent = r, nil
		json.NewDecoder(r.Body).Decode(&sent)
		rw.Header().Set("Content-Type", "text/html")
		rw.Header().Set("Set-Cookie", "a=b")
		rw.Header().Set("Location", "http://elsewhere.example/")
		rw.WriteHeader(status)
		io.WriteString(rw, reply)
	}))
	defer up.Close()
	relayTo(t, up)
	f, _, _ := newTestWeb(t)
	f.admin.AddUser("alice", "")
	f.admin.AddUser("bob", "")
	id, err := f.admin.SaveAI(relayProfile("Home"), false, false)
	must(t, err)
	must(t, f.admin.GiveAI("alice", id))
	set := func(change func(p *aiProfile)) {
		t.Helper()
		p := relayProfile("Home")
		p.ID = id
		change(&p)
		_, err := f.admin.SaveAI(p, p.Key == "", false)
		must(t, err)
	}

	send := func(who, call, body string, change func(r *http.Request)) *httptest.ResponseRecorder {
		h, _ := f.as(who)
		r := httptest.NewRequest("POST", "/account/ai/"+call, strings.NewReader(body))
		r.Header.Set("Origin", testOrigin)
		r.Host = strings.TrimPrefix(strings.TrimPrefix(testOrigin, "https://"), "http://")
		r.Header.Set(actionHeader, "1")
		r.Header.Set("Authorization", "Basic YWxpY2U6cGFzcw==")
		r.Header.Set("Cookie", "c=d")
		r.Header.Set("X-Forwarded-For", "203.0.113.9")
		if change != nil {
			change(r)
		}
		got = nil
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec
	}
	const chat = "openai/chat/completions"
	const text = `{"model":"dearest","n":50,"tools":[],"temperature":0.2,"stream":true,"messages":[{"role":"user","content":"hi"}]}`
	const picture = `{"messages":[{"role":"user","content":[{"type":"text","text":"what"},{"type":"image_url","image_url":{"url":"data:"}}]}]}`

	rec := send("alice", chat, text, nil)
	if rec.Code != 200 || rec.Body.String() != reply || got == nil {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if got.URL.Path != "/v1/chat/completions" || got.Header.Get("Authorization") != "Bearer "+testKey {
		t.Errorf("%s %v", got.URL, got.Header)
	}
	for _, h := range []string{"Cookie", "Origin", "Referer", "X-Forwarded-For", actionHeader} {
		if v := got.Header.Get(h); v != "" {
			t.Errorf("the provider is sent %s: %s", h, v)
		}
	}
	if sent["model"] != "small" || sent["n"] != nil || sent["tools"] != nil || sent["stream"] != true || sent["temperature"] != 0.2 {
		t.Errorf("%v", sent)
	}
	if c := rec.Header().Get("Content-Type"); !strings.HasPrefix(c, "text/plain") || rec.Header().Get("Set-Cookie") != "" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("%v", rec.Header())
	}
	if send("alice", chat, picture, nil); sent["model"] != "seer" {
		t.Errorf("a picture went to %v", sent["model"])
	}

	refused := func(what string, rec *httptest.ResponseRecorder, code int) {
		t.Helper()
		if rec.Code != code || got != nil || !strings.Contains(rec.Body.String(), `"message"`) {
			t.Errorf("%s: %d %s, reached the provider: %v", what, rec.Code, rec.Body, got != nil)
		}
	}
	refused("someone without it", send("bob", chat, text, nil), 403)
	refused("another site", send("alice", chat, text, func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }), 403)
	refused("no action header", send("alice", chat, text, func(r *http.Request) { r.Header.Del(actionHeader) }), 403)
	refused("a GET", send("alice", chat, "", func(r *http.Request) { r.Method = "GET" }), 405)
	for _, call := range []string{"openai/files", "openai/chat/completions/x", "openai/../v1/files", "gemini/models/x:countTokens", "gemini/models/a/b:generateContent"} {
		refused(call, send("alice", call, text, nil), 404)
	}
	refused("the other protocol", send("alice", "gemini/models/x:generateContent", text, nil), 409)
	refused("not JSON", send("alice", chat, "x", nil), 400)
	refused("null", send("alice", chat, "null", nil), 400)
	refused("too large", send("alice", chat, `{"messages":"`+strings.Repeat("a", maxRelayBody)+`"}`, nil), 413)

	// What the provider refuses is not a wrong password here, and its words on
	// the key stay here. A redirect is not followed. The rest is passed on.
	reply = `{"error":{"message":"bad key ` + testKey + `"}}`
	for upstream, want := range map[int]int{401: 502, 403: 502, 302: 502, 429: 429, 500: 500} {
		status = upstream
		rec := send("alice", chat, text, nil)
		if rec.Code != want || rec.Header().Get("Location") != "" || want == 502 && strings.Contains(rec.Body.String(), testKey) {
			t.Errorf("%d: %d %s", upstream, rec.Code, rec.Body)
		}
	}

	status, reply = 200, `{}`
	set(func(p *aiProfile) { p.Vision = "" })
	refused("a picture with no model for it", send("alice", chat, picture, nil), 400)
	set(func(p *aiProfile) { p.Key = "" })
	if send("alice", chat, text, nil); got.Header.Get("Authorization") != "" {
		t.Error("with no key, her own password was sent on")
	}
	set(func(p *aiProfile) { p.Provider, p.URL = "gemini", "http://gemini.example/v1beta" })
	send("alice", "gemini/models/dearest:streamGenerateContent", `{"contents":[{"parts":[{"text":"hi"}]}],"tools":[1]}`, nil)
	if got.URL.String() != "/v1beta/models/small:streamGenerateContent?alt=sse" || got.Header.Get("X-Goog-Api-Key") != testKey || sent["tools"] != nil {
		t.Errorf("%s %v %v", got.URL, got.Header, sent)
	}
	send("alice", "gemini/models/x:generateContent", `{"contents":[{"parts":[{"text":"hi"},{"inlineData":{}}]}]}`, nil)
	if got.URL.String() != "/v1beta/models/seer:generateContent" {
		t.Errorf("%s", got.URL)
	}
	set(func(p *aiProfile) { p.Mode = aiDirect })
	refused("a direct one", send("alice", chat, text, nil), 409)
}

func TestTestAI(t *testing.T) {
	status, reply := 200, ""
	up := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		rw.WriteHeader(status)
		io.WriteString(rw, reply)
	}))
	defer up.Close()
	relayTo(t, up)
	p := relayProfile("Home")
	must(t, p.clean())
	for _, c := range []struct {
		status int
		reply  string
		ok     bool
		says   string
	}{
		{200, `{"data":[{"id":"small:latest"},{"id":"seer"}]}`, true, "Connected"},
		{200, `{"data":[{"id":"other"}]}`, false, "does not list small or seer. It has: other"},
		{200, `<html>`, false, "/v1"},
		{401, testKey, false, "refused the key"},
		{404, ``, false, "404"},
	} {
		status, reply = c.status, c.reply
		if r := testAI(context.Background(), &p); r.OK != c.ok || !strings.Contains(r.Message, c.says) || strings.Contains(r.Message, testKey) {
			t.Errorf("%d %s: %+v", c.status, c.reply, r)
		}
	}
}
