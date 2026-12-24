// Package claudeauth: it hands livelimits a usable Claude OAuth access
// token and, when the stored one has expired, renews it with the stored refresh token and writes the new login
// back, exactly the way the Claude Code CLI does. It has its own off switch (limits.ResolveClaudeTokenRefresh).
//
// Refresh exchange (mirrors Claude Code CLI 2.1.x):
//
//	POST https://platform.claude.com/v1/oauth/token   Content-Type: application/json, 30 s timeout, no redirects
//	body {grant_type:'refresh_token', refresh_token:<stored>, client_id:ClientID, scope:<stored scopes joined ' '>}
//	200 -> access_token, refresh_token? (absent: keep the old one), expires_in (s), refresh_token_expires_in? (s),
//	       scope? (space separated)
//
// Invariants:
//   - Refresh only when switched on, the access token is expired or expires within RefreshAheadMs, a refresh
//     token exists and has not expired, it was not refused with 400/401, no backoff is pending and the merged
//     document fits the store's sanity bound.
//   - Single-flight: concurrent GetToken calls share one resolution, so there is at most one POST at a time.
//   - The store is re-read right before the POST, right before the write (compare-and-swap on the refresh token)
//     and after the write (verification).
//   - 400/401 block that refresh token until the stored one changes; other failures back off exponentially from
//     BackoffStartMs to BackoffMaxMs (never earlier than Retry-After). A refresh that could not be written keeps
//     the new login IN MEMORY ONLY, retries the write and raises WriteWarning in Status().
//   - Secrets live only in locals, in the unpersisted login and in the token handed to livelimits. Blocked / CAS
//     refresh tokens are remembered only as truncated SHA-256 fingerprints. Status() is secret-free.
//   - GetToken and Status never panic. No timers, no console output.
package claudeauth

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"strings"
	"sync"
	"time"

	"kulis/internal/credentials"
	"kulis/internal/jsx"
	knet "kulis/internal/net"
	"kulis/internal/retry"
)

const (
	TokenURL          = "https://platform.claude.com/v1/oauth/token"
	ClientID          = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
	RefreshAheadMs    = 5 * 60_000.0
	BackoffStartMs    = 30 * 60_000.0
	BackoffMaxMs      = 6 * 3_600_000.0
	WriteRetryStartMs = 5 * 60_000.0
	RefreshTimeoutMs  = 30_000.0
	WriteWarning      = "Claude CLI credentials could not be updated; if the claude CLI says you are logged out, run /login"
)

// skewMs: an access token must outlive this to be handed out (same skew as credentials.ReadCodexToken).
const skewMs = 30_000.0

// growthChars is the head-room for the write-size pre-check (new tokens / expiry / scopes may grow the JSON).
const growthChars = 600

// keychainStickyMs: how long after a Keychain answer a credentials-file answer is distrusted (see readStore).
const keychainStickyMs = 60 * 60 * 1000.0

func isNumPtr(p *float64) bool { return p != nil && jsx.IsFinite(*p) }

func okTok(s string) bool {
	n := jsx.Len(s)
	if n < 8 || n > 4096 {
		return false
	}
	return !strings.ContainsFunc(s, func(r rune) bool { return r == 0 || jsx.IsSpace(r) })
}

// fp is a non-reversible short fingerprint, so blocked / compared refresh tokens are not kept in clear.
func fp(s string) string {
	if s == "" {
		return ""
	}
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])[:24]
}

// ParseTokenResponse returns the validated new credential fields from a token-endpoint 200 body, or nil.
// usedRefreshToken is kept when the response carries none. Pure.
func ParseTokenResponse(j any, usedRefreshToken string, atMs float64) (out *credentials.OauthFields) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	m, ok := j.(map[string]any)
	if !ok {
		return nil
	}
	at, ok := m["access_token"].(string)
	if !ok || !okTok(at) {
		return nil
	}
	exp, ok := m["expires_in"].(float64)
	if !ok || !jsx.IsFinite(exp) || exp <= 0 {
		return nil
	}
	rt := usedRefreshToken
	if v, present := m["refresh_token"]; present && v != nil {
		s, ok := v.(string)
		if !ok {
			return nil
		}
		rt = s
	}
	if !okTok(rt) {
		return nil
	}
	out = &credentials.OauthFields{AccessToken: at, RefreshToken: rt, ExpiresAt: jsx.Ptr(jsx.Round(atMs + float64(exp*1000)))}
	if rte, ok := m["refresh_token_expires_in"].(float64); ok && jsx.IsFinite(rte) && rte > 0 {
		out.RefreshTokenExpiresAt = jsx.Ptr(jsx.Round(atMs + float64(rte*1000)))
	}
	if sc, ok := m["scope"].(string); ok && strings.TrimSpace(sc) != "" {
		out.Scopes = strings.FieldsFunc(strings.TrimSpace(sc), jsx.IsSpace)
	}
	return out
}

// MergeCredentials returns the stored document with the new credential fields applied. Every other key,
// top-level or inside claudeAiOauth, is carried over untouched (raw bytes and key order kept). Pure (returns a
// new Doc).
func MergeCredentials(doc *credentials.Doc, nc credentials.OauthFields) *credentials.Doc {
	base := doc.Clone()
	if base == nil {
		base = credentials.NewDoc()
	}
	oauth := base.Object("claudeAiOauth")
	if oauth == nil {
		oauth = credentials.NewDoc()
	}
	oldRT, _ := oauth.Get("refreshToken").(string)
	_ = oauth.SetValue("accessToken", nc.AccessToken)
	_ = oauth.SetValue("refreshToken", nc.RefreshToken)
	if nc.ExpiresAt != nil {
		_ = oauth.SetValue("expiresAt", *nc.ExpiresAt)
	} else {
		oauth.Set("expiresAt", json.RawMessage("null"))
	}
	if isNumPtr(nc.RefreshTokenExpiresAt) {
		_ = oauth.SetValue("refreshTokenExpiresAt", *nc.RefreshTokenExpiresAt)
	} else if nc.RefreshToken != oldRT {
		// A rotated refresh token without its own expiry must not inherit the old one (R90-03).
		oauth.Delete("refreshTokenExpiresAt")
	}
	if nc.Scopes != nil {
		_ = oauth.SetValue("scopes", append([]string{}, nc.Scopes...))
	}
	b, err := oauth.MarshalJSON()
	if err == nil {
		base.Set("claudeAiOauth", b)
	}
	return base
}

// Store is the Claude credentials store (credentials.NewClaudeCredentialStore satisfies it).
type Store interface {
	Read() *credentials.Record
	Write(source string, doc *credentials.Doc) bool
	// FitsWrite: would a write of doc grown by extraChars be accepted?
	FitsWrite(source string, doc *credentials.Doc, extraChars int) bool
	// CanWrite: can source be rewritten at all?
	CanWrite(source string) bool
}

// Options configures New. Fetch is normally (*net.Client).Fetch.
type Options struct {
	Now     func() float64
	Store   Store
	Fetch   knet.Fetch
	Refresh bool
}

// memLogin is a refreshed login that could not be written back. Memory only.
type memLogin struct {
	credentials.OauthFields
	storeFp string
	src     string
	write   retry.Schedule
}

type storeRead struct {
	source string
	doc    *credentials.Doc
	f      *credentials.OauthFields
}

type pubState struct {
	source        string
	tokenState    string
	lastRefreshAt *float64
	reason        string
	warning       bool
}

type flight struct {
	done chan struct{}
	tok  *credentials.Token
}

// Auth is createClaudeAuth.
type Auth struct {
	now     func() float64
	store   Store
	fetch   knet.Fetch
	enabled bool

	// Touched only by the single resolver (single-flight).
	st        pubState
	blockedFp string
	back      struct {
		fp string
		retry.Schedule
	}
	refreshedFp string
	mem         *memLogin
	keychainAt  float64
	keychainExp *float64

	mu       sync.Mutex
	pub      pubState // what Status() shows; published after each resolution
	inflight *flight
	closing  bool          // no new refresh starts
	exchange chan struct{} // open from the POST until the new login is stored; nil = none running
}

// beginExchange marks the start of POST -> store; nil once closing.
func (a *Auth) beginExchange() chan struct{} {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closing {
		return nil
	}
	a.exchange = make(chan struct{})
	return a.exchange
}

func (a *Auth) endExchange(ch chan struct{}) {
	a.mu.Lock()
	a.exchange = nil
	a.mu.Unlock()
	close(ch)
}

// Close stops new refreshes and waits, at most d, for a running one to store its login: the server has already
// rotated the refresh token by then, so exiting before the write would log the claude CLI out. A login that could not be
// stored gets one more try, whenever its next one is due (R101-C5).
func (a *Auth) Close(d time.Duration) {
	a.mu.Lock()
	a.closing = true
	todo := a.exchange != nil || a.pub.warning
	a.mu.Unlock()
	if !todo {
		return
	}
	ch := make(chan struct{})
	go func() {
		defer close(ch)
		a.storeHeld()
	}()
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ch:
	case <-t.C:
	}
}

// storeHeld writes the login held in memory once the running resolution has ended, if the store still has the one it
// replaces.
func (a *Auth) storeHeld() {
	f := &flight{done: make(chan struct{})}
	for {
		a.mu.Lock()
		cur := a.inflight
		if cur == nil {
			a.inflight = f
			a.mu.Unlock()
			break
		}
		a.mu.Unlock()
		<-cur.done
	}
	defer func() {
		_ = recover()
		a.mu.Lock()
		a.pub = a.st
		a.inflight = nil
		a.mu.Unlock()
		close(f.done)
	}()
	m := a.mem
	if m == nil {
		return
	}
	cur := a.readStore()
	if cur == nil || cur.f == nil || cur.source != m.src || fp(cur.f.RefreshToken) != m.storeFp {
		return
	}
	if a.writeBack(cur, &m.OauthFields) {
		a.mem = nil
		a.st.tokenState, a.st.warning, a.st.reason = "refreshed", false, ""
	}
}

// New is createClaudeAuth.
func New(o Options) *Auth {
	now := o.Now
	if now == nil {
		now = jsx.NowMs
	}
	return &Auth{now: now, store: o.Store, fetch: o.Fetch, enabled: o.Refresh && o.Store != nil && o.Fetch != nil, keychainAt: math.Inf(-1)}
}

func (a *Auth) readStore() (out *storeRead) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	r := a.store.Read()
	if r == nil || (r.Source != "keychain" && r.Source != "file") {
		return nil
	}
	f := credentials.ClaudeOauthFields(r.Doc)
	if r.Source == "keychain" {
		a.keychainAt = a.now()
		a.keychainExp = nil
		if f != nil && isNumPtr(f.ExpiresAt) {
			a.keychainExp = jsx.Ptr(*f.ExpiresAt)
		}
	} else if a.now()-a.keychainAt < keychainStickyMs || (a.mem != nil && a.mem.src == "keychain") {
		// While an unpersisted Keychain login is held, a file answer never replaces it. Only a file login that
		// expires later than everything the Keychain gave us is a newer login and is used.
		ref := math.Inf(-1)
		if a.keychainExp != nil {
			ref = *a.keychainExp
		}
		if a.mem != nil && isNumPtr(a.mem.ExpiresAt) {
			ref = math.Max(ref, *a.mem.ExpiresAt)
		}
		if !(f != nil && isNumPtr(f.ExpiresAt) && *f.ExpiresAt > ref) {
			return nil
		}
	}
	return &storeRead{source: r.Source, doc: r.Doc, f: f}
}

func usable(f *credentials.OauthFields, t float64) bool {
	return f != nil && okTok(f.AccessToken) && (f.ExpiresAt == nil || *f.ExpiresAt > t+skewMs)
}

func hand(f *credentials.OauthFields) *credentials.Token {
	var exp *float64
	if f.ExpiresAt != nil {
		exp = jsx.Ptr(*f.ExpiresAt)
	}
	return &credentials.Token{Token: f.AccessToken, ExpiresAt: exp}
}

func (a *Auth) validState(f *credentials.OauthFields) string {
	if a.refreshedFp != "" && fp(f.AccessToken) == a.refreshedFp {
		return "refreshed"
	}
	return "valid"
}

func (a *Auth) storeWrite(source string, doc *credentials.Doc) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	return a.store.Write(source, doc)
}

// writeBack merges nc into the freshly read store record, writes, reads back and verifies.
func (a *Auth) writeBack(cur *storeRead, nc *credentials.OauthFields) bool {
	if !a.storeWrite(cur.source, MergeCredentials(cur.doc, *nc)) {
		return false
	}
	after := a.readStore()
	return after != nil && after.f != nil && after.f.AccessToken == nc.AccessToken
}

// keepInMemory holds a login whose write has just failed; write is the schedule of the tries before.
func (a *Auth) keepInMemory(nc credentials.OauthFields, storeFp string, t float64, write retry.Schedule, src string) {
	write.Fail(t, WriteRetryStartMs, BackoffMaxMs, nil)
	a.mem = &memLogin{OauthFields: nc, storeFp: storeFp, src: src, write: write}
	a.st.tokenState = "write_failed"
	a.st.warning = true
	a.st.reason = "write_retry"
}

func (a *Auth) fitsWrite(source string, doc *credentials.Doc) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	return a.store.FitsWrite(source, doc, growthChars)
}

func (a *Auth) canWrite(source string) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	return a.store.CanWrite(source)
}

func (a *Auth) post(body map[string]any) (res knet.Result) {
	defer func() {
		if recover() != nil {
			res = knet.Result{Kind: "network"}
		}
	}()
	return a.fetch(TokenURL, knet.Options{JSON: body, TimeoutMs: RefreshTimeoutMs, MaxBytes: 64 * 1024})
}

func (a *Auth) resolve() *credentials.Token {
	if a.store == nil {
		a.st.source, a.st.tokenState = "", ""
		return nil
	}
	t := a.now()
	cur := a.readStore()
	if cur == nil {
		// Store unreadable (locked Keychain, file gone): an unpersisted login still serves live polling.
		if a.mem != nil && usable(&a.mem.OauthFields, t) {
			return hand(&a.mem.OauthFields)
		}
		a.st.source, a.st.tokenState = "", ""
		return nil
	}
	a.st.source = cur.source
	if cur.f == nil {
		a.st.tokenState = ""
		if a.mem != nil && usable(&a.mem.OauthFields, t) {
			return hand(&a.mem.OauthFields)
		}
		return nil
	}

	// 1) A refreshed login we could not persist: the store wins as soon as someone else changed it.
	if a.mem != nil && a.mem.src == "file" && cur.source == "keychain" {
		// A held FILE login and now the Keychain answers: keep it (and the warning) rather than silently dropping
		// the rotated token; the Keychain's own login serves meanwhile, the held one when it cannot.
		if usable(cur.f, t) {
			return hand(cur.f)
		}
		if usable(&a.mem.OauthFields, t) {
			return hand(&a.mem.OauthFields)
		}
		a.mem = nil
		a.st.reason = "file_login_unsaved"
	}
	if a.mem != nil {
		if fp(cur.f.RefreshToken) != a.mem.storeFp {
			a.mem = nil
			a.st.warning = false
		} else {
			m := a.mem
			if m.write.Due(t) {
				if a.writeBack(cur, &m.OauthFields) {
					a.mem = nil
					a.st.tokenState = "refreshed"
					a.st.warning = false
					a.st.reason = ""
					return hand(&m.OauthFields)
				}
				a.keepInMemory(m.OauthFields, m.storeFp, t, m.write, m.src)
			}
			if usable(&a.mem.OauthFields, t) && (!a.enabled || a.mem.ExpiresAt == nil || *a.mem.ExpiresAt > t+RefreshAheadMs) {
				return hand(&a.mem.OauthFields)
			}
			// The unpersisted login itself needs renewing: fall through with it as the effective login.
		}
	}

	eff := cur.f
	if a.mem != nil {
		eff = &a.mem.OauthFields
	}
	needs := eff.ExpiresAt != nil && *eff.ExpiresAt <= t+RefreshAheadMs
	if !needs {
		if a.mem == nil {
			a.st.tokenState = a.validState(eff)
			a.st.reason = ""
		}
		return hand(eff)
	}
	fallback := func() *credentials.Token {
		if usable(eff, t) {
			return hand(eff)
		}
		return nil
	}
	gate := func(reason, state string) *credentials.Token {
		if a.mem == nil {
			if usable(eff, t) {
				a.st.tokenState = a.validState(eff)
			} else {
				a.st.tokenState = state
			}
		}
		a.st.reason = reason
		return fallback()
	}
	if !a.enabled {
		return gate("disabled", "expired")
	}
	if eff.RefreshToken == "" {
		return gate("no_refresh_token", "expired")
	}
	if isNumPtr(eff.RefreshTokenExpiresAt) && *eff.RefreshTokenExpiresAt <= t {
		return gate("refresh_token_expired", "expired")
	}
	effFp := fp(eff.RefreshToken)
	if a.blockedFp != "" && a.blockedFp == effFp {
		return gate("invalid_grant", "refresh_failed")
	}
	if a.back.fp != effFp {
		a.back.fp, a.back.Schedule = effFp, retry.Schedule{}
	}
	if !a.back.Due(t) {
		return gate("backoff", "refresh_failed")
	}
	if !a.fitsWrite(cur.source, MergeCredentials(cur.doc, *eff)) {
		return gate("too_large", "expired")
	}
	if !a.canWrite(cur.source) {
		return gate("not_writable", "expired")
	}

	// 2) Re-read right before the POST: the CLI may have refreshed meanwhile.
	pre := a.readStore()
	if pre == nil || pre.f == nil {
		return fallback()
	}
	// The other store answering here (Keychain unlocked just now) is no concurrent refresh of the held login.
	if a.mem != nil && pre.source != a.mem.src {
		return fallback()
	}
	preFp := fp(pre.f.RefreshToken)
	var changed bool
	if a.mem != nil {
		changed = preFp != a.mem.storeFp
	} else {
		changed = preFp != fp(cur.f.RefreshToken) || pre.f.AccessToken != cur.f.AccessToken
	}
	if changed {
		a.mem = nil
		a.st.warning = false
		a.st.source = pre.source
		a.st.reason = ""
		if usable(pre.f, t) {
			a.st.tokenState = a.validState(pre.f)
			return hand(pre.f)
		}
		a.st.tokenState = "expired"
		return nil
	}
	cur = pre

	// Scopes: the effective login's, else the stored ones. Omitted when none.
	scopes := eff.Scopes
	if scopes == nil {
		scopes = cur.f.Scopes
	}
	body := map[string]any{"grant_type": "refresh_token", "refresh_token": eff.RefreshToken, "client_id": ClientID}
	if len(scopes) > 0 {
		body["scope"] = strings.Join(scopes, " ")
	}
	ex := a.beginExchange()
	if ex == nil {
		return fallback() // shutting down
	}
	defer a.endExchange(ex)
	res := a.post(body)
	body = nil
	t1 := a.now()
	var nc *credentials.OauthFields
	if res.OK {
		nc = ParseTokenResponse(res.JSON, eff.RefreshToken, t1)
	}
	// The kept refresh token keeps its own expiry (an unsaved held login has it only in memory) (R91-03).
	if nc != nil && nc.RefreshToken == eff.RefreshToken && !isNumPtr(nc.RefreshTokenExpiresAt) && isNumPtr(eff.RefreshTokenExpiresAt) {
		nc.RefreshTokenExpiresAt = jsx.Ptr(*eff.RefreshTokenExpiresAt)
	}
	if nc == nil {
		if !res.OK && res.Kind == "http" && (res.Status == 400 || res.Status == 401) {
			a.blockedFp = effFp
			if a.mem == nil {
				a.st.tokenState = "refresh_failed"
			}
			a.st.reason = "invalid_grant"
			if usable(eff, t1) {
				return hand(eff)
			}
			return nil
		}
		a.back.Fail(t1, BackoffStartMs, BackoffMaxMs, res.RetryAfterS)
		if a.mem == nil {
			a.st.tokenState = "refresh_failed"
		}
		a.st.reason = "backoff"
		if usable(eff, t1) {
			return hand(eff)
		}
		return nil
	}
	a.back.Schedule = retry.Schedule{}
	a.st.lastRefreshAt = jsx.Ptr(t1)
	a.refreshedFp = fp(nc.AccessToken)

	// 3) Compare-and-swap: write only if the store still holds the refresh token state we started from.
	basisFp := fp(cur.f.RefreshToken)
	if a.mem != nil {
		basisFp = a.mem.storeFp
	}
	cas := a.readStore()
	// A different store answering says nothing about the store we refreshed: keep the rotated token.
	if cas == nil || cas.f == nil || cas.source != cur.source {
		a.keepInMemory(*nc, basisFp, t1, retry.Schedule{}, cur.source)
		return hand(nc)
	}
	if fp(cas.f.RefreshToken) != basisFp {
		// Someone else (the CLI) refreshed concurrently: never overwrite; use what the store has.
		a.mem = nil
		a.st.warning = false
		a.st.source = cas.source
		a.st.reason = ""
		if usable(cas.f, t1) {
			a.st.tokenState = a.validState(cas.f)
			return hand(cas.f)
		}
		a.st.tokenState = "expired"
		return nil
	}
	a.st.source = cas.source
	if a.writeBack(cas, nc) {
		a.mem = nil
		a.st.tokenState = "refreshed"
		a.st.warning = false
		a.st.reason = ""
		return hand(nc)
	}
	a.keepInMemory(*nc, basisFp, t1, retry.Schedule{}, cur.source)
	return hand(nc)
}

// GetToken returns {token, expiresAt} or nil when there is no usable token. Concurrent calls share one resolution. Never panics.
func (a *Auth) GetToken() *credentials.Token {
	a.mu.Lock()
	if f := a.inflight; f != nil {
		a.mu.Unlock()
		<-f.done
		return copyTok(f.tok)
	}
	f := &flight{done: make(chan struct{})}
	a.inflight = f
	a.mu.Unlock()
	defer func() {
		if recover() != nil {
			f.tok = nil
		}
		a.mu.Lock()
		a.pub = a.st
		a.inflight = nil
		a.mu.Unlock()
		close(f.done)
	}()
	f.tok = a.resolve()
	return copyTok(f.tok)
}

func copyTok(t *credentials.Token) *credentials.Token {
	if t == nil {
		return nil
	}
	c := *t
	return &c
}

// Status is the secret-free snapshot for /api/health: {enabled, source, tokenState, lastRefreshAt, reason?,
// warning?}. It reflects the last finished GetToken.
func (a *Auth) Status() map[string]any {
	a.mu.Lock()
	s := a.pub
	a.mu.Unlock()
	out := map[string]any{"enabled": a.enabled, "source": nil, "tokenState": nil, "lastRefreshAt": nil}
	if s.source != "" {
		out["source"] = s.source
	}
	if s.tokenState != "" {
		out["tokenState"] = s.tokenState
	}
	if s.lastRefreshAt != nil {
		out["lastRefreshAt"] = *s.lastRefreshAt
	}
	if s.reason != "" {
		out["reason"] = s.reason
	}
	if s.warning {
		out["warning"] = WriteWarning
	}
	return out
}
