package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Stats is what the admin sees of a vault: how much, never what.
type Stats struct {
	Exists     bool
	Files      int
	Bytes      int64
	LastChange time.Time // the newest file's modified time; zero when empty
}

// vaultStats walks one folder. Apache's in-flight upload files (.davfs.tmp…)
// are not files of the vault and are left out, as Apache leaves them out of
// listings. Symbolic links are not followed: Apache does not serve them.
func vaultStats(dir string) (Stats, error) {
	var s Stats
	info, err := os.Stat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return s, err
	}
	if !info.IsDir() {
		return s, nil
	}
	s.Exists = true
	err = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		// The record is this program's own, and in every vault: an empty one stays empty.
		if !d.Type().IsRegular() || strings.HasPrefix(d.Name(), ".davfs.tmp") || strings.HasSuffix(path, "/.backstage/"+recordName) {
			return nil
		}
		fi, err := d.Info()
		if errors.Is(err, os.ErrNotExist) {
			return nil // removed while we walked
		}
		if err != nil {
			return err
		}
		s.Files++
		s.Bytes += fi.Size()
		if fi.ModTime().After(s.LastChange) {
			s.LastChange = fi.ModTime()
		}
		return nil
	})
	return s, err
}

type UserRow struct {
	Name     string
	SignIn   bool // has a password
	Stats    Stats
	StatsErr string
	Folders  []FolderRow // the vault folders the admin made, not the user's own
	Shares   int         // the shared folders they are in
}

type FolderRow struct {
	Name  string
	Stats Stats
}

type ArchivedRow struct {
	Name  string // the folder's name under .deleted/
	Stats Stats
}

type Overview struct {
	Users       []UserRow // users with a sign-in, and folders without one
	Archived    []ArchivedRow
	Archive     Stats // all of it together
	Total       Stats
	FolderCount int
	Shared      []SharedRow
}

// userRow measures one vault and the vault folders in it.
func (a *Admin) userRow(name string, signIn bool, folders []folderEntry) UserRow {
	r := UserRow{Name: name, SignIn: signIn}
	s, err := vaultStats(a.env.vaultOf(name))
	if err != nil {
		r.StatsErr = err.Error()
	}
	r.Stats = s
	for _, f := range folders {
		if f.User == name && signIn && !f.Removed {
			s, _ := vaultStats(a.env.folderOf(f.User, f.Name))
			r.Folders = append(r.Folders, FolderRow{Name: f.Name, Stats: s})
		}
	}
	return r
}

func (a *Admin) Overview() (Overview, error) {
	var o Overview
	users, err := readUsers(a.env.usersFile())
	if err != nil {
		return o, err
	}
	signIns := map[string]bool{}
	for _, u := range users {
		signIns[u.Name] = true
	}
	// A folder that would be a vault, but has no sign-in: made by hand, or
	// left by a password file restored from an older backup.
	dirs, err := os.ReadDir(a.env.VaultDir)
	if err != nil {
		return o, err
	}
	for _, d := range dirs {
		if d.IsDir() && validName(d.Name()) == nil && !signIns[d.Name()] {
			signIns[d.Name()] = false
		}
	}
	folders, err := readFolders(a.env.foldersFile())
	if err != nil {
		return o, err
	}
	for name, signIn := range signIns {
		r := a.userRow(name, signIn, folders)
		o.Users = append(o.Users, r)
		o.FolderCount += len(r.Folders)
		o.Total.add(r.Stats)
	}
	sort.Slice(o.Users, func(i, j int) bool { return o.Users[i].Name < o.Users[j].Name })

	if o.Shared, err = a.SharedList(); err != nil {
		return o, err
	}
	in := map[string]int{}
	for _, s := range o.Shared {
		o.Total.add(s.Stats)
		for _, m := range s.Members {
			in[m.User]++
		}
	}
	for i := range o.Users {
		o.Users[i].Shares = in[o.Users[i].Name]
	}
	if o.Archived, err = a.ArchiveList(); err != nil {
		return o, err
	}
	for _, r := range o.Archived {
		o.Archive.add(r.Stats)
	}
	return o, nil
}

// ArchiveList is what has been removed and is still there, under .deleted/.
func (a *Admin) ArchiveList() ([]ArchivedRow, error) {
	dirs, err := os.ReadDir(a.env.deletedDir())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []ArchivedRow
	for _, d := range dirs {
		if !d.IsDir() {
			continue
		}
		s, _ := vaultStats(filepath.Join(a.env.deletedDir(), d.Name()))
		out = append(out, ArchivedRow{Name: d.Name(), Stats: s})
	}
	return out, nil
}

func (s *Stats) add(o Stats) {
	s.Files += o.Files
	s.Bytes += o.Bytes
	if o.LastChange.After(s.LastChange) {
		s.LastChange = o.LastChange
	}
}
