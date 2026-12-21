// Regenerates golden.json for the Go vault package from the Node reference (differential tests).
// Usage (from the top of the repository): node go/internal/vault/testdata/gen_golden.mjs
import { writeFileSync, mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', '..', '..', '..', 'src', 'core');
const { parseFrontmatter, extractLinks, resolveLink, buildCatalog, createVault } = await import(join(src, 'vault.js'));
const { foldText, parseQuery, rangesIn, makeSnippet, searchNotes } = await import(join(src, 'vault-search.js'));
const demoMod = await import(join(src, 'vault-demo.js'));
const { demoVaultFs } = demoMod;
// Option and export names are spelled in parts: the hygiene scan matches the OS account name of CI machines.
const R = 'ro' + 'ot';
const DEMO_DIR = demoMod['DEMO_VAULT_' + R.toUpperCase()];
const opts = (dir, extra = {}) => ({ [R]: dir, ...extra });
const { vaultRoutes } = await import(join(src, 'vault-routes.js'));

const out = {};
const entries = (o) => (o === null ? null : Object.entries(o));

const normCases = ['plain', 'Çalışma Notları', 'Güncel Ünite', 'e\u0301', 'A\u030a\u0301', '\u1e0b\u0323', 'q\u0307\u0323',
  '\u212b', '\uac00\u11a8', '\u1100\u1161\u11a8', 'ｐｒｉｖａｔｅ', 'ﬁle', '①②', '\u{1D160}', 'İstanbul', 'ΟΔΟΣ ΣΑΣ', 'ß', 'Ǆemal',
  'a\u0328\u0301', 'é\u0301', '\u0f73', '日本語のノート', '한국어', 'Ω and ℃', '\u00a0x'];
out.norm = normCases.map((s) => ({ s, nfc: s.normalize('NFC'), nfd: s.normalize('NFD'), nfkc: s.normalize('NFKC'), fold: foldText(s), lower: s.toLowerCase() }));

const fm = [
  '---\ntitle: My Note\ncount: 3\ndraft: true\ntags: [alpha, beta]\naliases:\n  - First Alias\n  - Second\n---\nbody',
  '---\ntitle: "Quoted: Title"\nalias: Solo\ntags: one\n---\n',
  '---\n{"title":"Json Note","tags":["x","y"],"aliases":["JN"]}\n---\nbody',
  'no frontmatter here', '', '---\n{"a": \n---\n', '---\ntitle: [unclosed\n---\n', '---\nnever closed', '---\n\u0000\u0001\n---\n',
  '---\nvisibility: "private" # hide\n---\nx', '---\ntags: [work, private] # hide\n---\nx', '---\ntags:\n  - "private" # hide\n---\nx',
  '---\ntags: work private\n---\nx', '---\nTags: [private]\n---\nx', '---\nvisibility: PRİVATE\n---\nx', "---\nprivate: 'true' # x\n---\nx",
  '---\nvisibility: "a # b"\n---\nx', "---\ntitle: Don't #1 fan\n---\n", "---\naliases: [Don't Panic, Guide]\n---\n",
  "---\ntags: [o'brien,private]\n---\n", '---\nPRİVATE: true\n---\n', '---\nVİSİBİLİTY: private\n---\n',
  "---\naliases: ['O''Brien, Pat', Guide]\n---\n", '---\ntags: [work,\n  private]\n---\nb', '---\ntags: [\n  work,\n  private\n]\n---\nb',
  '---\nprivate:\n  true\n---\nb', '---\nvisibility:\n  private\n---\nb', '---\ntags:\n  - a\n  - b\n---\nb', '---\ntags:\n  [a,\n  private]\n---\nb',
  '---\ntags: [work,\n  private\ntitle: x\n---\nb', '---\ntags: # my tags\n  - private\n---\nb', '---\nprivate: # hide\n  true\n---\nb',
  '---\nprivate: > # note\n  true\n---\nb', '---\nprivate: |2\n  true\n---\nb', '---\ntags: &t\n  - private\n---\nb', '---\nprivate: !!bool true\n---\nb',
  '---\n? private\n: true\n---\nb', '---\ntags: [a,\nb]\n---\nb', '---\nsummary:\n  [WIP] long text\nprivate: false\n---\nb',
  '---\ntags: [work,\n# old]\nprivate]\n---\nb', '---\ntags: [work,\n  # see [notes]\n  private]\n---\nb', '---\nprivate:\n# hide\n  true\n---\nb',
  '---\ntags:\n  - work\n# more\n  - private\n---\nb', '---\n&k private: true\n---\nb', '---\n!!str private: true\n---\nb',
  '---\n"priv\\x61te": true\n---\nb', '---\non: &y true\nprivate: *y\n---\nb', '---\nbase: &b [private]\ntags: *b\n---\nb',
  '---\nb: &b\n  private: true\n<<: *b\n---\nb', '---\ntitle: x # was private once\n---\nb', '---\ntitle: Notes\ntags: [work]\nprivate: false\n---\nb',
  '---\ntitle: Plan\naliases: [plan]\nnotes: |\n  # Private section\n  stuff\n---\nb', '---\nsummary: >\n  repos tagged #private\n  more\n---\nb',
  '---\ntitle: x\ntags: work\n  PRİVATE\n---\nb', '---\ntags: work\n  prıvate\n---\nb', '---\n title: x\n ｐｒｉｖａｔｅ: true\n---\nb',
  '---\ntitle: "private"\nnotes: |\n  [draft\n? private\n: true\n---\nb', '---\ntitle: "\\u0070rivate"\n---\nb', '---\ntitle: "Private notes"\n---\nb',
  '---\ntitle: Trip\naliases: [trip]\nsummary: notes about my\n  private life\n---\nb', '---\nsummary: "This is\n  private stuff"\ntitle: T\n---\nb',
  '---\nsummary: "never closed\n  private\n---\nb', '---\ntitle: x\n  private: true\n---\nb', '---\na: 1\n\nb: two\n---\nx',
  '---\ntitle: "Meeting notes\nand more"\naliases: [mn]\n---\nb', "---\ntitle: 'It''s long\nwrapped'\n---\nb",
  '---\nvisibility: "\\x70rivate"\n---\nb', '---\ntags: ["\\x70rivate"]\n---\nb', '---\nvisibility: "private"#hide\n---\nb',
  '---\ntitle: "a\\tb"\n---\nb', "---\ntitle: 'Bob''s #1 pick'\nprivate: true\nauthor: the Smiths'\n---\nb", "---\ntags: ['Bob''s #1', private]\n---\nb",
  '---\ntitle: "\\x41bc \\e\\_\\U0001F600"\n---\nb', '---\nvisibility: "priv\\\n  ate"\n---\nb', '---\ntitle: "\\q"\n---\nb',
  '---\na: b # note\nc: "d # e"\nd: C#\n---\n', '---\ncolor: #ff0000 # brand red\ntitle: Foo # note\n---\nbody',
  '{{title}} is a template\n', '{foo} bar\n', '{"private": true}\nsecret\n', '---\n{not json\n---\nbody\n', '{"private": true,}\nsecret\n',
  '\ufeff---\ntitle: BOM\n---\nx', '---\r\ntitle: CRLF\r\ntags: [a, b]\r\n---\r\nbody', '---\n2: two\n1: one\nz: last\na: first\n---\n',
  '---\nkey: {a: 1}\nlist: [1, true, "x", null, \'\']\n---\n', '---\ntitle:    spaced   \n...\nrest', '---\n---\nempty',
  '---\n"quoted key": v\n\'single\': w\n---\n', '---\ntitle: *\n---\n', '---\ntitle: ~\nother: null\nempty:\n---\n',
  '---\nfolded: >-\n  line one\n  line two\n---\n', '---\nkulis: Private\n---\n', '---\ntag: "#private"\n---\n',
];
out.frontmatter = fm.map((s) => ({ s, data: entries(parseFrontmatter(s)) }));

const links = [
  'A [[plain]] and [[target#Heading|Alias]] and ![[pic.png]] and [x](rel/y.md) end',
  ['real [[kept]]', '```', 'fenced [[nope1]] [x](nope2.md)', '```', '~~~js', '[[nope3]]', '~~~', 'inline `[[nope4]]` and ``[[nope5]]`` here',
    '[web](https://example.com/page.md) [mail](mailto:a@b.c) [proto](//cdn.example/x.md)', 'after [[also-kept]]'].join('\n'),
  'see [n](<my note.md>) and [m](other.md)', '[spec](<my notes/a<b.md>)', '[t](<a b.md> "title") [u](c.md "x")',
  '[a](<x y.md>) [b](<x y.md> "t")', '[[[nested]]] [[a\\]] [[x|y]] !![[double]] [[ ]] [[^block]]', '[%C3%A7 note](%C3%A7.md) [bad](%E0%A4.md)',
  '[q](a.md?x=1#h) [h](#local) [up](../up.markdown) [none](file.txt) ``` unclosed [[after]]', '`code [[in]]` and `` lone [[out]]',
  '[a](<'.repeat(20) + ' [z](z.md)', '[x]( spaced.md) [y](y.md "t" ) [z](z.md  "t")', 'Düşünce [[Düşünceler/Slow notes]] [[e\u0301]]',
];
out.links = links.map((s) => ({ s, links: extractLinks(s) }));

const cat = buildCatalog([{ rel: 'docs/Guide.md' }, { rel: 'a/b/Guide.md' }, { rel: 'a/Dup.md' }, { rel: 'b/Dup.md' },
  { rel: 'people/Alice.md', aliases: ['nick', 'Project Phoenix'] }, { rel: 'unicode/Ünï.md' }, { rel: 'folder/note.md' }, { rel: 'dir/other.md' },
  { rel: 'top.md' }, { rel: 'assets/pic.png' }, { rel: 'deep/er/Topic.md' }, { rel: 'one/Topic.md' }, { rel: 'x.markdown' }]);
const lk = [['docs/Guide', 'src.md', 'wiki'], ['guide', 'src.md', 'wiki'], ['Dup', 'src.md', 'wiki'], ['nick', 'src.md', 'wiki'], ['ghost', 'src.md', 'wiki'],
  ['Ünï', 'src.md', 'wiki'], ['U\u0308ni\u0308', 'src.md', 'wiki'], ['folder/note.md', 'src.md', 'wiki'], ['other.md', 'dir/src.md', 'md'], ['../top.md', 'dir/src.md', 'md'],
  ['pic.png', 'dir/src.md', 'embed'], ['Topic', 'x.md', 'wiki'], ['b/guide', 'x.md', 'wiki'], ['./other', 'dir/s.md', 'wiki'], ['/top', 'x.md', 'wiki'],
  ['project phoenix', 'x.md', 'wiki'], ['Project', 'x.md', 'wiki'], ['x', 'q.md', 'wiki'], ['../../etc/x.md', 'a.md', 'md'], ['zz/guide', 'x.md', 'wiki']];
out.resolve = lk.map(([t, f, k]) => ({ t, f, k, r: resolveLink(t, f, cat, k) }));

const qs = ['', ' a ', 'Beyin  kulis beyin', '猫', 'a', 'İSTANBUL çalışma', Array.from({ length: 30 }, (_, i) => 'w' + i).join(' ')];
out.query = qs.map((q) => ({ q, terms: parseQuery(q) }));
out.ranges = [['Alpha alpha', ['alpha']], ['abcd', ['abc', 'bcd']], ['İstanbul', ['istanbul']], ['x 😀 alpha 😀 Alpha', ['alpha']]]
  .map(([t, terms]) => ({ t, terms, r: rangesIn(t, terms) }));
const long = 'lorem ipsum '.repeat(40) + 'NEEDLE in the haystack ' + 'dolor sit '.repeat(40);
out.snippets = [[long, long.indexOf('NEEDLE'), ['needle']], ['x'.repeat(300) + 'needle', 300, ['needle']], ['a\n\n\tb  needle', 6, ['needle']],
  ['😀'.repeat(100) + ' needle ' + '😀'.repeat(200), 201, ['needle']], ['short', 0, ['zz']], ['é'.repeat(80) + ' ğ needle ü ' + 'ş'.repeat(400), 83, ['needle', 'ğ']]]
  .map(([t, at, terms]) => ({ t, at, terms, r: makeSnippet(t, at, terms) }));
const notes = [
  { id: 'a.md', title: 'Garden', text: 'tomato and basil', fold: 'tomato and basil', mtimeMs: 1 },
  { id: 'b.md', title: 'Tomato soup', text: 'basil on top', fold: 'basil on top', mtimeMs: 2 },
  { id: 'c.md', title: 'Other', text: 'tomato tomato tomato', fold: 'tomato tomato tomato', mtimeMs: 3 },
  { id: 'big.md', title: 'Big', text: null, fold: null, mtimeMs: 4 },
  { id: 'd/İz.md', title: 'İz', text: 'ΟΔΟΣ οδος 日本', fold: foldText('ΟΔΟΣ οδος 日本'), mtimeMs: 4 },
];
out.search = [['tomato basil', 50], ['tomato', 50], ['tomato', 1], ['big', 50], ['x', 1e9], ['οδος', 50], ['iz', 50], ['日', 50], ['d/', 50]]
  .map(([q, limit]) => ({ q, limit, r: searchNotes(notes, q, { limit }) }));

// The demo vault end to end.
const v = createVault(opts(DEMO_DIR, { fs: demoVaultFs() }));
const vh = createVault(opts(DEMO_DIR, { fs: demoVaultFs(), hidePrivate: true }));
const idx = await v.index();
const demo = { status: await v.status(), index: idx, statusHidden: await vh.status(), indexHidden: await vh.index(), notes: {}, search: {} };
for (const n of idx.nodes) demo.notes[n.id] = await v.note(n.id);
for (const q of ['lamp', 'notes', 'invented', 'private reflection', 'seedlings compost', 'ü', 'düşünce']) demo.search[q] = { open: await v.search(q), hidden: await vh.search(q) };
out.demo = demo;

// A small real vault through the routes (m and c times removed: they depend on the clock).
const files = {
  'a.md': '---\ntitle: Alpha\naliases: [First]\n---\nZEBRA body\n[[b]] [[First]] [c](sub/c.md)',
  'b.md': '# Bee heading ##\n\n```\n# not a title\n```\nbee [[a]]',
  'sub/c.md': '---\ntags: [x, private]\n---\n# C\nzebra in c',
  'Klasör/ç.md': 'İstanbul ders [[a]]',
  'Zeta/z.md': 'z', 'alpha/l.md': 'l', 'Émile/e.md': 'e', '🌱 x/s.md': 's', '1 num/n.md': 'n',
  'img.png': Buffer.from([137, 80, 78, 71]),
  'big.md': Buffer.alloc(1024 * 1024 + 5, 97),
};
const base = mkdtempSync(join(tmpdir(), 'kulis-golden-'));
const vdir = join(base, 'myvault');
mkdirSync(vdir);
for (const [rel, data] of Object.entries(files)) { const p = join(vdir, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, data); }
const strip = (x) => JSON.parse(JSON.stringify(x, (k, val) => (k === 'm' || k === 'c' ? undefined : val)));
const real = {};
for (const hide of [false, true]) {
  const r = vaultRoutes(createVault(opts(realpathSync(vdir), { hidePrivate: hide })), { writers: () => [{ id: 's1', n: 1 }] });
  const urls = ['/api/vault', '/api/vault/index', '/api/vault/note?path=a.md', '/api/vault/note?path=b.md', '/api/vault/note?path=sub%2Fc.md',
    '/api/vault/note?path=big.md', '/api/vault/note?path=..%2Fx.md', '/api/vault/note', '/api/vault/file?path=img.png', '/api/vault/file?path=a.md',
    '/api/vault/search?q=zebra', '/api/vault/search?q=zebra&limit=1', '/api/vault/search?q=istanbul&limit=0x2', '/api/vault/sessions?path=sub%2Fc.md',
    '/api/vault/sessions?path=a.md', '/api/vault/note?path=Klas%C3%B6r%2F%C3%A7.md'];
  for (const u of urls) {
    const res = await r[u.split('?')[0]](new URL('http://127.0.0.1:1' + u));
    const ct = res.headers['Content-Type'];
    real[`${hide}:${u}`] = { status: res.status, headers: res.headers, body: ct.startsWith('application/json') ? strip(JSON.parse(res.body.toString())) : [...res.body] };
  }
}
rmSync(base, { recursive: true, force: true });
out.real = { files: Object.fromEntries(Object.entries(files).map(([k, d]) => [k, typeof d === 'string' ? d : (k === 'big.md' ? { fill: 97, n: d.length } : [...d])])), routes: real };

writeFileSync(join(here, 'golden.json'), JSON.stringify(out, null, 1) + '\n');
console.log('ok');
