package main

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// picture is w by h: red on the left third, green in the middle, blue on the right.
func picture(w, h int) *image.RGBA {
	m := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			m.SetRGBA(x, y, [3]color.RGBA{{255, 0, 0, 255}, {0, 255, 0, 255}, {0, 0, 255, 255}}[x*3/w])
		}
	}
	return m
}

func asPNG(m image.Image) []byte { var b bytes.Buffer; png.Encode(&b, m); return b.Bytes() }

func TestSquarePhoto(t *testing.T) {
	out, err := squarePhoto(asPNG(picture(900, 300)))
	must(t, err)
	m, kind, err := image.Decode(bytes.NewReader(out))
	must(t, err)
	if kind != "jpeg" || m.Bounds().Dx() != photoSide || m.Bounds().Dy() != photoSide {
		t.Fatalf("%s %v", kind, m.Bounds())
	}
	for _, x := range []int{4, 128, 250} { // only the middle third is left
		if r, g, b, _ := m.At(x, 100).RGBA(); r > 0x2000 || g < 0xd000 || b > 0x2000 {
			t.Errorf("at %d: %x %x %x", x, r, g, b)
		}
	}
	// A small one is not blown up, and transparent is white.
	out, err = squarePhoto(asPNG(image.NewRGBA(image.Rect(0, 0, 40, 90))))
	must(t, err)
	m, _, _ = image.Decode(bytes.NewReader(out))
	if r, _, _, _ := m.At(20, 20).RGBA(); m.Bounds().Dx() != 40 || r < 0xf000 {
		t.Errorf("%v %x", m.Bounds(), r)
	}

	// What else was in the file is not in the photo.
	var b bytes.Buffer
	jpeg.Encode(&b, picture(300, 300), nil)
	raw := b.Bytes()
	secret := "Exif\x00\x00GPS 51.5007"
	tagged := append(append(append([]byte{}, raw[:2]...), 0xff, 0xe1, 0, byte(len(secret)+2)), append([]byte(secret), raw[2:]...)...)
	out, err = squarePhoto(tagged)
	must(t, err)
	if bytes.Contains(out, []byte("GPS")) {
		t.Error("the place it was taken is still in it")
	}

	huge := asPNG(image.NewGray(image.Rect(0, 0, 6000, 5000)))
	for name, bad := range map[string][]byte{"text": []byte("<svg onload=alert(1)>"), "empty": {}, "cut short": raw[:200], "huge": huge} {
		if _, err := squarePhoto(bad); !isRefusal(err) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func upload(h http.Handler, path, token, name, origin string, raw []byte) *httptest.ResponseRecorder {
	var b bytes.Buffer
	m := multipart.NewWriter(&b)
	m.WriteField("token", token)
	m.WriteField("name", name)
	part, _ := m.CreateFormFile("photo", "../../evil.jpg")
	part.Write(raw)
	m.Close()
	r := httptest.NewRequest("POST", "http://notes.example.com"+path, &b)
	r.Header.Set("Content-Type", m.FormDataContentType())
	r.Header.Set("Origin", origin)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

func TestPhotos(t *testing.T) {
	f, w, tok := newTestWeb(t)
	for _, u := range []string{"alice", "bob", "carol"} {
		f.admin.AddUser(u, "")
	}
	f.admin.CreateShared("Family", "", []string{"alice", "bob"})
	f.admin.InviteShared("family", "carol")
	pic := asPNG(picture(60, 60))

	alice, aliceTok := f.as("alice")
	// The name in the form is not whose photo it is.
	if rec := upload(alice, "/account/photo", aliceTok, "bob", testOrigin, pic); rec.Header().Get("Location") != "/account/profile" {
		t.Fatalf("alice's: %d %s", rec.Code, rec.Body)
	}
	if _, err := os.Stat(f.env.photoOf("bob")); err == nil {
		t.Fatal("alice set bob's photo")
	}
	if rec := upload(w, "/admin/photo", tok, "carol", testOrigin, pic); rec.Header().Get("Location") != "/admin/user?name=carol" {
		t.Fatalf("carol's, by the admin: %d %s", rec.Code, rec.Body)
	}
	if fi, err := os.Stat(f.env.photoOf("alice")); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("%v %v", fi, err)
	}

	// Who may see whose.
	for _, c := range []struct {
		who, whose string
		code       int
	}{{"alice", "alice", 200}, {"bob", "alice", 200}, {"carol", "alice", 404}, {"alice", "carol", 404}, {"carol", "carol", 200}, {"alice", "bob", 404}, {"alice", "../photos/alice", 404}} {
		h, _ := f.as(c.who)
		rec := get(h, "/account/photo?name="+c.whose)
		if rec.Code != c.code {
			t.Errorf("%s asking for %s: %d", c.who, c.whose, rec.Code)
		}
		if rec.Code == 200 && (rec.Header().Get("Content-Type") != "image/jpeg" || !strings.HasPrefix(rec.Header().Get("Cache-Control"), "private")) {
			t.Errorf("headers: %v", rec.Header())
		}
	}
	h, _ := f.as("bob")
	if b := get(h, "/account/share?id=family").Body.String(); !strings.Contains(b, `src="/account/photo?name=alice&amp;v=`) {
		t.Error("bob does not see alice's photo among the members")
	}
	h, _ = f.as("carol")
	if b := get(h, "/account/").Body.String(); strings.Contains(b, "photo?name=alice") {
		t.Error("carol does")
	}
	if b := get(w, "/admin/users").Body.String(); !strings.Contains(b, `src="/admin/photo?name=alice&amp;v=`) || !strings.Contains(b, `src="/admin/photo?name=carol&amp;v=`) || strings.Contains(b, "photo?name=bob") {
		t.Error("the admin's list lacks the photos")
	}

	for what, rec := range map[string]*httptest.ResponseRecorder{
		"another origin":      upload(w, "/admin/photo", tok, "alice", "https://evil.example", pic),
		"no token":            upload(w, "/admin/photo", "", "alice", testOrigin, pic),
		"alice's, for admin":  upload(w, "/admin/photo", aliceTok, "alice", testOrigin, pic),
		"admin's, for a user": upload(alice, "/account/photo", tok, "alice", testOrigin, pic),
	} {
		if rec.Code != 403 {
			t.Errorf("%s: %d", what, rec.Code)
		}
	}
	for what, rec := range map[string]*httptest.ResponseRecorder{
		"no such user":  upload(w, "/admin/photo", tok, "nobody", testOrigin, pic),
		"a path":        upload(w, "/admin/photo", tok, "../x", testOrigin, pic),
		"not a picture": upload(alice, "/account/photo", aliceTok, "", testOrigin, []byte("hello")),
		"nothing":       upload(alice, "/account/photo", aliceTok, "", testOrigin, nil),
		"too large":     upload(alice, "/account/photo", aliceTok, "", testOrigin, make([]byte, maxPhoto+maxBody+1)),
	} {
		if rec.Code != 400 {
			t.Errorf("%s: %d", what, rec.Code)
		}
		if what == "too large" && !strings.Contains(rec.Body.String(), "too large") {
			t.Error("it does not say it was too large")
		}
	}

	if rec := f.act("alice", "photo/remove", map[string][]string{}); rec.Code != 303 {
		t.Errorf("removing: %d", rec.Code)
	}
	f.admin.RemoveUser("carol")
	if left, _ := os.ReadDir(f.env.photosDir()); len(left) != 0 {
		t.Errorf("photos left: %v", left)
	}
}
