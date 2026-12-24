// Package server is the hardened loopback-only HTTP server: static files, JSON API, SSE protocol v1.
//
// Invariants:
//   - Binds 127.0.0.1 only. Every request must carry Host 127.0.0.1:<port> or localhost:<port> (DNS-rebinding
//     defence); a present Origin header must equal http://<Host>. Violations -> 403.
//   - Only GET and HEAD are served; anything else -> 405. The server is read-only by design.
//   - Static files are resolved inside WebRoot with a resolve-and-prefix check; traversal -> 403; dotfiles -> 404.
//   - This package never redacts: callers pass payloads that are redacted already.
//   - It makes no outbound requests.
//   - Wire format: docs/PROTOCOL.md. Frame = "data: " + JSON({v:1,type,seq,data}) + "\n\n".
package server

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"kulis/internal/jsx"
	"kulis/internal/safe"
)

// APIVersion is the SSE/JSON protocol version.
const APIVersion = 1

var mimeTypes = map[string]string{
	".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
	".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".woff2": "font/woff2",
}

const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; media-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

// RawResponse is an answer that is sent as it is (vault routes).
type RawResponse struct {
	Status  int
	Headers map[string]string
	Body    []byte
}

// Handler answers one endpoint: a value sent as JSON, nil for a 404, or a *RawResponse.
type Handler func(q url.Values) (any, error)

// BadQuery is returned by a Handler for a 400.
var BadQuery = errors.New("bad_query")

// API is what the app serves: the endpoints by path (/api/events is the server's own), and what a new SSE client gets first.
type API struct {
	Snapshot func() any
	Limits   func() any // optional
	Routes   map[string]Handler
}

// Options configure the server.
type Options struct {
	Port            int
	WebRoot         string
	API             *API
	Bus             *Bus
	PatchCoalesceMs int
	HeartbeatMs     int
}

// Server is a running server.
type Server struct {
	Port    int
	o       Options
	ln      net.Listener
	srv     *http.Server
	root    string
	mu      sync.Mutex
	clients map[*client]struct{}
	closed  bool
	unsub   func()

	pmu          sync.Mutex
	flushMu      sync.Mutex // one patch flush at a time, so a later one never overtakes it
	pending      map[string]any
	pendingOrder []string
	pendingTimer *time.Timer
	anon         int
}

func securityHeaders(h http.Header) {
	h.Set("Content-Security-Policy", csp)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
}

func sendText(w http.ResponseWriter, r *http.Request, status int, body string, extra map[string]string) {
	h := w.Header()
	securityHeaders(h)
	h.Set("Content-Type", "text/plain; charset=utf-8")
	for k, v := range extra {
		h.Set(k, v)
	}
	h.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(body))
	}
}

// Start listens on 127.0.0.1:port (0 = any free port) and serves until Close.
func Start(o Options) (*Server, error) {
	if o.API == nil || o.Bus == nil {
		return nil, errors.New("server needs API and Bus")
	}
	if o.PatchCoalesceMs <= 0 {
		o.PatchCoalesceMs = 250
	}
	if o.HeartbeatMs <= 0 {
		o.HeartbeatMs = 15000
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", o.Port))
	if err != nil {
		return nil, err
	}
	s := &Server{o: o, ln: ln, clients: map[*client]struct{}{}}
	s.Port = ln.Addr().(*net.TCPAddr).Port
	if o.WebRoot != "" {
		if abs, err := filepath.Abs(o.WebRoot); err == nil {
			s.root = abs
		}
	}
	s.unsub = o.Bus.Subscribe(s.onBus)
	s.srv = &http.Server{Handler: s, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 5 * time.Second}
	go func() { _ = s.srv.Serve(ln) }()
	return s, nil
}

// Close stops listening, ends every SSE stream and releases timers.
func (s *Server) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	cs := make([]*client, 0, len(s.clients))
	for c := range s.clients {
		cs = append(cs, c)
	}
	s.clients = map[*client]struct{}{}
	s.mu.Unlock()
	s.unsub()
	s.pmu.Lock()
	if s.pendingTimer != nil {
		s.pendingTimer.Stop()
	}
	s.pmu.Unlock()
	for _, c := range cs {
		c.drop()
	}
	_ = s.srv.Close()
}

// parseQuery reads a query string like URLSearchParams: a malformed escape stays as typed and `;` is an ordinary
// character (net/url drops such pairs, so a search for `100%` answered "bad request").
func parseQuery(raw string) url.Values {
	q := url.Values{}
	for _, pair := range strings.Split(raw, "&") {
		if pair == "" {
			continue
		}
		k, v, _ := strings.Cut(pair, "=")
		k = unescapeLoose(k)
		q[k] = append(q[k], unescapeLoose(v))
	}
	return q
}

func unescapeLoose(s string) string {
	if strings.IndexAny(s, "%+") < 0 {
		return string([]rune(s))
	}
	b := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		switch {
		case s[i] == '+':
			b = append(b, ' ')
		case s[i] == '%' && i+2 < len(s):
			n, err := strconv.ParseUint(s[i+1:i+3], 16, 8)
			if err != nil {
				b = append(b, '%')
				continue
			}
			b = append(b, byte(n))
			i += 2
		default:
			b = append(b, s[i])
		}
	}
	return string([]rune(string(b))) // invalid UTF-8 becomes U+FFFD
}

var rawTraversal = regexp.MustCompile(`(^|/)\.\.(/|$)`)

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	defer func() {
		if v := recover(); v != nil {
			if v == http.ErrAbortHandler {
				panic(v)
			}
			sendText(w, r, 500, "internal error", nil)
		}
	}()
	hostHdr := r.Host
	lh := strings.ToLower(hostHdr)
	// An absolute-form request line replaces the Host header in r.Host, so the header can no longer be checked: no
	// browser sends that form to an origin server.
	if hostHdr == "" || r.URL.Host != "" || (lh != fmt.Sprintf("127.0.0.1:%d", s.Port) && lh != fmt.Sprintf("localhost:%d", s.Port)) {
		sendText(w, r, 403, "forbidden host", nil)
		return
	}
	if origins, ok := r.Header["Origin"]; ok && (len(origins) != 1 || origins[0] != "http://"+hostHdr) {
		sendText(w, r, 403, "forbidden origin", nil)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		sendText(w, r, 405, "method not allowed", map[string]string{"Allow": "GET, HEAD"})
		return
	}
	rawPath := r.RequestURI
	if i := strings.IndexAny(rawPath, "?#"); i >= 0 {
		rawPath = rawPath[:i]
	}
	if rawTraversal.MatchString(rawPath) {
		sendText(w, r, 403, "forbidden", nil)
		return
	}
	pathname := r.URL.Path
	if r.URL.RawPath != "" {
		pathname = r.URL.EscapedPath()
	} else {
		pathname = (&url.URL{Path: r.URL.Path}).EscapedPath()
	}
	q := parseQuery(r.URL.RawQuery)
	noStore := map[string]string{"Cache-Control": "no-store"}
	if pathname == "/api/events" {
		s.openStream(w, r)
		return
	}
	if strings.HasPrefix(pathname, "/api/") {
		fn := s.o.API.Routes[pathname]
		if fn == nil {
			sendText(w, r, 404, "not found", noStore)
			return
		}
		result, err := fn(q)
		if errors.Is(err, BadQuery) {
			sendText(w, r, 400, "bad request", noStore)
			return
		}
		if err != nil {
			sendText(w, r, 500, "internal error", noStore)
			return
		}
		if res, ok := result.(*RawResponse); ok {
			h := w.Header()
			securityHeaders(h)
			for k, v := range res.Headers {
				h.Set(k, v)
			}
			h.Set("Content-Length", strconv.Itoa(len(res.Body)))
			w.WriteHeader(res.Status)
			if r.Method != http.MethodHead {
				_, _ = w.Write(res.Body)
			}
			return
		}
		if isNil(result) {
			sendText(w, r, 404, "not found", noStore)
			return
		}
		buf, err := jsx.Stringify(result)
		if err != nil {
			sendText(w, r, 500, "internal error", noStore)
			return
		}
		h := w.Header()
		securityHeaders(h)
		h.Set("Content-Type", "application/json; charset=utf-8")
		h.Set("Content-Length", strconv.Itoa(len(buf)))
		h.Set("Cache-Control", "no-store")
		w.WriteHeader(200)
		if r.Method != http.MethodHead {
			_, _ = w.Write(buf)
		}
		return
	}
	s.serveStatic(w, r, pathname)
}

func isNil(v any) bool {
	if v == nil {
		return true
	}
	switch x := v.(type) {
	case map[string]any:
		return x == nil
	case []any:
		return x == nil
	}
	return false
}

func (s *Server) serveStatic(w http.ResponseWriter, r *http.Request, pathname string) {
	if s.root == "" {
		sendText(w, r, 404, "not found", nil)
		return
	}
	decoded, err := url.PathUnescape(pathname)
	if err != nil {
		sendText(w, r, 400, "bad request", nil)
		return
	}
	if strings.Contains(decoded, "\x00") || strings.Contains(decoded, "\\") {
		sendText(w, r, 403, "forbidden", nil)
		return
	}
	segs := strings.Split(decoded, "/")
	for _, sg := range segs {
		if sg == ".." {
			sendText(w, r, 403, "forbidden", nil)
			return
		}
	}
	for _, sg := range segs {
		if sg != "" && strings.HasPrefix(sg, ".") {
			sendText(w, r, 404, "not found", nil)
			return
		}
	}
	rel := decoded
	if strings.HasSuffix(decoded, "/") {
		rel = decoded + "index.html"
	}
	full := filepath.Clean(filepath.Join(s.root, filepath.FromSlash(rel)))
	if full != s.root && !strings.HasPrefix(full, s.root+string(filepath.Separator)) {
		sendText(w, r, 403, "forbidden", nil)
		return
	}
	target := full
	st, err := os.Stat(target)
	if err == nil && st.IsDir() {
		target = filepath.Join(target, "index.html")
		st, err = os.Stat(target)
	}
	if err != nil || !safe.IsRegular(st) {
		sendText(w, r, 404, "not found", nil)
		return
	}
	var body []byte
	if r.Method != http.MethodHead {
		body, err = os.ReadFile(target)
		if err != nil {
			sendText(w, r, 404, "not found", nil)
			return
		}
	}
	ct := mimeTypes[strings.ToLower(filepath.Ext(target))]
	if ct == "" {
		ct = "application/octet-stream"
	}
	h := w.Header()
	securityHeaders(h)
	h.Set("Content-Type", ct)
	h.Set("Content-Length", strconv.FormatInt(st.Size(), 10))
	h.Set("Cache-Control", "no-cache")
	w.WriteHeader(200)
	if body != nil {
		_, _ = w.Write(body)
	}
}
