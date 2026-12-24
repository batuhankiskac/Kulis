package vault

// Behaviour tests ported from the original JS tests vault-guard, vault-parse, vault-routes,
// brain-links, bughunt-r3-core, bughunt-r5-core, bughunt-r25 and review-fixes-4.

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"kulis/internal/jsx"
	"kulis/internal/nfc"
)

// mk writes files under <tmp>/<name> and returns the base and the real root.
func mkNamed(t *testing.T, name string, files map[string]string) (base, root string) {
	t.Helper()
	base = t.TempDir()
	root = filepath.Join(base, name)
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	for rel, data := range files {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	real, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := filepath.EvalSymlinks(base)
	return b, real
}

func mk(t *testing.T, files map[string]string) (string, string) { return mkNamed(t, "vault", files) }

func write(t *testing.T, p, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
}

func code(err error) string { return ErrorCode(err) }

func nodeIDs(t *testing.T, v *Vault) []string {
	t.Helper()
	idx, err := v.Index()
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, n := range idx["nodes"].([]Node) {
		ids = append(ids, n.ID)
	}
	sort.Strings(ids)
	return ids
}

func eq(t *testing.T, what string, got, want any) {
	t.Helper()
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("%s: got %v, want %v", what, got, want)
	}
}

func timed(f func()) time.Duration {
	t0 := time.Now()
	f()
	return time.Since(t0)
}

// ---- path guard (AC2) ----

func TestSafeResolveAccepts(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "hello", "sub/b.markdown": "x", "img/p.png": "\x01\x02\x03"})
	v := New(Options{Root: root})
	a, err := v.SafeResolve("a.md")
	if err != nil || a.Kind != "note" || a.Rel != "a.md" || a.Size != 5 {
		t.Fatalf("%+v %v", a, err)
	}
	if r, _ := v.SafeResolve("sub/b.markdown"); r == nil || r.Kind != "note" {
		t.Error("markdown")
	}
	if r, _ := v.SafeResolve("img/p.png"); r == nil || r.Kind != "image" {
		t.Error("png")
	}
}

func TestSafeResolveRejects(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "x", "a.svg": "<svg/>", ".hid/n.md": "x", "d/n.md": "x"})
	v := New(Options{Root: root})
	for _, rel := range []string{"a\x00.md", "d\\n.md", "/etc/passwd.md", "../a.md", "d/../a.md", "%2e%2e/a.md", "d/%2E%2E/a.md", "..%2fa.md",
		"d//n.md", "", "/", ".hid/n.md", "d/.secret.md", ".env.md", "a.svg", "a.txt", "a", "a.pdf", "a.js", "C:/x.md"} {
		if _, err := v.SafeResolve(rel); code(err) != "bad_path" {
			t.Errorf("%q: %v", rel, err)
		}
	}
	if _, err := v.SafeResolve(strings.Repeat("a", 1030) + ".md"); code(err) != "bad_path" {
		t.Error("long path")
	}
}

func TestSafeResolveImagesMissingDirs(t *testing.T) {
	_, root := mk(t, map[string]string{"a.png": "x", "b.jpg": "x", "c.jpeg": "x", "d.gif": "x", "e.webp": "x", "f.svg": "x", "g.md": "x"})
	os.Mkdir(filepath.Join(root, "dir.md"), 0o755)
	v := New(Options{Root: root})
	for _, n := range []string{"a.png", "b.jpg", "c.jpeg", "d.gif", "e.webp"} {
		if r, err := v.SafeResolve(n); err != nil || r.Kind != "image" {
			t.Errorf("%s: %v", n, err)
		}
	}
	if _, err := v.SafeResolve("f.svg"); code(err) != "bad_path" {
		t.Error("svg")
	}
	if _, err := v.SafeResolve("nope.md"); code(err) != "not_found" {
		t.Error("missing")
	}
	if _, err := v.SafeResolve("dir.md"); code(err) != "bad_path" && code(err) != "not_found" {
		t.Error("dir")
	}
}

func TestSafeResolveSymlinks(t *testing.T) {
	base, root := mk(t, map[string]string{"real.md": "in", "sub/in.md": "in"})
	outside := filepath.Join(base, "outside")
	write(t, filepath.Join(outside, "secret.md"), "TOPSECRET")
	os.Symlink(filepath.Join(outside, "secret.md"), filepath.Join(root, "leak.md"))
	os.Symlink(outside, filepath.Join(root, "leakdir"))
	os.Symlink(filepath.Join(root, "real.md"), filepath.Join(root, "alias.md"))
	v := New(Options{Root: root})
	if _, err := v.SafeResolve("leak.md"); err == nil {
		t.Error("leak")
	}
	if _, err := v.SafeResolve("leakdir/secret.md"); err == nil {
		t.Error("leakdir")
	}
	if r, err := v.SafeResolve("alias.md"); err != nil || r.Kind != "note" {
		t.Error("alias")
	}
	// review-4 #6: outside symlinks are not listed, inside ones are.
	eq(t, "ids", nodeIDs(t, New(Options{Root: root})), []string{"alias.md", "real.md", "sub/in.md"})
}

func TestSizeCaps(t *testing.T) {
	_, root := mk(t, map[string]string{
		"big.md": strings.Repeat("a", MaxNoteBytes+1), "ok.md": strings.Repeat("a", MaxNoteBytes),
		"big.png": strings.Repeat("\x01", MaxImageBytes+1), "ok.png": strings.Repeat("\x01", MaxImageBytes),
	})
	v := New(Options{Root: root})
	for rel, want := range map[string]string{"big.md": "too_large", "big.png": "too_large"} {
		if _, err := v.SafeResolve(rel); code(err) != want {
			t.Errorf("%s: %v", rel, err)
		}
	}
	for _, rel := range []string{"ok.md", "ok.png"} {
		if _, err := v.SafeResolve(rel); err != nil {
			t.Errorf("%s: %v", rel, err)
		}
	}
}

func TestNonASCIIAndNFD(t *testing.T) {
	folder := "Çalışma Notları"
	_, root := mk(t, map[string]string{folder + "/Güncel Ünite.md": "x", "📚 Books/Ideas 💡.md": "y"})
	v := New(Options{Root: root})
	for _, rel := range []string{folder + "/Güncel Ünite.md", "📚 Books/Ideas 💡.md", nfc.NFD(folder + "/Güncel Ünite.md")} {
		if r, err := v.SafeResolve(rel); err != nil || r.Kind != "note" {
			t.Errorf("%q: %v", rel, err)
		}
	}
	// review-4 #3: an NFD on-disk name is found from an NFC request before any index walk.
	name := "Güncel Ünite.md"
	_, root2 := mk(t, nil)
	write(t, filepath.Join(root2, nfc.NFD(name)), "x")
	if ents, _ := os.ReadDir(root2); len(ents) == 1 && ents[0].Name() == name {
		return // normalizing filesystem
	}
	r, err := New(Options{Root: root2}).SafeResolve(name)
	if err != nil || r.Kind != "note" || r.Rel != name {
		t.Errorf("nfd on disk: %+v %v", r, err)
	}
}

// ---- walk and cache (AC3) ----

func TestWalkSkipsDotsAndDirSymlinks(t *testing.T) {
	base, root := mk(t, map[string]string{"a.md": "x", ".obsidian/c.md": "x", "sub/b.md": "x", "sub/.h.md": "x"})
	write(t, filepath.Join(base, "out", "o.md"), "x")
	os.Symlink(filepath.Join(base, "out"), filepath.Join(root, "linked"))
	v := New(Options{Root: root})
	eq(t, "ids", nodeIDs(t, v), []string{"a.md", "sub/b.md"})
	idx, _ := v.Index()
	eq(t, "truncated", idx["truncated"], false)
}

func TestWalkCaps(t *testing.T) {
	files := map[string]string{}
	for i := 0; i < 12; i++ {
		files[fmt.Sprintf("n%d.md", i)] = "x"
	}
	_, root := mk(t, files)
	v := New(Options{Root: root, MaxFiles: 5})
	idx, _ := v.Index()
	if idx["truncated"] != true || len(idx["nodes"].([]Node)) > 5 {
		t.Error("maxFiles")
	}
	st, _ := v.Status()
	eq(t, "status truncated", st["truncated"], true)

	_, root = mk(t, map[string]string{"top.md": "x", strings.Repeat("d/", 12) + "in.md": "x", strings.Repeat("d/", 13) + "deep.md": "x"})
	ids := nodeIDs(t, New(Options{Root: root}))
	idx, _ = New(Options{Root: root}).Index()
	if idx["truncated"] != true || strings.Contains(strings.Join(ids, ","), "deep") || !strings.Contains(strings.Join(ids, ","), "top.md") || !strings.Contains(strings.Join(ids, ","), "in.md") {
		t.Error("maxDepth", ids)
	}
	_, root = mk(t, map[string]string{"a/b.md": "x", "c.md": "x"})
	idx, _ = New(Options{Root: root}).Index()
	eq(t, "within caps", idx["truncated"], false)

	// R11-07: reaching the cap exactly with only empty folders left is not truncated.
	_, root = mk(t, map[string]string{"a.md": "# a\n", "b.md": "# b\n"})
	os.Mkdir(filepath.Join(root, "empty"), 0o755)
	idx, _ = New(Options{Root: root, MaxFiles: 2}).Index()
	eq(t, "exact cap", idx["truncated"], false)
	write(t, filepath.Join(root, "empty", "c.md"), "# c\n")
	idx, _ = New(Options{Root: root, MaxFiles: 2}).Index()
	eq(t, "over cap", idx["truncated"], true)
}

type countingFS struct {
	OSFS
	reads   atomic.Int64
	readdir atomic.Int64
	failOn  string
	failed  atomic.Bool
	opens   func(p string)
	lstatFn func(p string)
}

func (c *countingFS) ReadFile(p string) ([]byte, error) { c.reads.Add(1); return c.OSFS.ReadFile(p) }
func (c *countingFS) ReadDir(p string) ([]DirEntry, error) {
	c.readdir.Add(1)
	return c.OSFS.ReadDir(p)
}
func (c *countingFS) Lstat(p string) (FileInfo, error) {
	st, err := c.OSFS.Lstat(p)
	if c.lstatFn != nil {
		c.lstatFn(p)
	}
	return st, err
}
func (c *countingFS) ReadChecked(p string, want FileInfo, max int64) ([]byte, error) {
	c.reads.Add(1)
	if c.opens != nil {
		c.opens(p)
	}
	if c.failOn != "" && strings.HasSuffix(p, c.failOn) && !c.failed.Load() {
		c.failed.Store(true)
		return nil, syscall.EMFILE
	}
	return c.OSFS.ReadChecked(p, want, max)
}

func TestParseCache(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "alpha", "b.md": "beta", "c.md": "gamma"})
	fs := &countingFS{}
	v := New(Options{Root: root, FS: fs})
	v.Index()
	first := fs.reads.Load()
	if first < 3 {
		t.Fatal(first)
	}
	v.Index()
	eq(t, "second index re-reads nothing", fs.reads.Load(), first)
	write(t, filepath.Join(root, "b.md"), "# New Title\nbeta changed and longer")
	v.Invalidate([]string{filepath.Join(root, "b.md")})
	idx, _ := v.Index()
	if d := fs.reads.Load() - first; d > 1 {
		t.Errorf("re-read %d", d)
	}
	for _, n := range idx["nodes"].([]Node) {
		if n.ID == "b.md" && n.T != "New Title" {
			t.Error(n.T)
		}
	}
}

func TestUnparseableFrontmatterNeverThrows(t *testing.T) {
	_, root := mk(t, map[string]string{
		"bad1.md": "---\ntitle: [unclosed\n  - : :\n\t\tbroken: {\n---\nbody", "bad2.md": "---\n{\"a\": \n---\nbody",
		"bad3.md": "---\nnever closed\nbody", "ok.md": "plain",
	})
	v := New(Options{Root: root})
	eq(t, "nodes", len(nodeIDs(t, v)), 4)
	for _, rel := range []string{"bad1.md", "bad2.md", "bad3.md"} {
		n, err := v.Note(rel)
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := n["body"].(string); !ok {
			t.Error(rel)
		}
	}
}

func TestInvalidateRev(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "x"})
	v := New(Options{Root: root})
	r0 := v.Rev()
	r1 := v.Invalidate([]string{filepath.Join(root, "a.md")})
	r2 := v.Invalidate(nil)
	st, _ := v.Status()
	if !(r1 > r0 && v.Rev() == r2 && r2 > r1) || st["rev"] != r2 {
		t.Error(r0, r1, r2, st["rev"])
	}
}

// ---- privacy (AC5) ----

func TestPrivateVisibleByDefault(t *testing.T) {
	_, root := mk(t, map[string]string{"pub.md": "see [[priv]]", "priv.md": "---\nvisibility: private\n---\nsecret body"})
	v := New(Options{Root: root})
	idx, _ := v.Index()
	eq(t, "nodes", len(idx["nodes"].([]Node)), 2)
	eq(t, "edges", len(idx["edges"].([][2]int)), 1)
	st, _ := v.Status()
	eq(t, "hidden", st["hidden"], 0)
	n, _ := v.Note("priv.md")
	if !strings.Contains(n["body"].(string), "secret body") {
		t.Error("body")
	}
}

func TestHidePrivateEverywhere(t *testing.T) {
	_, root := mk(t, map[string]string{
		"pub.md": "links [[a]] [[b]] [[c]] [[d]] [[e]]", "a.md": "---\nvisibility: private\n---\nA", "b.md": "---\nprivate: true\n---\nB",
		"c.md": "---\nkulis: private\n---\nC", "d.md": "---\ntags: [x, private]\n---\nD", "e.md": "---\ntags:\n  - private\n---\nE",
		"f.md": "---\nvisibility: public\n---\nlinks [[pub]]",
	})
	v := New(Options{Root: root, HidePrivate: true})
	eq(t, "ids", nodeIDs(t, v), []string{"f.md", "pub.md"})
	idx, _ := v.Index()
	eq(t, "edges", len(idx["edges"].([][2]int)), 1)
	st, _ := v.Status()
	eq(t, "hidden", st["hidden"], 5)
	for _, rel := range []string{"a.md", "b.md", "c.md", "d.md", "e.md"} {
		if _, err := v.Note(rel); code(err) != "not_found" {
			t.Error(rel, err)
		}
	}
	pub, _ := v.Note("pub.md")
	eq(t, "links", pub["links"], []string{})
	eq(t, "backlinks", pub["backlinks"], []string{"f.md"})
	if strings.Contains(string(mustJSON(idx)), "private") {
		t.Error("index mentions private")
	}
	pv, _ := v.PrivacyView()
	if !pv.IDs["pub.md"] || pv.IDs["a.md"] || !pv.HiddenNames["a.md"] || pv.Truncated {
		t.Errorf("%+v", pv)
	}
	if pv2 := v.PrivacyViewWithin(time.Second); pv2 == nil || !pv2.HiddenNames[HiddenNameKey("/x/y/A.md")] {
		t.Error("PrivacyViewWithin")
	}
}

func TestHidePrivateFailsClosed(t *testing.T) {
	// review-4 #2, bughunt-r3 X7, R60-04, R61-02, R62-06, R76-01.
	_, root := mk(t, map[string]string{
		"ok.md": "---\ntitle: Fine\n---\nhello", "big.md": strings.Repeat("a", MaxNoteBytes+10),
		"broken.md": "---\ntitle: [unclosed\nprivate: true\nnever closed", "badjson.md": "---\n{\"private\": tru\n---\nbody",
		"tpl.md": "{{title}} is a template\n", "foo.md": "{foo} bar\n", "json.md": "{\"private\": true}\nsecret\n",
		"almost.md": "{\"private\": true,}\nsecret\n", "dup.md": "---\nVisibility: public\nvisibility: private\n---\nSECRET",
		"dup2.md": "---\nTags: work\ntags: private\n---\nSECRET", "f1.md": "---\ntags: [o'brien,private]\n---\nSECRET",
		"k1.md": "---\nPRİVATE: true\n---\nSECRET", "k2.md": "---\nVİSİBİLİTY: private\n---\nSECRET",
		"l1.md": "---\nprivate:\n  - true\n---\nSECRET", "l2.md": "---\nvisibility: [team, Private]\n---\nSECRET",
		"l3.md": "---\nkulis:\n- private\n---\nSECRET", "l4.md": "---\n{\"private\": [[1]]}\n---\nSECRET",
		"yes.md": "---\nprivate: yes\n---\nSECRET", "on.md": "---\nprivate: On\n---\nSECRET", "one.md": "---\nprivate: 1\n---\nSECRET",
		"no.md": "---\nprivate: no\n---\nSECRET no", "qc.md": "---\nvisibility: \"private\" # hide\n---\nSECRET",
		"st.md": "---\ntags: work private\n---\nSECRET", "hq.md": "---\nvisibility: \"a # b\"\n---\nvisible",
	})
	ids := nodeIDs(t, New(Options{Root: root, HidePrivate: true}))
	eq(t, "hidden ids", ids, []string{"foo.md", "hq.md", "no.md", "ok.md", "tpl.md"})
	eq(t, "open", len(nodeIDs(t, New(Options{Root: root}))), 24)
	r := Routes(New(Options{Root: root, HidePrivate: true}), RouteOptions{})
	res, _ := r["/api/vault/search"](url.Values{"q": {"secret"}})
	var body map[string]any
	json.Unmarshal(res.Body, &body)
	got := []string{}
	for _, x := range body["results"].([]any) {
		got = append(got, x.(map[string]any)["id"].(string))
	}
	eq(t, "search", got, []string{"no.md"})
}

func TestAliasesAndLinks(t *testing.T) {
	// R61-02: aliases keep their spaces; vault-parse resolution order through the vault.
	_, root := mk(t, map[string]string{
		"phoenix.md": "---\naliases: Project Phoenix\n---\nx", "a.md": "[[Project Phoenix]]", "b.md": "[[Project]]",
		"src.md": "[[docs/Guide]] [[guide]] [[Dup]] [[nick]] [[ghost]] [[Ünï]] [[folder/note.md]]", "docs/Guide.md": "x", "a/b/Guide.md": "x",
		"a/Dup.md": "x", "b/Dup.md": "x", "Dup.md.bak.txt": "ignored", "people/Alice.md": "---\naliases: [nick]\n---\nx",
		nfc.NFD("unicode/Ünï.md"): "x", "folder/note.md": "x",
	})
	v := New(Options{Root: root})
	a, _ := v.Note("a.md")
	b, _ := v.Note("b.md")
	eq(t, "a links", a["links"], []string{"phoenix.md"})
	eq(t, "b links", b["links"], []string{})
	src, _ := v.Note("src.md")
	links := src["links"].([]string)
	want := []string{"a/Dup.md", "a/b/Guide.md", "docs/Guide.md", "folder/note.md", "people/Alice.md", "unicode/Ünï.md"}
	eq(t, "src links", links, want)
}

func TestEdgesAndBacklinks(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "[[b]] [[b]] [[b#h]] [b](b.md) [[c]]", "b.md": "[[a]]", "c.md": "none"})
	v := New(Options{Root: root})
	idx, _ := v.Index()
	nodes := idx["nodes"].([]Node)
	var pairs []string
	for _, e := range idx["edges"].([][2]int) {
		pairs = append(pairs, nodes[e[0]].ID+">"+nodes[e[1]].ID)
	}
	sort.Strings(pairs)
	eq(t, "pairs", pairs, []string{"a.md>b.md", "a.md>c.md", "b.md>a.md"})
	for _, n := range nodes {
		if n.M <= 0 || n.C <= 0 || n.C > n.M {
			t.Errorf("times %+v", n)
		}
	}
	c, _ := v.Note("c.md")
	eq(t, "backlinks", c["backlinks"], []string{"a.md"})
}

func TestNoteBodyAndFrontmatterClip(t *testing.T) {
	body := strings.Repeat("line\n", 1000)
	_, root := mk(t, map[string]string{"n.md": "---\ntitle: T\nlist: [a, b]\nlong: " + strings.Repeat("z", 2000) + "\n---\n" + body,
		"c.md": "# C#\nbody", "d.md": "# Closed heading ##\nbody", "h.md": "# a" + strings.Repeat(" ", 100000) + "x\n"})
	v := New(Options{Root: root})
	n, _ := v.Note("n.md")
	if !strings.Contains(n["body"].(string), body) || n["path"] != "n.md" {
		t.Error("body")
	}
	fm := n["frontmatter"].(map[string]any)
	if len(fm["long"].(string)) >= 2000 || fm["list"] != "a, b" {
		t.Errorf("%v", fm["list"])
	}
	titles := map[string]string{}
	var d time.Duration
	d = timed(func() {
		idx, _ := v.Index()
		for _, nd := range idx["nodes"].([]Node) {
			titles[nd.ID] = nd.T
		}
	})
	eq(t, "C#", titles["c.md"], "C#")
	eq(t, "closed", titles["d.md"], "Closed heading")
	if !strings.HasPrefix(titles["h.md"], "a") || d > 1500*time.Millisecond {
		t.Error("heading", d)
	}
}

func TestFileTypes(t *testing.T) {
	_, root := mk(t, map[string]string{"a.png": "\x89PNG", "c.webp": "\x02", "d.gif": "\x03", "secret.md": "---\nprivate: true\n---\nTOP SECRET\n", "real.png": "\x89PNG"})
	os.Symlink("secret.md", filepath.Join(root, "pic.png"))
	os.Symlink("real.png", filepath.Join(root, "alias.png"))
	v := New(Options{Root: root, HidePrivate: true})
	for rel, typ := range map[string]string{"a.png": "image/png", "c.webp": "image/webp", "d.gif": "image/gif", "alias.png": "image/png"} {
		f, err := v.File(rel)
		if err != nil || f.Type != typ {
			t.Errorf("%s: %v", rel, err)
		}
	}
	if _, err := v.File("pic.png"); err == nil { // R49-01
		t.Error("image-named symlink to a note served")
	}
}

func TestWalkSkipsOtherKindSymlinks(t *testing.T) { // R50-02
	_, root := mk(t, map[string]string{"todo.txt": "x", "other.md": "# o\n[[todo]]\n"})
	os.Symlink("todo.txt", filepath.Join(root, "todo.md"))
	os.Symlink("other.md", filepath.Join(root, "pic.png"))
	os.Symlink("other.md", filepath.Join(root, "alias.md"))
	eq(t, "ids", nodeIDs(t, New(Options{Root: root})), []string{"alias.md", "other.md"})
}

func TestWalkListingBudget(t *testing.T) { // R10-03
	_, root := mk(t, map[string]string{"a.md": "# a\n"})
	for d := 0; d < 50; d++ {
		write(t, filepath.Join(root, "node_modules", fmt.Sprintf("p%d", d), "README.md"), "# pkg\n")
	}
	for d := 0; d < 30; d++ {
		for i := 0; i < 60; i++ {
			write(t, filepath.Join(root, "build", fmt.Sprintf("d%d", d), fmt.Sprintf("f%d.js", i)), "")
		}
	}
	fs := &countingFS{}
	idx, _ := New(Options{Root: root, MaxFiles: 100, FS: fs}).Index()
	if strings.Contains(string(mustJSON(idx)), "node_modules") || fs.readdir.Load() >= 32 || idx["truncated"] != true {
		t.Errorf("readdir %d truncated %v", fs.readdir.Load(), idx["truncated"])
	}
}

func TestTransientReadNotCached(t *testing.T) { // bughunt-r3 X6
	_, root := mk(t, map[string]string{"ok.md": "# hello\n"})
	fs := &countingFS{failOn: "ok.md"}
	v := New(Options{Root: root, FS: fs, HidePrivate: true})
	if ids := nodeIDs(t, v); len(ids) != 0 {
		t.Error("fails closed the first time", ids)
	}
	v.Invalidate(nil)
	eq(t, "visible once the read works", nodeIDs(t, v), []string{"ok.md"})
}

func TestSwapAfterCheck(t *testing.T) { // R17-03
	base := t.TempDir()
	root := filepath.Join(base, "vault")
	write(t, filepath.Join(base, "secret.md"), "OUTSIDE SECRET")
	write(t, filepath.Join(root, "sub", "a.md"), "# a\n")
	var once sync.Once
	fs := &countingFS{lstatFn: func(p string) {
		if strings.HasSuffix(p, filepath.Join("sub", "a.md")) {
			once.Do(func() {
				os.Rename(filepath.Join(root, "sub"), filepath.Join(root, "sub-old"))
				os.Mkdir(filepath.Join(root, "sub"), 0o755)
				os.Symlink(filepath.Join(base, "secret.md"), filepath.Join(root, "sub", "a.md"))
			})
		}
	}}
	if _, err := New(Options{Root: root, FS: fs}).Note("sub/a.md"); code(err) != "not_found" {
		t.Error(err)
	}
}

func TestPrivateDuringRebuild(t *testing.T) { // R17-02, R18-02
	files := map[string]string{"d.md": "# Diary\npublic text\n"}
	for i := 0; i < 300; i++ {
		files[fmt.Sprintf("n%03d.md", i)] = fmt.Sprintf("# n%d\nfiller\n", i)
	}
	_, root := mk(t, files)
	v := New(Options{Root: root, HidePrivate: true})
	r, _ := v.Search("diary", 0)
	if hits := r["results"].([]SearchHit); len(hits) != 1 || hits[0].ID != "d.md" {
		t.Fatal(hits)
	}
	write(t, filepath.Join(root, "d.md"), "---\nprivate: true\n---\n# Diary\nbank pin secretword\n")
	v.Invalidate([]string{filepath.Join(root, "d.md")})
	done := make(chan struct{})
	go func() { v.Index(); close(done) }()
	for {
		select {
		case <-done:
			return
		default:
		}
		r, _ := v.Search("secretword", 0)
		if len(r["results"].([]SearchHit)) != 0 {
			t.Fatal("private text leaked during the rebuild")
		}
		if _, err := v.Locate("d.md"); err == nil {
			t.Fatal("locate leaked during the rebuild")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestSearchBudget(t *testing.T) { // R34-02
	files := map[string]string{}
	big := strings.Repeat("needle ", 40000)
	for i := 0; i < 52; i++ {
		files[fmt.Sprintf("n%02d.md", i)] = big
	}
	_, root := mk(t, files)
	v := New(Options{Root: root})
	r, _ := v.Search("needle", 100)
	if r["partial"].(int) == 0 {
		t.Fatal("expected partial")
	}
	for i := 0; i < 30; i++ {
		os.Remove(filepath.Join(root, fmt.Sprintf("n%02d.md", i)))
	}
	v.Invalidate(nil)
	r, _ = v.Search("needle", 100)
	eq(t, "partial after room freed", r["partial"], 0)
}

func TestStarvedNoteNotReread(t *testing.T) { // R36-03
	_, root := mk(t, nil)
	full := strings.Repeat("a", SearchNoteChars)
	nFull := SearchBudgetChars/(2*SearchNoteChars) - 1
	for i := 0; i < nFull; i++ {
		write(t, filepath.Join(root, fmt.Sprintf("a%02d.md", i)), full)
	}
	write(t, filepath.Join(root, "b.md"), strings.Repeat("a", (2*SearchNoteChars-10000)/2))
	var opens atomic.Int64
	fs := &countingFS{opens: func(p string) {
		if strings.HasSuffix(p, "z.md") {
			opens.Add(1)
		}
	}}
	v := New(Options{Root: root, FS: fs})
	v.Search("a", 5)
	write(t, filepath.Join(root, "z.md"), strings.Repeat("\U0001D160", 1000))
	v.Invalidate(nil)
	v.Search("a", 5)
	first := opens.Load()
	for k := 0; k < 3; k++ {
		v.Invalidate(nil)
		v.Search("a", 5)
	}
	eq(t, "opens", opens.Load(), first)
}

func TestInvalidateBurstIsFast(t *testing.T) { // R10-02
	files := map[string]string{}
	for d := 0; d < 20; d++ {
		for i := 0; i < 150; i++ {
			files[fmt.Sprintf("n%d/x%d.md", d, i)] = "# t\n"
		}
	}
	_, root := mk(t, files)
	v := New(Options{Root: root})
	v.Index()
	paths := make([]string, 20000)
	for i := range paths {
		paths[i] = filepath.Join(root, "node_modules", fmt.Sprintf("f%d", i))
	}
	if d := timed(func() { v.Invalidate(paths) }); d > 300*time.Millisecond {
		t.Error(d)
	}
	write(t, filepath.Join(root, "n3", "x1.md"), "# changed title\n")
	v.Invalidate([]string{filepath.Join(root, "n3")})
	idx, _ := v.Index()
	if !strings.Contains(string(mustJSON(idx)), "changed title") {
		t.Error("folder invalidation")
	}
}

// ---- search (brain-links) ----

func TestSearchPure(t *testing.T) {
	for _, s := range []string{"İstanbul", "IŞIK ışık", "Çalışma ÖĞRENME", "plain ASCII", "emoji 🔥 Hot"} {
		if jsx.Len(FoldText(s)) != jsx.Len(nfcJS(s)) {
			t.Error(s)
		}
	}
	eq(t, "fold", FoldText("İstanbul"), "istanbul")
	if len(ParseQuery(strings.Repeat("x", 5000))[0]) > 200 {
		t.Error("query clip")
	}
	q := strings.Repeat("a", MaxQuery-1) + "😀"
	if c := jsx.WholeHead(q, MaxQuery); jsx.Len(c) != MaxQuery-1 || jsx.WholeHead("ab😀", 10) != "ab😀" {
		t.Error("clipUnits")
	}
	text := strings.Repeat("lorem ipsum ", 40) + "NEEDLE in the haystack " + strings.Repeat("dolor sit ", 40)
	s := MakeSnippet(text, strings.Index(text, "NEEDLE"), []string{"needle"}, 0)
	if jsx.Len(s.Snippet) > 170 || !strings.HasPrefix(s.Snippet, "… ") || !strings.HasSuffix(s.Snippet, " …") || len(s.Ranges) != 1 {
		t.Error(s)
	}
	many := make([]SearchNote, 500)
	for i := range many {
		many[i] = SearchNote{ID: fmt.Sprintf("n%d.md", i), Title: "n", Text: "common", Fold: "common", HasBody: true}
	}
	eq(t, "max limit", len(SearchNotes(many, "common", 1<<30).Results), MaxLimit)
}

func TestSearchPerf(t *testing.T) {
	words := []string{"alpha", "beta", "gamma", "delta", "çalışma", "İstanbul", "note", "link", "graph", "agent"}
	notes := make([]SearchNote, 3000)
	for i := range notes {
		var sb strings.Builder
		for k := 0; k < 500; k++ {
			sb.WriteString(words[(i*7+k*13)%len(words)] + " ")
		}
		txt := sb.String()
		notes[i] = SearchNote{ID: fmt.Sprintf("f/n%d.md", i), Title: fmt.Sprintf("Note %d", i), Text: txt, Fold: FoldText(txt), HasBody: true, MtimeMs: float64(i)}
	}
	SearchNotes(notes, "warm up", 0)
	for _, q := range []string{"gamma", "istanbul çalışma", "zzz-not-there", "no"} {
		best := time.Hour
		for k := 0; k < 5; k++ {
			if d := timed(func() { SearchNotes(notes, q, 0) }); d < best {
				best = d
			}
		}
		if best > 100*time.Millisecond {
			t.Errorf("%s: %v", q, best)
		}
	}
}

func TestVaultSearch(t *testing.T) {
	files := map[string]string{
		"Home.md": "# Home\n\nThe ZEBRA crossing note.", "Projects/Plan.md": "---\ntitle: Plan\n---\nWe keep a zebra in the plan, and <script>alert(1)</script>.",
		"Gizli.md": "---\nprivate: true\n---\nzebra secret text", "Çalışma/Ders.md": "İstanbul ders notu",
	}
	_, root := mkNamed(t, "myvault", files)
	ids := func(r map[string]any) []string {
		var out []string
		for _, h := range r["results"].([]SearchHit) {
			out = append(out, h.ID)
		}
		sort.Strings(out)
		return out
	}
	open := New(Options{Root: root})
	r, _ := open.Search("zebra", 0)
	eq(t, "open", ids(r), []string{"Gizli.md", "Home.md", "Projects/Plan.md"})
	r, _ = open.Search("title", 0)
	eq(t, "frontmatter is not body", r["total"], 0)
	r, _ = open.Search("istanbul", 0)
	eq(t, "istanbul", ids(r), []string{"Çalışma/Ders.md"})
	hidden := New(Options{Root: root, HidePrivate: true})
	r, _ = hidden.Search("zebra", 0)
	eq(t, "hidden", ids(r), []string{"Home.md", "Projects/Plan.md"})
	if strings.Contains(string(mustJSON(r)), "secret") {
		t.Error("secret")
	}

	routes := Routes(New(Options{Root: root}), RouteOptions{})
	res, _ := routes["/api/vault/search"](url.Values{"q": {"zebra"}, "limit": {"1"}})
	var d struct {
		Results []SearchHit
		Total   int
		Q       string
	}
	json.Unmarshal(res.Body, &d)
	if res.Status != 200 || len(d.Results) != 1 || d.Total != 3 || strings.Contains(string(res.Body), root) {
		t.Error(string(res.Body))
	}
	h := d.Results[0]
	if got := strings.ToLower(jsSliceUnits(h.Snippet, h.Ranges[0][0], h.Ranges[0][1])); got != "zebra" {
		t.Error(got)
	}
	res, _ = routes["/api/vault/search"](url.Values{"q": {strings.Repeat("z", 5000)}})
	json.Unmarshal(res.Body, &d)
	eq(t, "q clip", jsx.Len(d.Q), 200)
	res, _ = routes["/api/vault/search"](url.Values{})
	if !strings.Contains(string(res.Body), `"results":[]`) {
		t.Error(string(res.Body))
	}

	// /api/vault/sessions
	var seen []string
	writers := func(abs []string) []any {
		seen = append(seen, abs...)
		return []any{map[string]any{"id": "s1", "harness": "claude", "title": "Fix plan", "ts": 5, "n": 2}}
	}
	routes = Routes(New(Options{Root: root}), RouteOptions{Writers: writers})
	res, _ = routes["/api/vault/sessions"](url.Values{"path": {"Projects/Plan.md"}})
	if res.Status != 200 || !strings.Contains(string(res.Body), `"path":"Projects/Plan.md"`) || strings.Contains(string(res.Body), root) {
		t.Error(string(res.Body))
	}
	found := false
	for _, p := range seen {
		if p == filepath.Join(root, "Projects", "Plan.md") {
			found = true
		}
		if !filepath.IsAbs(p) {
			t.Error(p)
		}
	}
	if !found {
		t.Error(seen)
	}
	for _, bad := range []string{"../x.md", "/etc/passwd", ".obsidian/a.md", "img.png"} {
		res, _ := routes["/api/vault/sessions"](url.Values{"path": {bad}})
		if res.Status != 400 && res.Status != 404 {
			t.Error(bad, res.Status)
		}
	}
	res, _ = routes["/api/vault/sessions"](url.Values{})
	eq(t, "no path", res.Status, 400)
	hiddenR := Routes(New(Options{Root: root, HidePrivate: true}), RouteOptions{Writers: writers})
	res, _ = hiddenR["/api/vault/sessions"](url.Values{"path": {"Gizli.md"}})
	eq(t, "private sessions", res.Status, 404)
	boom := Routes(New(Options{Root: root}), RouteOptions{Writers: func([]string) []any { panic("x") }})
	res, _ = boom["/api/vault/sessions"](url.Values{"path": {"Home.md"}})
	if !strings.Contains(string(res.Body), `"sessions":[]`) {
		t.Error(string(res.Body))
	}
}

func jsSliceUnits(s string, a, b int) string { return s[unitsToByte(s, a):unitsToByte(s, b)] }

func TestSingleCJKQuery(t *testing.T) { // R46-01
	eq(t, "cjk", ParseQuery("猫"), []string{"猫"})
	if len(ParseQuery("a")) != 0 {
		t.Error("a")
	}
}

// ---- perf of the parsers (R8-05, R11, R12, R13, R92, R93) ----

func TestParserPerf(t *testing.T) {
	check := func(name string, max time.Duration, f func()) {
		if d := timed(f); d > max {
			t.Errorf("%s took %v", name, d)
		}
	}
	check("frontmatter scalar", 500*time.Millisecond, func() { ParseFrontmatter("---\ntitle: x" + strings.Repeat(" ", 100000) + "y\n---\nbody") })
	check("unclosed quote", 1500*time.Millisecond, func() {
		if ParseFrontmatter("---\ntitle: \"x\n"+strings.Repeat("  ab\n", 50000)+"---\nb") != nil {
			t.Error("not null")
		}
		if ParseFrontmatter("---\ntags:\n  [a,\n"+strings.Repeat("  b,\n", 50000)+"---\nb") != nil {
			t.Error("not null")
		}
	})
	const M = 1 << 20
	check("1 MiB", 3*time.Second, func() {
		ParseFrontmatter("---\ntitle: \"x\n" + strings.Repeat("a\n", M/2) + "---\nb")
		ParseFrontmatter("---\ntags: [x,\n" + strings.Repeat("  a,\n", M/5) + "---\nb")
		ParseFrontmatter("---\ntags: [a" + strings.Repeat("'", M) + "]\n---\nb")
	})
	check("angle runs", 400*time.Millisecond, func() {
		ExtractLinks(strings.Repeat("[a](<", 200000))
		ExtractLinks(strings.Repeat("![](<", 200000))
	})
	check("angle + whitespace", 300*time.Millisecond, func() {
		ExtractLinks(strings.Repeat("[](<", 500) + ">" + strings.Repeat(" ", 1000000) + "x")
		ExtractLinks(strings.Repeat("[](<", 500) + ">" + strings.Repeat("\n", 1000000) + "x")
	})
	var paths []string
	for i := 0; i < 20000; i++ {
		paths = append(paths, fmt.Sprintf("d%d/index.md", i))
	}
	paths = append(paths, "a/B/Index.md")
	cat := BuildCatalogPaths(paths)
	check("pathed links", time.Second, func() {
		for i := 0; i < 2000; i++ {
			if ResolveLink("zz/index", "x.md", cat, "wiki") != "" {
				t.Error("zz")
			}
		}
	})
	eq(t, "b/index", ResolveLink("b/index", "x.md", cat, "wiki"), "a/B/Index.md")
	eq(t, "d7", ResolveLink("d7/index.md", "x.md", cat, "wiki"), "d7/index.md")
	paths = paths[:0]
	for i := 0; i < 20000; i++ {
		paths = append(paths, fmt.Sprintf("n%d/note%d.md", i%50, i))
	}
	paths = append(paths, "index.md")
	cat = BuildCatalogPaths(paths)
	check("link farm", 500*time.Millisecond, func() {
		for k := 1; k < 700; k++ {
			ResolveLink(strings.Repeat("x/", k)+"index", "a.md", cat, "wiki")
		}
	})
}

// ---- routes (original JS test vault-routes) ----

func routeFiles() map[string]string {
	return map[string]string{
		"a.md": "---\ntitle: Alpha\n---\n" + secretLong + "\n[[b]]", "b.md": "bee", "Klasör/ç.md": "x",
		"img.png": "\x89PNG\r\n\x1a\n", "big.md": strings.Repeat("a", MaxNoteBytes+5),
	}
}

const secret = "ZEBRA-SECRET-BODY-7731"

var secretLong = secret + " " + strings.Repeat("lorem ipsum ", 40)

func assertCommon(t *testing.T, r *Response) {
	t.Helper()
	if r.Headers["Cache-Control"] != "no-store" || r.Headers["X-Content-Type-Options"] != "nosniff" || r.Body == nil {
		t.Errorf("headers %v", r.Headers)
	}
}

func TestRoutes(t *testing.T) {
	base, root := mkNamed(t, "myvault", routeFiles())
	routes := Routes(New(Options{Root: root}), RouteOptions{})
	var keys []string
	for k := range routes {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	eq(t, "keys", keys, []string{"/api/vault", "/api/vault/file", "/api/vault/index", "/api/vault/note", "/api/vault/search", "/api/vault/sessions"})
	call := func(p string, q url.Values) *Response {
		r, err := routes[p](q)
		if err != nil || r == nil {
			t.Fatal(p, err)
		}
		assertCommon(t, r)
		return r
	}
	r := call("/api/vault", nil)
	var st map[string]any
	json.Unmarshal(r.Body, &st)
	if r.Status != 200 || st["connected"] != true || st["rootName"] != "myvault" || strings.Contains(string(r.Body), base) {
		t.Error(string(r.Body))
	}
	r = call("/api/vault/index", nil)
	if r.Status != 200 || strings.Contains(string(r.Body), secret) || strings.Contains(string(r.Body), base) {
		t.Error("index")
	}
	r = call("/api/vault/note", url.Values{"path": {"a.md"}})
	var note map[string]any
	json.Unmarshal(r.Body, &note)
	if r.Status != 200 || !strings.Contains(note["body"].(string), secretLong) || fmt.Sprint(note["links"]) != "[b.md]" {
		t.Error(string(r.Body))
	}
	if call("/api/vault/note", url.Values{"path": {"Klasör/ç.md"}}).Status != 200 {
		t.Error("non-ascii")
	}
	r = call("/api/vault/file", url.Values{"path": {"img.png"}})
	if r.Status != 200 || r.Headers["Content-Type"] != "image/png" || r.Headers["Content-Security-Policy"] != "default-src 'none'" || string(r.Body[:4]) != "\x89PNG" {
		t.Error("file")
	}
	cases := []struct {
		route string
		q     url.Values
		st    int
		code  string
	}{
		{"/api/vault/note", url.Values{"path": {"../etc/passwd.md"}}, 400, "bad_path"},
		{"/api/vault/note", nil, 400, ""},
		{"/api/vault/note", url.Values{"path": {"nope-secret-name.md"}}, 404, "not_found"},
		{"/api/vault/note", url.Values{"path": {"big.md"}}, 413, "too_large"},
		{"/api/vault/file", url.Values{"path": {"/abs.png"}}, 400, "bad_path"},
		{"/api/vault/file", url.Values{"path": {"missing-secret-name.png"}}, 404, "not_found"},
		{"/api/vault/file", url.Values{"path": {"a.md"}}, 400, ""},
	}
	for _, c := range cases {
		r := call(c.route, c.q)
		var b map[string]any
		json.Unmarshal(r.Body, &b)
		if r.Status != c.st || len(b) != 1 || (c.code != "" && b["error"] != c.code) {
			t.Errorf("%v: %d %s", c.q, r.Status, r.Body)
		}
		txt := string(r.Body)
		if strings.Contains(txt, "secret-name") || strings.Contains(txt, "passwd") || strings.Contains(txt, "myvault") || strings.Contains(txt, base) {
			t.Error(txt)
		}
	}

	off := Routes(nil, RouteOptions{Reason: "none"})
	r, _ = off["/api/vault"](nil)
	assertCommon(t, r)
	if r.Status != 200 || string(r.Body) != `{"connected":false,"reason":"none"}` {
		t.Error(string(r.Body))
	}
	for _, p := range []string{"/api/vault/index", "/api/vault/note", "/api/vault/file", "/api/vault/search", "/api/vault/sessions"} {
		r, _ := off[p](url.Values{"path": {"a.md"}})
		assertCommon(t, r)
		eq(t, p, r.Status, 404)
	}
}

func TestDemoVault(t *testing.T) {
	if _, err := os.Stat(DemoVaultRoot); err == nil {
		t.Fatal("the demo root must be virtual")
	}
	v := New(Options{Root: DemoVaultRoot, FS: DemoVaultFS()})
	st, err := v.Status()
	if err != nil {
		t.Fatal(err)
	}
	counts := st["counts"].(map[string]any)
	if n := counts["notes"].(int); n < 20 || n > 32 || counts["images"] != 1 || counts["edges"].(int) == 0 || st["hidden"] != 0 {
		t.Error(st)
	}
	idx, _ := v.Index()
	nonASCII, emoji := false, false
	for _, g := range idx["groups"].([]string) {
		if g == "Düşünceler" {
			nonASCII = true
		}
		if strings.HasPrefix(g, "🌱") {
			emoji = true
		}
	}
	if !nonASCII || !emoji {
		t.Error(idx["groups"])
	}
	st2, _ := New(Options{Root: DemoVaultRoot, FS: DemoVaultFS(), HidePrivate: true}).Status()
	if st2["hidden"] != 1 || st2["counts"].(map[string]any)["notes"] != counts["notes"].(int)-1 {
		t.Error(st2)
	}
	for _, n := range idx["nodes"].([]Node) {
		if _, err := v.Note(n.ID); err != nil {
			t.Error(n.ID, err)
		}
	}
	f, err := v.File("Projects/Lighthouse/sketch.png")
	if err != nil || f.Type != "image/png" || len(f.Bytes) < 60 {
		t.Error(err)
	}
}

func TestConcurrentUse(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "[[b]] alpha", "b.md": "beta [[a]]"})
	v := New(Options{Root: root})
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for k := 0; k < 20; k++ {
				switch (i + k) % 4 {
				case 0:
					v.Index()
				case 1:
					v.Search("alpha", 0)
				case 2:
					v.Invalidate(nil)
				case 3:
					v.Note("a.md")
				}
			}
		}(i)
	}
	wg.Wait()
	eq(t, "ids", nodeIDs(t, v), []string{"a.md", "b.md"})
}

func TestNoteResolvedLinks(t *testing.T) {
	_, root := mk(t, map[string]string{
		"a/src.md":      "[[./near]] [[../top]] [[/a/near]] [[Nick|x]] ![[pic.png]] [[near#h]] [[ghost]] [m](near.md) [u](../top.md) [b](onlybase.md)",
		"a/near.md":     "---\naliases: Nick\n---\n",
		"top.md":        "t",
		"b/onlybase.md": "o",
		"a/pic.png":     "x",
	})
	n, err := New(Options{Root: root}).Note("a/src.md")
	if err != nil {
		t.Fatal(err)
	}
	same(t, "resolved", n["resolved"], map[string]any{
		"wiki": map[string]any{"./near": "a/near.md", "../top": "top.md", "/a/near": "a/near.md", "Nick": "a/near.md",
			"pic.png": "a/pic.png", "near": "a/near.md", "ghost": nil},
		// Markdown links take paths only: no basename or alias fallback, exactly like the graph.
		"md": map[string]any{"near.md": "a/near.md", "../top.md": "top.md", "onlybase.md": nil},
	})
}

// A link to a hidden note must answer exactly like a link to a note that does not exist.
func TestNoteResolvedLinksHidePrivate(t *testing.T) {
	links := "[[secret]] [[./secret]] [[Codename]] ![[dir/secret]] [m](secret.md) [[dir/secret]]"
	files := map[string]string{"src.md": links}
	_, bare := mk(t, files)
	files["secret.md"] = "---\nprivate: true\naliases: Codename\n---\n"
	files["dir/secret.md"] = "---\nprivate: true\n---\n"
	_, with := mk(t, files)
	resolved := func(root string) any {
		n, err := New(Options{Root: root, HidePrivate: true}).Note("src.md")
		if err != nil {
			t.Fatal(err)
		}
		return n["resolved"]
	}
	same(t, "resolved", resolved(with), resolved(bare))
	for kind, m := range resolved(with).(map[string]any) {
		for target, hit := range m.(map[string]any) {
			if hit != nil {
				t.Errorf("%s %q resolves to %v", kind, target, hit)
			}
		}
	}
}
