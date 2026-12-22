// Package net is the port of src/core/net.js: the ONLY place in Kulis that performs outbound network I/O.
//
// Invariants (see the JS header):
//   - https only, and only for the exact hosts in Hosts. Anything else resolves to {ok:false, kind:"blocked"}
//     without calling the Doer. The default client refuses redirects, so an allowed host can never bounce a
//     request (and its headers) to another origin.
//   - FetchJSON never panics. Results carry only an enum Kind, a numeric Status and a numeric RetryAfterS. No URL,
//     header value, error message or response text is ever copied into a result, so a caller can log/serialize a
//     result without leaking a token or a path.
//   - Headers are handed to the Doer and not retained. This package does not know what a token is.
//   - Bounded: the timeout covers the whole exchange including the body read; the body is cut off at MaxBytes.
//   - No logging, no filesystem, no cookies, no retries (callers own backoff).
//   - GET by default; a non-nil Options.JSON makes it a POST whose body is that value as JSON with
//     Content-Type: application/json (only the Claude OAuth token refresh uses it).
//   - Off switch: a Client built with KULIS_NET=0 (see EnvOff) blocks every request. In the app nothing that
//     fetches is constructed then anyway (limits.ResolveNetworkSwitches); this is defence in depth.
//
// Tests inject a Doer; nothing in the test suite touches the real network.
package net

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"kulis/internal/jsx"
)

// Hosts is the exact-match allowlist of outbound hosts.
var Hosts = []string{"api.anthropic.com", "api.github.com", "chatgpt.com", "opencode.ai", "openrouter.ai", "platform.claude.com", "status.anthropic.com", "status.openai.com"}

const (
	maxRetryAfterS   = 24 * 3600
	defaultTimeoutMs = 10000
	defaultMaxBytes  = 2 * 1024 * 1024
)

// Doer performs one HTTP exchange (*http.Client satisfies it). Injected in tests.
type Doer interface {
	Do(*http.Request) (*http.Response, error)
}

// DoerFunc adapts a function to Doer.
type DoerFunc func(*http.Request) (*http.Response, error)

// Do calls f(r).
func (f DoerFunc) Do(r *http.Request) (*http.Response, error) { return f(r) }

// Options are fetchJson's options.
type Options struct {
	Headers   map[string]string
	JSON      any            // non-nil: POST this value as a JSON body
	Doer      Doer           // nil: DefaultClient()
	TimeoutMs float64        // <= 0 or NaN: 10000
	MaxBytes  int64          // <= 0: 2 MiB
	Now       func() float64 // epoch ms, for an HTTP-date Retry-After; nil: wall clock
}

// Result is fetchJson's result: {ok:true,status,json} or {ok:false,kind,status?,retryAfterS?}.
// Kind is one of blocked|timeout|network|http|badjson|toolarge.
type Result struct {
	OK          bool
	Status      int // 0 = absent (only set for ok and kind http)
	JSON        any // the parsed body (generic encoding/json values) when OK
	Kind        string
	RetryAfterS *float64
}

// Map is the JS object view of r.
func (r Result) Map() map[string]any {
	if r.OK {
		return map[string]any{"ok": true, "status": r.Status, "json": r.JSON}
	}
	m := map[string]any{"ok": false, "kind": r.Kind}
	if r.Status != 0 {
		m["status"] = r.Status
	}
	if r.RetryAfterS != nil {
		m["retryAfterS"] = *r.RetryAfterS
	}
	return m
}

// MarshalJSON encodes the JS shape.
func (r Result) MarshalJSON() ([]byte, error) { return json.Marshal(r.Map()) }

// Fetch is the function type the network consumers take (livelimits, claudeauth, extras, updatecheck): either
// FetchJSON, a Client's Fetch, or a test stub.
type Fetch func(url string, o Options) Result

var errRedirect = errors.New("redirect refused")

// DefaultClient is the client used when Options.Doer is nil: redirects are refused (the request fails as
// kind network, like fetch's redirect:'error'), no cookies, and no proxy (Node's fetch uses none either).
func DefaultClient() *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	return &http.Client{
		Transport:     tr,
		CheckRedirect: func(*http.Request, []*http.Request) error { return errRedirect },
	}
}

var defaultClient = DefaultClient()

func allowed(host string) bool {
	for _, h := range Hosts {
		if h == host {
			return true
		}
	}
	return false
}

var digits = regexp.MustCompile(`^\d+$`)

// parseRetryAfter turns delta-seconds or an HTTP date into whole seconds (0..24h); nil when unusable.
func parseRetryAfter(h http.Header, nowMs float64) (out *float64) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	if h == nil {
		return nil
	}
	s := strings.TrimSpace(h.Get("Retry-After"))
	if s == "" {
		return nil
	}
	var sec float64
	if digits.MatchString(s) {
		v, err := strconv.ParseFloat(s, 64)
		if err != nil {
			return nil
		}
		sec = v
	} else {
		t, err := http.ParseTime(s)
		if err != nil {
			t, err = time.Parse(time.RFC3339Nano, s)
			if err != nil {
				return nil
			}
		}
		sec = (float64(t.UnixMilli()) - nowMs) / 1000
	}
	if math.IsNaN(sec) || math.IsInf(sec, 0) {
		return nil
	}
	sec = math.Min(math.Max(0, math.Ceil(sec)), maxRetryAfterS)
	return &sec
}

// readCapped reads the body, refusing more than maxBytes (declared or actual). ok=false: too large.
func readCapped(res *http.Response, maxBytes int64) ([]byte, bool, error) {
	if res.ContentLength > maxBytes {
		return nil, false, nil
	}
	if res.Body == nil {
		return nil, true, nil
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, maxBytes+1))
	if err != nil {
		return nil, true, err
	}
	if int64(len(b)) > maxBytes {
		return nil, false, nil
	}
	return b, true, nil
}

func nowMs() float64 { return float64(time.Now().UnixMilli()) }

// FetchJSON GETs (or, with Options.JSON, POSTs) a JSON document from an allowlisted https host. Never panics.
func FetchJSON(rawURL string, o Options) (res Result) {
	defer func() {
		if recover() != nil {
			res = Result{Kind: "network"}
		}
	}()
	u, err := url.Parse(rawURL)
	if err != nil || rawURL == "" {
		return Result{Kind: "blocked"}
	}
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	userinfo := u.User != nil && (u.User.Username() != "" || func() bool { _, ok := u.User.Password(); return ok }())
	if u.Scheme != "https" || u.Opaque != "" || userinfo || (port != "" && port != "443") || !allowed(host) {
		return Result{Kind: "blocked"}
	}
	u.User = nil
	u.Host = host // an explicit :443 is dropped, as URL.href does
	doer := o.Doer
	if doer == nil {
		doer = defaultClient
	}
	now := o.Now
	if now == nil {
		now = nowMs
	}
	timeout := o.TimeoutMs
	if !(timeout > 0) || math.IsInf(timeout, 0) {
		timeout = defaultTimeoutMs
	}
	maxBytes := o.MaxBytes
	if maxBytes <= 0 {
		maxBytes = defaultMaxBytes
	}

	method := http.MethodGet
	var body io.Reader
	if o.JSON != nil {
		b, err := json.Marshal(o.JSON)
		if err != nil {
			return Result{Kind: "network"}
		}
		method = http.MethodPost
		body = bytes.NewReader(b)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(float64(math.Max(1, timeout)*float64(time.Millisecond))))
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, u.String(), body)
	if err != nil {
		return Result{Kind: "network"}
	}
	req.Header.Set("Accept", "application/json")
	for k, v := range o.Headers {
		req.Header.Set(k, v)
	}
	if o.JSON != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	// The exchange runs in its own goroutine so that a Doer which ignores the context still times out.
	done := make(chan Result, 1)
	go func() {
		r := Result{Kind: "network"}
		defer func() {
			if recover() != nil {
				r = Result{Kind: "network"}
			}
			done <- r
		}()
		r = exchange(doer, req, maxBytes, now)
	}()
	select {
	case r := <-done:
		if !r.OK && r.Kind == "network" && ctx.Err() != nil {
			return Result{Kind: "timeout"}
		}
		return r
	case <-ctx.Done():
		return Result{Kind: "timeout"}
	}
}

func exchange(doer Doer, req *http.Request, maxBytes int64, now func() float64) Result {
	res, err := doer.Do(req)
	if err != nil || res == nil {
		if res != nil && res.Body != nil {
			res.Body.Close()
		}
		return Result{Kind: "network"}
	}
	if res.Body != nil {
		defer res.Body.Close()
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		out := Result{Kind: "http", Status: res.StatusCode}
		out.RetryAfterS = parseRetryAfter(res.Header, now())
		return out
	}
	b, ok, err := readCapped(res, maxBytes)
	if err != nil {
		return Result{Kind: "network"}
	}
	if !ok {
		return Result{Kind: "toolarge"}
	}
	var v any
	if err := jsx.ParseJSON(bytes.TrimPrefix(b, []byte("\uFEFF")), &v); err != nil {
		return Result{Kind: "badjson"}
	}
	return Result{OK: true, Status: res.StatusCode, JSON: v}
}

// EnvOff reports whether an env value means "off": 0, false, off or no (case-insensitive, trimmed).
func EnvOff(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "0", "false", "off", "no":
		return true
	}
	return false
}

// Config configures a Client.
type Config struct {
	Doer Doer              // nil: DefaultClient()
	Now  func() float64    // nil: wall clock
	Env  map[string]string // KULIS_NET=0 (EnvOff) blocks every request
}

// Client binds a Doer and a clock (and the KULIS_NET off switch) to FetchJSON; app.js's
// `(url, o) => netFetchJson(url, {...o, fetchImpl, now: clock})`.
type Client struct {
	doer Doer
	now  func() float64
	off  bool
}

// New builds a Client.
func New(c Config) *Client {
	return &Client{doer: c.Doer, now: c.Now, off: c.Env != nil && EnvOff(c.Env["KULIS_NET"])}
}

// Off reports whether the KULIS_NET off switch is set.
func (c *Client) Off() bool { return c.off }

// Fetch is FetchJSON with the client's Doer and clock (unless the options name their own).
func (c *Client) Fetch(url string, o Options) Result {
	if c.off {
		return Result{Kind: "blocked"}
	}
	if o.Doer == nil {
		o.Doer = c.doer
	}
	if o.Now == nil {
		o.Now = c.now
	}
	return FetchJSON(url, o)
}
