// slate-admin is the small program inside Slate's container image. It is the
// container's entrypoint (start), the admin page and each user's own page
// (Apache runs it over CGI at /admin and /account), a CLI for the same changes
// (user …, folder …, shared …), and the healthcheck (health).
// See docs/hosting.md.
package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/cgi"
	"os"
	"strings"
	"text/tabwriter"
	"time"
)

func main() {
	log.SetFlags(0)
	env := loadEnv()
	if os.Getenv("GATEWAY_INTERFACE") != "" {
		log.SetPrefix("")
		if err := cgi.Serve(byScript(newWeb(env, newAdmin(env, true)))); err != nil {
			log.Printf("slate-admin: %v", err)
		}
		return
	}
	log.SetPrefix("slate-admin: ")
	if err := run(env, os.Args[1:], os.Stdin, os.Stdout); err != nil {
		var ue userError
		if errors.As(err, &ue) {
			fmt.Fprintln(os.Stderr, ue.msg)
		} else {
			log.Print(err)
		}
		os.Exit(1)
	}
}

func newAdmin(env Env, running bool) *Admin {
	return &Admin{
		env:    env,
		hash:   htpasswdHasher(env.Htpasswd, userCost),
		check:  htpasswdChecker(env.Htpasswd),
		reload: func(names []string) error { return applyUsers(env, names, running) },
		now:    time.Now,
	}
}

const usage = `usage:
  slate-admin user list
  slate-admin user add <name> [--password-stdin]
  slate-admin user reset <name> [--password-stdin]
  slate-admin user remove <name>
  slate-admin folder list
  slate-admin folder add <user> <folder>
  slate-admin folder remove <user> <folder>
  slate-admin shared list
  slate-admin shared add <name> <user> [<user>…]        the first one owns it
  slate-admin shared remove <id>
  slate-admin shared member-add <id> <user> [<path>]    default Shared/<name>
  slate-admin shared member-remove <id> <user>
  slate-admin archive list                              what has been removed
  slate-admin archive restore <item> [<user>…]          users: who a shared folder is for
  slate-admin archive delete <item>                     erases it for good
  slate-admin version
  slate-admin start     the container's entrypoint
  slate-admin health    the container's healthcheck

Without --password-stdin, a password is generated and printed once.`

func run(env Env, args []string, stdin io.Reader, stdout io.Writer) error {
	if len(args) == 0 {
		return userError{usage}
	}
	switch args[0] {
	case "start":
		return start(env)
	case "health":
		return health()
	case "version":
		fmt.Fprintln(stdout, version)
		return nil
	case "user", "folder", "shared", "archive":
		if err := setApacheEnv(); err != nil {
			return err
		}
		// Run as root by `docker exec`, the change is made as PUID/PGID, so the
		// files it creates belong to the same user as everything Apache writes.
		if os.Geteuid() == 0 {
			uid, err := envID("PUID", 1000)
			if err != nil {
				return err
			}
			gid, err := envID("PGID", 1000)
			if err != nil {
				return err
			}
			if err := dropTo(uid, gid); err != nil {
				return err
			}
		}
		if args[0] == "shared" {
			return sharedCommand(newAdmin(env, true), args[1:], stdout)
		}
		if args[0] == "archive" {
			return archiveCommand(newAdmin(env, true), args[1:], stdout)
		}
		if args[0] == "folder" {
			return folderCommand(newAdmin(env, true), args[1:], stdout)
		}
		return userCommand(newAdmin(env, true), args[1:], stdin, stdout)
	}
	return userError{usage}
}

func userCommand(a *Admin, args []string, stdin io.Reader, stdout io.Writer) error {
	if len(args) == 0 {
		return userError{usage}
	}
	cmd, rest := args[0], args[1:]
	if cmd == "list" {
		if len(rest) != 0 {
			return userError{usage}
		}
		o, err := a.Overview()
		if err != nil {
			return err
		}
		tw := tabwriter.NewWriter(stdout, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "NAME\tSIGN-IN\tFILES\tSIZE\tLAST CHANGE")
		for _, u := range o.Users {
			signIn := "yes"
			if !u.SignIn {
				signIn = "no"
			}
			last := "-"
			if !u.Stats.LastChange.IsZero() {
				last = u.Stats.LastChange.UTC().Format("2006-01-02 15:04 UTC")
			}
			if !u.Stats.Exists {
				last = "folder missing"
			}
			fmt.Fprintf(tw, "%s\t%s\t%d\t%s\t%s\n", u.Name, signIn, u.Stats.Files, humanBytes(u.Stats.Bytes), last)
		}
		return tw.Flush()
	}

	if len(rest) == 0 {
		return userError{usage}
	}
	name, flags := rest[0], rest[1:]
	fromStdin := false
	for _, f := range flags {
		if f != "--password-stdin" || cmd == "remove" {
			return userError{usage}
		}
		fromStdin = true
	}
	password := ""
	if fromStdin {
		line, err := bufio.NewReader(stdin).ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		if password = strings.TrimRight(line, "\r\n"); password == "" {
			return refuse("No password was given on stdin.")
		}
	}

	switch cmd {
	case "add":
		if err := notReserved(name); err != nil {
			return err
		}
		pw, kept, err := a.AddUser(name, password)
		if err != nil {
			return err
		}
		if kept {
			fmt.Fprintf(stdout, "Kept the folder that was already there for %s.\n", name)
		}
		if !fromStdin {
			fmt.Fprintf(stdout, "Added %s. Password (shown once): %s\n", name, pw)
		} else {
			fmt.Fprintf(stdout, "Added %s.\n", name)
		}
	case "reset":
		pw, err := a.ResetPassword(name, password)
		if err != nil {
			return err
		}
		if !fromStdin {
			fmt.Fprintf(stdout, "New password for %s (shown once): %s\n", name, pw)
		} else {
			fmt.Fprintf(stdout, "Changed the password for %s.\n", name)
		}
	case "remove":
		archived, err := a.RemoveUser(name)
		if err != nil {
			return err
		}
		if archived != "" {
			fmt.Fprintf(stdout, "Removed %s. Their vault is now .deleted/%s.\n", name, archived)
		} else {
			fmt.Fprintf(stdout, "Removed %s.\n", name)
		}
	default:
		return userError{usage}
	}
	return nil
}

func folderCommand(a *Admin, args []string, stdout io.Writer) error {
	switch {
	case len(args) == 1 && args[0] == "list":
		o, err := a.Overview()
		if err != nil {
			return err
		}
		tw := tabwriter.NewWriter(stdout, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "USER\tFOLDER\tFILES\tSIZE")
		for _, u := range o.Users {
			for _, f := range u.Folders {
				size := humanBytes(f.Stats.Bytes)
				if !f.Stats.Exists {
					size = "folder missing"
				}
				fmt.Fprintf(tw, "%s\t%s\t%d\t%s\n", u.Name, f.Name, f.Stats.Files, size)
			}
		}
		return tw.Flush()
	case len(args) == 3 && args[0] == "add":
		kept, err := a.AddFolder(args[1], args[2])
		if err != nil {
			return err
		}
		if kept {
			fmt.Fprintf(stdout, "Kept the folder %s that was already in %s's vault.\n", args[2], args[1])
		}
		fmt.Fprintf(stdout, "Added the vault folder %s for %s.\n", args[2], args[1])
		return nil
	case len(args) == 3 && args[0] == "remove":
		archived, err := a.RemoveFolder(args[1], args[2])
		if err != nil {
			return err
		}
		if archived != "" {
			fmt.Fprintf(stdout, "Removed %s from %s's vault. It is now .deleted/%s.\n", args[2], args[1], archived)
		} else {
			fmt.Fprintf(stdout, "Removed %s from %s's vault.\n", args[2], args[1])
		}
		return nil
	}
	return userError{usage}
}

func sharedCommand(a *Admin, args []string, stdout io.Writer) error {
	if len(args) == 0 {
		return userError{usage}
	}
	switch cmd, rest := args[0], args[1:]; {
	case cmd == "list" && len(rest) == 0:
		rows, err := a.SharedList()
		if err != nil {
			return err
		}
		tw := tabwriter.NewWriter(stdout, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "ID\tNAME\tOWNER\tMEMBERS\tFILES\tSIZE")
		for _, r := range rows {
			var members []string
			for _, m := range r.Members {
				members = append(members, m.User)
			}
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%d\t%s\n", r.ID, r.Name, r.Owner, strings.Join(members, ","), r.Stats.Files, humanBytes(r.Stats.Bytes))
		}
		return tw.Flush()
	case cmd == "add" && len(rest) >= 2:
		id, err := a.CreateShared(rest[0], "", rest[1:])
		if err != nil {
			return err
		}
		fmt.Fprintf(stdout, "Shared %s with %s. Its id is %s.\n", rest[0], strings.Join(rest[1:], ", "), id)
		return nil
	case cmd == "remove" && len(rest) == 1:
		archived, err := a.RemoveShared(rest[0])
		if err != nil {
			return err
		}
		fmt.Fprintf(stdout, "Removed %s from every vault. Its files are now in .deleted/%s.\n", rest[0], archived)
		return nil
	case cmd == "member-add" && (len(rest) == 2 || len(rest) == 3):
		path := ""
		if len(rest) == 3 {
			path = rest[2]
		}
		if err := a.JoinShared(rest[0], rest[1], path); err != nil {
			return err
		}
		fmt.Fprintf(stdout, "Added %s to %s.\n", rest[1], rest[0])
		return nil
	case cmd == "member-remove" && len(rest) == 2:
		if err := a.LeaveShared(rest[0], rest[1]); err != nil {
			return err
		}
		fmt.Fprintf(stdout, "Removed %s from %s.\n", rest[1], rest[0])
		return nil
	}
	return userError{usage}
}

// health asks Apache for the app's front page, from inside the container.
func health() error {
	c := http.Client{Timeout: 4 * time.Second}
	req, err := http.NewRequest("GET", "http://127.0.0.1:8080/", nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "slate-healthcheck") // kept out of the access log
	res, err := c.Do(req)
	if err != nil {
		return err
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("/ answered %d", res.StatusCode)
	}
	return nil
}
