package kit

import (
	"encoding/json"
	"path"
	"regexp"
	"strings"

	"kulis/internal/adapters/jv"
	"kulis/internal/jsx"
)

// winAbs: drive (C:\x, C:/x) or UNC (\\server\share; a POSIX //x stays POSIX).
var winAbs = regexp.MustCompile(`^(?:[A-Za-z]:[\\/]|\\\\[^\\/])`)

// posixNormalize is path.posix.normalize (keeps a trailing slash).
func posixNormalize(p string) string {
	if p == "" {
		return "."
	}
	c := path.Clean(p)
	if strings.HasSuffix(p, "/") && c != "/" {
		c += "/"
	}
	return c
}

// winSplitRoot splits a Windows path (already using '\') into its root prefix and the rest.
func winSplitRoot(p string) (root, rest string) {
	if len(p) >= 3 && p[1] == ':' && p[2] == '\\' {
		return p[:3], p[3:]
	}
	if len(p) >= 2 && p[1] == ':' {
		return p[:2], p[2:]
	}
	if strings.HasPrefix(p, `\\`) && len(p) > 2 && p[2] != '\\' {
		server, tail, _ := strings.Cut(p[2:], `\`)
		tail = strings.TrimLeft(tail, `\`) // \\server\\share: extra separators do not end the UNC root
		if tail != "" {
			if server == "." || server == "?" { // device path: \\?\C:\x has only the prefix as its root
				return `\\` + server + `\`, tail
			}
			share, rest, _ := strings.Cut(tail, `\`)
			return `\\` + server + `\` + share + `\`, rest
		}
	}
	if strings.HasPrefix(p, `\`) {
		return `\`, strings.TrimLeft(p, `\`)
	}
	return "", p
}

// winNormalize is path.win32.normalize for the shapes adapters meet.
func winNormalize(p string) string {
	p = strings.ReplaceAll(p, "/", `\`)
	root, rest := winSplitRoot(p)
	trailing := strings.HasSuffix(rest, `\`)
	var segs []string
	for _, s := range strings.Split(rest, `\`) {
		switch s {
		case "", ".":
		case "..":
			if len(segs) > 0 && segs[len(segs)-1] != ".." {
				segs = segs[:len(segs)-1]
			} else if root == "" {
				segs = append(segs, "..")
			}
		default:
			segs = append(segs, s)
		}
	}
	out := root + strings.Join(segs, `\`)
	if trailing && len(segs) > 0 {
		out += `\`
	}
	if out == "" {
		return "."
	}
	return out
}

// winResolve is path.win32.resolve(cwd, p) for an absolute Windows cwd.
func winResolve(cwd, p string) string {
	p = strings.ReplaceAll(p, "/", `\`)
	var joined string
	if strings.HasPrefix(p, `\`) {
		root, _ := winSplitRoot(strings.ReplaceAll(cwd, "/", `\`))
		joined = strings.TrimSuffix(root, `\`) + p
	} else {
		joined = cwd + `\` + p
	}
	out := winNormalize(joined)
	root, rest := winSplitRoot(out)
	if rest != "" {
		out = root + strings.TrimSuffix(rest, `\`)
	}
	return out
}

// absolutize is the absolute path of a tool argument; the flavour follows the path (and the cwd for relative ones).
func absolutize(p, cwd string) string {
	if p == "" || jsx.Len(p) > 4096 || strings.ContainsRune(p, 0) {
		return ""
	}
	if winAbs.MatchString(p) {
		return winNormalize(p)
	}
	if strings.HasPrefix(p, "/") {
		return posixNormalize(p)
	}
	if cwd == "" || strings.ContainsRune(cwd, 0) {
		return ""
	}
	if winAbs.MatchString(cwd) {
		return winResolve(cwd, p)
	}
	if strings.HasPrefix(cwd, "/") {
		return path.Join(cwd, p) // posix.resolve: Join cleans and drops the trailing slash
	}
	return ""
}

var patchLine = regexp.MustCompile(`^\*\*\* (?:Update File|Add File|Delete File|Move to): (.*)$`)

// ParseApplyPatchFiles extracts the `*** Update|Add|Delete File: <path>` / `*** Move to: <path>` targets of an
// apply_patch body as absolute paths (max 20, deduplicated).
func ParseApplyPatchFiles(patchText, cwd string) []string {
	out := []string{}
	if patchText == "" {
		return out
	}
	text := jsx.Head(patchText, 1<<20)
	for len(text) > 0 && len(out) < maxFiles {
		i := strings.IndexAny(text, "\r\n")
		line := text
		if i >= 0 {
			line, text = text[:i], text[i+1:]
		} else {
			text = ""
		}
		if !strings.HasPrefix(line, "*** ") {
			continue
		}
		m := patchLine.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		p := jv.Trim(m[1])
		if p == "" {
			continue
		}
		abs := absolutize(p, cwd)
		if abs == "" {
			continue
		}
		dup := false
		for _, x := range out {
			if x == abs {
				dup = true
			}
		}
		if !dup {
			out = append(out, abs)
		}
	}
	return out
}

var (
	editTool   = regexp.MustCompile(`(?i)^(edit|write|multiedit|notebookedit|str_replace\w*|edit_file|write_file|create_file|apply_patch)$`)
	applyPatch = regexp.MustCompile(`(?i)apply_patch`)
	pathKeys   = []string{"file_path", "path", "notebook_path", "filePath", "filepath", "file"}
)

// joinArr is Array.prototype.join(sep) of a JSON array.
func joinArr(r jv.Raw, sep string) string {
	var sb strings.Builder
	r.Each(func(i int, v jv.Raw) bool {
		if i > 0 {
			sb.WriteString(sep)
		}
		if !v.Nullish() {
			sb.WriteString(v.JSString())
		}
		return true
	})
	return sb.String()
}

// JoinArr is Array.prototype.join(sep) of a JSON array value.
func JoinArr(r jv.Raw, sep string) string { return joinArr(r, sep) }

// FilesFromToolInput returns the absolute paths a file-editing tool call touches ([] for other tools).
func FilesFromToolInput(name string, input jv.Raw, cwd string) (out []string) {
	defer func() {
		if recover() != nil {
			out = []string{}
		}
	}()
	if !editTool.MatchString(name) {
		return []string{}
	}
	a := input
	if s, ok := input.Str(); ok {
		var parsed jv.Raw
		if strings.HasPrefix(jv.TrimStart(s), "{") && json.Valid([]byte(s)) {
			parsed = jv.Of([]byte(s))
		}
		if parsed != nil {
			a = parsed
		} else if applyPatch.MatchString(name) || strings.Contains(s, "*** Begin Patch") {
			return ParseApplyPatchFiles(s, cwd)
		} else {
			return []string{}
		}
	}
	if !a.IsObj() {
		return []string{}
	}
	o := a.Obj()
	if applyPatch.MatchString(name) {
		for _, k := range []string{"input", "patch", "command", "cmd"} {
			v := o.Get(k)
			if v.IsArr() {
				return ParseApplyPatchFiles(joinArr(v, "\n"), cwd)
			}
			if s, ok := v.Str(); ok {
				return ParseApplyPatchFiles(s, cwd)
			}
		}
		return []string{}
	}
	for _, k := range pathKeys {
		if s, ok := o.Get(k).Str(); ok {
			if abs := absolutize(s, cwd); abs != "" {
				return []string{abs}
			}
		}
	}
	return []string{}
}

// FilesFromToolInputString is filesFromToolInput(name, s) for an input that is a JS string.
func FilesFromToolInputString(name, s, cwd string) []string {
	b, _ := json.Marshal(s)
	return FilesFromToolInput(name, jv.Raw(b), cwd)
}
