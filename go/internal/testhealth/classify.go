package testhealth

import (
	"regexp"
	"slices"
	"strings"
	"unicode"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

const commandMax = 120

func isJSSpace(r rune) bool { return unicode.IsSpace(r) || r == '\uFEFF' }

func jsTrim(s string) string { return strings.TrimFunc(s, isJSSpace) }

// tokenize splits on whitespace outside single/double quotes (quotes are removed).
func tokenize(s string) []string {
	out := []string{}
	var cur strings.Builder
	var quote rune
	for _, ch := range s {
		switch {
		case quote != 0:
			if ch == quote {
				quote = 0
			} else {
				cur.WriteRune(ch)
			}
		case ch == '"' || ch == '\'':
			quote = ch
		case isJSSpace(ch):
			if cur.Len() > 0 {
				out = append(out, cur.String())
				cur.Reset()
			}
		default:
			cur.WriteRune(ch)
		}
	}
	if cur.Len() > 0 {
		out = append(out, cur.String())
	}
	return out
}

// splitSegments cuts a command line at & | ; and newlines outside quotes.
func splitSegments(raw string) []string {
	out := []string{}
	start := 0
	var quote byte
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if quote != 0 {
			if ch == quote {
				quote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			quote = ch
			continue
		}
		if ch == '&' || ch == '|' || ch == ';' || ch == '\n' || ch == '\r' {
			out = append(out, raw[start:i])
			start = i + 1
		}
	}
	return append(out, raw[start:])
}

var (
	reExeSuffix   = regexp.MustCompile(`(?i)\.(exe|cmd|bat|ps1)$`)
	reAssign      = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)
	reLeadOpen    = regexp.MustCompile(`^[({]+`)
	reTrailClose  = regexp.MustCompile(`[)}]+$`)
	reSudoFlag    = regexp.MustCompile(`^-(u|g|n)$`)
	reEnvFlag     = regexp.MustCompile(`^-(u|S)$`)
	reTimeoutFlag = regexp.MustCompile(`^-(s|k)$`)
	reShellC      = regexp.MustCompile(`^-[A-Za-z]*c[A-Za-z]*$`)
	reNpxFlag     = regexp.MustCompile(`^-(p|--package)$`)
	reExecFlag    = regexp.MustCompile(`^-(p|--package|--filter|-F|-C)$`)
	rePython      = regexp.MustCompile(`^python(?:\d+(?:\.\d+)?)?$`)
	reManagePy    = regexp.MustCompile(`(?i)(^|[\\/])manage\.py$`)
	reMakeJobs    = regexp.MustCompile(`^-j\d+$`)
	reXcodeInfo   = regexp.MustCompile(`(?i)^-(version|showsdks|list|showdestinations|showBuildSettings)$`)
)

func baseName(tok string) string {
	t := tok
	if i := max(strings.LastIndex(t, "/"), strings.LastIndex(t, "\\")); i >= 0 {
		t = t[i+1:]
	}
	return strings.ToLower(reExeSuffix.ReplaceAllString(t, ""))
}

func set(xs ...string) map[string]bool {
	m := make(map[string]bool, len(xs))
	for _, x := range xs {
		m[x] = true
	}
	return m
}

var (
	shells   = set("bash", "sh", "zsh", "dash", "fish", "ksh")
	prefixes = set("sudo", "env", "time", "nice", "command", "exec", "nohup", "builtin", "busybox")
)

// prepareTokens tokenizes one shell command segment, unwrapping common prefixes and `sh -c` wrappers.
func prepareTokens(input string, depth int) []string {
	if depth > 4 {
		return nil
	}
	s := jsTrim(input)
	s = jsTrim(reTrailClose.ReplaceAllString(reLeadOpen.ReplaceAllString(s, ""), ""))
	if strings.HasPrefix(s, "!") {
		s = jsTrim(s[1:])
	}
	toks := tokenize(s)
	for guard := 0; guard < 12 && len(toks) > 0; guard++ {
		for len(toks) > 0 && reAssign.MatchString(toks[0]) {
			toks = toks[1:]
		}
		if len(toks) == 0 {
			return nil
		}
		base := baseName(toks[0])
		if prefixes[base] {
			toks = toks[1:]
			for len(toks) > 0 && strings.HasPrefix(toks[0], "-") {
				fl := toks[0]
				toks = toks[1:]
				if (base == "sudo" || base == "nice") && reSudoFlag.MatchString(fl) && len(toks) > 0 {
					toks = toks[1:]
				}
				if base == "env" && reEnvFlag.MatchString(fl) && len(toks) > 0 {
					toks = toks[1:]
				}
			}
			continue
		}
		if base == "timeout" {
			toks = toks[1:]
			for len(toks) > 0 && strings.HasPrefix(toks[0], "-") {
				fl := toks[0]
				toks = toks[1:]
				if reTimeoutFlag.MatchString(fl) && len(toks) > 0 {
					toks = toks[1:]
				}
			}
			if len(toks) > 0 {
				toks = toks[1:] // duration
			}
			continue
		}
		if shells[base] {
			ci := -1
			for i := 1; i < len(toks); i++ {
				if reShellC.MatchString(toks[i]) {
					ci = i
					break
				}
			}
			if ci == -1 || ci+1 >= len(toks) {
				return nil
			}
			return prepareTokens(strings.Join(toks[ci+1:], " "), depth+1)
		}
		break
	}
	return toks
}

var managerValueFlags = set("--prefix", "--cwd", "-c", "--dir", "--filter", "-f", "--package", "--registry", "--userconfig",
	"--cache", "--store-dir", "--config", "--loglevel", "--network-timeout", "--location", "--otp",
	"--tag", "--workspace", "--reporter", "--scope", "--shell")

func parseManagerArgs(args []string) (sub, pos string) {
	skip := func(i int) int {
		for i < len(args) {
			a := args[i]
			if a == "--" {
				return i + 1
			}
			if strings.HasPrefix(a, "-") {
				i++
				if !strings.Contains(a, "=") && managerValueFlags[strings.ToLower(a)] && i < len(args) {
					i++
				}
				continue
			}
			break
		}
		return i
	}
	i := skip(0)
	if i < len(args) {
		sub = args[i]
	}
	j := skip(i + 1)
	if j < len(args) {
		pos = args[j]
	}
	return
}

func scriptKind(name string) string {
	n := strings.ToLower(name)
	switch {
	case n == "test" || strings.HasPrefix(n, "test:") || strings.HasPrefix(n, "test-") || strings.HasPrefix(n, "test_"):
		return "test"
	case n == "build" || strings.HasPrefix(n, "build:") || strings.HasPrefix(n, "build-") || strings.HasPrefix(n, "build_"):
		return "build"
	}
	return ""
}

func firstPositional(args []string, valueFlags map[string]bool) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "" {
			continue
		}
		if a == "--" {
			break
		}
		if strings.HasPrefix(a, "-") {
			if !strings.Contains(a, "=") && valueFlags[a] && i+1 < len(args) {
				i++
			}
			continue
		}
		return strings.ToLower(a)
	}
	return ""
}

func allPositionals(args []string, valueFlags map[string]bool) []string {
	out := []string{}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "" || a == "--" {
			continue
		}
		if strings.HasPrefix(a, "-") {
			if !strings.Contains(a, "=") && valueFlags[a] && i+1 < len(args) {
				i++
			}
			continue
		}
		out = append(out, strings.ToLower(a))
	}
	return out
}

var (
	goValueFlags     = set("-C", "-modfile", "-tags", "-ldflags", "-overlay", "-p", "-asmflags", "-gcflags", "-buildvcs", "-o", "-mod")
	cargoValueFlags  = set("--manifest-path", "--target", "--profile", "-p", "--package", "--features", "-f", "--bin", "--example", "--test", "--jobs", "-j", "--color", "--config", "--target-dir", "--message-format")
	swiftValueFlags  = set("--package-path", "-c", "--configuration", "--build-path", "--scratch-path", "-Xswiftc", "-Xcc")
	dotnetValueFlags = set("-c", "--configuration", "-f", "--framework", "-r", "--runtime", "-o", "--output", "--project", "-p")
	gradleValueFlags = set("-p", "--project-dir", "-b", "--build-file", "-c", "--settings-file", "--gradle-user-home", "-g")
	mavenValueFlags  = set("-f", "--file", "-P", "--projects", "-s", "--settings", "-gs", "--global-settings", "-pl", "--also-make", "-D")
	makeValueFlags   = set("-C", "-f", "--directory", "--file", "-I", "--include-dir", "-o", "--old-file", "-W", "--what-if", "-l", "--load-average")
	noFlags          = map[string]bool{}
	jsTestCmds       = set("vitest", "jest", "mocha", "ava", "tap")
	jsBuildOnly      = set("tsc", "vue-tsc", "webpack", "rollup", "esbuild", "tsup", "parcel")
	jsFrameworkCmds  = set("vite", "next", "nuxt", "astro", "angular", "ng", "nest", "turbo", "nx")
)

func makeKind(args []string) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "" || reAssign.MatchString(a) {
			continue
		}
		if strings.HasPrefix(a, "-") {
			if !strings.Contains(a, "=") && !reMakeJobs.MatchString(a) && makeValueFlags[a] && i+1 < len(args) {
				i++
			}
			continue
		}
		if k := scriptKind(a); k != "" {
			return k
		}
	}
	return ""
}

func pick(action, test string, builds ...string) string {
	if action == test {
		return "test"
	}
	if slices.Contains(builds, action) {
		return "build"
	}
	return ""
}

// matchTokens returns "test", "build" or "" for one prepared token list.
func matchTokens(toks []string, depth int) string {
	if depth > 5 || len(toks) == 0 {
		return ""
	}
	cmd := baseName(toks[0])
	args := toks[1:]

	// Command prefixes: npx/pnpx/bunx <tool>, pnpm/yarn/npm exec|dlx <tool>, poetry/uv run <tool>.
	if cmd == "npx" || cmd == "pnpx" || cmd == "bunx" {
		i := 0
		for i < len(args) && strings.HasPrefix(args[i], "-") {
			fl := args[i]
			i++
			if reNpxFlag.MatchString(fl) && i < len(args) {
				i++
			}
		}
		if i >= len(args) {
			return ""
		}
		return matchTokens(args[i:], depth+1)
	}
	if (cmd == "pnpm" || cmd == "yarn" || cmd == "npm") && len(args) > 0 && (args[0] == "exec" || args[0] == "dlx") {
		i := 1
		for i < len(args) && strings.HasPrefix(args[i], "-") {
			fl := args[i]
			i++
			if reExecFlag.MatchString(fl) && i < len(args) {
				i++
			}
		}
		if i >= len(args) {
			return ""
		}
		return matchTokens(args[i:], depth+1)
	}
	if (cmd == "poetry" || cmd == "uv" || cmd == "pipenv" || cmd == "pdm") && len(args) > 0 && args[0] == "run" {
		i := 1
		for i < len(args) && strings.HasPrefix(args[i], "-") {
			i++
		}
		if i >= len(args) {
			return ""
		}
		return matchTokens(args[i:], depth+1)
	}

	switch {
	case cmd == "npm" || cmd == "pnpm" || cmd == "yarn" || cmd == "bun":
		sub, pos := parseManagerArgs(args)
		s := strings.ToLower(sub)
		if s == "test" || (cmd == "npm" && s == "t") {
			return "test"
		}
		if s == "run" || s == "run-script" {
			if pos == "" {
				return ""
			}
			return scriptKind(pos)
		}
		if s == "build" {
			return "build"
		}
		if s != "" {
			if k := scriptKind(s); k != "" && (cmd == "yarn" || cmd == "pnpm" || cmd == "bun") {
				return k
			}
		}
		return ""
	case jsTestCmds[cmd]:
		return "test"
	case jsBuildOnly[cmd]:
		return "build"
	case jsFrameworkCmds[cmd]:
		pos := allPositionals(args, noFlags)
		if slices.Contains(pos, "test") {
			return "test"
		}
		if slices.Contains(pos, "build") {
			return "build"
		}
		return ""
	case cmd == "node" && slices.ContainsFunc(args, func(a string) bool { return a == "--test" || strings.HasPrefix(a, "--test-") }):
		return "test"
	case cmd == "playwright" && len(args) > 0 && strings.ToLower(args[0]) == "test":
		return "test"
	case cmd == "cypress" && len(args) > 0 && strings.ToLower(args[0]) == "run":
		return "test"
	case cmd == "gradlew" || cmd == "gradle":
		for _, t := range allPositionals(args, gradleValueFlags) {
			if t == "test" || strings.HasPrefix(t, "test:") || strings.HasPrefix(t, "test-") {
				return "test"
			}
			if t == "build" || strings.HasPrefix(t, "assemble") || t == "jar" || t == "check" {
				return "build"
			}
		}
		return ""
	case cmd == "mvn" || cmd == "mvnw":
		for _, t := range allPositionals(args, mavenValueFlags) {
			if t == "test" || t == "surefire:test" || t == "failsafe:integration-test" {
				return "test"
			}
			if t == "package" || t == "install" || t == "verify" || t == "compile" || t == "deploy" {
				return "build"
			}
		}
		return ""
	case cmd == "flutter" || cmd == "dart":
		pos := allPositionals(args, noFlags)
		if len(pos) == 0 {
			return ""
		}
		return pick(pos[0], "test", "build", "compile")
	case cmd == "pytest" || cmd == "py.test" || cmd == "tox" || cmd == "nosetests" || cmd == "nox":
		return "test"
	case rePython.MatchString(cmd) || cmd == "py" || cmd == "pypy" || cmd == "pypy3":
		for i := 0; i < len(args); i++ {
			a := args[i]
			if a == "-m" && i+1 < len(args) {
				mod := strings.ToLower(args[i+1])
				if mod == "pytest" || mod == "unittest" || mod == "nose2" {
					return "test"
				}
				if mod == "build" {
					return "build"
				}
				break
			}
			if !strings.HasPrefix(a, "-") {
				break
			}
		}
		if len(args) >= 2 && reManagePy.MatchString(args[0]) && strings.ToLower(args[1]) == "test" {
			return "test"
		}
		return ""
	case cmd == "go":
		return pick(firstPositional(args, goValueFlags), "test", "build")
	case cmd == "cargo":
		i := 0
		for i < len(args) && strings.HasPrefix(args[i], "+") {
			i++
		}
		action := firstPositional(args[i:], cargoValueFlags)
		if action == "nextest" {
			return "test"
		}
		return pick(action, "test", "build")
	case cmd == "swift":
		return pick(firstPositional(args, swiftValueFlags), "test", "build")
	case cmd == "dotnet":
		return pick(firstPositional(args, dotnetValueFlags), "test", "build", "publish", "pack")
	case cmd == "make" || cmd == "gmake":
		return makeKind(args)
	case cmd == "cmake":
		if slices.Contains(args, "--build") {
			return "build"
		}
		return ""
	case cmd == "ninja":
		return "build"
	case cmd == "bazel" || cmd == "bazelisk" || cmd == "buck2":
		return pick(firstPositional(args, noFlags), "test", "build")
	case cmd == "deno":
		return pick(firstPositional(args, noFlags), "test", "compile", "bundle", "build")
	case cmd == "zig":
		pos := allPositionals(args, noFlags)
		if len(pos) == 0 {
			return ""
		}
		if pos[0] == "build" || pos[0] == "b" {
			if slices.Contains(pos, "test") {
				return "test"
			}
			return "build"
		}
		if pos[0] == "test" {
			return "test"
		}
		return ""
	case cmd == "mix":
		return pick(firstPositional(args, noFlags), "test", "compile", "build", "release")
	case cmd == "docker" || cmd == "podman" || cmd == "nerdctl":
		pos := allPositionals(args, noFlags)
		at := func(i int) string {
			if i < len(pos) {
				return pos[i]
			}
			return ""
		}
		switch {
		case at(0) == "build",
			at(0) == "buildx" && at(1) == "build",
			at(0) == "compose" && slices.Contains(pos, "build"),
			at(0) == "image" && at(1) == "build":
			return "build"
		}
		return ""
	case cmd == "xcodebuild":
		for _, a := range args {
			if l := strings.ToLower(a); l == "test" || l == "test-without-building" {
				return "test"
			}
		}
		for _, a := range args {
			if reXcodeInfo.MatchString(a) {
				return ""
			}
		}
		return "build"
	}
	return ""
}

// Class is a recognised test/build command: Kind "test"|"build", Command clipped to 120 chars.
type Class struct {
	Kind    string
	Command string
}

func matchSegment(seg string) (kind string) {
	defer func() {
		if recover() != nil {
			kind = ""
		}
	}()
	return matchTokens(prepareTokens(seg, 0), 0)
}

// ClassifyTestTool classifies a tool call {name, summary} into a test/build command, or nil.
func ClassifyTestTool(tool *event.Tool) *Class {
	if tool == nil {
		return nil
	}
	candidates := []string{}
	if jsTrim(tool.Summary) != "" {
		candidates = append(candidates, tool.Summary)
	}
	if jsTrim(tool.Name) != "" {
		candidates = append(candidates, tool.Name)
	}
	for _, raw := range candidates {
		shown := jsTrim(raw)
		if shown == "" {
			continue
		}
		for _, seg := range splitSegments(shown) {
			if kind := matchSegment(seg); kind != "" {
				return &Class{Kind: kind, Command: jsx.Head(shown, commandMax)}
			}
		}
	}
	return nil
}
