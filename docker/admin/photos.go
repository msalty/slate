package main

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// A user's photo is /config/photos/<name>.jpg, a small square shown beside
// their name on both portals. The user sets it, or the admin does. It is seen
// by the admin, the user, and the people they share a folder with.
//
// What is uploaded is never kept: it is decoded, cropped, and drawn again, so
// where and when it was taken, and anything else in the file, stays behind. The
// pages' script does the same before sending, for the sake of the upload.

const (
	photoSide   = 256
	maxPhoto    = 10 << 20     // an upload
	maxPhotoPix = 25_000_000   // decoded: a small file can hold a huge picture
	drainLimit  = 2 * maxPhoto // see byScript
)

func (e Env) photosDir() string { return filepath.Join(e.ConfigDir, "photos") }
func (e Env) photoOf(name string) string {
	return filepath.Join(e.photosDir(), name+".jpg")
}

// squarePhoto reads a picture and gives its middle as a small square JPEG.
func squarePhoto(raw []byte) ([]byte, error) {
	notOne := refuse("That is not a picture this server can read. Use a JPEG, PNG or GIF.")
	c, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil || c.Width < 1 || c.Height < 1 {
		return nil, notOne
	}
	if int64(c.Width)*int64(c.Height) > maxPhotoPix {
		return nil, refuse("That picture is too large: use one of up to 25 megapixels.")
	}
	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, notOne
	}
	b := src.Bounds()
	crop := min(b.Dx(), b.Dy())
	if crop < 1 {
		return nil, notOne
	}
	left, top := b.Min.X+(b.Dx()-crop)/2, b.Min.Y+(b.Dy()-crop)/2
	side := min(crop, photoSide)
	dst := image.NewRGBA(image.Rect(0, 0, side, side))
	// Each pixel is the average of those it stands for, on white where the
	// picture is transparent.
	for y := 0; y < side; y++ {
		y0, y1 := top+y*crop/side, top+(y+1)*crop/side
		for x := 0; x < side; x++ {
			x0, x1 := left+x*crop/side, left+(x+1)*crop/side
			var r, g, bl, n uint64
			for sy := y0; sy < y1; sy++ {
				for sx := x0; sx < x1; sx++ {
					pr, pg, pb, pa := src.At(sx, sy).RGBA()
					white := uint64(0xffff - pa)
					r, g, bl, n = r+uint64(pr)+white, g+uint64(pg)+white, bl+uint64(pb)+white, n+1
				}
			}
			dst.SetRGBA(x, y, color.RGBA{uint8(r / n >> 8), uint8(g / n >> 8), uint8(bl / n >> 8), 255})
		}
	}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, dst, &jpeg.Options{Quality: 88}); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// SetPhoto gives a user a photo; nil takes it away.
func (a *Admin) SetPhoto(name string, raw []byte) error {
	var photo []byte
	if raw != nil {
		var err error
		if photo, err = squarePhoto(raw); err != nil {
			return err
		}
	}
	return a.locked(func() error {
		users, err := readUsers(a.env.usersFile())
		if err != nil {
			return err
		}
		if err := requireUser(users, name); err != nil {
			return err
		}
		if photo == nil {
			return a.dropPhoto(name)
		}
		if err := os.Mkdir(a.env.photosDir(), 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		return writeFileAtomic(a.env.photoOf(name), photo, 0o600)
	})
}

func (a *Admin) dropPhoto(name string) error {
	if err := os.Remove(a.env.photoOf(name)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

/* --------------------------------------------------------------- the pages */

// maySee says whose photo and name this page may show. On /account/ those are
// the signed-in user's and those of the people in a folder with them.
func (w *web) maySee() func(name string) bool {
	if !w.account {
		return func(string) bool { return true }
	}
	known := map[string]bool{w.me: true}
	if s, err := readShared(w.env.sharedFile()); err == nil {
		for _, f := range s.Folders {
			if f.Removed == nil && f.member(w.me) != nil {
				for _, m := range f.Members {
					known[m.User] = true
				}
			}
		}
	}
	return func(name string) bool { return known[name] }
}

// photoURLs are the photos this page may show, by user.
func (w *web) photoURLs() map[string]string {
	files, err := os.ReadDir(w.env.photosDir())
	if err != nil || len(files) == 0 {
		return nil
	}
	portal, may := "/admin/", w.maySee()
	if w.account {
		portal = "/account/"
	}
	out := map[string]string{}
	for _, d := range files {
		name, ok := strings.CutSuffix(d.Name(), ".jpg")
		if !ok || validName(name) != nil || !may(name) {
			continue
		}
		if fi, err := d.Info(); err == nil {
			// A new photo is a new address, so a browser may keep each one.
			out[name] = portal + "photo?name=" + url.QueryEscape(name) + "&v=" + strconv.FormatInt(fi.ModTime().UnixNano(), 36)
		}
	}
	return out
}

func (w *web) servePhoto(rw http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("name")
	if w.photoURLs()[name] == "" {
		http.NotFound(rw, r)
		return
	}
	raw, err := os.ReadFile(w.env.photoOf(name))
	if err != nil {
		http.NotFound(rw, r)
		return
	}
	rw.Header().Set("Content-Type", "image/jpeg")
	rw.Header().Set("X-Content-Type-Options", "nosniff")
	rw.Header().Set("Cache-Control", "private, max-age=86400")
	rw.Write(raw)
}

// readPhotoForm reads an upload before anything else looks at the form, since
// one that is too large would otherwise look like a form without its token.
func (w *web) readPhotoForm(rw http.ResponseWriter, r *http.Request, body io.ReadCloser) error {
	r.Body = http.MaxBytesReader(rw, body, maxPhoto+maxBody)
	err := r.ParseMultipartForm(maxPhoto + maxBody)
	var big *http.MaxBytesError
	if errors.As(err, &big) {
		return refuse("That file is too large: a photo can be up to 10 MiB.")
	}
	return nil // anything else has no token either, and is refused for that
}

// postPhoto is the same form on both portals.
func (w *web) postPhoto(rw http.ResponseWriter, r *http.Request, name, back string, remove bool) {
	var raw []byte
	if !remove {
		f, _, err := r.FormFile("photo")
		if err == nil {
			raw, err = io.ReadAll(f)
			f.Close()
		}
		if err != nil || len(raw) == 0 {
			w.refused(rw, r, refuse("Choose a picture first."))
			return
		}
	}
	if err := w.admin.SetPhoto(name, raw); err != nil {
		w.refused(rw, r, err)
		return
	}
	seeOther(rw, r, back)
}
