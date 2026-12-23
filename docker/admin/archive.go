package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"text/tabwriter"
	"time"
)

// The archive is .deleted/ in the vault volume: every vault, vault folder and
// shared folder that has been removed, each under the name archiveDir gave it.
// From there the admin restores one, or deletes it for good. Only the second
// erases anything, and only here.

const (
	archivedUser   = "user"
	archivedFolder = "folder"
	archivedShared = "shared"
	archivedOther  = "other" // put there by hand: it can only be deleted
)

type ArchivedRow struct {
	Name    string // the folder under .deleted/
	Kind    string
	Label   string // what it was called, and what is typed to delete it
	User    string // whose vault, or whose vault folder
	Removed time.Time
	Stats   Stats
	Was     []sharedMember // who was in a shared folder, its owner first
}

// archiveNameRE takes apart the names archiveDir makes.
var archiveNameRE = regexp.MustCompile(`^(.+)-(\d{8}-\d{6})(?:-\d+)?$`)

func archivedRow(name string, users []entry, s *sharedState) ArchivedRow {
	r := ArchivedRow{Name: name, Kind: archivedOther, Label: name}
	m := archiveNameRE.FindStringSubmatch(name)
	if m == nil {
		return r
	}
	at, err := time.Parse("20060102-150405", m[2])
	if err != nil {
		return r
	}
	r.Removed = at
	for _, f := range s.Folders {
		if f.Removed != nil && f.Archived == name {
			r.Kind, r.Label, r.Was = archivedShared, f.Name, f.Was
			return r
		}
	}
	user, folder, dotted := strings.Cut(m[1], ".")
	switch {
	case validName(user) != nil:
	case !dotted:
		r.Kind, r.Label, r.User = archivedUser, user, user
	case user == "space" && find(users, user) < 0:
		// A shared folder the state no longer knows, not a vault folder.
	case validFolder(folder) == nil:
		r.Kind, r.Label, r.User = archivedFolder, folder, user
	}
	return r
}

// archiveNames are the folders in .deleted/. What starts with a dot is not
// listed: an item on its way out (DeleteArchived).
func (a *Admin) archiveNames() ([]string, error) {
	dirs, err := os.ReadDir(a.env.deletedDir())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	var out []string
	for _, d := range dirs {
		if d.IsDir() && !strings.HasPrefix(d.Name(), ".") {
			out = append(out, d.Name())
		}
	}
	return out, nil
}

// ArchiveList is what has been removed and is still there, the latest first.
func (a *Admin) ArchiveList() ([]ArchivedRow, error) {
	all, err := a.archiveNames()
	if err != nil || len(all) == 0 {
		return nil, err
	}
	users, err := readUsers(a.env.usersFile())
	if err != nil {
		return nil, err
	}
	s, err := readShared(a.env.sharedFile())
	if err != nil {
		return nil, err
	}
	out := make([]ArchivedRow, len(all))
	for i, name := range all {
		out[i] = archivedRow(name, users, s)
		out[i].Stats, _ = vaultStats(filepath.Join(a.env.deletedDir(), name))
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Removed.After(out[j].Removed) })
	return out, nil
}

// archivedItem finds one by its folder's name. The name is only ever compared
// with what is in .deleted/, so it cannot be a path to anywhere else.
func (a *Admin) archivedItem(name string) (ArchivedRow, error) {
	var none ArchivedRow
	all, err := a.archiveNames()
	if err != nil {
		return none, err
	}
	for _, n := range all {
		if n != name {
			continue
		}
		users, err := readUsers(a.env.usersFile())
		if err != nil {
			return none, err
		}
		s, err := readShared(a.env.sharedFile())
		if err != nil {
			return none, err
		}
		return archivedRow(n, users, s), nil
	}
	return none, refuse("That is no longer in the archive.")
}

/* --------------------------------------------------------------- restoring */

// moveBack renames an item out of the archive to dir, and gives what undoes it.
func (a *Admin) moveBack(item, dir string) (undo func(), err error) {
	from := filepath.Join(a.env.deletedDir(), item)
	if err := os.Rename(from, dir); err != nil {
		return nil, err
	}
	return func() {
		if err := os.Rename(dir, from); err != nil {
			log.Printf("an archived folder could not be put back in the archive: %v", bareError(err))
		}
	}, nil
}

// RestoreUser puts a vault back and gives its user a new password.
func (a *Admin) RestoreUser(item string) (name, pw string, err error) {
	if pw, err = generatePassword(); err != nil {
		return "", "", err
	}
	err = a.locked(func() error {
		r, err := a.archivedItem(item)
		if err != nil {
			return err
		}
		if r.Kind != archivedUser {
			return refuse("That is not a user's vault.")
		}
		name = r.User
		users, err := readUsers(a.env.usersFile())
		if err != nil {
			return err
		}
		_, statErr := os.Lstat(a.env.vaultOf(name))
		if find(users, name) >= 0 || statErr == nil {
			return refuse("There is a user or a vault called %s now. Remove that one first, then restore this one.", name)
		}
		undo, err := a.moveBack(item, a.env.vaultOf(name))
		if err != nil {
			return err
		}
		if _, err := a.addUserLocked(name, pw); err != nil {
			undo()
			return err
		}
		return nil
	})
	return name, pw, err
}

// RestoreFolder puts a vault folder back in its user's vault.
func (a *Admin) RestoreFolder(item string) (user, name string, err error) {
	err = a.locked(func() error {
		r, err := a.archivedItem(item)
		if err != nil {
			return err
		}
		if r.Kind != archivedFolder {
			return refuse("That is not a vault folder.")
		}
		user, name = r.User, r.Label
		if fi, err := os.Stat(a.env.vaultOf(user)); err != nil || !fi.IsDir() {
			return refuse("There is no user called %s now. Restore or add them first.", user)
		}
		dir := a.env.folderOf(user, name)
		if _, err := os.Lstat(dir); err == nil {
			return refuse("There is something called %s in %s's vault now. Remove or rename that first, then restore this one.", name, user)
		}
		undo, err := a.moveBack(item, dir)
		if err != nil {
			return err
		}
		if _, err := a.addFolderLocked(user, name); err != nil {
			undo()
			return err
		}
		return nil
	})
	return user, name, err
}

// RestoreShared shares a folder again, with these members, the first its
// owner. Each gets it where they had it, if that place is still free.
func (a *Admin) RestoreShared(item string, members []string) (id string, err error) {
	if len(members) == 0 {
		return "", refuse("Choose at least one member.")
	}
	err = a.changeShared(func(users []entry, s *sharedState) error {
		r, err := a.archivedItem(item)
		if err != nil {
			return err
		}
		if r.Kind != archivedShared {
			return refuse("That is not a shared folder.")
		}
		folders, err := readFolders(a.env.foldersFile())
		if err != nil {
			return err
		}
		for _, f := range s.Folders {
			if f.Archived != item {
				continue
			}
			f.Removed, f.Archived, f.Was, f.Owner, id = nil, "", nil, members[0], f.ID
			for _, u := range members {
				if err := requireUser(users, u); err != nil {
					return err
				}
				if f.member(u) != nil {
					continue
				}
				path, root := "", ""
				for _, w := range r.Was {
					if w.User == u && a.checkPlace(s, folders, mapping{u, w.Path, f.ID}) == nil {
						path = w.Path
					}
					// Gone from there, but still in the same vault folder.
					for _, v := range folders {
						if w.User == u && v.User == u && !v.Removed && within(w.Path, v.Name) {
							root = v.Name
						}
					}
				}
				if path == "" {
					if path, err = a.freePlace(s, f.ID, u, root, f.Name, nil); err != nil {
						return err
					}
				}
				f.Members = append(f.Members, sharedMember{User: u, Path: path, Joined: a.now().UTC()})
			}
		}
		return nil
	})
	return id, err
}

/* ---------------------------------------------------------------- deleting */

const erasing = ".erasing-"

// DeleteArchived erases an item for good. It leaves the archive in one step
// first, so it is never listed, or restored, half gone.
func (a *Admin) DeleteArchived(item string) error {
	var doomed string
	err := a.locked(func() error {
		if _, err := a.archivedItem(item); err != nil {
			return err
		}
		dir, err := os.MkdirTemp(a.env.deletedDir(), erasing)
		if err != nil {
			return err
		}
		if err := os.Rename(filepath.Join(a.env.deletedDir(), item), filepath.Join(dir, item)); err != nil {
			_ = os.Remove(dir)
			return err
		}
		doomed = dir
		// Its id stays taken: an old link or a device may still name it.
		s, err := readShared(a.env.sharedFile())
		if err != nil {
			return err
		}
		for _, f := range s.Folders {
			if f.Removed != nil && f.Archived == item {
				f.Archived, f.Was = "", nil
				return writeShared(a.env.sharedFile(), s)
			}
		}
		return nil
	})
	if doomed != "" {
		// Outside the lock: a large vault takes a while.
		if gone := os.RemoveAll(doomed); gone != nil && err == nil {
			err = fmt.Errorf("an archived folder was not erased completely, and the rest goes at the next start: %w", bareError(gone))
		}
	}
	return err
}

// finishErasing takes away what a delete that was cut short left behind.
func (a *Admin) finishErasing() {
	dirs, _ := os.ReadDir(a.env.deletedDir())
	for _, d := range dirs {
		if strings.HasPrefix(d.Name(), erasing) {
			if err := os.RemoveAll(filepath.Join(a.env.deletedDir(), d.Name())); err != nil {
				log.Printf("what was left of a deleted archive could not be erased: %v", bareError(err))
			}
		}
	}
}

// bareError drops the path from an error about a file: the log holds no names
// of notes.
func bareError(err error) error {
	var pe *fs.PathError
	var le *os.LinkError
	switch {
	case errors.As(err, &pe):
		return pe.Err
	case errors.As(err, &le):
		return le.Err
	}
	return err
}

/* --------------------------------------------------------------- the pages */

// archivePage answers GET /admin/archive/restore and /admin/archive/delete.
func (w *web) archivePage(rw http.ResponseWriter, r *http.Request, action, tok string) {
	item, err := w.admin.archivedItem(r.URL.Query().Get("item"))
	if err != nil {
		w.refused(rw, r, err)
		return
	}
	item.Stats, _ = vaultStats(filepath.Join(w.env.deletedDir(), item.Name))
	data := map[string]any{"Item": item, "Token": tok}
	if action == "restore" && item.Kind == archivedShared {
		users, err := readUsers(w.env.usersFile())
		if err != nil {
			w.fail(rw, err)
			return
		}
		// Who was in it comes first, and ticked.
		type tick struct {
			User string
			On   bool
		}
		var ticks []tick
		was := map[string]bool{}
		for _, m := range item.Was {
			if find(users, m.User) >= 0 {
				was[m.User] = true
				ticks = append(ticks, tick{m.User, true})
			}
		}
		rest := names(users)
		sort.Strings(rest)
		for _, u := range rest {
			if !was[u] {
				ticks = append(ticks, tick{u, false})
			}
		}
		data["Ticks"] = ticks
	}
	w.page(rw, http.StatusOK, "archive-"+action, data)
}

// adminArchive is the two changes: both named by the folder under .deleted/.
func (w *web) adminArchive(rw http.ResponseWriter, r *http.Request, action string) {
	name := r.PostFormValue("item")
	item, err := w.admin.archivedItem(name)
	if err != nil {
		w.refused(rw, r, err)
		return
	}
	switch {
	case action == "delete":
		if r.PostFormValue("confirm") != item.Label {
			w.refused(rw, r, refuse("To delete %s for good, type its name exactly.", item.Label))
			return
		}
		if err := w.admin.DeleteArchived(name); err != nil {
			w.refused(rw, r, err)
			return
		}
		seeOther(rw, r, "/admin/archive")
	case action != "restore":
		http.NotFound(rw, r)
	case item.Kind == archivedUser:
		user, pw, err := w.admin.RestoreUser(name)
		if err != nil {
			w.refused(rw, r, err)
			return
		}
		at := w.davURL(r, user)
		w.page(rw, http.StatusOK, "password", map[string]any{"Name": user, "Password": pw, "URL": at, "Base": w.davBase(r),
			"New": true, "Restored": true, "Plain": strings.HasPrefix(at, "http:")})
	case item.Kind == archivedFolder:
		user, _, err := w.admin.RestoreFolder(name)
		if err != nil {
			w.refused(rw, r, err)
			return
		}
		seeOther(rw, r, "/admin/user?name="+url.QueryEscape(user))
	case item.Kind == archivedShared:
		id, err := w.admin.RestoreShared(name, r.PostForm["member"])
		if err != nil {
			w.refused(rw, r, err)
			return
		}
		seeOther(rw, r, "/admin/share?id="+url.QueryEscape(id))
	default:
		w.refused(rw, r, refuse("This was not archived by Slate, so it cannot be restored here."))
	}
}

/* ----------------------------------------------------------------- the CLI */

func archiveCommand(a *Admin, args []string, stdout io.Writer) error {
	switch {
	case len(args) == 1 && args[0] == "list":
		rows, err := a.ArchiveList()
		if err != nil {
			return err
		}
		tw := tabwriter.NewWriter(stdout, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "ITEM\tKIND\tNAME\tFILES\tSIZE")
		for _, r := range rows {
			fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%s\n", r.Name, r.Kind, r.Label, r.Stats.Files, humanBytes(r.Stats.Bytes))
		}
		return tw.Flush()
	case len(args) == 2 && args[0] == "delete":
		if err := a.DeleteArchived(args[1]); err != nil {
			return err
		}
		fmt.Fprintf(stdout, "Deleted %s for good.\n", args[1])
		return nil
	case len(args) >= 2 && args[0] == "restore":
		r, err := a.archivedItem(args[1])
		if err != nil {
			return err
		}
		if r.Kind != archivedShared && len(args) > 2 {
			return userError{usage}
		}
		switch r.Kind {
		case archivedUser:
			name, pw, err := a.RestoreUser(r.Name)
			if err != nil {
				return err
			}
			fmt.Fprintf(stdout, "Restored %s. Password (shown once): %s\n", name, pw)
		case archivedFolder:
			user, name, err := a.RestoreFolder(r.Name)
			if err != nil {
				return err
			}
			fmt.Fprintf(stdout, "Restored the vault folder %s for %s.\n", name, user)
		case archivedShared:
			id, err := a.RestoreShared(r.Name, args[2:])
			if err != nil {
				return err
			}
			fmt.Fprintf(stdout, "Shared %s with %s again. Its id is %s.\n", r.Label, strings.Join(args[2:], ", "), id)
		default:
			return refuse("This was not archived by Slate, so it cannot be restored here.")
		}
		return nil
	}
	return userError{usage}
}
