package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// AI profiles are in /config/ai-profiles.json: a provider, its address, a key
// and the models to use, set up once by the admin for everyone they choose.
// See docs/ai-profiles.md. ai_relay.go passes the requests on.
//
// The file holds keys as they are, since the server has to use them. No page
// ever shows one again, and nothing logs one.

const (
	aiRelay  = "relay"  // requests go through this server, which keeps the key
	aiDirect = "direct" // each device is given the settings, key included
	aiNone   = "none"   // in Users: no AI for this one, whatever the default is

	defaultContext = 16000
	maxAIKey       = 1024
	maxAIModel     = 200
)

type aiProvider struct {
	ID, Label, URL string
	NeedsKey       bool
}

// aiProviders are the ones Slate knows (src/core/llm.ts), in its order and
// under its names.
var aiProviders = []aiProvider{
	{"ollama", "Ollama", "", false},
	{"lmstudio", "LM Studio", "", false},
	{"openai", "OpenAI", "https://api.openai.com/v1", true},
	{"gemini", "Google Gemini", "https://generativelanguage.googleapis.com/v1beta", true},
	{"custom", "Custom (OpenAI-compatible)", "", false},
}

func providerOf(id string) *aiProvider {
	for i := range aiProviders {
		if aiProviders[i].ID == id {
			return &aiProviders[i]
		}
	}
	return nil
}

type aiProfile struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Provider string `json:"provider"`
	Mode     string `json:"mode"`
	URL      string `json:"url"`
	Key      string `json:"key,omitempty"`
	Text     string `json:"textModel,omitempty"`
	Vision   string `json:"visionModel,omitempty"`
	Context  int    `json:"contextTokens"`
}

// The pages are given aiView, never this, so a template cannot show the key.

func (p *aiProfile) protocol() string {
	if p.Provider == "gemini" {
		return "gemini"
	}
	return "openai"
}

// textModel is what answers for text: the vision model when there is no other,
// as in Slate.
func (p *aiProfile) textModel() string {
	if p.Text != "" {
		return p.Text
	}
	return p.Vision
}

type aiState struct {
	Version  int               `json:"version"`
	Profiles []*aiProfile      `json:"profiles"`
	Default  string            `json:"default,omitempty"`
	Users    map[string]string `json:"users,omitempty"` // those not on the default: a profile's id, or "none"
}

func (e Env) aiFile() string { return filepath.Join(e.ConfigDir, "ai-profiles.json") }

func (s *aiState) find(id string) *aiProfile {
	for _, p := range s.Profiles {
		if p.ID == id {
			return p
		}
	}
	return nil
}

// of gives the profile a user has, or nil.
func (s *aiState) of(user string) *aiProfile {
	if id, set := s.Users[user]; set {
		return s.find(id) // nothing is called "none"
	}
	return s.find(s.Default)
}

var aiIDRE = regexp.MustCompile(`^[0-9a-f]{12}$`)

func readAI(path string) (*aiState, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return &aiState{Version: 1, Users: map[string]string{}}, nil
	}
	if err != nil {
		return nil, err
	}
	var s aiState
	if err := json.Unmarshal(raw, &s); err != nil {
		// Not the error itself, which can quote what it stumbled on.
		return nil, fmt.Errorf("%s is not valid JSON", path)
	}
	if s.Version != 1 {
		return nil, fmt.Errorf("%s is version %d, which this slate-admin does not know", path, s.Version)
	}
	if s.Users == nil {
		s.Users = map[string]string{}
	}
	// A file edited by hand is held to the same rules as the form.
	for _, p := range s.Profiles {
		if p == nil || !aiIDRE.MatchString(p.ID) {
			return nil, fmt.Errorf("%s has a profile with a bad id", path)
		}
		if err := p.clean(); err != nil {
			return nil, fmt.Errorf("%s: the profile %s: %w", path, p.ID, err)
		}
	}
	return &s, nil
}

func (a *Admin) changeAI(change func(s *aiState) error) error {
	return a.locked(func() error { return a.changeAILocked(change) })
}

func (a *Admin) changeAILocked(change func(s *aiState) error) error {
	s, err := readAI(a.env.aiFile())
	if err != nil {
		return err
	}
	if err := change(s); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(a.env.aiFile(), append(raw, '\n'), 0o600)
}

/* ------------------------------------------------------- what may be saved */

func cleanModel(what, s string) (string, error) {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) > maxAIModel {
		return "", refuse("That %s is too long.", what)
	}
	for _, r := range s {
		if r == utf8.RuneError || unicode.IsControl(r) || unicode.IsSpace(r) {
			return "", refuse("That %s has a space or a character in it that cannot be part of a name.", what)
		}
	}
	return s, nil
}

// onlyHere reports whether a host means the machine asking, which for a relay
// is the container and never what somebody meant.
func onlyHere(host string) bool {
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && (ip.Unmap().IsLoopback() || ip.Unmap().IsUnspecified())
}

func cleanAIURL(raw, mode string, gemini bool) (string, error) {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Hostname() == "" ||
		u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
		return "", refuse("The address must look like http://192.168.1.20:11434/v1 or https://api.example.com/v1.")
	}
	if u.User != nil {
		return "", refuse("Leave the name and password out of the address. A key goes in its own field.")
	}
	if mode == aiRelay && onlyHere(u.Hostname()) {
		return "", refuse("From here, %s is Slate's own container. Use the address of the machine the AI server runs on, such as http://192.168.1.20:11434.", u.Hostname())
	}
	if u.Path == "" && !gemini {
		u.Path = "/v1" // what people leave off, as in Slate
	}
	return u.String(), nil
}

func (p *aiProfile) clean() error {
	var err error
	if p.Name, err = cleanPersonName("name", p.Name); err != nil {
		return err
	}
	if p.Name == "" {
		return refuse("Give the profile a name.")
	}
	known := providerOf(p.Provider)
	if known == nil {
		return refuse("Choose a provider.")
	}
	if p.Mode != aiRelay && p.Mode != aiDirect {
		return refuse("Choose how devices connect.")
	}
	if p.URL == "" {
		p.URL = known.URL
	}
	if p.URL, err = cleanAIURL(p.URL, p.Mode, p.Provider == "gemini"); err != nil {
		return err
	}
	p.Key = strings.TrimSpace(p.Key)
	if len(p.Key) > maxAIKey || strings.ContainsFunc(p.Key, func(r rune) bool { return r <= ' ' || r > '~' }) {
		return refuse("That does not look like a key: it has a space or an unusual character in it, or is too long.")
	}
	if known.NeedsKey && p.Key == "" && p.Mode == aiRelay {
		return refuse("%s needs a key.", known.Label)
	}
	if p.Text, err = cleanModel("text model", p.Text); err != nil {
		return err
	}
	if p.Vision, err = cleanModel("vision model", p.Vision); err != nil {
		return err
	}
	if p.Provider == "gemini" {
		p.Text, p.Vision = strings.TrimPrefix(p.Text, "models/"), strings.TrimPrefix(p.Vision, "models/")
	}
	if p.Text == "" && p.Vision == "" {
		return refuse("Name at least one model.")
	}
	if p.Context == 0 {
		p.Context = defaultContext
	}
	if p.Context < 1000 || p.Context > 10_000_000 {
		return refuse("The context budget must be between 1000 and 10000000.")
	}
	return nil
}

/* -------------------------------------------------------------- the changes */

func unknownAI() error { return refuse("There is no such AI profile.") }

// SaveAI adds a profile, or replaces the one with its id. An empty key keeps
// the one that is there, unless dropKey.
func (a *Admin) SaveAI(p aiProfile, dropKey, isDefault bool) (id string, err error) {
	err = a.changeAI(func(s *aiState) error {
		var old *aiProfile
		if p.ID != "" {
			if old = s.find(p.ID); old == nil {
				return unknownAI()
			}
			if p.Key == "" && !dropKey {
				// A key is for one service. Kept across a change of address, it
				// would be sent to the new one.
				p.Key = old.Key
				if err := p.clean(); err != nil {
					return err
				}
				if old.Key != "" && hostOf(p.URL) != hostOf(old.URL) {
					return refuse("The address is a different server now, so enter its key, or tick Remove the key.")
				}
			}
		}
		if err := p.clean(); err != nil {
			return err
		}
		for _, other := range s.Profiles {
			if other.ID != p.ID && strings.EqualFold(other.Name, p.Name) {
				return refuse("There is already a profile called %s.", other.Name)
			}
		}
		if old == nil {
			raw := make([]byte, 6)
			if _, err := rand.Read(raw); err != nil {
				return err
			}
			p.ID = hex.EncodeToString(raw)
			s.Profiles = append(s.Profiles, &p)
		} else {
			*old = p
		}
		if isDefault {
			s.Default = p.ID
		} else if s.Default == p.ID {
			s.Default = ""
		}
		id = p.ID
		return nil
	})
	return id, err
}

func hostOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return u.Scheme + "://" + strings.ToLower(u.Host)
}

// RemoveAI removes a profile. Whoever was given it by name then has none,
// rather than moving to a default nobody chose for them.
func (a *Admin) RemoveAI(id string) error {
	return a.changeAI(func(s *aiState) error {
		if s.find(id) == nil {
			return unknownAI()
		}
		s.Profiles = slices.DeleteFunc(s.Profiles, func(p *aiProfile) bool { return p.ID == id })
		if s.Default == id {
			s.Default = ""
		}
		for user, has := range s.Users {
			if has == id {
				s.Users[user] = aiNone
			}
		}
		return nil
	})
}

// GiveAI sets which profile a user has: an id, "none", or "" for the default.
func (a *Admin) GiveAI(user, id string) error {
	return a.changeAI(func(s *aiState) error {
		users, err := readUsers(a.env.usersFile())
		if err != nil {
			return err
		}
		if err := requireUser(users, user); err != nil {
			return err
		}
		switch {
		case id == "":
			delete(s.Users, user)
		case id == aiNone || s.find(id) != nil:
			s.Users[user] = id
		default:
			return unknownAI()
		}
		return nil
	})
}

// dropAI forgets what a removed user had, with the lock held: whoever has the
// name next is somebody else.
func (a *Admin) dropAI(user string) error {
	s, err := readAI(a.env.aiFile())
	if err != nil {
		return err
	}
	if _, set := s.Users[user]; !set {
		return nil
	}
	return a.changeAILocked(func(s *aiState) error {
		delete(s.Users, user)
		return nil
	})
}

/* ------------------------------------------------------- what Slate is told */

// aiOffer is the answer to the action "ai": what a device needs to use the
// user's profile. The key and the address are in it only for a direct one.
func (w *web) aiOffer(me string) (any, error) {
	s, err := readAI(w.env.aiFile())
	if err != nil {
		return nil, err
	}
	p := s.of(me)
	if p == nil {
		return nil, nil
	}
	out := map[string]any{
		"name": p.Name, "mode": p.Mode, "provider": p.Provider,
		"textModel": p.Text, "visionModel": p.Vision, "contextTokens": p.Context,
	}
	if p.Mode == aiRelay {
		out["path"] = relayBase + p.protocol()
	} else {
		out["baseUrl"], out["apiKey"] = p.URL, p.Key
	}
	return out, nil
}

/* --------------------------------------------------------------- the pages */

// aiView is a profile as a page shows it.
type aiView struct {
	ID, Name, Provider, Label, Mode, URL, Text, Vision string
	Context                                            int
	HasKey, Default                                    bool
	Users                                              []string // who has it, by the default or by name
}

func (v aiView) Models() string {
	switch {
	case v.Text == "":
		return v.Vision
	case v.Vision == "" || v.Vision == v.Text:
		return v.Text
	}
	return v.Text + ", " + v.Vision
}

func (s *aiState) view(p *aiProfile, users []entry) aiView {
	v := aiView{ID: p.ID, Name: p.Name, Provider: p.Provider, Label: providerOf(p.Provider).Label, Mode: p.Mode,
		URL: p.URL, Text: p.Text, Vision: p.Vision, Context: p.Context, HasKey: p.Key != "", Default: s.Default == p.ID}
	for _, u := range users {
		if s.of(u.Name) == p {
			v.Users = append(v.Users, u.Name)
		}
	}
	sort.Strings(v.Users)
	return v
}

func (w *web) aiViews() ([]aiView, *aiState, error) {
	s, err := readAI(w.env.aiFile())
	if err != nil {
		return nil, nil, err
	}
	users, err := readUsers(w.env.usersFile())
	if err != nil {
		return nil, nil, err
	}
	var out []aiView
	for _, p := range s.Profiles {
		out = append(out, s.view(p, users))
	}
	sort.SliceStable(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out, s, nil
}

// aiData fills in the pages under /admin/ai.
func (w *web) aiData(path, id string, data map[string]any) (page string, err error) {
	views, _, err := w.aiViews()
	if err != nil {
		return "", err
	}
	data["Providers"] = aiProviders
	switch path {
	case "/admin/ai":
		data["AI"] = views
		return "ai", nil
	case "/admin/ai/new":
		data["P"] = aiView{Provider: "ollama", Mode: aiRelay, Context: defaultContext}
		return "ai-profile", nil
	}
	for _, v := range views {
		if v.ID == id {
			data["P"] = v
			if path == "/admin/ai/remove" {
				return "ai-remove", nil
			}
			return "ai-profile", nil
		}
	}
	return "", unknownAI()
}

// aiChoice is the select on a user's page.
type aiChoice struct {
	Profiles      []aiView
	Has, Fallback string // what is chosen for them, and the default's name
}

func (w *web) aiChoiceOf(user string) (aiChoice, error) {
	views, s, err := w.aiViews()
	if err != nil {
		return aiChoice{}, err
	}
	c := aiChoice{Profiles: views, Has: s.Users[user]}
	if d := s.find(s.Default); d != nil {
		c.Fallback = d.Name
	}
	return c, nil
}

func (w *web) adminAI(rw http.ResponseWriter, r *http.Request, action, tok string) {
	id := r.PostFormValue("id")
	switch action {
	case "save":
		context, err := strconv.Atoi(strings.TrimSpace(r.PostFormValue("context")))
		if err != nil {
			w.refused(rw, r, refuse("The context budget must be a number."))
			return
		}
		id, err = w.admin.SaveAI(aiProfile{
			ID: id, Name: r.PostFormValue("profile"), Provider: r.PostFormValue("provider"), Mode: r.PostFormValue("mode"),
			URL: strings.TrimSpace(r.PostFormValue("url")), Key: r.PostFormValue("key"),
			Text: r.PostFormValue("text"), Vision: r.PostFormValue("vision"), Context: context,
		}, r.PostFormValue("dropkey") != "", r.PostFormValue("default") != "")
		if err != nil {
			w.refused(rw, r, err)
			return
		}
		seeOther(rw, r, "/admin/ai/profile?id="+id)
	case "test":
		s, err := readAI(w.env.aiFile())
		if err != nil {
			w.fail(rw, err)
			return
		}
		p := s.find(id)
		if p == nil {
			w.refused(rw, r, unknownAI())
			return
		}
		data := map[string]any{"Token": tok, "Test": testAI(r.Context(), p)}
		page, err := w.aiData("/admin/ai/profile", id, data)
		if err != nil {
			w.refused(rw, r, err)
			return
		}
		w.page(rw, http.StatusOK, page, data)
	case "remove":
		if err := w.admin.RemoveAI(id); err != nil {
			w.refused(rw, r, err)
			return
		}
		seeOther(rw, r, "/admin/ai")
	case "give":
		user := r.PostFormValue("name")
		if err := w.admin.GiveAI(user, r.PostFormValue("ai")); err != nil {
			w.refused(rw, r, err)
			return
		}
		seeOther(rw, r, "/admin/user?name="+url.QueryEscape(user)+"#ai")
	default:
		http.NotFound(rw, r)
	}
}
