// Package credentials is the port of src/core/credentials.js: it reads the user's EXISTING agent login so
// internal/livelimits can ask the provider for the current plan usage, and (Claude only) writes a refreshed login
// back to where it was read from, exactly the way the Claude Code CLI does. The refresh decision lives in
// internal/claudeauth; this package only does I/O.
//
// Invariants (see the JS header for the full list):
//   - A token lives only in the values returned to the caller. No package-level state, no cache, no logging.
//     Every failure (missing file, guard denial, malformed JSON, exec error, expired token) yields nil / false;
//     nothing here panics out. Error messages are never forwarded.
//   - Claude read: on darwin the credentials JSON is read from the login Keychain with ONE fixed-argv call of
//     /usr/bin/security (no shell). If that fails, or on other platforms, ~/.claude/.credentials.json is read
//     through the claude-credentials path guard.
//   - Claude write (only for a refreshed login, only to the source it was read from): Keychain via
//     `/usr/bin/security -i` with ONE stdin line (hex of the JSON), or the CLI's argv fallback when that line would
//     exceed MaxSecurityLine; file via an atomic rewrite of the existing ~/.claude/.credentials.json (guarded,
//     exclusive temp sibling at 0600, fsync, rename, chmod 0600; an in-place all-or-nothing rewrite when a rename
//     cannot work). An absent file is never created.
//   - Codex: ~/.codex/auth.json through the codex-auth guard; never written.
//   - OpenCode Go: the API key omp stores in ~/.omp/agent/agent.db, read read-only with one fixed SQL literal
//     (OpencodeGoSQL) through the omp-auth-db guard.
//
// Everything that touches the OS is injectable (Options) so tests never reach the real Keychain or login files.
package credentials

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unicode"

	"kulis/internal/adapters"
	"kulis/internal/jsx"
	"kulis/internal/safe"
)

// security is the only program this package ever runs.
const security = "/usr/bin/security"

// ClaudeKeychainService is the Keychain generic-password service of the Claude Code login.
const ClaudeKeychainService = "Claude Code-credentials"

// MaxSecurityLine is the longest stdin line handed to `security -i` (the Claude Code CLI uses the same 4032).
const MaxSecurityLine = 4032

const (
	securityWriteTimeout = 10 * time.Second
	securityReadTimeout  = 3 * time.Second
	skewMs               = 30_000.0
	// MaxFileBytes bounds every credentials document read or written.
	MaxFileBytes = 256 * 1024
	// KeychainMaxBuffer: reading back must accept every document a write accepts (`security -w` prints binary as hex).
	KeychainMaxBuffer = MaxFileBytes*2 + 1024
	readTimeoutMs     = 3000
)

// Token is a credential handed to internal/livelimits (and returned by claudeauth). It is never logged: String,
// GoString and MarshalJSON hide it.
type Token struct {
	Token     string
	AccountID string   // codex only ("" = null)
	ExpiresAt *float64 // epoch ms, nil = no expiry known
}

// String hides the token.
func (t Token) String() string { return "credentials.Token{redacted}" }

// GoString hides the token.
func (t Token) GoString() string { return t.String() }

// MarshalJSON hides the token.
func (t Token) MarshalJSON() ([]byte, error) { return []byte(`{"redacted":true}`), nil }

// ExecFunc runs a program with a fixed argv and returns its stdout (the Keychain read). maxBuffer bounds stdout.
type ExecFunc func(name string, args []string, timeoutMs, maxBuffer int) (string, error)

// SpawnFunc runs a program for the Keychain write-back and reports whether it exited 0. stdin nil: stdin is not
// used (the argv path); otherwise stdin is written to the process and closed. stdout/stderr are discarded.
type SpawnFunc func(name string, args []string, stdin []byte) bool

// Options are the shared options of the readers and the writer (all injectable).
type Options struct {
	Platform string                                     // "": runtime.GOOS
	Exec     ExecFunc                                   // nil: run /usr/bin/security
	Spawn    SpawnFunc                                  // nil: run /usr/bin/security
	ReadFile func(p string) (string, error)             // nil: regular files only, no symlink, <= 256 KiB
	Guard    func(id, p string, env adapters.Env) error // nil: safe.AssertReadable
	Env      *adapters.Env                              // guard env; nil: {Home}
	Home     string                                     // "": Env.Home, else the OS home
	User     string                                     // Keychain account; "": $USER
	Now      func() float64                             // epoch ms; nil: wall clock
	OpenDB   func(p string) (DB, error)                 // nil: read-only SQLite open
}

func (o Options) home() string {
	if o.Home != "" {
		return o.Home
	}
	if o.Env != nil && o.Env.Home != "" {
		return o.Env.Home
	}
	h, _ := os.UserHomeDir()
	return h
}

func (o Options) env(h string) adapters.Env {
	if o.Env != nil {
		return *o.Env
	}
	return adapters.Env{Home: h}
}

func (o Options) guard(id, p, h string) error {
	g := o.Guard
	if g == nil {
		g = safe.AssertReadable
	}
	return g(id, p, o.env(h))
}

func (o Options) platform() string {
	if o.Platform != "" {
		return o.Platform
	}
	return runtime.GOOS
}

func (o Options) now() float64 {
	if o.Now != nil {
		return o.Now()
	}
	return float64(time.Now().UnixMilli())
}

func (o Options) readFile(p string) (string, error) {
	if o.ReadFile != nil {
		return o.ReadFile(p)
	}
	return defaultReadFile(p)
}

func absHome(h string) string {
	a, err := filepath.Abs(h)
	if err != nil {
		return h
	}
	return a
}

var errUnacceptable = errors.New("not a regular file of acceptable size")

// defaultReadFile reads regular files only, size checked before reading: a FIFO at the path would block, a device
// or a huge file would be read whole. The open is non-blocking and refuses a symlink swapped in after the guard.
func defaultReadFile(p string) (string, error) {
	f, err := openNoFollow(p, os.O_RDONLY|readFlags)
	if err != nil {
		return "", err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !st.Mode().IsRegular() || st.Size() > MaxFileBytes {
		return "", errUnacceptable
	}
	b := make([]byte, 0, st.Size())
	buf := make([]byte, 32*1024)
	for {
		n, err := f.Read(buf)
		b = append(b, buf[:n]...)
		if len(b) > MaxFileBytes {
			return "", errUnacceptable
		}
		if err != nil {
			break
		}
	}
	return string(b), nil
}

// isJSSpace is JS /\s/ (plus NUL handled by the callers).
func isJSSpace(r rune) bool {
	return unicode.IsSpace(r) || r == '\uFEFF' || r == '\u00A0' || r == '\u2028' || r == '\u2029'
}

func hasSpaceOrNul(s string) bool {
	return strings.IndexFunc(s, func(r rune) bool { return r == 0 || isJSSpace(r) }) >= 0
}

func okToken(t any) bool {
	s, ok := t.(string)
	return ok && jsx.Len(s) >= 8 && !hasSpaceOrNul(s)
}

// JwtExpMs is jwtExpMs(token): the expiry (epoch ms) from a JWT's exp claim, or nil. Never panics.
func JwtExpMs(token string) (out *float64) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	parts := strings.Split(token, ".")
	if len(parts) < 2 || parts[1] == "" {
		return nil
	}
	b, ok := lenientBase64(parts[1])
	if !ok {
		return nil
	}
	var payload map[string]any
	if json.Unmarshal(b, &payload) != nil {
		return nil
	}
	exp, ok := payload["exp"].(float64)
	if !ok || math.IsNaN(exp) || math.IsInf(exp, 0) || exp <= 0 {
		return nil
	}
	v := math.Floor(float64(exp*1000) + 0.5)
	return &v
}

// lenientBase64 decodes base64/base64url the way Node's Buffer.from(s, 'base64') does: characters outside the
// alphabet and padding are ignored.
func lenientBase64(s string) ([]byte, bool) {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'A' && r <= 'Z', r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '+', r == '/':
			b.WriteRune(r)
		case r == '-':
			b.WriteByte('+')
		case r == '_':
			b.WriteByte('/')
		case r == '=':
			goto done
		}
	}
done:
	t := b.String()
	if len(t)%4 == 1 {
		t = t[:len(t)-1]
	}
	out, err := base64.RawStdEncoding.DecodeString(t)
	if err != nil {
		return nil, false
	}
	return out, true
}

// msOf: epoch ms from a ms or seconds number; ok=false when absent/null; valid=false when present but unusable.
func msOf(v any, present bool) (ms float64, has, valid bool) {
	if !present || v == nil {
		return 0, false, true
	}
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, true, false
	}
	if f < 1e11 {
		return math.Floor(float64(f*1000) + 0.5), true, true
	}
	return f, true, true
}

// OauthFields are the OAuth fields of a Claude credentials document (claudeOauthFields).
type OauthFields struct {
	AccessToken           string
	ExpiresAt             *float64
	RefreshToken          string   // "" = null
	RefreshTokenExpiresAt *float64 // nil = null
	Scopes                []string // nil = null
}

var scopeRe = regexp.MustCompile(`^[\x21-\x7e]{1,200}$`)

// ClaudeOauthFields is claudeOauthFields(doc): nil when the document has no usable access token. Never panics.
func ClaudeOauthFields(doc *Doc) (out *OauthFields) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	if doc == nil {
		return nil
	}
	c := doc.Object("claudeAiOauth")
	if c == nil {
		return nil
	}
	at := c.Get("accessToken")
	if !okToken(at) {
		return nil
	}
	f := &OauthFields{AccessToken: at.(string)}
	if ms, has, valid := msOf(c.Get("expiresAt"), c.Has("expiresAt")); !valid {
		return nil
	} else if has {
		f.ExpiresAt = &ms
	}
	if ms, has, valid := msOf(c.Get("refreshTokenExpiresAt"), c.Has("refreshTokenExpiresAt")); valid && has {
		f.RefreshTokenExpiresAt = &ms
	}
	if rt := c.Get("refreshToken"); okToken(rt) {
		f.RefreshToken = rt.(string)
	}
	if xs, ok := c.Get("scopes").([]any); ok {
		scopes := make([]string, 0, len(xs))
		for _, x := range xs {
			s, ok := x.(string)
			if !ok || !scopeRe.MatchString(s) {
				scopes = nil
				break
			}
			scopes = append(scopes, s)
		}
		if scopes != nil {
			f.Scopes = scopes
		}
	}
	return f
}

// Record is a Claude credentials document and where it came from. Doc is nil when the source answered but the
// text does not parse as a JSON object.
type Record struct {
	Source string // "keychain" | "file"
	Doc    *Doc
}

func parseDocText(text string) *Doc {
	if strings.TrimSpace(text) == "" {
		return nil
	}
	return ParseDoc(text)
}

// ReadClaudeCredentials is readClaudeCredentials(o): a non-empty Keychain answer is authoritative (source keychain,
// even when it does not parse); otherwise the file is tried. nil when neither answers. Never panics.
func ReadClaudeCredentials(o Options) (rec *Record) {
	defer func() {
		if recover() != nil {
			rec = nil
		}
	}()
	if o.platform() == "darwin" {
		text, ok := func() (s string, ok bool) {
			defer func() {
				if recover() != nil {
					ok = false
				}
			}()
			ex := o.Exec
			if ex == nil {
				ex = defaultExec
			}
			out, err := ex(security, []string{"find-generic-password", "-s", "Claude Code-credentials", "-w"}, readTimeoutMs, KeychainMaxBuffer)
			return out, err == nil
		}()
		if ok && strings.TrimSpace(text) != "" {
			return &Record{Source: "keychain", Doc: parseDocText(text)}
		}
	}
	h := o.home()
	file := filepath.Join(absHome(h), ".claude", ".credentials.json")
	if o.guard("claude-credentials", file, h) != nil {
		return nil
	}
	raw, err := o.readFile(file)
	if err != nil || jsx.Len(raw) > MaxFileBytes {
		return nil
	}
	return &Record{Source: "file", Doc: parseDocText(raw)}
}

// ReadClaudeToken is readClaudeToken(o): the Claude Code OAuth access token, nil when missing, unusable or expired
// (expiresAt <= now + 30 s). Never panics.
func ReadClaudeToken(o Options) (tok *Token) {
	defer func() {
		if recover() != nil {
			tok = nil
		}
	}()
	t := o.now()
	rec := ReadClaudeCredentials(o)
	if rec == nil {
		return nil
	}
	f := ClaudeOauthFields(rec.Doc)
	if f == nil {
		return nil
	}
	if f.ExpiresAt != nil && *f.ExpiresAt <= t+skewMs {
		return nil
	}
	return &Token{Token: f.AccessToken, ExpiresAt: f.ExpiresAt}
}

var accountRe = regexp.MustCompile(`^[a-zA-Z0-9._-]+$`)

// KeychainAccount is the Keychain account name, the way the Claude Code CLI derives it.
func KeychainAccount(user string) string {
	if accountRe.MatchString(user) {
		return user
	}
	return "claude-code-user"
}

func hexOf(text string) string { return hex.EncodeToString([]byte(text)) }

// SecurityWriteLine is the single `security -i` stdin line that stores text, or "" when it is longer than
// MaxSecurityLine (measured including the trailing newline). Pure.
func SecurityWriteLine(text, user string) string {
	line := `add-generic-password -U -a "` + KeychainAccount(user) + `" -s "` + ClaudeKeychainService + `" -X "` + hexOf(text) + "\"\n"
	if len(line) > MaxSecurityLine {
		return ""
	}
	return line
}

// SecurityWriteArgv is the argv used when the stdin line would be too long (exactly the CLI's fallback). The
// secret is then visible in local process listings for the short life of that process. Pure.
func SecurityWriteArgv(text, user string) []string {
	return []string{"add-generic-password", "-U", "-a", KeychainAccount(user), "-s", ClaudeKeychainService, "-X", hexOf(text)}
}

// runSecurity runs /usr/bin/security once (stdin line or argv form) and reports exit code 0. Never panics.
func runSecurity(viaStdin bool, text, user string, spawn SpawnFunc) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	var stdin []byte
	args := SecurityWriteArgv(text, user)
	if viaStdin {
		line := SecurityWriteLine(text, user)
		if line == "" {
			return false
		}
		stdin = []byte(line)
		args = []string{"-i"}
	}
	if spawn == nil {
		spawn = defaultSpawn
	}
	return spawn(security, args, stdin)
}

var inPlaceOK = []error{syscall.EBUSY, syscall.EXDEV, syscall.EACCES, syscall.EPERM}

func credentialsFile(home string) string {
	return filepath.Join(absHome(home), ".claude", ".credentials.json")
}

// writeCredentialsFile is the atomic rewrite of ~/.claude/.credentials.json (must already exist). Never panics.
func writeCredentialsFile(text, home string) (ok bool) {
	tmp := ""
	defer func() {
		if recover() != nil {
			if tmp != "" && safe.AssertClaudeCredentialsWritable(tmp, home) == nil {
				os.Remove(tmp)
			}
			ok = false
		}
	}()
	file := credentialsFile(home)
	if safe.AssertClaudeCredentialsWritable(file, home) != nil {
		return false
	}
	st, err := os.Lstat(file)
	if err != nil || !st.Mode().IsRegular() {
		return false
	}
	tmp = filepath.Join(filepath.Dir(file), ".credentials.json.kulis-"+itoa(os.Getpid())+".tmp")
	if safe.AssertClaudeCredentialsWritable(tmp, home) != nil {
		return false
	}
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		err := func() error {
			fd, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if err != nil {
				return err
			}
			_, werr := fd.Write([]byte(text))
			if werr == nil {
				werr = fd.Sync() // the rename must never publish a file whose data is not on disk yet
			}
			cerr := fd.Close()
			if werr != nil {
				return werr
			}
			if cerr != nil {
				return cerr
			}
			if err := os.Rename(tmp, file); err != nil {
				return err
			}
			return nil
		}()
		if err == nil {
			tmp = ""
			_ = os.Chmod(file, 0o600)
			return true
		}
		lastErr = err
		stale := errors.Is(err, os.ErrExist) && attempt == 0 // a temp left by a crash (pids are reused in containers)
		if safe.AssertClaudeCredentialsWritable(tmp, home) == nil {
			_ = os.Remove(tmp)
		}
		if !stale {
			break
		}
	}
	tmp = ""
	// A rename-replace can fail where an in-place write works (single-file bind mount, read-only folder). Never on
	// ENOSPC/EDQUOT/EIO: an in-place write there would cut the file.
	for _, e := range inPlaceOK {
		if errors.Is(lastErr, e) {
			return writeInPlace(file, text, st)
		}
	}
	return false
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}

// writeInPlaceForTest is the in-place writer on ~/.claude/.credentials.json under home (same path and guard).
func writeInPlaceForTest(home, text string) bool {
	file := credentialsFile(home)
	if safe.AssertClaudeCredentialsWritable(file, home) != nil {
		return false
	}
	st, err := os.Lstat(file)
	if err != nil {
		return false
	}
	return writeInPlace(file, text, st)
}

// writeInPlace rewrites the regular file `file` in place (same file as st, no symlink followed), all bytes or
// none: the old bytes are read first and written back if the new ones cannot all be written. Never panics.
func writeInPlace(file, text string, st os.FileInfo) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	fd, err := openNoFollow(file, os.O_RDWR)
	if err != nil {
		return false
	}
	defer fd.Close()
	now, err := fd.Stat()
	if err != nil || !now.Mode().IsRegular() || !os.SameFile(now, st) || now.Size() > MaxFileBytes {
		return false
	}
	old := make([]byte, now.Size())
	got := 0
	for got < len(old) {
		n, err := fd.ReadAt(old[got:], int64(got))
		if n <= 0 && err != nil {
			return false
		}
		got += n
	}
	put := func(buf []byte) error {
		if err := fd.Truncate(0); err != nil {
			return err
		}
		off := 0
		for off < len(buf) {
			n, err := fd.WriteAt(buf[off:], int64(off))
			if n <= 0 {
				if err == nil {
					err = errors.New("short write")
				}
				return err
			}
			off += n
		}
		return fd.Sync()
	}
	if put([]byte(text)) == nil {
		return true
	}
	_ = put(old)
	return false
}

// credentialsFileWritable: could ~/.claude/.credentials.json be rewritten at all? A regular file whose folder is
// writable (rename-replace) or that is writable itself (in place). Checked BEFORE a refresh rotates the token away.
func credentialsFileWritable(home string) bool {
	file := credentialsFile(home)
	st, err := os.Lstat(file)
	if err != nil || !st.Mode().IsRegular() {
		return false
	}
	return canWriteCredentials(file)
}

// WriteClaudeCredentials is writeClaudeCredentials(source, doc, o): write a complete (already merged) document back
// to source ("keychain" | "file"). True when the write command succeeded; the caller still verifies by reading
// back. Never panics; the document never reaches an error or a log.
func WriteClaudeCredentials(source string, doc *Doc, o Options) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if doc == nil {
		return false
	}
	text := doc.Text()
	if text == "" || jsx.Len(text) > MaxFileBytes {
		return false
	}
	user := o.User
	if user == "" {
		user = os.Getenv("USER")
	}
	switch source {
	case "keychain":
		// Like the CLI: stdin when the line fits the `security -i` buffer, else argv.
		return runSecurity(SecurityWriteLine(text, user) != "", text, user, o.Spawn)
	case "file":
		return writeCredentialsFile(text, o.home())
	}
	return false
}

// Store is createClaudeCredentialStore(): the read/write pair internal/claudeauth works on. It keeps no state;
// every read goes to the Keychain/file again.
type Store struct{ o Options }

// NewClaudeCredentialStore is createClaudeCredentialStore(o).
func NewClaudeCredentialStore(o Options) *Store { return &Store{o: o} }

// Read reads the current document (nil when no source answers).
func (s *Store) Read() *Record { return ReadClaudeCredentials(s.o) }

// Write writes a merged document back to source.
func (s *Store) Write(source string, doc *Doc) bool { return WriteClaudeCredentials(source, doc, s.o) }

// CanWrite: a refresh that could not be persisted would rotate the CLI's refresh token away: can source be
// rewritten?
func (s *Store) CanWrite(source string) bool {
	return source == "keychain" || (source == "file" && credentialsFileWritable(s.o.home()))
}

// FitsWrite: would a write of doc grown by extraChars JSON chars be accepted (the 256 KiB sanity bound)?
func (s *Store) FitsWrite(source string, doc *Doc, extraChars int) bool {
	if doc == nil || (source != "keychain" && source != "file") {
		return false
	}
	text := doc.Text()
	return text != "" && jsx.Len(text)+extraChars <= MaxFileBytes
}

var codexAccountRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// ReadCodexToken is readCodexToken(o): the Codex (ChatGPT) access token plus account id from ~/.codex/auth.json;
// nil when missing, undecodable or expired. Never panics.
func ReadCodexToken(o Options) (tok *Token) {
	defer func() {
		if recover() != nil {
			tok = nil
		}
	}()
	h := o.home()
	file := filepath.Join(absHome(h), ".codex", "auth.json")
	if o.guard("codex-auth", file, h) != nil {
		return nil
	}
	raw, err := o.readFile(file)
	if err != nil || jsx.Len(raw) > MaxFileBytes {
		return nil
	}
	var j any
	if json.Unmarshal([]byte(raw), &j) != nil {
		return nil
	}
	top, _ := j.(map[string]any)
	tk, _ := top["tokens"].(map[string]any)
	if tk == nil {
		return nil
	}
	token, ok := tk["access_token"].(string)
	if !ok || jsx.Len(token) < 8 || hasSpaceOrNul(token) {
		return nil
	}
	exp := JwtExpMs(token)
	if exp == nil || *exp <= o.now()+skewMs {
		return nil
	}
	acct, _ := tk["account_id"].(string)
	if !codexAccountRe.MatchString(acct) {
		acct = ""
	}
	return &Token{Token: token, AccountID: acct, ExpiresAt: exp}
}

// OpencodeGoSQL is the ONLY statement ever run on omp's agent.db by this package: a fixed literal.
const OpencodeGoSQL = "SELECT data FROM auth_credentials WHERE provider = 'opencode-go' AND credential_type = 'api_key' AND disabled_cause IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1"

// DB is the read-only handle ReadOpencodeGoKey needs.
type DB interface {
	// QueryOne runs query and returns the first row's single column (nil when there is no row).
	QueryOne(query string) (any, error)
	Close() error
}

var printableASCII = regexp.MustCompile(`^[\x21-\x7e]+$`)

// ReadOpencodeGoKey is readOpencodeGoKey(o): the OpenCode Go API key omp stored (newest enabled api_key row).
// nil when there is no usable key. Never panics; the handle is always closed.
func ReadOpencodeGoKey(o Options) (tok *Token) {
	var db DB
	defer func() {
		if recover() != nil {
			tok = nil
		}
		if db != nil {
			func() {
				defer func() { _ = recover() }()
				_ = db.Close()
			}()
		}
	}()
	h := o.home()
	file := filepath.Join(absHome(h), ".omp", "agent", "agent.db")
	if o.guard("omp-auth-db", file, h) != nil {
		return nil
	}
	// A FIFO or device at the path would block or misbehave inside sqlite: regular files only (lstat: no link).
	st, err := os.Lstat(file)
	if err != nil || !st.Mode().IsRegular() {
		return nil
	}
	open := o.OpenDB
	if open == nil {
		open = openReadOnlyDB
	}
	d, err := open(file)
	if err != nil || d == nil {
		return nil
	}
	db = d
	v, err := db.QueryOne(OpencodeGoSQL)
	if err != nil {
		return nil
	}
	var raw string
	switch x := v.(type) {
	case string:
		raw = x
	case []byte:
		raw = string(x)
	default:
		return nil
	}
	if len(raw) > 64*1024 {
		return nil
	}
	var j any
	if json.Unmarshal([]byte(raw), &j) != nil {
		return nil
	}
	m, ok := j.(map[string]any)
	if !ok {
		return nil
	}
	key, ok := m["key"].(string)
	if !ok || len(key) < 8 || len(key) > 512 || !printableASCII.MatchString(key) {
		return nil
	}
	return &Token{Token: key}
}
