package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// A shared folder is one folder of files, /vault/.spaces/<id>, that Apache
// shows inside each member's own vault, at a path of the member's own: by
// default Shared/<name>. See docs/hosting.md, "Shared folders".
//
// Two things have to exist for each member. Apache's config maps the path onto
// the shared files (apache.go), and an empty folder, the placeholder, sits at
// the path on disk, because a listing of the folder above is made from what is
// on disk. Without the placeholder the shared folder would be missing from the
// listing, and to Slate that reads as every note in it deleted elsewhere. So
// the member's whole vault answers 403 while a placeholder is missing, and
// slate-admin puts it back at the next start or change, or when the admin page
// is opened.

// spaceRE is what an id may be: a folder name on disk, part of Apache's
// config, and never one that starts with a dot.
var spaceRE = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

type sharedMember struct {
	User   string    `json:"user"`
	Path   string    `json:"path"` // in their own vault
	Joined time.Time `json:"joined"`
}

type sharedInvite struct {
	User string    `json:"user"`
	At   time.Time `json:"at"`
}

type sharedFolder struct {
	ID       string         `json:"id"`
	Name     string         `json:"name"`
	Owner    string         `json:"owner,omitempty"`
	Created  time.Time      `json:"created"`
	Members  []sharedMember `json:"members"`
	Invites  []sharedInvite `json:"invites,omitempty"`
	Removed  *time.Time     `json:"removed,omitempty"`
	Archived string         `json:"archived,omitempty"` // its name under .deleted/
	Was      []sharedMember `json:"was,omitempty"`      // who was in it when it was removed, its owner first
}

// leftPath is where a shared folder used to be in someone's vault. It answers
// 403 rather than 404 for as long as nothing is there.
type leftPath struct {
	User string `json:"user"`
	Path string `json:"path"`
}

type sharedState struct {
	Version int             `json:"version"`
	Folders []*sharedFolder `json:"folders"`
	Left    []leftPath      `json:"left,omitempty"`
}

func (f *sharedFolder) member(user string) *sharedMember {
	for i := range f.Members {
		if f.Members[i].User == user {
			return &f.Members[i]
		}
	}
	return nil
}

func (f *sharedFolder) invited(user string) bool {
	for _, i := range f.Invites {
		if i.User == user {
			return true
		}
	}
	return false
}

func (f *sharedFolder) dropMember(user string) {
	var keep []sharedMember
	for _, m := range f.Members {
		if m.User != user {
			keep = append(keep, m)
		}
	}
	f.Members = keep
}

func (f *sharedFolder) dropInvite(user string) {
	var keep []sharedInvite
	for _, i := range f.Invites {
		if i.User != user {
			keep = append(keep, i)
		}
	}
	f.Invites = keep
}

func (f *sharedFolder) memberNames() []string {
	out := make([]string, len(f.Members))
	for i, m := range f.Members {
		out[i] = m.User
	}
	sort.Strings(out)
	return out
}

// find gives a shared folder that is in use.
func (s *sharedState) find(id string) *sharedFolder {
	for _, f := range s.Folders {
		if f.ID == id && f.Removed == nil {
			return f
		}
	}
	return nil
}

// archivedAs gives where the files of a removed shared folder are.
func (s *sharedState) archivedAs(id string) string {
	for _, f := range s.Folders {
		if f.ID == id && f.Removed != nil {
			return f.Archived
		}
	}
	return ""
}

type mapping struct{ User, Path, ID string }

// mappings are the shared folders that are in someone's vault now.
func (s *sharedState) mappings() []mapping {
	var out []mapping
	for _, f := range s.Folders {
		if f.Removed != nil {
			continue
		}
		for _, m := range f.Members {
			out = append(out, mapping{m.User, m.Path, f.ID})
		}
	}
	return out
}

func (s *sharedState) mappingsOf(user string) []mapping {
	var out []mapping
	for _, m := range s.mappings() {
		if m.User == user {
			out = append(out, m)
		}
	}
	return out
}

func (s *sharedState) clone() *sharedState {
	raw, _ := json.Marshal(s)
	var c sharedState
	_ = json.Unmarshal(raw, &c)
	return &c
}

// codedError is a refusal with a word a program can act on, for the actions
// Slate calls (account.go).
type codedError struct {
	code string
	err  userError
}

func (e codedError) Error() string { return e.err.msg }
func (e codedError) Unwrap() error { return e.err }

func refuseAs(code, format string, a ...any) error {
	return codedError{code, userError{fmt.Sprintf(format, a...)}}
}

func unknownShared() error { return refuseAs("unknown", "There is no such shared folder.") }

// validSharedPath checks a member's path. Each part follows the rules for a
// vault folder's name, which keep it safe in Apache's config and away from
// dot-folders.
func validSharedPath(path string) error {
	parts := strings.Split(path, "/")
	if len(path) > 255 || len(parts) > 8 {
		return refuseAs("invalid", "That path is too long: use up to 8 folders and 255 characters.")
	}
	for _, p := range parts {
		if !folderRE.MatchString(p) {
			return refuseAs("invalid", "%q cannot be the place for a shared folder. Use letters, digits, spaces, '.', '-' and '_' in each folder's name, starting with a letter or digit.", path)
		}
	}
	return nil
}

func validSharedName(name string) error {
	if !folderRE.MatchString(name) {
		return refuseAs("invalid", "%q cannot be a shared folder's name. Use letters, digits, spaces, '.', '-' and '_', up to 64 characters, starting with a letter or digit.", name)
	}
	return nil
}

func defaultSharedPath(name string) string { return "Shared/" + name }

func readShared(path string) (*sharedState, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return &sharedState{Version: 1}, nil
	}
	if err != nil {
		return nil, err
	}
	var s sharedState
	if err := json.Unmarshal(raw, &s); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if s.Version != 1 {
		return nil, fmt.Errorf("%s is version %d, which this slate-admin does not know", path, s.Version)
	}
	// Everything below goes into Apache's config, so a file edited by hand is
	// held to the same rules as a form.
	ids := map[string]bool{}
	for _, f := range s.Folders {
		if f == nil || !spaceRE.MatchString(f.ID) || ids[f.ID] || validSharedName(f.Name) != nil {
			return nil, fmt.Errorf("%s has a shared folder with a bad or repeated id, or a bad name", path)
		}
		ids[f.ID] = true
		for _, m := range f.Members {
			if validName(m.User) != nil || validSharedPath(m.Path) != nil {
				return nil, fmt.Errorf("%s: the shared folder %s has a member with a bad name or path", path, f.ID)
			}
		}
	}
	for _, l := range s.Left {
		if validName(l.User) != nil || validSharedPath(l.Path) != nil {
			return nil, fmt.Errorf("%s has a bad entry under \"left\"", path)
		}
	}
	return &s, nil
}

func writeShared(path string, s *sharedState) error {
	raw, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(path, append(raw, '\n'), 0o600)
}

// within reports whether path is dir or something under it.
func within(path, dir string) bool { return path == dir || strings.HasPrefix(path, dir+"/") }

// checkPlace refuses a path the mapping would hide something at, or that would
// sit inside or around another shared folder.
func (a *Admin) checkPlace(s *sharedState, folders []folderEntry, m mapping) error {
	if err := validSharedPath(m.Path); err != nil {
		return err
	}
	low := strings.ToLower(m.Path)
	for _, o := range s.mappingsOf(m.User) {
		if o.ID == m.ID {
			continue
		}
		if ol := strings.ToLower(o.Path); within(low, ol) || within(ol, low) {
			return refuseAs("clash", "%s already has a shared folder at %s, and one cannot be at the same place as another, or inside it.", m.User, o.Path)
		}
	}
	for _, f := range folders {
		if f.User != m.User {
			continue
		}
		if f.Removed && within(m.Path, f.Name) {
			return refuseAs("clash", "%s was a vault folder of %s's and has been removed, so nothing can be put there.", f.Name, m.User)
		}
		if !f.Removed && f.Name == m.Path {
			return refuseAs("clash", "%s is one of %s's vault folders. A shared folder can go inside it, but not in its place.", f.Name, m.User)
		}
	}
	if fi, err := os.Stat(a.env.vaultOf(m.User)); err != nil || !fi.IsDir() {
		return refuse("%s's vault folder is missing on the server, so nothing can be put in it.", m.User)
	}
	dir := a.env.vaultOf(m.User)
	parts := strings.Split(m.Path, "/")
	for i, p := range parts {
		dir = filepath.Join(dir, p)
		fi, err := os.Lstat(dir)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if !fi.IsDir() {
			return refuseAs("clash", "There is a file called %s in %s's vault, so a shared folder cannot go at %s.", strings.Join(parts[:i+1], "/"), m.User, m.Path)
		}
	}
	inside, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	if len(inside) > 0 {
		return refuseAs("clash", "%s already has a folder called %s with something in it, which the shared folder would hide. Rename it, or put the shared folder somewhere else.", m.User, m.Path)
	}
	return nil
}

func (a *Admin) placeholder(user, path string) string {
	return filepath.Join(a.env.vaultOf(user), filepath.FromSlash(path))
}

// dropPlaceholder takes away an empty placeholder, and the Shared folder it was
// in when that is empty too. One with something in it is not ours to delete.
func (a *Admin) dropPlaceholder(user, path string) {
	if err := os.Remove(a.placeholder(user, path)); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("the place of a shared folder in %s's vault was left where it is: %v", user, errors.Unwrap(err))
		return
	}
	if strings.HasPrefix(path, "Shared/") && strings.Count(path, "/") == 1 {
		_ = os.Remove(a.placeholder(user, "Shared")) // refused when it is not empty
	}
}

// settle brings a changed state back to what always holds: an owner who is a
// member, the earliest to join taking over; no invitation to someone who is a
// member already; no folder without members; and every path that is no longer
// mapped remembered as left.
func settle(old, s *sharedState, now time.Time) {
	for _, f := range s.Folders {
		if f.Removed != nil {
			continue
		}
		if len(f.Members) == 0 {
			if before := old.find(f.ID); before != nil {
				f.Was = append([]sharedMember(nil), before.Members...)
				sort.SliceStable(f.Was, func(i, j int) bool { return f.Was[i].User == before.Owner && f.Was[j].User != before.Owner })
			}
			f.Removed, f.Invites, f.Owner = &now, nil, ""
			continue
		}
		if f.member(f.Owner) == nil {
			first := f.Members[0]
			for _, m := range f.Members[1:] {
				if m.Joined.Before(first.Joined) {
					first = m
				}
			}
			f.Owner = first.User
		}
		for _, m := range f.Members {
			f.dropInvite(m.User)
		}
	}
	active := map[leftPath]bool{}
	for _, m := range s.mappings() {
		active[leftPath{m.User, m.Path}] = true
	}
	left := s.Left
	for _, m := range old.mappings() {
		left = append(left, leftPath{m.User, m.Path})
	}
	s.Left = nil
	for _, l := range left {
		if !active[l] {
			active[l] = true
			s.Left = append(s.Left, l)
		}
	}
}

// changeShared is every change to shared folders: fn edits the state, and the
// rest follows from the difference. New placeholders first, then the state and
// Apache's config, put back together if Apache will not take it, and only then
// the old placeholders and the record Slate reads.
func (a *Admin) changeShared(fn func(users []entry, s *sharedState) error) error {
	return a.locked(func() error {
		users, err := readUsers(a.env.usersFile())
		if err != nil {
			return err
		}
		return a.changeSharedLocked(users, func(s *sharedState) error { return fn(users, s) })
	})
}

func (a *Admin) changeSharedLocked(users []entry, fn func(s *sharedState) error) (err error) {
	old, err := readShared(a.env.sharedFile())
	if err != nil {
		return err
	}
	folders, err := readFolders(a.env.foldersFile())
	if err != nil {
		return err
	}
	next := old.clone()
	if err := fn(next); err != nil {
		return err
	}
	settle(old, next, a.now().UTC())

	was := map[mapping]bool{}
	for _, m := range old.mappings() {
		was[m] = true
	}
	is := map[mapping]bool{}
	var fresh []mapping
	for _, m := range next.mappings() {
		is[m] = true
		if !was[m] {
			// All of them checked before anything is made.
			if err := a.checkPlace(next, folders, m); err != nil {
				return err
			}
			fresh = append(fresh, m)
		}
	}

	var undo []func()
	defer func() {
		if err != nil {
			for i := len(undo) - 1; i >= 0; i-- {
				undo[i]()
			}
		}
	}()
	for _, f := range next.Folders {
		before := old.find(f.ID)
		dir := a.env.spaceOf(f.ID)
		switch {
		case f.Removed != nil && before != nil:
			// The files first: from then on every address of theirs is 403.
			if _, statErr := os.Stat(dir); statErr == nil {
				if f.Archived, err = a.archiveDir(dir, "space."+f.ID); err != nil {
					return err
				}
				archived := filepath.Join(a.env.deletedDir(), f.Archived)
				undo = append(undo, func() { _ = os.Rename(archived, dir) })
			}
		case f.Removed == nil && before == nil:
			if err = os.MkdirAll(a.env.spacesDir(), 0o700); err != nil {
				return err
			}
			if item := old.archivedAs(f.ID); item != "" { // RestoreShared
				var back func()
				if back, err = a.moveBack(item, dir); err != nil {
					return err
				}
				undo = append(undo, back)
				continue
			}
			if err = os.Mkdir(dir, 0o755); err != nil {
				return err
			}
			undo = append(undo, func() { _ = os.Remove(dir) })
		}
	}
	for _, m := range fresh {
		m := m
		if err = os.MkdirAll(a.placeholder(m.User, m.Path), 0o755); err != nil {
			return err
		}
		undo = append(undo, func() { a.dropPlaceholder(m.User, m.Path) })
	}
	if err = writeShared(a.env.sharedFile(), next); err != nil {
		return err
	}
	undo = append(undo, func() { _ = writeShared(a.env.sharedFile(), old) })
	if err = a.reload(names(users)); err != nil {
		return err
	}
	for _, m := range old.mappings() {
		if !is[m] && !samePlace(next, m) {
			a.dropPlaceholder(m.User, m.Path)
		}
	}
	a.repairPlaceholders(next)
	a.writeRecords(old, next)
	return nil
}

// samePlace: another shared folder has taken this one's place in the same change.
func samePlace(s *sharedState, m mapping) bool {
	for _, o := range s.mappingsOf(m.User) {
		if o.Path == m.Path {
			return true
		}
	}
	return false
}

// repairPlaceholders puts back any placeholder that has gone missing on disk.
// Never the vault itself: a user's missing vault is not an empty one.
func (a *Admin) repairPlaceholders(s *sharedState) {
	for _, m := range s.mappings() {
		if _, err := os.Stat(a.env.vaultOf(m.User)); err != nil {
			continue
		}
		p := a.placeholder(m.User, m.Path)
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err := os.MkdirAll(p, 0o755); err != nil {
			log.Printf("%s's vault stays refused: the place of the shared folder %s could not be put back: %v", m.User, m.ID, errors.Unwrap(err))
			continue
		}
		log.Printf("put back the place of the shared folder %s in %s's vault", m.ID, m.User)
	}
}

// RepairShared puts back missing placeholders and records when nothing else has changed:
// at start, and when the admin page is opened.
func (a *Admin) RepairShared() error {
	return a.locked(func() error {
		s, err := readShared(a.env.sharedFile())
		if err != nil {
			return err
		}
		a.repairPlaceholders(s)
		a.writeRecords(s, s)
		return nil
	})
}

/* -------------------------------------------------- the record Slate reads */

const recordName = "shared-folders.json"

// The actions Slate calls, on the address it was served from. Two of them were
// there before the rest, and are named in full with every folder.
const (
	actionBase  = "/account/api/"
	leaveAction = actionBase + "leave"
	moveAction  = actionBase + "move"
)

type recordFolder struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Path    string   `json:"path"` // in the vault this record is in
	Owner   string   `json:"owner"`
	Members []string `json:"members"`
	Invited []string `json:"invited,omitempty"` // only in the owner's record
	Leave   string   `json:"leave"`
	Rename  string   `json:"rename"`
}

type recordInvite struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Owner string `json:"owner"`
}

type record struct {
	Version int            `json:"version"`
	User    string         `json:"user"`
	Root    string         `json:"root"`    // where in the user's vault this one is; "" for the whole
	Actions string         `json:"actions"` // where the actions are: this server can share
	Folders []recordFolder `json:"folders"`
	Invites []recordInvite `json:"invites"` // to this user, not answered yet
}

// writeRecords tells Slate what is shared: .backstage/shared-folders.json in
// every user's vault. A vault with nothing shared gets one too, since it is
// how Slate knows, offline as well, that this server can share at all.
//
// Slate may sync a folder of the vault as a vault of its own, so each of those
// gets a record as well, with its paths counted from there: the vault folders,
// any top-level folder Slate has been syncing, and what holds a shared folder.
func (a *Admin) writeRecords(old, next *sharedState) {
	users, err := readUsers(a.env.usersFile())
	if err != nil {
		log.Printf("could not write the shared-folder records: %v", err)
		return
	}
	folders, err := readFolders(a.env.foldersFile())
	if err != nil {
		log.Printf("could not write the shared-folder records: %v", err)
		return
	}
	roots := map[string]map[string]bool{}
	for _, u := range users {
		roots[u.Name] = map[string]bool{"": true}
	}
	for _, s := range []*sharedState{old, next} {
		for _, m := range s.mappings() {
			if roots[m.User] == nil {
				roots[m.User] = map[string]bool{"": true}
			}
			for i := strings.LastIndex(m.Path, "/"); i > 0; i = strings.LastIndex(m.Path[:i], "/") {
				roots[m.User][m.Path[:i]] = true
			}
		}
	}
	for _, f := range folders {
		if !f.Removed && roots[f.User] != nil {
			roots[f.User][f.Name] = true
		}
	}
	for user, in := range roots {
		top, err := os.ReadDir(a.env.vaultOf(user))
		if err != nil {
			continue // no vault: nothing to tell, and nothing to make
		}
		for _, d := range top {
			if d.IsDir() && !strings.HasPrefix(d.Name(), ".") {
				in[d.Name()] = true
			}
		}
		for root := range in {
			if err := a.writeRecord(next, user, root); err != nil {
				log.Printf("could not write the shared-folder record in %s's vault: %v", user, errors.Unwrap(err))
			}
		}
	}
}

func (a *Admin) writeRecord(s *sharedState, user, root string) error {
	at := filepath.Join(a.env.vaultOf(user), filepath.FromSlash(root))
	dir := filepath.Join(at, ".backstage")
	file := filepath.Join(dir, recordName)
	if root != "" {
		if _, err := os.Lstat(dir); err != nil && !a.isVaultFolder(user, root) {
			return nil // an ordinary folder, not a vault of its own
		}
		if _, err := os.Stat(at); err != nil {
			return nil // a vault folder that has gone missing stays missing
		}
	}
	r := record{Version: 1, User: user, Root: root, Actions: actionBase, Folders: []recordFolder{}, Invites: []recordInvite{}}
	for _, f := range s.Folders {
		if f.Removed != nil {
			continue
		}
		m := f.member(user)
		if m == nil {
			if f.invited(user) {
				r.Invites = append(r.Invites, recordInvite{f.ID, f.Name, f.Owner})
			}
			continue
		}
		path := m.Path
		if root != "" {
			if !strings.HasPrefix(path, root+"/") {
				continue
			}
			path = path[len(root)+1:]
		}
		rf := recordFolder{ID: f.ID, Name: f.Name, Path: path, Owner: f.Owner, Members: f.memberNames(), Leave: leaveAction, Rename: moveAction}
		if f.Owner == user {
			for _, i := range f.Invites {
				rf.Invited = append(rf.Invited, i.User)
			}
		}
		r.Folders = append(r.Folders, rf)
	}
	raw, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	// Left alone when it says this already, so no device fetches it for nothing.
	if was, err := os.ReadFile(file); err == nil && bytes.Equal(was, raw) {
		return nil
	}
	if err := os.Mkdir(dir, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	return writeFileAtomic(file, raw, 0o644)
}

func (a *Admin) isVaultFolder(user, name string) bool {
	folders, err := readFolders(a.env.foldersFile())
	if err != nil {
		return false
	}
	i := findFolder(folders, user, name)
	return i >= 0 && !folders[i].Removed
}

/* -------------------------------------------------------------- the changes */

var notSlug = regexp.MustCompile(`[^a-z0-9]+`)

// newSpaceID makes an id from a name, one no other shared folder has or had.
func (s *sharedState) newSpaceID(name string, env Env) string {
	base := strings.Trim(notSlug.ReplaceAllString(strings.ToLower(name), "-"), "-")
	if len(base) > 27 {
		base = strings.TrimRight(base[:27], "-")
	}
	if base == "" {
		base = "folder"
	}
	taken := func(id string) bool {
		for _, f := range s.Folders {
			if f.ID == id {
				return true
			}
		}
		_, err := os.Lstat(env.spaceOf(id))
		return err == nil
	}
	id := base
	for n := 2; taken(id); n++ {
		id = fmt.Sprintf("%s-%d", base, n)
	}
	return id
}

func requireUser(users []entry, name string) error {
	if validName(name) != nil || find(users, name) < 0 {
		return refuse("There is no user called %s.", name)
	}
	return nil
}

// CreateShared makes a shared folder with these members, the first its owner.
func (a *Admin) CreateShared(name, path string, members []string) (id string, err error) {
	if err := validSharedName(name); err != nil {
		return "", err
	}
	if path == "" {
		path = defaultSharedPath(name)
	}
	if len(members) == 0 {
		return "", refuse("Choose at least one member.")
	}
	err = a.changeShared(func(users []entry, s *sharedState) error {
		now := a.now().UTC()
		f := &sharedFolder{ID: s.newSpaceID(name, a.env), Name: name, Owner: members[0], Created: now}
		for _, m := range members {
			if err := requireUser(users, m); err != nil {
				return err
			}
			if f.member(m) == nil {
				f.Members = append(f.Members, sharedMember{User: m, Path: path, Joined: now})
			}
		}
		s.Folders = append(s.Folders, f)
		id = f.ID
		return nil
	})
	return id, err
}

// freePlace finds where in a user's vault a shared folder can go when Slate
// makes or accepts it: Shared/<name> under root, or Shared/<name> 2 and so on.
// avoid holds names Slate has there already and has not synced.
func (a *Admin) freePlace(s *sharedState, id, user, root, name string, avoid []string) (string, error) {
	folders, err := readFolders(a.env.foldersFile())
	if err != nil {
		return "", err
	}
	for n := 1; ; n++ {
		last := name
		if n > 1 {
			last = fmt.Sprintf("%s %d", name, n)
		}
		path := defaultSharedPath(last)
		if root != "" {
			path = root + "/" + path
		}
		taken := false
		for _, v := range avoid {
			taken = taken || strings.EqualFold(v, last)
		}
		if !taken {
			err := a.checkPlace(s, folders, mapping{user, path, id})
			var ce codedError
			if err == nil {
				return path, nil
			}
			if !errors.As(err, &ce) || ce.code != "clash" || n >= 50 {
				return "", err
			}
		} else if n >= 50 {
			return "", refuseAs("clash", "There is no free place for %s in your vault.", name)
		}
	}
}

// CreateSharedIn is CreateShared for Slate: it finds the place itself, in the
// vault that Slate syncs, and invites people in the same step.
func (a *Admin) CreateSharedIn(me, root, name string, invite, avoid []string) (id, path string, err error) {
	if err := validSharedName(name); err != nil {
		return "", "", err
	}
	err = a.changeShared(func(users []entry, s *sharedState) error {
		now := a.now().UTC()
		f := &sharedFolder{ID: s.newSpaceID(name, a.env), Name: name, Owner: me, Created: now}
		if path, err = a.freePlace(s, f.ID, me, root, name, avoid); err != nil {
			return err
		}
		f.Members = []sharedMember{{User: me, Path: path, Joined: now}}
		for _, u := range invite {
			if err := requireUser(users, u); err != nil {
				return err
			}
			if u != me && !f.invited(u) {
				f.Invites = append(f.Invites, sharedInvite{User: u, At: now})
			}
		}
		s.Folders = append(s.Folders, f)
		id = f.ID
		return nil
	})
	return id, path, err
}

// AcceptInviteIn is AcceptInvite for Slate, finding the place in the same way.
func (a *Admin) AcceptInviteIn(id, me, root string, avoid []string) (path string, err error) {
	err = a.changeShared(func(_ []entry, s *sharedState) error {
		f := s.find(id)
		if f == nil || !f.invited(me) {
			return unknownShared()
		}
		if path, err = a.freePlace(s, id, me, root, f.Name, avoid); err != nil {
			return err
		}
		f.Members = append(f.Members, sharedMember{User: me, Path: path, Joined: a.now().UTC()})
		return nil
	})
	return path, err
}

// JoinShared puts the folder into a user's vault: the admin adding them.
func (a *Admin) JoinShared(id, user, path string) error {
	return a.join(id, user, path, false)
}

// AcceptInvite is the same, for a user who was invited.
func (a *Admin) AcceptInvite(id, user, path string) error {
	return a.join(id, user, path, true)
}

func (a *Admin) join(id, user, path string, invitedOnly bool) error {
	return a.changeShared(func(users []entry, s *sharedState) error {
		if err := requireUser(users, user); err != nil {
			return err
		}
		f := s.find(id)
		// To someone not invited, a folder they are not in does not exist.
		if f == nil || (invitedOnly && !f.invited(user) && f.member(user) == nil) {
			return unknownShared()
		}
		if f.member(user) != nil {
			return refuse("%s is already a member of %s.", user, f.Name)
		}
		if path == "" {
			path = defaultSharedPath(f.Name)
		}
		f.Members = append(f.Members, sharedMember{User: user, Path: path, Joined: a.now().UTC()})
		return nil
	})
}

// LeaveShared takes the folder out of one member's vault. The shared files
// stay, unless this was the last member: then they are archived.
func (a *Admin) LeaveShared(id, user string) error {
	return a.changeShared(func(_ []entry, s *sharedState) error {
		f := s.find(id)
		if f == nil || f.member(user) == nil {
			return unknownShared()
		}
		f.dropMember(user)
		return nil
	})
}

// MoveShared moves the folder within one member's own vault.
func (a *Admin) MoveShared(id, user, path string) error {
	return a.changeShared(func(_ []entry, s *sharedState) error {
		f := s.find(id)
		if f == nil || f.member(user) == nil {
			return unknownShared()
		}
		f.member(user).Path = path
		return validSharedPath(path)
	})
}

// RenameShared changes the name it goes by. Where it is in each member's vault
// is the member's own, and stays.
func (a *Admin) RenameShared(id, name string) error {
	if err := validSharedName(name); err != nil {
		return err
	}
	return a.editShared(id, func(f *sharedFolder) error { f.Name = name; return nil })
}

func (a *Admin) SetSharedOwner(id, user string) error {
	return a.editShared(id, func(f *sharedFolder) error {
		if f.member(user) == nil {
			return refuse("%s is not a member of %s, so cannot own it.", user, f.Name)
		}
		f.Owner = user
		return nil
	})
}

// RemoveShared takes it out of every vault and archives the files.
func (a *Admin) RemoveShared(id string) (archived string, err error) {
	err = a.editShared(id, func(f *sharedFolder) error { f.Members = nil; return nil })
	if err != nil {
		return "", err
	}
	s, err := readShared(a.env.sharedFile())
	if err != nil {
		return "", err
	}
	for _, f := range s.Folders {
		if f.ID == id {
			archived = f.Archived
		}
	}
	return archived, nil
}

func (a *Admin) InviteShared(id, user string) error {
	return a.changeShared(func(users []entry, s *sharedState) error {
		f := s.find(id)
		if f == nil {
			return unknownShared()
		}
		if err := requireUser(users, user); err != nil {
			return err
		}
		if f.member(user) != nil {
			return refuse("%s is already a member of %s.", user, f.Name)
		}
		if f.invited(user) {
			return refuse("%s is already invited to %s.", user, f.Name)
		}
		f.Invites = append(f.Invites, sharedInvite{User: user, At: a.now().UTC()})
		return nil
	})
}

// CancelInvite is the owner taking an invitation back, or the invited user
// declining it.
func (a *Admin) CancelInvite(id, user string) error {
	return a.editShared(id, func(f *sharedFolder) error {
		if !f.invited(user) {
			return refuseAs("unknown", "There is no such invitation.")
		}
		f.dropInvite(user)
		return nil
	})
}

func (a *Admin) editShared(id string, fn func(f *sharedFolder) error) error {
	return a.changeShared(func(_ []entry, s *sharedState) error {
		f := s.find(id)
		if f == nil {
			return unknownShared()
		}
		return fn(f)
	})
}

// dropFromShared takes a user being removed out of every shared folder, and
// forgets the paths they left: their address is refused as a whole.
func (a *Admin) dropFromShared(users []entry, user string) error {
	s, err := readShared(a.env.sharedFile())
	if err != nil {
		return err
	}
	involved := false
	for _, f := range s.Folders {
		involved = involved || (f.Removed == nil && (f.member(user) != nil || f.invited(user)))
	}
	for _, l := range s.Left {
		involved = involved || l.User == user
	}
	if !involved {
		return nil
	}
	err = a.changeSharedLocked(users, func(s *sharedState) error {
		for _, f := range s.Folders {
			f.dropMember(user)
			f.dropInvite(user)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if s, err = readShared(a.env.sharedFile()); err != nil {
		return err
	}
	var keep []leftPath
	for _, l := range s.Left {
		if l.User != user {
			keep = append(keep, l)
		}
	}
	s.Left = keep
	return writeShared(a.env.sharedFile(), s)
}

/* ------------------------------------------------------------- the listing */

type SharedRow struct {
	ID, Name, Owner string
	Members         []sharedMember
	Invites         []sharedInvite
	Others          []string // users who could still be added
	Stats           Stats
}

func (a *Admin) sharedRow(f *sharedFolder, users []entry) SharedRow {
	r := SharedRow{ID: f.ID, Name: f.Name, Owner: f.Owner, Members: f.Members, Invites: f.Invites}
	r.Stats, _ = vaultStats(a.env.spaceOf(f.ID))
	for _, u := range users {
		if f.member(u.Name) == nil && !f.invited(u.Name) {
			r.Others = append(r.Others, u.Name)
		}
	}
	sort.Strings(r.Others)
	return r
}

func (a *Admin) SharedList() ([]SharedRow, error) {
	users, err := readUsers(a.env.usersFile())
	if err != nil {
		return nil, err
	}
	s, err := readShared(a.env.sharedFile())
	if err != nil {
		return nil, err
	}
	var out []SharedRow
	for _, f := range s.Folders {
		if f.Removed == nil {
			out = append(out, a.sharedRow(f, users))
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out, nil
}
