package vault

// Link extraction and Obsidian-style link resolution.
// Resolution order: exact root-relative path (with or without .md/.markdown); else a case-insensitive NFC basename
// match (ties: shortest path, then code unit order), narrowed by the link's trailing path segments; else a
// frontmatter alias; else unresolved.

import (
	"path"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"

	"kulis/internal/jsx"
	"kulis/internal/nfc"
)

var noteExt = map[string]bool{".md": true, ".markdown": true}

var imageTypes = map[string]string{".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}

// extOf is the lower-case extension of name (empty when the only dot is the first character).
func extOf(name string) string {
	i := strings.LastIndexByte(name, '.')
	if i <= 0 {
		return ""
	}
	return jsx.Lower(name[i:])
}

// IsNote reports whether a file name or path is one of a Markdown note.
func IsNote(p string) bool { return noteExt[extOf(p)] }

func stripNoteExt(name string) string {
	if IsNote(name) {
		return name[:strings.LastIndexByte(name, '.')]
	}
	return name
}

func baseOf(rel string) string { return rel[strings.LastIndexByte(rel, '/')+1:] }

// kindOf is "note", "image" or "" for a file name.
func kindOf(name string) string {
	if IsNote(name) {
		return "note"
	}
	if imageTypes[extOf(name)] != "" {
		return "image"
	}
	return ""
}

// RelPath is the vault-relative '/'-separated path of abs when it is a Markdown note inside root, else "". Dot
// segments, '..' and empty segments are refused as SafeResolve refuses them. A string check, not a filesystem guard: the
// result is only an id to look up or link to.
func RelPath(abs, root string) string {
	if abs == "" || root == "" {
		return ""
	}
	a := strings.ReplaceAll(nfc.String(abs), `\`, "/")
	r := strings.TrimRight(strings.ReplaceAll(nfc.String(root), `\`, "/"), "/")
	if r == "" || !strings.HasPrefix(a, r+"/") {
		return ""
	}
	rel := a[len(r)+1:]
	if !IsNote(rel) {
		return ""
	}
	for _, s := range strings.Split(rel, "/") {
		if s == "" || strings.HasPrefix(s, ".") {
			return ""
		}
	}
	return rel
}

// Link is one outgoing link of a note body.
type Link struct {
	Target string `json:"target"`
	Kind   string `json:"kind"` // wiki | embed | md
}

// fenceOpen is /^\s{0,3}(`{3,}|~{3,})/: the fence run, or "".
func fenceOpen(line string) string {
	i, n := 0, 0
	for i < len(line) && n < 3 {
		r, w := utf8.DecodeRuneInString(line[i:])
		if !jsx.IsSpace(r) {
			break
		}
		i += w
		n++
	}
	if i >= len(line) || (line[i] != '`' && line[i] != '~') {
		return ""
	}
	c := line[i]
	j := i
	for j < len(line) && line[j] == c {
		j++
	}
	if j-i < 3 {
		return ""
	}
	return line[i:j]
}

// stripCode drops fenced blocks and inline code spans from a body.
func stripCode(body string) string {
	if !strings.ContainsAny(body, "`~\r") {
		return body // no fence, no code span, no CRLF: the split/join below would return it unchanged
	}
	var kb strings.Builder
	kb.Grow(len(body))
	fence := ""
	first := true
	for rest := body; ; {
		line := rest
		nl := strings.IndexByte(rest, '\n')
		if nl >= 0 {
			line = rest[:nl]
		}
		if nl >= 0 && strings.HasSuffix(line, "\r") {
			line = line[:len(line)-1]
		}
		m := fenceOpen(line)
		switch {
		case fence != "":
			if m != "" && m[0] == fence[0] && len(m) >= len(fence) {
				fence = ""
			}
		case m != "":
			fence = m
		default:
			if !first {
				kb.WriteByte('\n')
			}
			kb.WriteString(line)
			first = false
		}
		if nl < 0 {
			break
		}
		rest = rest[nl+1:]
	}
	text := kb.String()
	if !strings.Contains(text, "`") {
		return text
	}
	// /`+[^`\n]*`+/g -> ' '
	var sb strings.Builder
	sb.Grow(len(text))
	i := 0
	for i < len(text) {
		if text[i] != '`' {
			sb.WriteByte(text[i])
			i++
			continue
		}
		k := i
		for k < len(text) && text[k] == '`' {
			k++
		}
		q := k
		for q < len(text) && text[q] != '`' && text[q] != '\n' {
			q++
		}
		if q < len(text) && text[q] == '`' {
			e := q
			for e < len(text) && text[e] == '`' {
				e++
			}
			sb.WriteByte(' ')
			i = e
			continue
		}
		if k-i >= 2 {
			sb.WriteByte(' ')
			i = k
			continue
		}
		sb.WriteByte('`')
		i++
	}
	return sb.String()
}

// isScheme is /^[a-z][a-z0-9+.-]*:/i.
func isScheme(s string) bool {
	if s == "" || !(s[0]|0x20 >= 'a' && s[0]|0x20 <= 'z') {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		switch {
		case c == ':':
			return true
		case c|0x20 >= 'a' && c|0x20 <= 'z', c >= '0' && c <= '9', c == '+', c == '.', c == '-':
		default:
			return false
		}
	}
	return false
}

// titleEnd scans /(?:\s+"[^"\n]{0,1000}")?\)/y at i: the end of the match, or -1.
func titleEnd(text string, i int) int {
	if i < len(text) && text[i] == ')' {
		return i + 1
	}
	n := spaceRunLen(text[i:])
	if n == 0 {
		return -1
	}
	j := i + n
	if j >= len(text) || text[j] != '"' {
		return -1
	}
	j++
	u := 0
	for j < len(text) && text[j] != '"' && text[j] != '\n' {
		r, w := utf8.DecodeRuneInString(text[j:])
		u += jsx.RuneUnits(r)
		if u > 1000 {
			return -1
		}
		j += w
	}
	if j >= len(text) || text[j] != '"' {
		return -1
	}
	j++
	if j < len(text) && text[j] == ')' {
		return j + 1
	}
	return -1
}

// plainDest scans /([^)\s[]+)(?:\s+"[^"\n]{0,1000}")?\)/y at i: the href and the match end, or end -1.
func plainDest(text string, i int) (string, int) {
	j := i
	for j < len(text) {
		r, w := utf8.DecodeRuneInString(text[j:])
		if r == ')' || r == '[' || jsx.IsSpace(r) {
			break
		}
		j += w
	}
	if j == i {
		return "", -1
	}
	e := titleEnd(text, j)
	if e < 0 {
		return "", -1
	}
	return text[i:j], e
}

func ExtractLinks(body string) []Link {
	text := stripCode(body)
	var out []Link
	// Wiki links and embeds: /(!?)\[\[([^[\]\n]+?)\]\]/g
	last := 0
	for p := 0; p+1 < len(text); {
		k := strings.Index(text[p:], "[[")
		if k < 0 {
			break
		}
		p += k
		q := p + 2
		for q < len(text) && text[q] != '[' && text[q] != ']' && text[q] != '\n' {
			q++
		}
		if q > p+2 && q+1 < len(text) && text[q] == ']' && text[q+1] == ']' {
			kind := "wiki"
			if p > 0 && text[p-1] == '!' && p-1 >= last {
				kind = "embed"
			}
			t := text[p+2 : q]
			t = strings.SplitN(t, "|", 2)[0]
			t = strings.SplitN(t, "#", 2)[0]
			t = strings.SplitN(t, "^", 2)[0]
			t = jsx.Trim(strings.TrimSuffix(t, "\\"))
			if t != "" {
				out = append(out, Link{Target: nfcJS(t), Kind: kind})
			}
			last = q + 2
			p = q + 2
			continue
		}
		p++
	}
	// Markdown links: /!?\[[^[\]\n]{0,1000}\]\((?:(<)|([^)\s[]+)(?:\s+"[^"\n]{0,1000}")?\))/g plus the cached
	// angle-target scan (linear on runs of '[x](<').
	gt, nl := -1, -1
	tailAt, tailEndV := -1, -1
	const inf = int(^uint(0) >> 1)
	for p := 0; p < len(text); {
		k := strings.IndexByte(text[p:], '[')
		if k < 0 {
			break
		}
		p += k
		q := p + 1
		u := 0
		ok := true
		for q < len(text) && text[q] != '[' && text[q] != ']' && text[q] != '\n' {
			r, w := utf8.DecodeRuneInString(text[q:])
			u += jsx.RuneUnits(r)
			if u > 1000 {
				ok = false
				break
			}
			q += w
		}
		if !ok || q+1 >= len(text) || text[q] != ']' || text[q+1] != '(' {
			p++
			continue
		}
		at := q + 2
		var href string
		var next int
		if at < len(text) && text[at] == '<' {
			pos := at + 1
			next = pos
			if gt < pos {
				if g := strings.IndexByte(text[pos:], '>'); g >= 0 {
					gt = pos + g
				} else {
					gt = inf
				}
			}
			if nl < pos {
				if n := strings.IndexByte(text[pos:], '\n'); n >= 0 {
					nl = pos + n
				} else {
					nl = inf
				}
			}
			if gt != tailAt && gt < nl {
				tailAt = gt
				tailEndV = titleEnd(text, gt+1)
			}
			span := -1
			if gt < nl {
				span = gt - pos
				if span > 2000 && span <= 6000 {
					span = jsx.Len(text[pos:gt])
				}
			}
			if gt < nl && span >= 1 && span <= 2000 && tailEndV >= 0 {
				href = text[pos:gt]
				next = tailEndV
			} else {
				h, e := plainDest(text, pos-1)
				if e < 0 {
					p = next
					continue
				}
				href = h
				next = e
			}
		} else {
			h, e := plainDest(text, at)
			if e < 0 {
				p++
				continue
			}
			href = h
			next = e
		}
		p = next
		if href == "" || href[0] == '#' || strings.HasPrefix(href, "//") || isScheme(href) {
			continue
		}
		href = strings.SplitN(href, "#", 2)[0]
		href = strings.SplitN(href, "?", 2)[0]
		if d, ok := decodeURIComponent(href); ok {
			href = d
		}
		if !IsNote(href) {
			continue
		}
		out = append(out, Link{Target: nfcJS(href), Kind: "md"})
	}
	return out
}

// Catalog is the link lookup structure of buildCatalog.
type Catalog struct {
	paths   map[string]bool
	byKey   map[string][]string
	aliases map[string]string

	mu      sync.Mutex
	maxSegs int
	suffix  map[int]map[string]string
}

// CatalogItem is one note or image path with its frontmatter aliases.
type CatalogItem struct {
	Rel     string
	Aliases []string
}

// BuildCatalog builds the lookup from the items.
func BuildCatalog(items []CatalogItem) *Catalog {
	c := &Catalog{paths: map[string]bool{}, byKey: map[string][]string{}, aliases: map[string]string{}, maxSegs: -1}
	for _, it := range items {
		rel := nfcJS(it.Rel)
		if rel == "" {
			continue
		}
		c.paths[rel] = true
		key := jsx.Lower(nfcJS(stripNoteExt(baseOf(rel))))
		c.byKey[key] = append(c.byKey[key], rel)
		for _, a := range it.Aliases {
			t := jsx.Trim(a)
			if t == "" {
				continue
			}
			k := jsx.Lower(nfcJS(t))
			if cur, ok := c.aliases[k]; !ok || cmpPath(rel, cur) < 0 {
				c.aliases[k] = rel
			}
		}
	}
	for _, list := range c.byKey {
		sort.SliceStable(list, func(i, j int) bool { return cmpPath(list[i], list[j]) < 0 })
	}
	return c
}

// suffixIndex maps the last k path segments (lower case, no note extension) to the first rel in candidate order.
func (c *Catalog) suffixIndex(k int) map[string]string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.maxSegs < 0 {
		m := 0
		for rel := range c.paths {
			if n := strings.Count(rel, "/") + 1; n > m {
				m = n
			}
		}
		c.maxSegs = m
	}
	if k > c.maxSegs {
		return nil
	}
	if c.suffix == nil {
		c.suffix = map[int]map[string]string{}
	}
	idx := c.suffix[k]
	if idx == nil {
		idx = map[string]string{}
		for _, list := range c.byKey {
			for _, rel := range list {
				segs := strings.Split(jsx.Lower(stripNoteExt(rel)), "/")
				if len(segs) < k {
					continue
				}
				s := strings.Join(segs[len(segs)-k:], "/")
				if _, ok := idx[s]; !ok {
					idx[s] = rel
				}
			}
		}
		c.suffix[k] = idx
	}
	return idx
}

// posixNormalize is path.posix.normalize (keeps a trailing slash; empty -> '.').
func posixNormalize(p string) string {
	if p == "" {
		return "."
	}
	trailing := strings.HasSuffix(p, "/")
	r := path.Clean(p)
	if trailing && r != "/" {
		r += "/"
	}
	return r
}

func posixDirname(p string) string {
	if p == "" {
		return "."
	}
	return path.Dir(strings.TrimRight(p, "/"))
}

// ResolveLink returns the vault-relative path, or "" when unresolved.
func ResolveLink(target, fromRel string, c *Catalog, kind string) string {
	t := strings.TrimLeft(jsx.Trim(nfcJS(target)), "/")
	if t == "" {
		return ""
	}
	hasPath := func(p string) string {
		switch {
		case c.paths[p]:
			return p
		case c.paths[p+".md"]:
			return p + ".md"
		case c.paths[p+".markdown"]:
			return p + ".markdown"
		}
		return ""
	}
	if kind == "md" || strings.HasPrefix(t, "./") || strings.HasPrefix(t, "../") {
		dir := posixDirname(nfcJS(fromRel))
		if dir == "." {
			dir = ""
		}
		joined := posixNormalize(dir + "/" + t)
		if dir == "" {
			joined = posixNormalize(t)
		}
		if !strings.HasPrefix(joined, "..") {
			if hit := hasPath(joined); hit != "" {
				return hit
			}
		}
		if kind == "md" {
			return hasPath(posixNormalize(t))
		}
	}
	if exact := hasPath(t); exact != "" {
		return exact
	}
	key := jsx.Lower(nfcJS(stripNoteExt(baseOf(t))))
	if cands := c.byKey[key]; len(cands) > 0 {
		if !strings.Contains(t, "/") {
			return cands[0]
		}
		segs := strings.Split(jsx.Lower(nfcJS(stripNoteExt(t))), "/")
		if hit := c.suffixIndex(len(segs))[strings.Join(segs, "/")]; hit != "" {
			return hit
		}
	}
	return c.aliases[jsx.Lower(t)]
}
