package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// A vault folder is a folder at the top of a user's vault that the admin has
// named as a vault of its own: "Work", "Personal". In Slate it is the "Vault
// folder on the server" under the user's URL, so one person can keep several
// vaults on the server, and still reach all of them at the top level.
//
// The admin page lists these folders, and only these: the folders a user
// makes for their notes are theirs, and the admin sees how much is stored,
// never what.
//
// Each one gets a <Location> of its own in Apache's config, after its user's,
// for the same reason a missing user folder answers 403: Slate reads a 404 at
// the top of a vault as an empty vault. A vault folder that is missing answers
// 403, and so does one the admin removed, for good, until it is added again.

// folderRE allows letters, digits, spaces, '.', '_' and '-', starting with a
// letter or digit and not ending in a space or a dot. The name goes into
// Apache's config as it is, inside quotes, so nothing else may get through.
var folderRE = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,62}[A-Za-z0-9_-])?$`)

func validFolder(name string) error {
	if !folderRE.MatchString(name) {
		return refuse("%q cannot be a vault folder. Use letters, digits, spaces, '.', '-' and '_', up to 64 characters, starting with a letter or digit.", name)
	}
	return nil
}

type folderEntry struct {
	User, Name string
	Removed    bool // archived by the admin: its URL answers 403 until it is added again
}

func readFolders(path string) ([]folderEntry, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []folderEntry
	sc := bufio.NewScanner(f)
	for n := 1; sc.Scan(); n++ {
		line := sc.Text()
		if strings.TrimSpace(line) == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.Split(line, "\t")
		bad := len(parts) < 2 || len(parts) > 3 || validName(parts[0]) != nil || validFolder(parts[1]) != nil
		if !bad && len(parts) == 3 && parts[2] != "removed" {
			bad = true
		}
		if bad {
			return nil, fmt.Errorf("%s line %d is not user<TAB>folder[<TAB>removed] with valid names", path, n)
		}
		out = append(out, folderEntry{User: parts[0], Name: parts[1], Removed: len(parts) == 3})
	}
	return out, sc.Err()
}

func writeFolders(path string, folders []folderEntry) error {
	sort.SliceStable(folders, func(i, j int) bool {
		if folders[i].User != folders[j].User {
			return folders[i].User < folders[j].User
		}
		return strings.ToLower(folders[i].Name) < strings.ToLower(folders[j].Name)
	})
	var b bytes.Buffer
	b.WriteString("# Vault folders, written by slate-admin: user<TAB>folder[<TAB>removed]\n")
	for _, f := range folders {
		fmt.Fprintf(&b, "%s\t%s", f.User, f.Name)
		if f.Removed {
			b.WriteString("\tremoved")
		}
		b.WriteByte('\n')
	}
	return writeFileAtomic(path, b.Bytes(), 0o600)
}

func findFolder(folders []folderEntry, user, name string) int {
	for i, f := range folders {
		if f.User == user && f.Name == name {
			return i
		}
	}
	return -1
}

func (e Env) folderOf(user, name string) string { return filepath.Join(e.vaultOf(user), name) }

// changeFolders writes the folder list, then Apache's config, and puts the old
// list back if Apache will not take the new one.
func (a *Admin) changeFolders(users []entry, old, folders []folderEntry) error {
	if err := writeFolders(a.env.foldersFile(), folders); err != nil {
		return err
	}
	if err := a.reload(names(users)); err != nil {
		_ = writeFolders(a.env.foldersFile(), old)
		return err
	}
	return nil
}

// AddFolder makes a vault folder for a user. A folder of that name that is
// already there is kept as it is, notes and all; so is one the admin removed
// and has since put back by hand.
func (a *Admin) AddFolder(user, name string) (kept bool, err error) {
	if err := validName(user); err != nil {
		return false, err
	}
	if err := validFolder(name); err != nil {
		return false, err
	}
	err = a.locked(func() error {
		kept, err = a.addFolderLocked(user, name)
		return err
	})
	return kept, err
}

func (a *Admin) addFolderLocked(user, name string) (kept bool, err error) {
	users, err := readUsers(a.env.usersFile())
	if err != nil {
		return false, err
	}
	if find(users, user) < 0 {
		return false, refuse("There is no user called %s.", user)
	}
	if fi, err := os.Stat(a.env.vaultOf(user)); err != nil || !fi.IsDir() {
		return false, refuse("%s's vault folder is missing on the server, so nothing can be made in it.", user)
	}
	folders, err := readFolders(a.env.foldersFile())
	if err != nil {
		return false, err
	}
	i := findFolder(folders, user, name)
	if i >= 0 && !folders[i].Removed {
		return false, refuse("%s already has a vault folder called %s.", user, name)
	}
	shared, err := readShared(a.env.sharedFile())
	if err != nil {
		return false, err
	}
	for _, m := range shared.mappingsOf(user) {
		if strings.EqualFold(m.Path, name) {
			return false, refuse("%s is a shared folder in %s's vault, so it cannot be a vault folder.", name, user)
		}
	}
	// The folder first, so its block answers as soon as Apache has it.
	switch err := os.Mkdir(a.env.folderOf(user, name), 0o755); {
	case errors.Is(err, os.ErrExist):
		if fi, err := os.Stat(a.env.folderOf(user, name)); err != nil || !fi.IsDir() {
			return false, refuse("There is a file called %s in %s's vault, so it cannot be a folder.", name, user)
		}
		kept = true
	case err != nil:
		return false, err
	}
	next := append([]folderEntry(nil), folders...)
	if i >= 0 {
		next[i].Removed = false
	} else {
		next = append(next, folderEntry{User: user, Name: name})
	}
	if err := a.changeFolders(users, folders, next); err != nil {
		return false, err
	}
	a.writeRecords(shared, shared)
	return kept, nil
}

// RemoveFolder archives a vault folder under .deleted/, as RemoveUser does a
// vault, and keeps its URL refused. The folder moves first: from then on the
// block for it answers 403, as it does for any missing vault folder.
func (a *Admin) RemoveFolder(user, name string) (archived string, err error) {
	if err := validName(user); err != nil {
		return "", err
	}
	if err := validFolder(name); err != nil {
		return "", err
	}
	err = a.locked(func() error {
		users, err := readUsers(a.env.usersFile())
		if err != nil {
			return err
		}
		folders, err := readFolders(a.env.foldersFile())
		if err != nil {
			return err
		}
		i := findFolder(folders, user, name)
		if i < 0 || folders[i].Removed {
			return refuse("%s has no vault folder called %s.", user, name)
		}
		shared, err := readShared(a.env.sharedFile())
		if err != nil {
			return err
		}
		for _, m := range shared.mappingsOf(user) {
			if within(m.Path, name) {
				return refuse("The shared folder %s is inside %s. Take %s out of it first, or have them move it somewhere else in their vault.", m.Path, name, user)
			}
		}
		if _, err := os.Stat(a.env.folderOf(user, name)); err == nil {
			if archived, err = a.archiveDir(a.env.folderOf(user, name), user+"."+name); err != nil {
				return err
			}
		}
		next := append([]folderEntry(nil), folders...)
		next[i].Removed = true
		return a.changeFolders(users, folders, next)
	})
	return archived, err
}

// dropFolders forgets every vault folder of a user being removed. Their vault,
// folders and all, has moved to .deleted/, and their URL is refused as a whole.
func (a *Admin) dropFolders(user string) error {
	folders, err := readFolders(a.env.foldersFile())
	if err != nil || len(folders) == 0 {
		return err
	}
	var keep []folderEntry
	for _, f := range folders {
		if f.User != user {
			keep = append(keep, f)
		}
	}
	if len(keep) == len(folders) {
		return nil
	}
	return writeFolders(a.env.foldersFile(), keep)
}
