// Package updatecheck is the port of src/core/update-check.js: a passive "new version available" notice (no
// download, no auto-update).
//
// Notes (as in Node):
//   - The releases API URL is NOT hard-coded (tracked files must not name the repository owner): it comes from
//     the KULIS_RELEASES_URL env var. Empty -> the feature is off.
//   - All I/O goes through the injected Fetch (internal/net: https + host allowlist, timeout, no redirects).
//     Callers construct this only when network features are on (never in --demo / KULIS_NET=0).
//   - Silent on every failure; a garbage payload is ignored and the previous value stays.
//   - Only the tag (as a version string) and an https://github.com/ release page URL ever leave this package.
package updatecheck

import (
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	knet "kulis/internal/net"
)

const dayMs = 24 * 3600 * 1000.0

var semverRe = regexp.MustCompile(`^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]{1,40}))?(?:\+[0-9A-Za-z.-]{1,40})?$`)

// Semver is a parsed version: Core [major, minor, patch], Pre "" = no prerelease.
type Semver struct {
	Core   [3]int
	Pre    string
	HasPre bool
}

func trimJS(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		switch r {
		case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
			return true
		}
		return r >= 0x2000 && r <= 0x200a
	})
}

// ParseSemver parses "v1.2.3[-pre][+build]", or returns nil.
func ParseSemver(s string) *Semver {
	m := semverRe.FindStringSubmatch(trimJS(s))
	if m == nil {
		return nil
	}
	v := &Semver{}
	for i := 0; i < 3; i++ {
		v.Core[i], _ = strconv.Atoi(m[i+1])
	}
	if m[4] != "" {
		v.Pre, v.HasPre = m[4], true
	}
	return v
}

// CompareSemver compares two version strings: -1, 0, 1, or nil when either is not valid semver. A prerelease
// sorts below its release.
func CompareSemver(a, b string) *int {
	x, y := ParseSemver(a), ParseSemver(b)
	if x == nil || y == nil {
		return nil
	}
	r := func(v int) *int { return &v }
	for i := 0; i < 3; i++ {
		if x.Core[i] != y.Core[i] {
			if x.Core[i] < y.Core[i] {
				return r(-1)
			}
			return r(1)
		}
	}
	switch {
	case x.HasPre == y.HasPre && x.Pre == y.Pre:
		return r(0)
	case !x.HasPre:
		return r(1)
	case !y.HasPre:
		return r(-1)
	case x.Pre < y.Pre:
		return r(-1)
	}
	return r(1)
}

// safeURL offers only an https://github.com/ release page as a link.
func safeURL(v any) string {
	s, ok := v.(string)
	if !ok {
		return ""
	}
	u, err := url.Parse(trimJS(s))
	if err != nil || u.Scheme != "https" || strings.ToLower(u.Hostname()) != "github.com" || u.Port() != "" || u.User != nil || u.Opaque != "" {
		return ""
	}
	u.Host = "github.com"
	if u.Path == "" {
		u.Path = "/"
	}
	return u.String()
}

// Options configures New. Current is the running version; URL the releases API URL ("" = off).
type Options struct {
	Fetch   knet.Fetch
	Current string
	URL     string
	Now     func() float64
}

// Check is createUpdateCheck.
type Check struct {
	o        Options
	mu       sync.Mutex
	latest   string
	link     string
	has      bool
	lastTry  float64
	inflight chan struct{}
}

// New is createUpdateCheck.
func New(o Options) *Check {
	if o.Now == nil {
		o.Now = func() float64 { return float64(time.Now().UnixMilli()) }
	}
	return &Check{o: o, lastTry: math.Inf(-1)}
}

func (c *Check) doFetch() {
	defer func() { _ = recover() }() // silent
	r := c.o.Fetch(c.o.URL, knet.Options{})
	if !r.OK {
		return
	}
	j, ok := r.JSON.(map[string]any)
	if !ok || j["draft"] == true || j["prerelease"] == true {
		return
	}
	tag := ""
	if s, ok := j["tag_name"].(string); ok {
		tag = trimJS(s)
		if len(tag) > 0 && (tag[0] == 'v' || tag[0] == 'V') {
			tag = tag[1:]
		}
	}
	link := safeURL(j["html_url"])
	if ParseSemver(tag) == nil || link == "" {
		return
	}
	c.mu.Lock()
	c.latest, c.link, c.has = tag, link, true
	c.mu.Unlock()
}

// MaybeFetch fetches at most once per 24 h (a stepped-back clock retries). Concurrent calls share one fetch.
func (c *Check) MaybeFetch() {
	defer func() { _ = recover() }()
	if c.o.URL == "" || c.o.Fetch == nil {
		return
	}
	c.mu.Lock()
	if ch := c.inflight; ch != nil {
		c.mu.Unlock()
		<-ch
		return
	}
	t := c.o.Now()
	if c.lastTry <= t && t-c.lastTry < dayMs {
		c.mu.Unlock()
		return
	}
	c.lastTry = t
	ch := make(chan struct{})
	c.inflight = ch
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.inflight = nil
		c.mu.Unlock()
		close(ch)
	}()
	c.doFetch()
}

// Get is {current, latest, url, newer}; latest/url are nil until a valid release was seen.
func (c *Check) Get() map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := map[string]any{"current": c.o.Current, "latest": nil, "url": nil, "newer": false}
	if c.has {
		out["latest"], out["url"] = c.latest, c.link
		if cmp := CompareSemver(c.latest, c.o.Current); cmp != nil && *cmp == 1 {
			out["newer"] = true
		}
	}
	return out
}
