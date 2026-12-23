package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
)

// The relay: Slate posts to /account/ai/…, signed in as for its vault, and
// this sends it on with the server's key. Apache runs it over CGI, one process
// for each request while it lasts, and streams what it writes.
//
// It is here and not in Apache's proxy so that the key is in no config file,
// a change needs no reload, and the request can be looked at: only what Slate
// sends is passed on, and always with the profile's own model.

const (
	relayBase = "/account/ai/"
	// A photograph for Transcribe is a few MB. This is only to keep one request
	// from filling the memory.
	maxRelayBody = 32 << 20
	// How long a provider may take to start answering. A local model reading a
	// picture on a small machine takes minutes. slate.conf waits as long.
	relayPatience = 5 * time.Minute
)

var aiClient = &http.Client{
	Transport: &http.Transport{
		Proxy:                 nil, // never one taken from the environment
		DialContext:           (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: relayPatience,
		DisableKeepAlives:     true,
		ForceAttemptHTTP2:     true,
	},
	// A redirect would take the key and the text somewhere nobody chose.
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func aiRequest(ctx context.Context, p *aiProfile, method, address string, body []byte) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, address, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "Slate")
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
	}
	switch {
	case p.Key == "":
	case p.protocol() == "gemini":
		req.Header.Set("X-Goog-Api-Key", p.Key)
	default:
		req.Header.Set("Authorization", "Bearer "+p.Key)
	}
	return req, nil
}

/* ---------------------------------------------------------------- the relay */

// relayError is what Slate shows, in the shape providers use themselves.
func relayError(rw http.ResponseWriter, status int, format string, a ...any) {
	answer(rw, status, map[string]any{"error": map[string]string{"message": fmt.Sprintf(format, a...)}})
}

var geminiCall = regexp.MustCompile(`^gemini/models/[^/]+:(generateContent|streamGenerateContent)$`)

func (w *web) relayAI(rw http.ResponseWriter, r *http.Request, me string, body io.ReadCloser) {
	if r.Method != http.MethodPost {
		rw.Header().Set("Allow", "POST")
		relayError(rw, http.StatusMethodNotAllowed, "This is a POST.")
		return
	}
	// The same two locks as the actions: see actionHeader.
	if r.Header.Get(actionHeader) == "" || !sameOrigin(r) {
		relayError(rw, http.StatusForbidden, "This request did not come from Slate at this address.")
		return
	}
	s, err := readAI(w.env.aiFile())
	if err != nil {
		log.Printf("slate-admin: %v", err)
		relayError(rw, http.StatusInternalServerError, "Something went wrong on the server. The container's log has the details.")
		return
	}
	p := s.of(me)
	if p == nil {
		relayError(rw, http.StatusForbidden, "This server does not offer you AI any more.")
		return
	}
	call := strings.TrimPrefix(r.URL.Path, relayBase)
	verb := geminiCall.FindStringSubmatch(call)
	if call != "openai/chat/completions" && verb == nil {
		relayError(rw, http.StatusNotFound, "There is no such call.")
		return
	}
	if p.Mode != aiRelay || (p.protocol() == "gemini") != (verb != nil) {
		relayError(rw, http.StatusConflict, "The AI on this server has been set up differently since. Open Settings → AI, then try again.")
		return
	}

	raw, err := io.ReadAll(http.MaxBytesReader(rw, body, maxRelayBody))
	if err != nil {
		var big *http.MaxBytesError
		if errors.As(err, &big) {
			relayError(rw, http.StatusRequestEntityTooLarge, "That is more than this server passes on in one request.")
			return
		}
		relayError(rw, http.StatusBadRequest, "The request could not be read.")
		return
	}
	var send []byte
	var address string
	if verb != nil {
		var model string
		if send, model, err = geminiBody(p, raw); err == nil {
			address = p.URL + "/models/" + url.PathEscape(model) + ":" + verb[1]
			if verb[1] == "streamGenerateContent" {
				address += "?alt=sse"
			}
		}
	} else {
		send, err = openAIBody(p, raw)
		address = p.URL + "/chat/completions"
	}
	if err != nil {
		var ue userError
		if errors.As(err, &ue) {
			relayError(rw, http.StatusBadRequest, "%s", ue.msg)
		} else {
			relayError(rw, http.StatusBadRequest, "The request could not be read.")
		}
		return
	}
	req, err := aiRequest(r.Context(), p, http.MethodPost, address, send)
	if err != nil {
		relayError(rw, http.StatusBadGateway, "The address set for %s cannot be used.", p.Name)
		return
	}
	res, err := aiClient.Do(req)
	if err != nil {
		relayError(rw, http.StatusBadGateway, "This server could not reach %s: %s", p.Name, whyNot(err))
		return
	}
	defer res.Body.Close()
	switch {
	case res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden:
		// Never passed on as it is: to Slate a 401 is a wrong password for the
		// vault, and the provider's message may quote part of the key.
		relayError(rw, http.StatusBadGateway, "%s refused this server's key. Whoever runs the server can change it.", p.Name)
		return
	case res.StatusCode >= 300 && res.StatusCode < 400 || res.StatusCode < 200:
		relayError(rw, http.StatusBadGateway, "%s answered with a redirect, which is not followed. The address may be wrong.", p.Name)
		return
	}
	// The answer comes from this origin now, so it is never anything a browser
	// would run.
	kind, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if kind != "application/json" && kind != "text/event-stream" {
		kind = "text/plain; charset=utf-8"
	}
	rw.Header().Set("Content-Type", kind)
	rw.Header().Set("X-Content-Type-Options", "nosniff")
	rw.Header().Set("X-Accel-Buffering", "no") // or Nginx holds a streamed answer back
	rw.WriteHeader(res.StatusCode)
	flush, _ := rw.(http.Flusher)
	buf := make([]byte, 32<<10)
	for {
		n, err := res.Body.Read(buf)
		if n > 0 {
			if _, werr := rw.Write(buf[:n]); werr != nil {
				return
			}
			if flush != nil {
				flush.Flush()
			}
		}
		if err != nil {
			return
		}
	}
}

// whyNot says why a request failed without its address, which users of a
// relay are not told.
func whyNot(err error) string {
	var ue *url.Error
	if errors.As(err, &ue) {
		err = ue.Err
	}
	var dns *net.DNSError
	var op *net.OpError
	var timeout net.Error
	switch {
	case errors.As(err, &dns):
		return "its name could not be looked up."
	case errors.As(err, &timeout) && timeout.Timeout():
		return "it did not answer in time."
	case errors.As(err, &op) && op.Op == "dial":
		return "nothing is answering at its address."
	case strings.Contains(err.Error(), "tls:") || strings.Contains(err.Error(), "x509:"):
		return "its certificate could not be verified."
	}
	return "the connection failed."
}

// pick keeps the fields Slate sends and drops the rest, so that a key is not
// there for whatever else its provider can do.
func pick(raw []byte, fields ...string) (map[string]json.RawMessage, error) {
	var all map[string]json.RawMessage
	if err := json.Unmarshal(raw, &all); err != nil || all == nil {
		return nil, errors.New("not a JSON object")
	}
	for k := range all {
		if !slices.Contains(fields, k) {
			delete(all, k)
		}
	}
	return all, nil
}

// modelFor is the profile's model for the request: what the device named does
// not matter, so a change by the admin is in force at once.
func (p *aiProfile) modelFor(picture bool) (string, error) {
	if !picture {
		return p.textModel(), nil
	}
	if p.Vision == "" {
		return "", refuse("%s has no model that reads pictures.", p.Name)
	}
	return p.Vision, nil
}

func openAIBody(p *aiProfile, raw []byte) ([]byte, error) {
	q, err := pick(raw, "messages", "temperature", "stream")
	if err != nil {
		return nil, err
	}
	var messages []struct {
		Content json.RawMessage `json:"content"`
	}
	if err := json.Unmarshal(q["messages"], &messages); err != nil {
		return nil, err
	}
	picture := false
	for _, m := range messages {
		var parts []struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(m.Content, &parts) == nil { // otherwise it is a string
			for _, part := range parts {
				picture = picture || part.Type != "text"
			}
		}
	}
	model, err := p.modelFor(picture)
	if err != nil {
		return nil, err
	}
	q["model"], _ = json.Marshal(model)
	return json.Marshal(q)
}

func geminiBody(p *aiProfile, raw []byte) (send []byte, model string, err error) {
	q, err := pick(raw, "systemInstruction", "contents", "generationConfig")
	if err != nil {
		return nil, "", err
	}
	var contents []struct {
		Parts []map[string]json.RawMessage `json:"parts"`
	}
	if err := json.Unmarshal(q["contents"], &contents); err != nil {
		return nil, "", err
	}
	picture := false
	for _, c := range contents {
		for _, part := range c.Parts {
			_, text := part["text"]
			picture = picture || !text
		}
	}
	if model, err = p.modelFor(picture); err != nil {
		return nil, "", err
	}
	send, err = json.Marshal(q)
	return send, model, err
}

/* ------------------------------------------------------------ the Test button */

type aiTest struct {
	OK      bool
	Message string
}

// testAI asks the provider for its models: the cheapest request that proves
// the address and the key, and it costs nothing.
func testAI(ctx context.Context, p *aiProfile) aiTest {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	bad := func(format string, a ...any) aiTest { return aiTest{false, fmt.Sprintf(format, a...)} }
	address := p.URL + "/models"
	if p.protocol() == "gemini" {
		address += "?pageSize=1000"
	}
	req, err := aiRequest(ctx, p, http.MethodGet, address, nil)
	if err != nil {
		return bad("The address cannot be used.")
	}
	res, err := aiClient.Do(req)
	if err != nil {
		return bad("No connection from this server: %s", whyNot(err))
	}
	defer res.Body.Close()
	switch {
	case res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden ||
		res.StatusCode == http.StatusBadRequest && p.protocol() == "gemini": // Gemini's answer to a bad key
		if p.Key == "" {
			return bad("It answered, and wants a key.")
		}
		return bad("It answered, and refused the key.")
	case res.StatusCode != http.StatusOK:
		return bad("It answered with HTTP %d. Check the address: most end in /v1.", res.StatusCode)
	}
	var list struct {
		Data   []struct{ ID string }
		Models []struct{ Name string }
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 8<<20)).Decode(&list); err != nil {
		return bad("It answered, but not with a list of models. Check the address: most end in /v1.")
	}
	var found []string
	for _, m := range list.Data {
		found = append(found, m.ID)
	}
	for _, m := range list.Models {
		found = append(found, strings.TrimPrefix(m.Name, "models/"))
	}
	var missing []string
	for _, m := range slices.Compact([]string{p.textModel(), p.Vision}) {
		if m != "" && !slices.Contains(found, m) && !slices.Contains(found, m+":latest") {
			missing = append(missing, m)
		}
	}
	if len(missing) > 0 {
		some := found[:min(len(found), 12)]
		return bad("Connected, but it does not list %s. It has: %s", strings.Join(missing, " or "), strings.Join(some, ", "))
	}
	return aiTest{true, "Connected. It lists the models set here."}
}
