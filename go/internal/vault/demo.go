package vault

// Port of src/core/vault-demo.js: an invented, in-memory notes vault for demo mode. DemoVaultFS returns the FS
// New expects over about 25 made-up notes in nested folders, including a non-ASCII folder, an emoji folder, one
// note marked private and one tiny image. Nothing is read from disk; nothing here is real user content.

import (
	"encoding/base64"
	"errors"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// DemoVaultRoot is the virtual root of the demo vault.
const DemoVaultRoot = "/demo-vault"

var demoPNG, _ = base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")

var demoT0 = float64(time.Date(2026, 1, 15, 9, 0, 0, 0, time.UTC).UnixMilli())

// demoNotes keeps the reference's order (mtimes are assigned in this order).
var demoNotes = []struct{ rel, data string }{
	{"Welcome.md", "# Welcome\n\nThis is an invented demo vault. Start with [[Projects/Lighthouse/Overview]] or the [[Reference/Glossary]].\n\n- [[Journal/2026-01-12]]\n- [[Journal/2026-01-13]]\n- [[Düşünceler/Slow notes]]\n- [[🌱 Garden/Seedlings]]\n"},
	{"Projects/Lighthouse/Overview.md", "---\ntitle: Lighthouse overview\ntags: [demo, project]\naliases: [Beacon]\nstatus: active\n---\n# Lighthouse overview\n\nA made-up project about signalling.\n\n## Parts\n\n- [[Lamp design]]\n- [[Projects/Lighthouse/Tasks]]\n- [[Lens notes#Fresnel|the lens]]\n\n```\n[[Not a link in code]]\n```\n"},
	{"Projects/Lighthouse/Lamp design.md", "# Lamp design\n\nSee [[Overview]] and the [diagram notes](../Harbour/Charts.md).\n\n![[sketch.png]]\n\nTags: #lamp\n"},
	{"Projects/Lighthouse/Lens notes.md", "# Lens notes\n\n## Fresnel\n\nStepped rings bend light. Related: [[Lamp design]], [[Glossary]].\n"},
	{"Projects/Lighthouse/Tasks.md", "# Tasks\n\n- [x] Draft overview\n- [ ] Pick a lamp\n- [ ] Review [[Lens notes]]\n"},
	{"Projects/Lighthouse/sketch.png", ""}, // bytes: demoPNG
	{"Projects/Harbour/Charts.md", "# Charts\n\nTide tables, invented. Back to [[Welcome]].\n\n| Day | Tide |\n| --- | --- |\n| Mon | high |\n| Tue | low |\n"},
	{"Projects/Harbour/Moorings.md", "# Moorings\n\nBeacon notes: [[Beacon]]. Also [[Charts]].\n"},
	{"Journal/2026-01-12.md", "---\ndate: 2026-01-12\ntags:\n  - journal\n---\n# 12 January\n\nWorked on [[Lamp design]]. Felt calm.\n"},
	{"Journal/2026-01-13.md", "# 13 January\n\nNothing urgent. Read about [[Glossary]] terms and [[Seedlings]].\n"},
	{"Journal/2026-01-14.md", "---\ntitle: Private reflection\nvisibility: private\n---\n# Private reflection\n\nAn invented private note that links to [[Welcome]].\n"},
	{"Journal/Archive/2025-12-30.md", "# Year end\n\nLooking back. See [[2026-01-12]].\n"},
	{"Reference/Glossary.md", "# Glossary\n\n- **Lamp**: the light source, see [[Lamp design]].\n- **Lens**: see [[Lens notes]].\n- *Tide*: see [[Charts]].\n"},
	{"Reference/Reading list.md", "# Reading list\n\n1. A book about lights\n2. A book about tides\n\nLinks: [the docs](https://example.com/docs), [[Glossary]].\n"},
	{"Reference/Snippets.md", "# Snippets\n\nInline `code` and a block:\n\n```js\nconst lamp = on();\n```\n\n> A quote about patience.\n"},
	{"Düşünceler/Slow notes.md", "# Slow notes\n\nThinking in no hurry. Connects to [[Seedlings]] and [[Welcome]].\n"},
	{"Düşünceler/Questions.md", "# Questions\n\n- What makes a note useful?\n- How many links is too many? See [[Slow notes]].\n"},
	{"Düşünceler/Ideas/Spark.md", "# Spark\n\nA small idea, linked to [[Questions]] and [[Lamp design]].\n"},
	{"🌱 Garden/Seedlings.md", "# Seedlings\n\nEarly notes that may grow. [[Compost]] feeds them.\n"},
	{"🌱 Garden/Compost.md", "# Compost\n\nOld notes become new ones. Back to [[Seedlings]].\n"},
	{"🌱 Garden/Evergreen.md", "# Evergreen\n\nNotes that stay useful: [[Glossary]], [[Snippets]].\n"},
	{"Inbox/Unsorted.md", "# Unsorted\n\nTo file: [[Reading list]], [[Moorings]], [[Missing page]].\n"},
	{"Inbox/Meeting.md", "---\n{\"title\": \"Meeting notes\", \"tags\": [\"meeting\"]}\n---\nNotes from an invented meeting about [[Overview]].\n"},
	{"Templates/Daily.md", "# {{date}}\n\n- [ ] \n"},
	{"Templates/Project.md", "# {{title}}\n\nLinks: [[Welcome]]\n"},
}

type demoFile struct {
	data    []byte
	mtimeMs float64
}

// demoFS is the in-memory FS of the demo vault (POSIX keys under DemoVaultRoot).
type demoFS struct {
	files map[string]demoFile
	dirs  map[string]bool
}

// DemoVaultFS builds the in-memory demo filesystem.
func DemoVaultFS() FS {
	d := &demoFS{files: map[string]demoFile{}, dirs: map[string]bool{DemoVaultRoot: true}}
	for i, n := range demoNotes {
		abs := path.Join(DemoVaultRoot, nfc(n.rel))
		data := []byte(n.data)
		if strings.HasSuffix(n.rel, ".png") {
			data = demoPNG
		}
		d.files[abs] = demoFile{data: data, mtimeMs: demoT0 + float64(float64(i)*60_000)}
		for dir := path.Dir(abs); len(dir) >= len(DemoVaultRoot); dir = path.Dir(dir) {
			d.dirs[dir] = true
		}
	}
	return d
}

var errDemoNotFound = errors.New("ENOENT")

// norm maps a host path onto the POSIX key (a Windows host joins with backslashes and may add a drive).
func (d *demoFS) norm(p string) string {
	s := filepath.ToSlash(p)
	if len(s) >= 2 && s[1] == ':' {
		s = s[2:]
	}
	s = path.Clean(s)
	if s == "." {
		return "/"
	}
	return s
}

func (d *demoFS) statOf(p string) (FileInfo, error) {
	k := d.norm(p)
	if f, ok := d.files[k]; ok {
		return FileInfo{IsFile: true, Size: int64(len(f.data)), MtimeMs: f.mtimeMs}, nil
	}
	if d.dirs[k] {
		return FileInfo{IsDir: true, MtimeMs: demoT0}, nil
	}
	return FileInfo{}, errDemoNotFound
}

func (d *demoFS) ReadFile(p string) ([]byte, error) {
	f, ok := d.files[d.norm(p)]
	if !ok {
		return nil, errDemoNotFound
	}
	return append([]byte(nil), f.data...), nil
}

func (d *demoFS) ReadDir(p string) ([]DirEntry, error) {
	k := d.norm(p)
	if !d.dirs[k] {
		return nil, errDemoNotFound
	}
	var out []DirEntry
	for f := range d.files {
		if path.Dir(f) == k {
			out = append(out, DirEntry{Name: path.Base(f), IsFile: true})
		}
	}
	for dir := range d.dirs {
		if dir != k && path.Dir(dir) == k {
			out = append(out, DirEntry{Name: path.Base(dir), IsDir: true})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (d *demoFS) Stat(p string) (FileInfo, error)  { return d.statOf(p) }
func (d *demoFS) Lstat(p string) (FileInfo, error) { return d.statOf(p) }

// Realpath returns the native spelling: the vault checks containment with the host separator.
func (d *demoFS) Realpath(p string) (string, error) {
	if _, err := d.statOf(p); err != nil {
		return "", err
	}
	return filepath.FromSlash(d.norm(p)), nil
}
