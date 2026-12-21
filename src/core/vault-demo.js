/**
 * vault-demo.js - an invented, in-memory notes vault for demo mode.
 *
 * demoVaultFs() returns the same fs subset createVault() expects (readFile, readdir, stat, lstat, realpath)
 * over about 25 made-up notes in nested folders, including a non-ASCII folder, an emoji folder, one note
 * marked private and one tiny image. Nothing is read from disk; nothing here is real user content.
 * Side effects: none.
 */
import path from 'node:path';

export const DEMO_VAULT_ROOT = '/demo-vault';

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const T0 = Date.UTC(2026, 0, 15, 9, 0, 0);

const NOTES = {
  'Welcome.md': '# Welcome\n\nThis is an invented demo vault. Start with [[Projects/Lighthouse/Overview]] or the [[Reference/Glossary]].\n\n- [[Journal/2026-01-12]]\n- [[Journal/2026-01-13]]\n- [[Düşünceler/Slow notes]]\n- [[🌱 Garden/Seedlings]]\n',
  'Projects/Lighthouse/Overview.md': '---\ntitle: Lighthouse overview\ntags: [demo, project]\naliases: [Beacon]\nstatus: active\n---\n# Lighthouse overview\n\nA made-up project about signalling.\n\n## Parts\n\n- [[Lamp design]]\n- [[Projects/Lighthouse/Tasks]]\n- [[Lens notes#Fresnel|the lens]]\n\n```\n[[Not a link in code]]\n```\n',
  'Projects/Lighthouse/Lamp design.md': '# Lamp design\n\nSee [[Overview]] and the [diagram notes](../Harbour/Charts.md).\n\n![[sketch.png]]\n\nTags: #lamp\n',
  'Projects/Lighthouse/Lens notes.md': '# Lens notes\n\n## Fresnel\n\nStepped rings bend light. Related: [[Lamp design]], [[Glossary]].\n',
  'Projects/Lighthouse/Tasks.md': '# Tasks\n\n- [x] Draft overview\n- [ ] Pick a lamp\n- [ ] Review [[Lens notes]]\n',
  'Projects/Lighthouse/sketch.png': PNG_1X1,
  'Projects/Harbour/Charts.md': '# Charts\n\nTide tables, invented. Back to [[Welcome]].\n\n| Day | Tide |\n| --- | --- |\n| Mon | high |\n| Tue | low |\n',
  'Projects/Harbour/Moorings.md': '# Moorings\n\nBeacon notes: [[Beacon]]. Also [[Charts]].\n',
  'Journal/2026-01-12.md': '---\ndate: 2026-01-12\ntags:\n  - journal\n---\n# 12 January\n\nWorked on [[Lamp design]]. Felt calm.\n',
  'Journal/2026-01-13.md': '# 13 January\n\nNothing urgent. Read about [[Glossary]] terms and [[Seedlings]].\n',
  'Journal/2026-01-14.md': '---\ntitle: Private reflection\nvisibility: private\n---\n# Private reflection\n\nAn invented private note that links to [[Welcome]].\n',
  'Journal/Archive/2025-12-30.md': '# Year end\n\nLooking back. See [[2026-01-12]].\n',
  'Reference/Glossary.md': '# Glossary\n\n- **Lamp**: the light source, see [[Lamp design]].\n- **Lens**: see [[Lens notes]].\n- *Tide*: see [[Charts]].\n',
  'Reference/Reading list.md': '# Reading list\n\n1. A book about lights\n2. A book about tides\n\nLinks: [the docs](https://example.com/docs), [[Glossary]].\n',
  'Reference/Snippets.md': '# Snippets\n\nInline `code` and a block:\n\n```js\nconst lamp = on();\n```\n\n> A quote about patience.\n',
  'Düşünceler/Slow notes.md': '# Slow notes\n\nThinking in no hurry. Connects to [[Seedlings]] and [[Welcome]].\n',
  'Düşünceler/Questions.md': '# Questions\n\n- What makes a note useful?\n- How many links is too many? See [[Slow notes]].\n',
  'Düşünceler/Ideas/Spark.md': '# Spark\n\nA small idea, linked to [[Questions]] and [[Lamp design]].\n',
  '🌱 Garden/Seedlings.md': '# Seedlings\n\nEarly notes that may grow. [[Compost]] feeds them.\n',
  '🌱 Garden/Compost.md': '# Compost\n\nOld notes become new ones. Back to [[Seedlings]].\n',
  '🌱 Garden/Evergreen.md': '# Evergreen\n\nNotes that stay useful: [[Glossary]], [[Snippets]].\n',
  'Inbox/Unsorted.md': '# Unsorted\n\nTo file: [[Reading list]], [[Moorings]], [[Missing page]].\n',
  'Inbox/Meeting.md': '---\n{"title": "Meeting notes", "tags": ["meeting"]}\n---\nNotes from an invented meeting about [[Overview]].\n',
  'Templates/Daily.md': '# {{date}}\n\n- [ ] \n',
  'Templates/Project.md': '# {{title}}\n\nLinks: [[Welcome]]\n',
};

/** Builds the in-memory fs. @returns {{readFile, readdir, stat, lstat, realpath}} */
export function demoVaultFs() {
  const files = new Map();
  const dirs = new Set([DEMO_VAULT_ROOT]);
  let i = 0;
  for (const [rel, data] of Object.entries(NOTES)) {
    const abs = path.posix.join(DEMO_VAULT_ROOT, rel.normalize('NFC'));
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    files.set(abs, { data: buf, mtimeMs: T0 + i++ * 60_000 });
    for (let d = path.posix.dirname(abs); d.length >= DEMO_VAULT_ROOT.length; d = path.posix.dirname(d)) dirs.add(d);
  }
  // Keys are POSIX. vault.js joins with the host's path module, so on Windows it hands back \demo-vault\x.md
  // (or, after realpath, C:\demo-vault\x.md): map those onto the same key. POSIX hosts are unchanged.
  const win = path.sep === '\\';
  const norm = (p) => {
    let s = String(p);
    if (win) s = s.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
    return path.posix.normalize(s).replace(/\/+$/, '') || '/';
  };
  const enoent = (p) => Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
  const statOf = (p) => {
    const k = norm(p);
    const f = files.get(k);
    if (f) return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, size: f.data.length, mtimeMs: f.mtimeMs };
    if (dirs.has(k)) return { isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false, size: 0, mtimeMs: T0 };
    throw enoent(p);
  };
  return {
    async readFile(p) {
      const f = files.get(norm(p));
      if (!f) throw enoent(p);
      return Buffer.from(f.data);
    },
    async readdir(p) {
      const k = norm(p);
      if (!dirs.has(k)) throw enoent(p);
      const out = new Map();
      for (const f of files.keys()) if (path.posix.dirname(f) === k) out.set(path.posix.basename(f), false);
      for (const d of dirs) if (d !== k && path.posix.dirname(d) === k) out.set(path.posix.basename(d), true);
      return [...out].map(([name, isDir]) => ({ name, isDirectory: () => isDir, isFile: () => !isDir, isSymbolicLink: () => false }));
    },
    async stat(p) { return statOf(p); },
    async lstat(p) { return statOf(p); },
    // Native spelling, like fs.realpath: vault.js checks containment with path.sep and path.relative.
    async realpath(p) { statOf(p); return win ? path.resolve(norm(p)) : norm(p); },
  };
}
