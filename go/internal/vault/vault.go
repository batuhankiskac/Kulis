// Package vault is the read-only index of a Markdown notes folder (an Obsidian-style vault) for the Brain view: index, search, links,
// demo vault, raw GET routes and the live-update hint.
//
// Invariants:
//   - Read-only: only ReadFile, ReadDir, Stat, Lstat, Realpath (and the pinned ReadChecked) of an injected FS. No
//     process spawn, no network, no writes. The real vault and the invented demo vault go through the same code.
//   - ONE path guard, SafeResolve(rel), is used by every read: NFC; no NUL, backslash, absolute path, `..`, empty
//     or dot segment; an extension allowlist (.md/.markdown notes; png/jpg/jpeg/gif/webp images; never SVG);
//     realpath containment inside realpath(root) with a separator-bounded prefix; the target of the requested
//     kind; a regular file; size caps (notes 1 MB, images 8 MB).
//   - The walk skips dot entries and node_modules, never follows directory symlinks and stops at maxFiles files,
//     max(1000, maxFiles*10) listed entries or depth maxDepth (then truncated is true).
//   - Notes are parsed once and cached by mtime+size (and change time, where the platform has one). Unparseable frontmatter means no metadata.
//   - Default: every note is visible. With HidePrivate (a courtesy filter for screen sharing, not a security
//     boundary) notes marked private are excluded everywhere and read as not_found. Unreadable or unparseable
//     notes count as private (fail closed).
//   - Note text is never logged and never leaves this package except through the vault routes.
//   - Content search runs over cached bodies of visible notes only, clipped per note and under a total budget.
//   - Locate returns absolute spellings for server-side joins only; they never go into a response.
//
// Concurrency: every method is safe for concurrent use. One index build runs at a time; callers that arrive while
// it runs wait for it (and for the next one when the vault was invalidated meanwhile).
package vault

import (
	"errors"
	"fmt"
	"io/fs"
	"kulis/internal/jsx"
	"kulis/internal/nfc"
	"kulis/internal/retry"
	"math"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	MaxNoteBytes      = 1024 * 1024
	MaxImageBytes     = 8 * 1024 * 1024
	SearchNoteChars   = 256 * 1024
	SearchBudgetChars = 24 * 1024 * 1024
	parseConcurrency  = 16
	rootGroup         = "(root)"
	fmMaxKeys         = 30
	maxDepth          = 12 // folders below the root that are listed
)

// skipEntry: the names neither the index nor the watcher looks at.
func skipEntry(name string) bool { return strings.HasPrefix(name, ".") || name == "node_modules" }

// Error is a vault error: Code is bad_path, not_found or too_large.
type Error struct{ Code string }

func (e *Error) Error() string { return e.Code }

func vErr(code string) error { return &Error{Code: code} }

func ErrorCode(err error) string {
	var ve *Error
	if errors.As(err, &ve) {
		return ve.Code
	}
	return ""
}

// nfcJS is s.normalize('NFC') for vault text: invalid UTF-8 becomes U+FFFD, one per byte, as in nfc.NFD and nfc.NFKC
// (nfc.String keeps such bytes).
func nfcJS(s string) string {
	if !utf8.ValidString(s) {
		s = string([]rune(s))
	}
	return nfc.String(s)
}

// HiddenNameKey is the key PrivacyView.HiddenNames uses for a path: its basename, NFC, lower case.
func HiddenNameKey(p string) string {
	if i := strings.LastIndexAny(p, `/\`); i >= 0 {
		p = p[i+1:]
	}
	return jsx.Lower(nfcJS(p))
}

type Options struct {
	Root        string
	FS          FS // nil: the real filesystem
	HidePrivate bool
	MaxFiles    int // <= 0: 20000
}

type Resolved struct {
	Abs     string
	Rel     string
	Kind    string // note | image
	Size    int64
	MtimeMs float64
	id      FileInfo
	limit   int64 // the size cap of the kind
}

type walked struct {
	abs  string
	kind string
}

type entry struct {
	abs     string
	size    int64
	mtimeMs float64
	birthMs float64
	ctimeNs int64
	title   string
	links   []Link
	aliases []string
	private bool
	text    string
	fold    string
	hasText bool
	retry   bool
	starved int
}

// TreeDir is one folder of the index tree ({name, path, dirs, notes, images}).
type TreeDir struct {
	Name   string     `json:"name"`
	Path   string     `json:"path"`
	Dirs   []*TreeDir `json:"dirs"`
	Notes  []string   `json:"notes"`
	Images []string   `json:"images"`
}

// Node is one graph node ({id, t, g, d, m?, c?, a?}).
type Node struct {
	ID string   `json:"id"`
	T  string   `json:"t"`
	G  int      `json:"g"`
	D  int      `json:"d"`
	M  int64    `json:"m,omitempty"`
	C  int64    `json:"c,omitempty"`
	A  []string `json:"a,omitempty"`
}

type snapshot struct {
	tree        *TreeDir
	nodes       []Node
	groups      []string
	edges       [][2]int
	fwd, back   map[string][]string
	catalog     *Catalog // what the edges were resolved against; holds visible notes and images only
	hidden      int
	hiddenNames map[string]bool
	images      int
	visible     map[string]bool
	folders     int
	truncated   bool
	rev         int  // the revision it was built for
	incomplete  bool // a folder could not be listed: private notes may be missing from hiddenNames
	unread      bool // incomplete, or a note could not be read: worth another try without a change (see RetryDue)
}

func (s *snapshot) privacyView() *PrivacyView {
	return &PrivacyView{IDs: s.visible, HiddenNames: s.hiddenNames, Truncated: s.truncated || s.incomplete}
}

// PrivacyView is what callers need to decide whether an edited path may be named (never sent in a payload):
// the visible note ids, the HiddenNameKey of hidden (private) notes, and whether the walk was truncated or a folder
// could not be read (then a private note may be in neither set, so callers fail closed). HiddenNames also keeps the
// names of private notes that were deleted, renamed or moved since the start: sessions still name them.
type PrivacyView struct {
	IDs         map[string]bool
	HiddenNames map[string]bool
	Truncated   bool
}

// File is an image read by File.
type File struct {
	Bytes []byte
	Type  string
}

type Vault struct {
	root        string
	fs          FS
	hidePrivate bool
	maxFiles    int
	now         func() float64

	mu        sync.Mutex
	rev       int
	rootReal  string
	parsed    map[string]*entry
	files     map[string]walked
	snap      *snapshot
	building  *buildRun
	dirty     bool
	again     retry.Schedule // of an index with something unread
	textChars int
	hidden    map[string]bool // every HiddenNameKey seen so far, except names a visible note has now

	pvMu  sync.Mutex
	pvReq *pvRequest
}

// buildRun is one index build; the fields are set before done is closed.
type buildRun struct {
	done  chan struct{}
	snap  *snapshot
	err   error
	stale bool // invalidated while it ran
}

type pvRequest struct {
	done chan struct{}
	res  *PrivacyView
}

func New(o Options) *Vault {
	v := &Vault{root: o.Root, fs: o.FS, hidePrivate: o.HidePrivate, maxFiles: o.MaxFiles, now: jsx.NowMs,
		parsed: map[string]*entry{}, files: map[string]walked{}, dirty: true}
	if v.fs == nil {
		v.fs = OSFS{}
	}
	if v.maxFiles <= 0 {
		v.maxFiles = 20000
	}
	return v
}

// Rev is the current revision (bumped by every Invalidate).
func (v *Vault) Rev() int {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.rev
}

func (v *Vault) HidesPrivate() bool { return v.hidePrivate }

func (v *Vault) dropParsedLocked(rel string) {
	if e := v.parsed[rel]; e != nil && e.hasText {
		v.textChars -= jsx.Len(e.text) * 2
	}
	delete(v.parsed, rel)
}

func (v *Vault) realRoot() (string, error) {
	v.mu.Lock()
	r := v.rootReal
	v.mu.Unlock()
	if r != "" {
		return r, nil
	}
	r, err := v.fs.Realpath(v.root)
	if err != nil {
		return "", err
	}
	v.mu.Lock()
	if v.rootReal == "" {
		v.rootReal = r
	}
	r = v.rootReal
	v.mu.Unlock()
	return r, nil
}

func checkSegments(s string) bool {
	if strings.ContainsAny(s, "\x00\\") || strings.HasPrefix(s, "/") {
		return false
	}
	if len(s) >= 2 && s[1] == ':' && (s[0]|0x20 >= 'a' && s[0]|0x20 <= 'z') {
		return false
	}
	for _, seg := range strings.Split(s, "/") {
		if seg == "" || seg[0] == '.' {
			return false
		}
	}
	return true
}

func inside(base, real string) bool {
	if real == base {
		return true
	}
	sep := string(filepath.Separator)
	if strings.HasSuffix(base, sep) {
		return strings.HasPrefix(real, base)
	}
	return strings.HasPrefix(real, base+sep)
}

func joinRel(root, rel string) string {
	return filepath.Join(append([]string{root}, strings.Split(rel, "/")...)...)
}

// SafeResolve is the single path guard used by every read.
func (v *Vault) SafeResolve(rel string) (*Resolved, error) {
	if rel == "" || jsx.Len(rel) > 1024 {
		return nil, vErr("bad_path")
	}
	n := nfcJS(rel)
	if !checkSegments(n) {
		return nil, vErr("bad_path")
	}
	if decoded, ok := decodeURIComponent(n); ok && decoded != n && !checkSegments(decoded) {
		return nil, vErr("bad_path")
	}
	kind := kindOf(n)
	if kind == "" {
		return nil, vErr("bad_path")
	}
	base, err := v.realRoot()
	if err != nil {
		return nil, vErr("not_found")
	}
	v.mu.Lock()
	known, isKnown := v.files[n]
	v.mu.Unlock()
	var cands []string
	if isKnown {
		cands = []string{known.abs}
	} else {
		seen := map[string]bool{}
		for _, x := range []string{n, nfc.NFD(n), rel} {
			if !seen[x] {
				seen[x] = true
				cands = append(cands, joinRel(v.root, x))
			}
		}
	}
	real := ""
	for _, abs := range cands {
		if r, err := v.fs.Realpath(abs); err == nil {
			real = r
			break
		}
	}
	if real == "" {
		return nil, vErr("not_found")
	}
	if !inside(base, real) {
		return nil, vErr("bad_path")
	}
	// The target, not only the requested name, must be of the requested kind.
	if kindOf(real) != kind {
		return nil, vErr("bad_path")
	}
	if real != base {
		relIn, err := filepath.Rel(base, real)
		if err != nil {
			return nil, vErr("bad_path")
		}
		for _, seg := range strings.Split(relIn, string(filepath.Separator)) {
			if strings.HasPrefix(seg, ".") {
				return nil, vErr("bad_path")
			}
		}
	}
	st, err := v.fs.Lstat(real)
	if err != nil {
		return nil, vErr("not_found")
	}
	if !st.IsFile {
		return nil, vErr("bad_path")
	}
	limit := int64(MaxImageBytes)
	if kind == "note" {
		limit = MaxNoteBytes
	}
	if st.Size > limit {
		return nil, vErr("too_large")
	}
	return &Resolved{Abs: real, Rel: n, Kind: kind, Size: st.Size, MtimeMs: st.MtimeMs, id: st, limit: limit}, nil
}

// readChecked reads the file SafeResolve checked, not whatever the path names by now.
func (v *Vault) readChecked(info *Resolved) ([]byte, error) {
	cr, ok := v.fs.(CheckedReader)
	if !ok {
		return v.fs.ReadFile(info.Abs)
	}
	b, err := cr.ReadChecked(info.Abs, info.id, info.limit)
	switch {
	case errors.Is(err, errNotRegular):
		return nil, vErr("not_found")
	case errors.Is(err, errTooLarge):
		return nil, vErr("too_large")
	}
	return b, err
}

func (v *Vault) walk() (found map[string]walked, trunc, incomplete bool) {
	found = map[string]walked{}
	type dir struct {
		abs, rel string
		depth    int
	}
	queue := []dir{{abs: v.root}}
	count, listed := 0, 0
	maxListed := v.maxFiles * 10
	if maxListed < 1000 {
		maxListed = 1000
	}
	const walkBatch = 8
	for len(queue) > 0 {
		if count >= v.maxFiles && trunc {
			break
		}
		if listed >= maxListed {
			trunc = true
			break
		}
		nb := walkBatch
		if nb > len(queue) {
			nb = len(queue)
		}
		batch := queue[:nb]
		queue = queue[nb:]
		var nextDirs []dir
		for _, d := range batch {
			entries, err := v.fs.ReadDir(d.abs)
			if err != nil && (d.rel == "" || !errors.Is(err, fs.ErrNotExist)) {
				incomplete = true
			}
			listed += len(entries)
			for _, e := range entries {
				name := e.Name
				if skipEntry(name) {
					continue
				}
				rel := nfcJS(name)
				if d.rel != "" {
					rel = d.rel + "/" + rel
				}
				abs := filepath.Join(d.abs, name)
				switch {
				case e.IsSymlink:
					k := kindOf(name)
					if k == "" {
						continue
					}
					st, err := v.fs.Stat(abs)
					if err != nil || !st.IsFile {
						continue // directory symlinks are never followed
					}
					base, err := v.realRoot()
					if err != nil {
						continue
					}
					real, err := v.fs.Realpath(abs)
					if err != nil || !inside(base, real) || kindOf(real) != k {
						continue
					}
				case e.IsDir:
					if d.depth+1 > maxDepth {
						trunc = true
					} else {
						nextDirs = append(nextDirs, dir{abs: abs, rel: rel, depth: d.depth + 1})
					}
					continue
				case !e.IsFile:
					continue
				}
				k := kindOf(name)
				if k == "" {
					continue
				}
				if count >= v.maxFiles {
					trunc = true
					continue
				}
				count++
				found[rel] = walked{abs: abs, kind: k}
			}
		}
		queue = append(nextDirs, queue...)
	}
	return found, trunc, incomplete
}

// titleFrom is the note title: frontmatter title, else the first # heading outside code, else the file name.
func titleFrom(fm *FM, rest, rel string) string {
	if t, ok := fm.Get("title"); ok {
		if s, isStr := t.(string); isStr && !isBlank(s) {
			return jsx.WholeHead(jsx.Trim(s), 200)
		}
	}
	fence := ""
	for _, line := range splitLines(rest) {
		f := fenceOpen(line)
		if fence != "" {
			if f != "" && f[0] == fence[0] {
				fence = ""
			}
			continue
		}
		if f != "" {
			fence = f
			continue
		}
		if len(line) >= 2 && line[0] == '#' {
			if n := spaceRunLen(line[1:]); n > 0 {
				t := jsx.TrimEnd(line[1+n:])
				k := len(t)
				for k > 0 && t[k-1] == '#' {
					k--
				}
				if k > 0 && k < len(t) && endsWithSpace(t[:k]) {
					t = jsx.TrimEnd(t[:k])
				}
				if t != "" {
					return jsx.WholeHead(t, 200)
				}
			}
		}
	}
	return stripNoteExt(baseOf(rel))
}

func (v *Vault) parseNote(rel string, f walked) {
	st, err := v.fs.Stat(f.abs)
	if err != nil {
		return
	}
	v.mu.Lock()
	cached := v.parsed[rel]
	if cached != nil {
		starvedFits := cached.starved > 0 && v.textChars+cached.starved*2 <= SearchBudgetChars
		if cached.size == st.Size && cached.mtimeMs == st.MtimeMs && cached.ctimeNs == st.CtimeNs && cached.abs == f.abs && !cached.retry && !starvedFits {
			v.mu.Unlock()
			return
		}
		v.dropParsedLocked(rel)
	}
	v.mu.Unlock()
	e := &entry{abs: f.abs, size: st.Size, mtimeMs: st.MtimeMs, birthMs: st.BirthMs, ctimeNs: st.CtimeNs, title: stripNoteExt(baseOf(rel)), private: true}
	var body string
	haveBody := false
	if st.Size <= MaxNoteBytes {
		func() {
			defer func() { _ = recover() }()
			info, err := v.SafeResolve(rel)
			if err != nil {
				e.retry = ErrorCode(err) == "not_found" // it was there a moment ago: as below
				return
			}
			b, err := v.readChecked(info)
			if err != nil {
				e.retry = true // transient (EMFILE, EBUSY): hidden for now, read again on the next scan
				return
			}
			sp := splitFrontmatter(utf8Text(b))
			// Copies: a substring would keep the whole note in memory for as long as the entry lives.
			e.title = strings.Clone(titleFrom(sp.data, sp.rest, rel))
			if sp.data != nil {
				al, _ := sp.data.Get("aliases")
				a1, _ := sp.data.Get("alias")
				e.aliases = append(asList(al), asList(a1)...)
				if len(e.aliases) > 20 {
					e.aliases = e.aliases[:20]
				}
				for i, a := range e.aliases {
					e.aliases[i] = strings.Clone(a)
				}
			}
			e.private = sp.bad || isPrivate(sp.data)
			e.links = ExtractLinks(sp.rest)
			for i := range e.links {
				e.links[i].Target = strings.Clone(e.links[i].Target)
			}
			body = nfcJS(sp.rest)
			if head := jsx.WholeHead(body, SearchNoteChars); len(head) < len(body) {
				body = strings.Clone(head)
			}
			haveBody = true
		}()
	}
	v.mu.Lock()
	if haveBody {
		n := jsx.Len(body)
		if v.textChars+n*2 <= SearchBudgetChars {
			e.text = body
			e.fold = FoldText(body)
			if e.fold == body {
				e.fold = body // share the bytes: an already folded body costs nothing extra
			}
			e.hasText = true
			v.textChars += n * 2
		} else {
			e.starved = n
			if e.starved < 1 {
				e.starved = 1
			}
		}
	}
	if old := v.parsed[rel]; old != nil {
		v.dropParsedLocked(rel)
	}
	v.parsed[rel] = e
	v.mu.Unlock()
}

func (v *Vault) build() (s *snapshot, err error) {
	defer func() {
		if r := recover(); r != nil {
			s, err = nil, fmt.Errorf("vault build failed")
		}
	}()
	found, trunc, incomplete := v.walk()
	var noteRels, images []string
	for rel, f := range found {
		if f.kind == "note" {
			noteRels = append(noteRels, rel)
		} else {
			images = append(images, rel)
		}
	}
	byPath := func(list []string) {
		sort.Slice(list, func(i, j int) bool { return cmpPath(list[i], list[j]) < 0 })
	}
	byPath(noteRels)
	byPath(images)
	v.mu.Lock()
	v.files = found
	for rel := range v.parsed {
		if _, ok := found[rel]; !ok {
			v.dropParsedLocked(rel)
		}
	}
	v.mu.Unlock()

	var wg sync.WaitGroup
	work := make(chan string)
	workers := parseConcurrency
	if workers > len(noteRels) {
		workers = len(noteRels)
	}
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for rel := range work {
				func() {
					defer func() { _ = recover() }()
					v.parseNote(rel, found[rel])
				}()
			}
		}()
	}
	for _, rel := range noteRels {
		work <- rel
	}
	close(work)
	wg.Wait()

	// Entries are never mutated once stored, so a pointer copy is a consistent view.
	v.mu.Lock()
	ents := make(map[string]*entry, len(noteRels))
	for _, rel := range noteRels {
		if e := v.parsed[rel]; e != nil {
			ents[rel] = e
		}
	}
	v.mu.Unlock()

	unread := incomplete
	for _, rel := range noteRels {
		if e := ents[rel]; e == nil || e.retry {
			unread = true
		}
	}
	hidden := 0
	hiddenNames := map[string]bool{}
	var visible []string
	for _, rel := range noteRels {
		e := ents[rel]
		if e == nil && !v.hidePrivate {
			continue
		}
		if v.hidePrivate && (e == nil || e.private) { // nil: the note was listed, but its stat failed
			hidden++
			hiddenNames[jsx.Lower(baseOf(rel))] = true
		} else {
			visible = append(visible, rel)
		}
	}
	v.keepHiddenNames(hiddenNames, visible)
	items := make([]CatalogItem, 0, len(visible)+len(images))
	for _, rel := range visible {
		items = append(items, CatalogItem{Rel: rel, Aliases: ents[rel].aliases})
	}
	for _, rel := range images {
		items = append(items, CatalogItem{Rel: rel})
	}
	catalog := BuildCatalog(items)
	sorted := append([]string(nil), visible...)
	sort.Slice(sorted, func(i, j int) bool { return jsx.Less(sorted[i], sorted[j]) })
	visibleSet := make(map[string]bool, len(sorted))
	idx := make(map[string]int, len(sorted))
	for i, rel := range sorted {
		visibleSet[rel] = true
		idx[rel] = i
	}
	fwd := map[string][]string{}
	back := map[string][]string{}
	pairs := map[[2]int]bool{}
	edges := make([][2]int, 0)
	for _, rel := range sorted {
		targets := map[string]bool{}
		var order []string
		for _, l := range ents[rel].links {
			hit := ResolveLink(l.Target, rel, catalog, l.Kind)
			if _, ok := idx[hit]; hit != "" && ok && hit != rel && !targets[hit] {
				targets[hit] = true
				order = append(order, hit)
			}
		}
		ts := append([]string(nil), order...)
		sort.Slice(ts, func(i, j int) bool { return jsx.Less(ts[i], ts[j]) })
		fwd[rel] = ts
		for _, t := range order {
			back[t] = append(back[t], rel)
			key := [2]int{idx[rel], idx[t]}
			if !pairs[key] {
				pairs[key] = true
				edges = append(edges, key)
			}
		}
	}
	degree := make([]int, len(sorted))
	for _, e := range edges {
		degree[e[0]]++
		degree[e[1]]++
	}
	groups := make([]string, 0)
	groupOf := map[string]int{}
	nodes := make([]Node, 0, len(sorted))
	for i, rel := range sorted {
		top := rootGroup
		if k := strings.IndexByte(rel, '/'); k >= 0 {
			top = rel[:k]
		}
		g, ok := groupOf[top]
		if !ok {
			g = len(groups)
			groupOf[top] = g
			groups = append(groups, top)
		}
		e := ents[rel]
		nd := Node{ID: rel, T: e.title, G: g, D: degree[i]}
		// m = last change, c = first seen on disk (birth time when the filesystem has one, else m).
		if m := jsx.Round(e.mtimeMs); !math.IsNaN(m) && !math.IsInf(m, 0) && m > 0 {
			nd.M = int64(m)
			nd.C = nd.M
			if b := jsx.Round(e.birthMs); !math.IsNaN(b) && !math.IsInf(b, 0) && b > 0 && b < m {
				nd.C = int64(b)
			}
		}
		for _, a := range e.aliases {
			if a != "" && len(nd.A) < 20 {
				nd.A = append(nd.A, a)
			}
		}
		nodes = append(nodes, nd)
	}
	// Folder tree: only folders that hold a visible note or image.
	treeRoot := &TreeDir{Name: filepath.Base(v.root), Path: "", Dirs: []*TreeDir{}, Notes: []string{}, Images: []string{}}
	dirMap := map[string]*TreeDir{"": treeRoot}
	var dirFor func(string) *TreeDir
	dirFor = func(dirRel string) *TreeDir {
		if d, ok := dirMap[dirRel]; ok {
			return d
		}
		parentRel := ""
		if k := strings.LastIndexByte(dirRel, '/'); k >= 0 {
			parentRel = dirRel[:k]
		}
		parent := dirFor(parentRel)
		d := &TreeDir{Name: baseOf(dirRel), Path: dirRel, Dirs: []*TreeDir{}, Notes: []string{}, Images: []string{}}
		parent.Dirs = append(parent.Dirs, d)
		dirMap[dirRel] = d
		return d
	}
	dirOf := func(rel string) string {
		if k := strings.LastIndexByte(rel, '/'); k >= 0 {
			return rel[:k]
		}
		return ""
	}
	for _, rel := range sorted {
		d := dirFor(dirOf(rel))
		d.Notes = append(d.Notes, rel)
	}
	for _, rel := range images {
		d := dirFor(dirOf(rel))
		d.Images = append(d.Images, rel)
	}
	for _, d := range dirMap {
		sort.SliceStable(d.Dirs, func(i, j int) bool { return localeCompare(d.Dirs[i].Name, d.Dirs[j].Name) < 0 })
	}
	return &snapshot{tree: treeRoot, nodes: nodes, groups: groups, edges: edges, fwd: fwd, back: back, hidden: hidden,
		hiddenNames: hiddenNames, catalog: catalog, images: len(images), visible: visibleSet, folders: len(dirMap) - 1, truncated: trunc, incomplete: incomplete, unread: unread}, nil
}

// maxKeptNames bounds the names of private notes that are gone (a visible note takes its name out).
const maxKeptNames = 20000

// keepHiddenNames adds to names the ones hidden in earlier builds, unless a visible note is called so now.
func (v *Vault) keepHiddenNames(names map[string]bool, visible []string) {
	v.mu.Lock()
	defer v.mu.Unlock()
	for _, rel := range visible {
		if len(v.hidden) == 0 {
			break
		}
		delete(v.hidden, jsx.Lower(baseOf(rel)))
	}
	kept := make(map[string]bool, len(names))
	for n := range names {
		kept[n] = true
	}
	for n := range v.hidden {
		if len(kept) >= maxKeptNames {
			break
		}
		kept[n] = true
		names[n] = true
	}
	v.hidden = kept
}

// Indexed reports whether an index was built or is being built.
func (v *Vault) Indexed() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.snap != nil || v.building != nil
}

// ensure returns a snapshot built after the last Invalidate. While a build runs, the snapshot at hand is the one from
// before the change: every caller waits, not only the one that started the build.
func (v *Vault) ensure() (*snapshot, error) {
	for {
		v.mu.Lock()
		if v.snap != nil && !v.dirty && v.building == nil {
			s := v.snap
			v.mu.Unlock()
			return s, nil
		}
		b := v.building
		if b == nil {
			v.dirty = false
			b = &buildRun{done: make(chan struct{})}
			v.building = b
			rev := v.rev
			go func() {
				b.snap, b.err = v.build()
				v.mu.Lock()
				if b.err == nil {
					b.snap.rev = rev
					v.snap = b.snap
					if b.snap.unread {
						v.again.Fail(v.now(), retryStartMs, retryMaxMs, nil)
					} else {
						v.again = retry.Schedule{}
					}
				} else {
					v.dirty = true
				}
				b.stale = v.dirty
				v.building = nil
				v.mu.Unlock()
				close(b.done)
			}()
		}
		v.mu.Unlock()
		<-b.done
		if b.err != nil {
			return nil, b.err
		}
		if !b.stale {
			return b.snap, nil
		}
	}
}

// The wait before an index with something unread is built again. It doubles: a folder may be unreadable for good.
const (
	retryStartMs = 10_000
	retryMaxMs   = 30 * 60_000
)

// RetryDue reports whether the index lacks something that could not be read and it is time to try again. The watcher
// then invalidates the index as after a change, so that a new index always has a new revision.
func (v *Vault) RetryDue() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.snap != nil && v.snap.unread && !v.dirty && v.building == nil && v.again.Due(v.now())
}

// Invalidate marks the index stale and returns the new revision. paths (absolute) drop the cached parse of every
// note at or under one of them; nil or empty is a rescan (entries stay cached; a changed mtime, size or change time re-parses).
func (v *Vault) Invalidate(paths []string) int {
	v.mu.Lock()
	defer v.mu.Unlock()
	if len(paths) > 0 {
		changed := make(map[string]bool, len(paths))
		for _, p := range paths {
			changed[p] = true
		}
		for rel, e := range v.parsed {
			for a, prev := e.abs, ""; a != "" && a != prev; prev, a = a, filepath.Dir(a) {
				if changed[a] {
					v.dropParsedLocked(rel)
					break
				}
			}
		}
	}
	v.dirty = true
	v.rev++
	return v.rev
}

// Status is {connected, rootName, counts:{notes, images, folders, edges}, hidden, truncated, rev}.
func (v *Vault) Status() (map[string]any, error) {
	s, err := v.ensure()
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"connected": true,
		"rootName":  filepath.Base(v.root),
		"counts":    map[string]any{"notes": len(s.nodes), "images": s.images, "folders": s.folders, "edges": len(s.edges)},
		"hidden":    s.hidden,
		"truncated": s.truncated,
		"rev":       s.rev,
	}, nil
}

// The maps are shared with the snapshot: do not modify them.
func (v *Vault) PrivacyView() (*PrivacyView, error) {
	s, err := v.ensure()
	if err != nil {
		return nil, err
	}
	return s.privacyView(), nil
}

// KnownPrivacyView is the PrivacyView of the last index, nil before the first one. It never waits; when a newer index is
// needed it has it built in the background, for a later call.
func (v *Vault) KnownPrivacyView() *PrivacyView {
	v.mu.Lock()
	s, stale := v.snap, v.snap == nil || v.dirty
	v.mu.Unlock()
	if stale {
		v.askPrivacyView()
	}
	if s == nil {
		return nil
	}
	return s.privacyView()
}

// PrivacyViewWithin waits at most d for PrivacyView, sharing one in-flight request between callers (a hung mount
// or a huge vault must not pile up waiters); nil when it is not ready in time or failed.
func (v *Vault) PrivacyViewWithin(d time.Duration) *PrivacyView {
	req := v.askPrivacyView()
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-req.done:
		v.pvMu.Lock()
		defer v.pvMu.Unlock()
		return req.res
	case <-t.C:
		return nil
	}
}

// askPrivacyView returns the request that is in flight, or a new one.
func (v *Vault) askPrivacyView() *pvRequest {
	v.pvMu.Lock()
	defer v.pvMu.Unlock()
	req := v.pvReq
	if req == nil {
		req = &pvRequest{done: make(chan struct{})}
		v.pvReq = req
		go func() {
			defer func() { _ = recover() }()
			pv, err := v.PrivacyView()
			v.pvMu.Lock()
			if err == nil {
				req.res = pv
			}
			v.pvReq = nil
			v.pvMu.Unlock()
			close(req.done)
		}()
	}
	return req
}

// Index is {tree, nodes, groups, edges, truncated, rev}.
func (v *Vault) Index() (map[string]any, error) {
	s, err := v.ensure()
	if err != nil {
		return nil, err
	}
	return map[string]any{"tree": s.tree, "nodes": s.nodes, "groups": s.groups, "edges": s.edges, "truncated": s.truncated, "rev": s.rev}, nil
}

// scalarsOf keeps the first 30 frontmatter keys with scalar values (lists joined), strings clipped to 200 units.
func scalarsOf(fm *FM) map[string]any {
	out := map[string]any{}
	if fm == nil {
		return out
	}
	n := 0
	for _, k := range fm.Keys() {
		if n >= fmMaxKeys {
			break
		}
		val := fm.vals[k]
		if list, ok := val.([]any); ok {
			var parts []string
			for _, x := range list {
				switch y := x.(type) {
				case string:
					parts = append(parts, y)
				case float64:
					parts = append(parts, jsx.NumString(y))
				case bool:
					if y {
						parts = append(parts, "true")
					} else {
						parts = append(parts, "false")
					}
				}
			}
			val = strings.Join(parts, ", ")
		}
		switch x := val.(type) {
		case string:
			val = jsx.WholeHead(x, 200)
		case float64, bool:
		default:
			continue
		}
		key := jsx.WholeHead(k, 60)
		if key != "__proto__" {
			out[key] = val
		}
		n++
	}
	return out
}

func orEmpty(list []string) []string {
	if list == nil {
		return []string{}
	}
	return list
}

// resolvedLinks maps every link target of body to the path the graph resolves it to (nil: none), so the reader of a
// note never resolves links a second way. Markdown links resolve differently from wiki links and embeds, hence two
// maps. A hidden note is not in the catalog, so a link to it reads like a link to nothing.
func resolvedLinks(body, from string, c *Catalog) map[string]any {
	wiki, md := map[string]any{}, map[string]any{}
	for _, l := range ExtractLinks(body) {
		m := wiki
		if l.Kind == "md" {
			m = md
		}
		if _, done := m[l.Target]; done {
			continue
		}
		if hit := ResolveLink(l.Target, from, c, l.Kind); hit != "" {
			m[l.Target] = hit
		} else {
			m[l.Target] = nil
		}
	}
	return map[string]any{"wiki": wiki, "md": md}
}

// Note is {path, title, frontmatter, body, links, backlinks, resolved}.
func (v *Vault) Note(rel string) (map[string]any, error) {
	info, err := v.SafeResolve(rel)
	if err != nil {
		return nil, err
	}
	if info.Kind != "note" {
		return nil, vErr("bad_path")
	}
	b, err := v.readChecked(info)
	if err != nil {
		if ErrorCode(err) != "" {
			return nil, err
		}
		return nil, vErr("not_found")
	}
	sp := splitFrontmatter(utf8Text(b))
	if v.hidePrivate && (sp.bad || isPrivate(sp.data)) {
		return nil, vErr("not_found")
	}
	s, err := v.ensure()
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"path":        info.Rel,
		"title":       titleFrom(sp.data, sp.rest, info.Rel),
		"frontmatter": scalarsOf(sp.data),
		"body":        sp.rest,
		"links":       orEmpty(s.fwd[info.Rel]),
		"backlinks":   orEmpty(s.back[info.Rel]),
		"resolved":    resolvedLinks(sp.rest, info.Rel, s.catalog),
	}, nil
}

// Search covers the visible notes: {results, total, truncated, partial, rev}. limit <= 0 is the default (50).
func (v *Vault) Search(q string, limit int) (map[string]any, error) {
	s, err := v.ensure()
	if err != nil {
		return nil, err
	}
	partial := 0
	notes := make([]SearchNote, 0, len(s.nodes))
	v.mu.Lock()
	for _, nd := range s.nodes {
		e := v.parsed[nd.ID]
		if e == nil {
			continue
		}
		// During a rebuild the old snapshot is served while parsed entries already hold the new bodies: a note made
		// private since the snapshot must not show its new text.
		if v.hidePrivate && e.private {
			continue
		}
		if !e.hasText {
			partial++
		}
		notes = append(notes, SearchNote{ID: nd.ID, Title: nd.T, Text: e.text, Fold: e.fold, HasBody: e.hasText, MtimeMs: e.mtimeMs})
	}
	v.mu.Unlock()
	r := SearchNotes(notes, q, limit)
	return map[string]any{"results": r.Results, "total": r.Total, "truncated": r.Truncated, "partial": partial, "rev": s.rev}, nil
}

// Locate returns the absolute spellings of a visible note (server-side joins only; never put these in a response).
func (v *Vault) Locate(rel string) ([]string, error) {
	info, err := v.SafeResolve(rel)
	if err != nil {
		return nil, err
	}
	if info.Kind != "note" {
		return nil, vErr("bad_path")
	}
	s, err := v.ensure()
	if err != nil {
		return nil, err
	}
	v.mu.Lock()
	e := v.parsed[info.Rel]
	known, isKnown := v.files[info.Rel]
	rootReal := v.rootReal
	v.mu.Unlock()
	if !s.visible[info.Rel] || (v.hidePrivate && (e == nil || e.private)) {
		return nil, vErr("not_found")
	}
	var out []string
	seen := map[string]bool{}
	add := func(p string) {
		if !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	add(joinRel(v.root, info.Rel))
	add(joinRel(v.root, nfc.NFD(info.Rel)))
	add(info.Abs)
	if isKnown {
		add(known.abs)
	}
	if rootReal != "" {
		add(joinRel(rootReal, info.Rel))
	}
	return out, nil
}

// File returns the bytes of an allowlisted image and its fixed content type.
func (v *Vault) File(rel string) (*File, error) {
	info, err := v.SafeResolve(rel)
	if err != nil {
		return nil, err
	}
	if info.Kind != "image" {
		return nil, vErr("bad_path")
	}
	b, err := v.readChecked(info)
	if err != nil {
		if ErrorCode(err) != "" {
			return nil, err
		}
		return nil, vErr("not_found")
	}
	return &File{Bytes: b, Type: imageTypes[extOf(info.Rel)]}, nil
}
