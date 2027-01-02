// Package hygiene holds source-scanning tests only: they parse every
// non-test .go file of the module and pin where the program may reach the network, start processes, write files,
// listen, and handle credentials. A failure means a new capability was added: review it, then extend the allowlist
// below with a one-line reason.
package hygiene

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"

	knet "kulis/internal/net"
)

type srcFile struct {
	rel     string // slash path relative to the module root, e.g. internal/net/net.go
	pkg     string // directory of the file, e.g. internal/net
	file    *ast.File
	fset    *token.FileSet
	imports map[string]string // local name -> import path
}

var (
	loaded []srcFile
)

func moduleRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("module root not found at %s", root)
	}
	return root
}

// sources parses every non-test Go file of the module (build tags are ignored on purpose: all platforms are scanned).
func sources(t *testing.T) []srcFile {
	t.Helper()
	if loaded != nil {
		return loaded
	}
	root := moduleRoot(t)
	var out []srcFile
	err := filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if n := d.Name(); n == "testdata" || n == "vendor" || strings.HasPrefix(n, ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
			return nil
		}
		fset := token.NewFileSet()
		f, err := parser.ParseFile(fset, p, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		rel = filepath.ToSlash(rel)
		imps := map[string]string{}
		for _, im := range f.Imports {
			path, _ := strconv.Unquote(im.Path.Value)
			name := path[strings.LastIndex(path, "/")+1:]
			if im.Name != nil {
				name = im.Name.Name
				if name == "_" || name == "." {
					name += path // keep every blank import
				}
			}
			imps[name] = path
		}
		out = append(out, srcFile{rel: rel, pkg: filepath.ToSlash(filepath.Dir(rel)), file: f, fset: fset, imports: imps})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(out) < 100 {
		t.Fatalf("only %d source files found: the scan is not looking at the module", len(out))
	}
	// Test-support packages are compiled into no shipped binary: they import "testing".
	var kept []srcFile
	for _, s := range out {
		if _, ok := s.imports["testing"]; ok {
			continue
		}
		kept = append(kept, s)
	}
	loaded = kept
	return kept
}

// pkgCalls lists every call pkg.Func(...) in s where pkg resolves to the import path importPath.
func (s srcFile) pkgCalls(importPath string) []*ast.CallExpr {
	var out []*ast.CallExpr
	ast.Inspect(s.file, func(n ast.Node) bool {
		c, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if sel, ok := c.Fun.(*ast.SelectorExpr); ok {
			if id, ok := sel.X.(*ast.Ident); ok && s.imports[id.Name] == importPath {
				out = append(out, c)
			}
		}
		return true
	})
	return out
}

func callName(c *ast.CallExpr) string { return c.Fun.(*ast.SelectorExpr).Sel.Name }

// uses lists every selector pkg.Name (call or not) where pkg resolves to importPath.
func (s srcFile) uses(importPath string) []string {
	var out []string
	ast.Inspect(s.file, func(n ast.Node) bool {
		if sel, ok := n.(*ast.SelectorExpr); ok {
			if id, ok := sel.X.(*ast.Ident); ok && s.imports[id.Name] == importPath {
				out = append(out, sel.Sel.Name)
			}
		}
		return true
	})
	return out
}

// strLits returns every string literal of s (comments are not literals, so doc text never trips a check).
func (s srcFile) strLits() []string {
	var out []string
	ast.Inspect(s.file, func(n ast.Node) bool {
		if b, ok := n.(*ast.BasicLit); ok && b.Kind == token.STRING {
			if v, err := strconv.Unquote(b.Value); err == nil {
				out = append(out, v)
			}
		}
		return true
	})
	return out
}

func (s srcFile) exprText(e ast.Expr, src []byte) string {
	return string(src[s.fset.Position(e.Pos()).Offset:s.fset.Position(e.End()).Offset])
}

func (s srcFile) read(t *testing.T) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(moduleRoot(t), filepath.FromSlash(s.rel)))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func inSet(set map[string]bool, k string) bool { return set[k] }

func sorted(m map[string]bool) []string {
	var o []string
	for k := range m {
		o = append(o, k)
	}
	sort.Strings(o)
	return o
}

// Outbound network goes only through internal/net. net/http is imported by: internal/net (the one outbound client),
// internal/server (serves the UI/API, inbound), cmd/kulis (loopback status probe + server start).
var httpImporters = map[string]bool{"internal/net": true, "internal/server": true, "cmd/kulis": true}

// "net" (listeners): the server and the CLI that picks a port. Nothing else may touch raw sockets.
var netImporters = map[string]bool{"internal/server": true, "cmd/kulis": true}

var bannedImports = []string{
	"crypto/tls", "net/rpc", "net/smtp", "net/textproto", "net/http/httputil", "net/http/cookiejar", "net/mail",
	"plugin", "unsafe", "runtime/cgo", "C",
}

// unsafeFile is the one file that may import unsafe: the Windows Credential Manager has no other way in. What it may
// call is pinned by TestUnsafeFileOnlyReadsCredentials.
const unsafeFile = "internal/credentials/stored_windows.go"

func TestUnsafeFileOnlyReadsCredentials(t *testing.T) {
	for _, s := range sources(t) {
		if s.rel != unsafeFile {
			continue
		}
		var dlls, procs []string
		ast.Inspect(s.file, func(n ast.Node) bool {
			if c, ok := n.(*ast.CallExpr); ok {
				if sel, ok := c.Fun.(*ast.SelectorExpr); ok {
					arg := ""
					if len(c.Args) == 1 {
						if l, ok := c.Args[0].(*ast.BasicLit); ok {
							arg, _ = strconv.Unquote(l.Value)
						}
					}
					switch name := sel.Sel.Name; {
					case name == "NewProc":
						procs = append(procs, arg)
					case strings.Contains(name, "DLL"):
						dlls = append(dlls, name+" "+arg)
					}
				}
			}
			return true
		})
		if got, want := fmt.Sprint(dlls, procs), "[NewLazySystemDLL advapi32.dll] [CredReadW CredFree]"; got != want {
			t.Errorf("%s calls %s, want %s", s.rel, got, want)
		}
		for name, path := range s.imports {
			if path != "errors" && path != "unsafe" && path != "golang.org/x/sys/windows" {
				t.Errorf("%s imports %s (%s)", s.rel, path, name)
			}
		}
		return
	}
	t.Error("the file is gone: drop its exception")
}

func TestSourcesAreFound(t *testing.T) {
	if n := len(sources(t)); n < 100 {
		t.Fatalf("%d files", n)
	}
}

func TestNoNetworkPrimitivesOutsideTheBoundary(t *testing.T) {
	var bad []string
	for _, s := range sources(t) {
		for _, path := range s.imports {
			switch {
			case path == "net/http" && !inSet(httpImporters, s.pkg):
				bad = append(bad, s.rel+": imports net/http")
			case path == "net" && !inSet(netImporters, s.pkg):
				bad = append(bad, s.rel+": imports net")
			case strings.HasPrefix(path, "golang.org/x/net") || strings.Contains(path, "websocket") || strings.Contains(path, "grpc"):
				bad = append(bad, s.rel+": imports "+path)
			}
			for _, b := range bannedImports {
				if path == b && !(b == "unsafe" && s.rel == unsafeFile) {
					bad = append(bad, s.rel+": imports "+path)
				}
			}
		}
		// Dialing is banned everywhere: the only client is internal/net's http.Client, the only socket a Listen.
		for _, c := range s.pkgCalls("net") {
			if n := callName(c); n != "Listen" && n != "ParseIP" && n != "JoinHostPort" && n != "SplitHostPort" && n != "IP" {
				bad = append(bad, s.rel+": net."+n)
			}
		}
		for _, u := range s.uses("net") {
			if strings.HasPrefix(u, "Dial") || u == "Dialer" || u == "ListenConfig" || strings.HasPrefix(u, "ListenPacket") || u == "Resolver" || strings.HasPrefix(u, "Lookup") {
				bad = append(bad, s.rel+": net."+u)
			}
		}
		// Outbound http outside internal/net: only cmd/kulis (loopback, checked below). Serving APIs are fine.
		if s.pkg != "internal/net" {
			for _, u := range s.uses("net/http") {
				switch u {
				case "Get", "Post", "PostForm", "Head", "DefaultClient", "DefaultTransport", "RoundTripper":
					bad = append(bad, s.rel+": http."+u)
				case "Client", "Transport", "NewRequest", "NewRequestWithContext":
					if s.pkg != "cmd/kulis" {
						bad = append(bad, s.rel+": http."+u)
					}
				}
			}
		}
	}
	if len(bad) > 0 {
		t.Fatalf("outbound network outside internal/net:\n%s", strings.Join(bad, "\n"))
	}
}

func TestNetHostAllowlistIsExact(t *testing.T) {
	// platform.claude.com: Claude OAuth token refresh (claudeauth). opencode.ai: OpenCode Go plan usage (livelimits).
	// api.github.com: the optional "new version" check (updatecheck). The rest: usage/status/price sources.
	want := []string{"api.anthropic.com", "api.github.com", "chatgpt.com", "opencode.ai", "openrouter.ai", "platform.claude.com", "status.anthropic.com", "status.openai.com"}
	got := append([]string(nil), knet.Hosts...)
	sort.Strings(got)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("net.Hosts = %v, want %v", got, want)
	}
}

var urlHost = regexp.MustCompile(`(?i)https?://([a-z0-9][a-z0-9.-]*)`)

func TestEveryHostLiteralIsAllowlisted(t *testing.T) {
	allowed := map[string]bool{"127.0.0.1": true, "localhost": true}
	for _, h := range knet.Hosts {
		allowed[h] = true
	}
	// Literals that are data, not endpoints: invented example hosts of the demo generator, and the webhook pattern the
	// redactor scrubs (a regular expression, never requested).
	data := map[string]string{"internal/demo": "synthetic example URLs for the demo generator", "internal/vault": "demo.go: an invented example.com note", "internal/redact": "secret patterns the redactor removes"}
	var bad []string
	for _, s := range sources(t) {
		if _, ok := data[s.pkg]; ok {
			continue
		}
		for _, lit := range s.strLits() {
			for _, m := range urlHost.FindAllStringSubmatch(lit, -1) {
				if h := strings.ToLower(m[1]); !allowed[h] {
					bad = append(bad, s.rel+": "+h)
				}
			}
		}
	}
	if len(bad) > 0 {
		t.Fatalf("host literal outside net.Hosts:\n%s", strings.Join(bad, "\n"))
	}
}

func TestCLIOnlyProbesLoopback(t *testing.T) {
	var found int
	for _, s := range sources(t) {
		if s.pkg != "cmd/kulis" {
			continue
		}
		src := s.read(t)
		for _, c := range s.pkgCalls("net/http") {
			if callName(c) != "NewRequest" && callName(c) != "NewRequestWithContext" {
				continue
			}
			found++
			url := c.Args[1]
			if callName(c) == "NewRequestWithContext" {
				url = c.Args[2]
			}
			txt := s.exprText(url, src)
			if !strings.Contains(txt, `"http://127.0.0.1:`) {
				t.Errorf("%s: request URL is not a fixed loopback literal: %s", s.rel, txt)
			}
		}
		for _, lit := range s.strLits() {
			for _, m := range urlHost.FindAllStringSubmatch(lit, -1) {
				if m[1] != "127.0.0.1" {
					t.Errorf("%s: URL literal %q is not loopback", s.rel, lit)
				}
			}
		}
	}
	if found == 0 {
		t.Fatal("expected the CLI to build at least one request (the scan found none)")
	}
}

// Process execution. os/exec is imported only here, with the programs each may start.
var execPkgs = map[string]string{
	"internal/credentials": "only /usr/bin/security (Keychain read and token write-back), fixed argv",
	"internal/notifier":    "native notifications: osascript, notify-send, powershell.exe",
	"internal/desktop":     "opens the UI in a chromeless browser window (a binary found by FindChromium)",
}

// Calls that start a process, per package, so a second one cannot appear unnoticed.
var execCalls = map[string]int{"internal/credentials": 2, "internal/notifier": 1, "internal/desktop": 2}

var shellWords = map[string]bool{"sh": true, "bash": true, "zsh": true, "cmd": true, "cmd.exe": true, "/bin/sh": true, "/bin/bash": true, "-c": true, "/c": true, "/C": true, "powershell": true, "pwsh": true}

func TestProcessesOnlyInKnownPackages(t *testing.T) {
	counts := map[string]int{}
	for _, s := range sources(t) {
		for _, u := range s.uses("syscall") {
			if u == "Exec" || u == "ForkExec" || u == "StartProcess" {
				t.Errorf("%s: syscall.%s", s.rel, u)
			}
		}
		for _, u := range s.uses("os") {
			if u == "StartProcess" {
				t.Errorf("%s: os.StartProcess", s.rel)
			}
		}
		for _, path := range s.imports {
			if path == "os/exec" {
				if _, ok := execPkgs[s.pkg]; !ok {
					t.Errorf("%s: imports os/exec but %s is not an allowed package", s.rel, s.pkg)
				}
			}
		}
		for _, c := range s.pkgCalls("os/exec") {
			n := callName(c)
			if n != "Command" && n != "CommandContext" && n != "LookPath" {
				continue
			}
			if n != "LookPath" {
				counts[s.pkg]++
			}
			for _, a := range c.Args {
				if lit, ok := a.(*ast.BasicLit); ok && lit.Kind == token.STRING {
					if v, _ := strconv.Unquote(lit.Value); shellWords[v] {
						t.Errorf("%s: shell program or flag %q", s.rel, v)
					}
				}
			}
		}
		// A shell is never a program the allowed packages name, anywhere in their source.
		if _, ok := execPkgs[s.pkg]; ok {
			for _, lit := range s.strLits() {
				if shellWords[lit] {
					t.Errorf("%s: shell word %q in a package that starts processes", s.rel, lit)
				}
			}
		}
	}
	for pkg, want := range execCalls {
		if counts[pkg] != want {
			t.Errorf("%s: %d process start calls, want %d", pkg, counts[pkg], want)
		}
	}
	for pkg := range counts {
		if _, ok := execCalls[pkg]; !ok {
			t.Errorf("%s starts processes", pkg)
		}
	}
}

func TestCredentialsRunsOnlySecurityAndNotifierOnlyItsFixedPrograms(t *testing.T) {
	securityLits := 0
	notifierProgs := map[string]bool{}
	for _, s := range sources(t) {
		switch s.pkg {
		case "internal/credentials":
			for _, lit := range s.strLits() {
				if lit == "/usr/bin/security" {
					securityLits++
				}
			}
			// The two process helpers get their program from a parameter; every caller passes the constant.
			src := s.read(t)
			ast.Inspect(s.file, func(n ast.Node) bool {
				c, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				if id, ok := c.Fun.(*ast.Ident); ok && (id.Name == "ex" || id.Name == "spawn") && len(c.Args) > 0 {
					if txt := s.exprText(c.Args[0], src); txt != "security" {
						t.Errorf("%s: process started with %s, want the security constant", s.rel, txt)
					}
				}
				return true
			})
		case "internal/notifier":
			src := s.read(t)
			ast.Inspect(s.file, func(n ast.Node) bool {
				c, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				if id, ok := c.Fun.(*ast.Ident); ok && id.Name == "run" && len(c.Args) > 0 {
					if lit, ok := c.Args[0].(*ast.BasicLit); ok {
						v, _ := strconv.Unquote(lit.Value)
						notifierProgs[v] = true
					} else {
						t.Errorf("%s: notifier program is not a literal: %s", s.rel, s.exprText(c.Args[0], src))
					}
				}
				return true
			})
		}
	}
	if securityLits != 1 {
		t.Errorf("/usr/bin/security appears %d times in internal/credentials, want exactly one (the constant)", securityLits)
	}
	if got := strings.Join(sorted(notifierProgs), ","); got != "notify-send,osascript,powershell.exe" {
		t.Errorf("notifier programs = %s", got)
	}
	// The Keychain program is named nowhere else.
	for _, s := range sources(t) {
		if s.pkg == "internal/credentials" {
			continue
		}
		for _, lit := range s.strLits() {
			if strings.Contains(lit, "/usr/bin/security") {
				t.Errorf("%s names /usr/bin/security", s.rel)
			}
		}
	}
}

// Filesystem writes. Every function that can create, change or delete a file, and where it is allowed. The key is the
// source file; the value is the set of os functions it may call, with the reason.
type writer struct {
	calls  []string
	reason string
}

var writers = map[string]writer{
	"internal/history/history.go":         {[]string{"MkdirAll", "OpenFile", "Remove", "Rename", "Chmod"}, "the only state Kulis keeps: ~/.config/kulis/history.json, guarded by safe.AssertKulisWritable, atomic temp+rename at 0600"},
	"internal/credentials/credentials.go": {[]string{"OpenFile", "Remove", "Rename", "Chmod"}, "token-refresh write-back to ~/.claude/.credentials.json: guarded, exclusive 0600 temp file, fsync, atomic rename"},
	"internal/credentials/os_unix.go":     {[]string{"OpenFile"}, "in-place rewrite fallback of the same credentials file (O_NOFOLLOW) when rename is impossible"},
	"internal/credentials/os_other.go":    {[]string{"OpenFile"}, "same in-place fallback on platforms without O_NOFOLLOW"},
	"internal/safe/shared_other.go":       {[]string{"OpenFile"}, "read-only opens (O_RDONLY|O_NONBLOCK, one with O_NOFOLLOW) of an agent's file"},
	"internal/desktop/desktop.go":         {[]string{"OpenFile"}, "Windows only: probes whether the browser profile lockfile is held (opens it, writes nothing, closes)"},
	"cmd/kulis/main.go":                   {[]string{"Create", "RemoveAll"}, "KULIS_CPUPROFILE/KULIS_HEAPPROFILE output files the user names, and `uninstall-app` removing ~/Applications/Kulis.app"},
}

// readOnlyOpeners must open with read flags only: the flag text may not contain any write flag.
var readOnlyOpeners = map[string]bool{
	"internal/safe/shared_other.go": true,
}

var writeFuncs = map[string]bool{
	"WriteFile": true, "Create": true, "CreateTemp": true, "OpenFile": true, "Rename": true, "Mkdir": true, "MkdirAll": true,
	"MkdirTemp": true, "Remove": true, "RemoveAll": true, "Chmod": true, "Chown": true, "Lchown": true, "Truncate": true,
	"Symlink": true, "Link": true, "Chtimes": true,
}

func TestFileWritesOnlyInKnownPlaces(t *testing.T) {
	seen := map[string]map[string]bool{}
	for _, s := range sources(t) {
		for _, path := range []string{"os", "io/ioutil"} {
			for _, c := range s.pkgCalls(path) {
				n := callName(c)
				if !writeFuncs[n] && !(path == "io/ioutil" && (n == "WriteFile" || n == "TempFile" || n == "TempDir")) {
					continue
				}
				if seen[s.rel] == nil {
					seen[s.rel] = map[string]bool{}
				}
				seen[s.rel][n] = true
				if readOnlyOpeners[s.rel] && n == "OpenFile" {
					txt := s.exprText(c.Args[1], s.read(t))
					if !strings.Contains(txt, "O_RDONLY") || strings.Contains(txt, "O_WRONLY") || strings.Contains(txt, "O_RDWR") || strings.Contains(txt, "O_CREATE") || strings.Contains(txt, "O_APPEND") || strings.Contains(txt, "O_TRUNC") {
						t.Errorf("%s: %s is not a read-only open", s.rel, txt)
					}
				}
			}
		}
		// Files created through other packages' helpers would bypass the table above.
		for _, path := range []string{"github.com/natefinch/atomic", "github.com/google/renameio"} {
			if len(s.uses(path)) > 0 {
				t.Errorf("%s uses %s", s.rel, path)
			}
		}
	}
	for f, calls := range seen {
		w, ok := writers[f]
		if !ok {
			t.Errorf("%s writes files (%v) and is not in the allowlist", f, sorted(calls))
			continue
		}
		allowed := map[string]bool{}
		for _, c := range w.calls {
			allowed[c] = true
		}
		for c := range calls {
			if !allowed[c] {
				t.Errorf("%s calls os.%s, allowed: %v (%s)", f, c, w.calls, w.reason)
			}
		}
	}
	for f := range writers {
		if seen[f] == nil {
			t.Errorf("allowlist entry %s no longer writes anything: remove it", f)
		}
	}
}

func TestHistoryWritesStayInKulisOwnDirectory(t *testing.T) {
	for _, s := range sources(t) {
		if s.rel != "internal/history/history.go" {
			continue
		}
		src := string(s.read(t))
		if !strings.Contains(src, "safe.AssertKulisWritable(") {
			t.Error("history.go no longer uses the safe.AssertKulisWritable guard")
		}
		if !strings.Contains(src, "0o600") || !strings.Contains(src, "0o700") {
			t.Error("history.go no longer writes owner-only files and directories")
		}
		for _, lit := range s.strLits() {
			for _, agent := range []string{".claude", ".omp", ".codex", ".gemini", ".vibe", ".opencode"} {
				if strings.Contains(lit, agent) {
					t.Errorf("history.go names another tool's directory: %q", lit)
				}
			}
		}
		return
	}
	t.Fatal("history.go not found")
}

func TestCredentialsWriteTargetIsOnlyTheClaudeCredentialsFile(t *testing.T) {
	for _, s := range sources(t) {
		if s.rel != "internal/credentials/credentials.go" {
			continue
		}
		src := string(s.read(t))
		for _, want := range []string{"safe.AssertClaudeCredentialsWritable(", ".credentials.json", "0o600", "os.O_EXCL", "fd.Sync()"} {
			if !strings.Contains(src, want) {
				t.Errorf("credentials.go lost %q", want)
			}
		}
		return
	}
	t.Fatal("credentials.go not found")
}

func TestDatabasesAreOpenedReadOnly(t *testing.T) {
	// Every sql.Open of shipped code sits in a file that also asks for mode=ro.
	for _, s := range sources(t) {
		for _, c := range s.pkgCalls("database/sql") {
			if callName(c) != "Open" {
				continue
			}
			if !strings.Contains(string(s.read(t)), "mode=ro") {
				t.Errorf("%s: sql.Open without mode=ro in the same file", s.rel)
			}
		}
	}
}

func TestServerBindsLoopbackOnly(t *testing.T) {
	listens := 0
	for _, s := range sources(t) {
		src := s.read(t)
		for _, c := range s.pkgCalls("net") {
			if callName(c) != "Listen" {
				continue
			}
			listens++
			if !strings.Contains(s.exprText(c.Args[1], src), `"127.0.0.1:`) {
				t.Errorf("%s: net.Listen address is not a 127.0.0.1 literal: %s", s.rel, s.exprText(c.Args[1], src))
			}
		}
		for _, c := range s.pkgCalls("net/http") {
			switch callName(c) {
			case "ListenAndServe", "ListenAndServeTLS", "Serve", "ServeTLS":
				t.Errorf("%s: http.%s binds an address of its own", s.rel, callName(c))
			}
		}
		for _, lit := range s.strLits() {
			if lit == "0.0.0.0" || lit == "::" || lit == "[::]" || strings.HasPrefix(lit, "0.0.0.0:") || strings.HasPrefix(lit, ":%d") || (strings.HasPrefix(lit, ":") && len(lit) > 1 && lit[1] >= '0' && lit[1] <= '9') {
				t.Errorf("%s: wildcard bind literal %q", s.rel, lit)
			}
		}
		// An http.Server literal must not carry its own Addr.
		ast.Inspect(s.file, func(n ast.Node) bool {
			if cl, ok := n.(*ast.CompositeLit); ok {
				if sel, ok := cl.Type.(*ast.SelectorExpr); ok && sel.Sel.Name == "Server" {
					for _, e := range cl.Elts {
						if kv, ok := e.(*ast.KeyValueExpr); ok {
							if id, ok := kv.Key.(*ast.Ident); ok && id.Name == "Addr" {
								t.Errorf("%s: http.Server{Addr: ...}", s.rel)
							}
						}
					}
				}
			}
			return true
		})
	}
	if listens != 2 {
		t.Errorf("%d net.Listen calls, want 2 (internal/server and the CLI's port probe)", listens)
	}
}

// Secrets handling: which packages may carry credential literals.
func TestAuthorizationAndBearerLiteralsStayWithTheirOwners(t *testing.T) {
	owners := map[string]string{
		"internal/livelimits": "sets the Authorization: Bearer header of the usage requests",
		"internal/redact":     "patterns that scrub Authorization/Bearer values from text",
	}
	re := regexp.MustCompile(`(?i)\b(authorization|bearer)\b`)
	seen := map[string]bool{}
	for _, s := range sources(t) {
		for _, lit := range s.strLits() {
			if re.MatchString(lit) {
				if _, ok := owners[s.pkg]; !ok {
					t.Errorf("%s: literal %.60q", s.rel, lit)
				}
				seen[s.pkg] = true
			}
		}
	}
	for o := range owners {
		if !seen[o] {
			t.Errorf("owner %s no longer has an Authorization/Bearer literal: update the allowlist", o)
		}
	}
}

func TestTokenRefreshHostOnlyInItsOwners(t *testing.T) {
	var endpoint string
	for _, s := range sources(t) {
		for _, lit := range s.strLits() {
			if strings.Contains(lit, "platform.claude.com") {
				if s.pkg != "internal/net" && s.pkg != "internal/claudeauth" {
					t.Errorf("%s: platform.claude.com outside net/claudeauth", s.rel)
				}
				if s.pkg == "internal/claudeauth" {
					endpoint = lit
				}
			}
		}
	}
	if endpoint != "https://platform.claude.com/v1/oauth/token" {
		t.Errorf("token endpoint = %q", endpoint)
	}
}

func TestKeychainAndOmpAuthDBAreTouchedOnlyByCredentials(t *testing.T) {
	re := regexp.MustCompile(`auth_credentials|Claude Code-credentials`)
	for _, s := range sources(t) {
		for _, lit := range s.strLits() {
			if re.MatchString(lit) && s.pkg != "internal/credentials" {
				t.Errorf("%s: credential store literal %.60q", s.rel, lit)
			}
		}
	}
}

// Credential-handling packages never print or log: a token that reaches stdout/stderr is a leak.
func TestCredentialPackagesNeverPrint(t *testing.T) {
	pkgs := map[string]bool{"internal/credentials": true, "internal/net": true, "internal/livelimits": true, "internal/claudeauth": true}
	checked := 0
	for _, s := range sources(t) {
		if !pkgs[s.pkg] {
			continue
		}
		checked++
		for _, path := range s.imports {
			if path == "log" || path == "log/slog" {
				t.Errorf("%s imports %s", s.rel, path)
			}
		}
		for _, u := range s.uses("fmt") {
			if strings.HasPrefix(u, "Print") || strings.HasPrefix(u, "Fprint") {
				t.Errorf("%s: fmt.%s", s.rel, u)
			}
		}
		for _, u := range s.uses("os") {
			if u == "Stdout" || u == "Stderr" {
				t.Errorf("%s: os.%s", s.rel, u)
			}
		}
		ast.Inspect(s.file, func(n ast.Node) bool {
			if c, ok := n.(*ast.CallExpr); ok {
				if id, ok := c.Fun.(*ast.Ident); ok && (id.Name == "print" || id.Name == "println") {
					t.Errorf("%s: builtin %s", s.rel, id.Name)
				}
			}
			return true
		})
	}
	if checked < 4 {
		t.Fatalf("only %d credential files scanned", checked)
	}
}

// The CLI is the only package allowed to print; the server and the data packages report through return values.
func TestOnlyTheCLIAndOwnersWriteToStdout(t *testing.T) {
	for _, s := range sources(t) {
		if s.pkg == "cmd/kulis" {
			continue
		}
		for _, u := range s.uses("os") {
			if u == "Stdout" || u == "Stderr" {
				t.Errorf("%s: os.%s", s.rel, u)
			}
		}
		for _, u := range s.uses("fmt") {
			if u == "Print" || u == "Printf" || u == "Println" {
				t.Errorf("%s: fmt.%s", s.rel, u)
			}
		}
	}
}
