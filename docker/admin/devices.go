package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
)

// Which devices sync with a vault. Slate says so itself: after a sync it posts
// its name to /account/api/device, now and then, signed in as for the vault.
//
// A Slate from before that leaves a record in the vault once it has changed a
// note (.backstage/devices/, src/core/devices.ts). Those are read too, so that
// an older one is not missing from the list, only less exact.
//
// This is a list and not a lock: it is what each device says of itself, and
// taking one off it stops nothing. A new password does.

type device struct {
	Name     string    `json:"name"`
	Platform string    `json:"platform,omitempty"`
	App      bool      `json:"app,omitempty"` // installed, rather than in a browser tab
	Build    string    `json:"build,omitempty"`
	First    time.Time `json:"first,omitzero"`
	Seen     time.Time `json:"seen,omitzero"`
	// Taken off the list then; it is back once it has been seen since.
	Forgotten time.Time `json:"forgotten,omitzero"`
}

type deviceFile struct {
	Version int                          `json:"version"`
	Users   map[string]map[string]device `json:"users"`
}

// DeviceRow is a device as the pages list it.
type DeviceRow struct {
	ID string
	device
	Older bool // known only from its record in the vault: Seen is its last change
}

const maxDevices = 50

var deviceIDRE = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func (e Env) devicesFile() string { return filepath.Join(e.ConfigDir, "devices.json") }

func readDevices(path string) (map[string]map[string]device, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return map[string]map[string]device{}, nil
	}
	if err != nil {
		return nil, err
	}
	var f deviceFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if f.Version != 1 {
		return nil, fmt.Errorf("%s is version %d, which this slate-admin does not know", path, f.Version)
	}
	if f.Users == nil {
		f.Users = map[string]map[string]device{}
	}
	return f.Users, nil
}

func (a *Admin) changeDevices(user string, fn func(map[string]device)) error {
	return a.locked(func() error {
		// Removed while the request was on its way: nothing is kept for nobody.
		users, err := readUsers(a.env.usersFile())
		if err != nil {
			return err
		}
		if err := requireUser(users, user); err != nil {
			return err
		}
		return a.writeDevices(user, fn)
	})
}

// writeDevices is called with the lock held. A nil fn forgets the user.
func (a *Admin) writeDevices(user string, fn func(map[string]device)) error {
	all, err := readDevices(a.env.devicesFile())
	if err != nil {
		return err
	}
	mine := all[user]
	if fn == nil {
		if mine == nil {
			return nil
		}
		delete(all, user)
	} else {
		if mine == nil {
			mine = map[string]device{}
		}
		fn(mine)
		all[user] = mine
	}
	raw, err := json.MarshalIndent(deviceFile{1, all}, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(a.env.devicesFile(), append(raw, '\n'), 0o600)
}

// shown is text somebody's device sent, made fit to show.
func shown(s string, max int) string {
	s = strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if r == unicode.ReplacementChar || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return ' '
		}
		return r
	}, s)), " ")
	if r := []rune(s); len(r) > max {
		s = string(r[:max])
	}
	return s
}

// CheckIn notes that a device has just synced.
func (a *Admin) CheckIn(user, id string, d device) error {
	if !deviceIDRE.MatchString(id) {
		return refuse("That is not a device's id.")
	}
	return a.changeDevices(user, func(mine map[string]device) {
		now := a.now().UTC().Truncate(time.Second)
		d.Name, d.Platform, d.Build = shown(d.Name, 64), shown(d.Platform, 32), shown(d.Build, 64)
		if d.Name == "" {
			d.Name = "Unnamed device"
		}
		d.First, d.Seen = now, now
		if old, ok := mine[id]; ok && !old.First.IsZero() {
			d.First = old.First
		}
		mine[id] = d
		for len(mine) > maxDevices {
			oldest := ""
			for k, v := range mine {
				if k != id && (oldest == "" || v.Seen.Before(mine[oldest].Seen)) {
					oldest = k
				}
			}
			delete(mine, oldest)
		}
	})
}

// ForgetDevice takes one off the list, until it syncs again.
func (a *Admin) ForgetDevice(user, id string) error {
	if !deviceIDRE.MatchString(id) {
		return refuse("There is no such device.")
	}
	rows, err := a.Devices(user)
	if err != nil {
		return err
	}
	for _, r := range rows {
		if r.ID == id {
			return a.changeDevices(user, func(mine map[string]device) {
				d := mine[id]
				d.Forgotten = a.now().UTC()
				mine[id] = d
			})
		}
	}
	return refuse("That device is not on the list any more.")
}

// Devices lists a user's devices, the last seen first.
func (a *Admin) Devices(user string) ([]DeviceRow, error) {
	all, err := readDevices(a.env.devicesFile())
	if err != nil {
		return nil, err
	}
	folders, err := readFolders(a.env.foldersFile())
	if err != nil {
		return nil, err
	}
	rows := map[string]DeviceRow{}
	for id, d := range all[user] {
		rows[id] = DeviceRow{ID: id, device: d}
	}
	dirs := []string{a.env.vaultOf(user)}
	for _, f := range folders {
		if f.User == user && !f.Removed {
			dirs = append(dirs, a.env.folderOf(user, f.Name))
		}
	}
	for _, dir := range dirs {
		for id, d := range recordedDevices(dir) {
			switch have, ok := rows[id]; {
			case !ok || have.Name == "" || have.Older && d.Seen.After(have.Seen):
				d.Forgotten = have.Forgotten
				rows[id] = DeviceRow{ID: id, device: d, Older: true}
			}
		}
	}
	var out []DeviceRow
	for _, r := range rows {
		if r.Name != "" && r.Seen.After(r.Forgotten) {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].Seen.Equal(out[j].Seen) {
			return out[i].Seen.After(out[j].Seen)
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

// recordedDevices reads what devices left in a vault. The files are the
// user's, so anything but a small ordinary file of the right shape is passed
// over.
func recordedDevices(vault string) map[string]device {
	dir := filepath.Join(vault, ".backstage", "devices")
	for _, d := range []string{vault, filepath.Dir(dir), dir} {
		if fi, err := os.Lstat(d); err != nil || !fi.IsDir() {
			return nil
		}
	}
	files, _ := os.ReadDir(dir)
	out := map[string]device{}
	for _, f := range files {
		id, isJSON := strings.CutSuffix(f.Name(), ".json")
		if !isJSON || !f.Type().IsRegular() || !deviceIDRE.MatchString(id) || len(out) == maxDevices {
			continue
		}
		file, err := os.Open(filepath.Join(dir, f.Name()))
		if err != nil {
			continue
		}
		raw, err := io.ReadAll(io.LimitReader(file, 1<<20))
		file.Close()
		var rec struct {
			Name      string  `json:"name"`
			UpdatedAt float64 `json:"updatedAt"`
		}
		if err != nil || json.Unmarshal(raw, &rec) != nil || rec.UpdatedAt <= 0 || rec.UpdatedAt > 1e14 {
			continue
		}
		if name := shown(rec.Name, 64); name != "" {
			out[id] = device{Name: name, Seen: time.UnixMilli(int64(rec.UpdatedAt)).UTC()}
		}
	}
	return out
}

// devicesFor is Devices for a page, which is worth showing without them.
func (w *web) devicesFor(user string) []DeviceRow {
	rows, err := w.admin.Devices(user)
	if err != nil {
		log.Printf("slate-admin: %v", err)
	}
	return rows
}

func (w *web) hasDevices(user string) bool { return len(w.devicesFor(user)) > 0 }

// devicesJSON is what the welcome page asks while it waits for a device.
func (w *web) devicesJSON(rw http.ResponseWriter) {
	type row struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Seen int64  `json:"seen"`
	}
	out := []row{}
	for _, d := range w.devicesFor(w.me) {
		out = append(out, row{d.ID, d.Name, d.Seen.Unix()})
	}
	answer(rw, http.StatusOK, map[string]any{"devices": out})
}

// platformOf says which set of steps to show first on the welcome page. An
// iPad says it is a Mac, and is taken for one.
func platformOf(userAgent string) string {
	has := func(s string) bool { return strings.Contains(userAgent, s) }
	switch {
	case has("iPhone"), has("iPad"):
		return "ios"
	case has("Android"):
		return "android"
	case has("Macintosh") && has("Safari/") && !has("Chrome") && !has("Edg") && !has("Firefox"):
		return "mac"
	}
	return "computer"
}
