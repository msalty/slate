package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/mail"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

// A user's own details, all optional, are in /config/profiles.json. The user
// sets them, or the admin does. The name is seen by the people they share a
// folder with, as their photo is; the email address only by them and the admin.
//
// Nothing signs in with these, or sends to them: the user name stays the only
// name that means anything to the server.

type profile struct {
	First string `json:"first,omitempty"`
	Last  string `json:"last,omitempty"`
	Email string `json:"email,omitempty"`
}

// Full is the user's name, or empty.
func (p profile) Full() string { return strings.TrimSpace(p.First + " " + p.Last) }

type profileFile struct {
	Version int                `json:"version"`
	Users   map[string]profile `json:"users"`
}

const (
	maxPersonName = 64
	maxEmail      = 254
)

func (e Env) profilesFile() string { return filepath.Join(e.ConfigDir, "profiles.json") }

// cleanPersonName tidies the spaces in one part of a name, and refuses what
// would not show as it is: control characters, and those that turn the
// direction of the text around them. The two joiners are part of some names.
func cleanPersonName(what, s string) (string, error) {
	s = strings.Join(strings.Fields(s), " ")
	if utf8.RuneCountInString(s) > maxPersonName {
		return "", refuse("That %s is too long: use up to %d characters.", what, maxPersonName)
	}
	for _, r := range s {
		if r == utf8.RuneError || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) && r != '\u200c' && r != '\u200d' {
			return "", refuse("That %s has a character in it that cannot be shown.", what)
		}
	}
	return s, nil
}

func (p profile) clean() (profile, error) {
	var err error
	if p.First, err = cleanPersonName("first name", p.First); err != nil {
		return p, err
	}
	if p.Last, err = cleanPersonName("last name", p.Last); err != nil {
		return p, err
	}
	p.Email = strings.TrimSpace(p.Email)
	if p.Email != "" {
		a, err := mail.ParseAddress(p.Email)
		if err != nil || a.Address != p.Email || len(p.Email) > maxEmail {
			return p, refuse("That is not an email address.")
		}
	}
	return p, nil
}

func readProfiles(path string) (map[string]profile, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return map[string]profile{}, nil
	}
	if err != nil {
		return nil, err
	}
	var f profileFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if f.Version != 1 {
		return nil, fmt.Errorf("%s is version %d, which this slate-admin does not know", path, f.Version)
	}
	if f.Users == nil {
		f.Users = map[string]profile{}
	}
	return f.Users, nil
}

// SetProfile replaces a user's details. Empty ones are not kept.
func (a *Admin) SetProfile(name string, p profile) error {
	p, err := p.clean()
	if err != nil {
		return err
	}
	return a.locked(func() error {
		users, err := readUsers(a.env.usersFile())
		if err != nil {
			return err
		}
		if err := requireUser(users, name); err != nil {
			return err
		}
		return a.writeProfile(name, p)
	})
}

// writeProfile is called with the lock held.
func (a *Admin) writeProfile(name string, p profile) error {
	all, err := readProfiles(a.env.profilesFile())
	if err != nil {
		return err
	}
	if all[name] == p {
		return nil
	}
	if p == (profile{}) {
		delete(all, name)
	} else {
		all[name] = p
	}
	raw, err := json.MarshalIndent(profileFile{1, all}, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(a.env.profilesFile(), append(raw, '\n'), 0o600)
}

/* --------------------------------------------------------------- the pages */

// profiles are the details this page may show, by user: on /account/, the
// signed-in user's own, and the names of those in a folder with them. A page
// works without them, so a file that cannot be read is only logged.
func (w *web) profiles() map[string]profile {
	all, err := readProfiles(w.env.profilesFile())
	if err != nil {
		log.Printf("slate-admin: %v", err)
		return nil
	}
	if len(all) == 0 {
		return nil
	}
	may := w.maySee()
	out := map[string]profile{}
	for name, p := range all {
		if !may(name) {
			continue
		}
		if w.account && name != w.me {
			p.Email = ""
		}
		out[name] = p
	}
	return out
}

func profileIn(r *http.Request) profile {
	return profile{First: r.PostFormValue("first"), Last: r.PostFormValue("last"), Email: r.PostFormValue("email")}
}

// postProfile is the same form on both portals.
func (w *web) postProfile(rw http.ResponseWriter, r *http.Request, name, back string) {
	if err := w.admin.SetProfile(name, profileIn(r)); err != nil {
		w.refused(rw, r, err)
		return
	}
	seeOther(rw, r, back)
}
