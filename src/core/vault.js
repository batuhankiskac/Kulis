/**
 * vault.js - read-only index of a Markdown notes folder (an Obsidian-style vault) for the Brain view.
 *
 * Invariants:
 *  - Read-only: only readFile, readdir, stat, lstat and realpath of an injected fs subset. No process
 *    spawn, no network, no writes. The real vault and the invented demo vault go through the same code.
 *  - ONE path guard, safeResolve(rel), is used by every read: NFC normalisation; no NUL, backslash,
 *    absolute path, `..`, empty segment or dot segment (.obsidian, .git, .trash); an extension allowlist
 *    (.md/.markdown notes; png/jpg/jpeg/gif/webp images; never SVG); realpath containment inside
 *    realpath(root) with a separator-bounded prefix; a regular file; size caps (notes 1 MB, images 8 MB).
 *  - The walk skips dot entries and node_modules, never follows directory symlinks and stops at 20,000 files,
 *    200,000 listed entries of any kind or depth 12
 *    (then `truncated` is true).
 *  - Notes are parsed once and cached by mtime+size. Unparseable frontmatter means no metadata.
 *  - Default: every note is visible. With hidePrivate (a courtesy filter for screen sharing, not a
 *    security boundary) notes marked private in frontmatter are excluded everywhere and read as not_found.
 *  - Note text is never logged and never leaves this module except through the vault routes.
 *  - Content search (search()) runs over the cached body text of VISIBLE notes only (vault-search.js does the
 *    matching). Bodies are cached with the parse, clipped per note and under a total character budget
 *    (SEARCH_NOTE_CHARS, SEARCH_BUDGET_CHARS); `partial` reports notes whose body is not searchable.
 *  - locate(rel) returns absolute path spellings of a visible note for server-side lookups only (the
 *    "which session wrote this" join); they never go into a response.
 * Link resolution (Obsidian-style): exact root-relative path (with or without .md); else a case-insensitive
 * NFC basename match (ties: shortest path, then alphabetical); else a frontmatter alias; else unresolved
 * and dropped. Graph edges are directed (source -> target) and de-duplicated per direction; forward links and backlinks stay directed.
 */
import { readFile, readdir, stat, lstat, realpath, open } from 'node:fs/promises';
import { constants as fsc } from 'node:fs';
import path from 'node:path';
import { foldText, searchNotes } from './vault-search.js';

export const realFsSubset = { readFile, readdir, stat, lstat, realpath, open };

const NOTE_EXT = new Set(['.md', '.markdown']);
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
export const MAX_NOTE_BYTES = 1024 * 1024;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const WALK_CONCURRENCY = 8;
const PARSE_CONCURRENCY = 16;
const ROOT_GROUP = '(root)';
// Content search keeps each note's body (and its folded copy) in memory: per note at most SEARCH_NOTE_CHARS,
// in total at most SEARCH_BUDGET_CHARS; notes beyond the budget stay searchable by title and path only.
export const SEARCH_NOTE_CHARS = 256 * 1024;
export const SEARCH_BUDGET_CHARS = 24 * 1024 * 1024;

export class VaultError extends Error {
  /** @param {'bad_path'|'not_found'|'too_large'} code */
  constructor(code) {
    super(code);
    this.name = 'VaultError';
    this.code = code;
  }
}

const nfc = (s) => String(s).normalize('NFC');
const extOf = (name) => {
  const i = name.lastIndexOf('.');
  return i <= 0 ? '' : name.slice(i).toLowerCase();
};
const stripNoteExt = (name) => (NOTE_EXT.has(extOf(name)) ? name.slice(0, name.lastIndexOf('.')) : name);
const baseOf = (rel) => rel.slice(rel.lastIndexOf('/') + 1);

// ------------------------------------------------------------------ frontmatter

const countPrivate = (v) => (foldCase(v).match(/private/g) ?? []).length;

// YAML double-quoted escapes (YAML 1.2 5.7). JSON.parse knew only a subset, so `"\x41bc"` or `"\e"` failed (R93-05).
const DQ_ESC = { 0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b',
  '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029' };
const DQ_HEX = { x: 2, u: 4, U: 8 };
// `\ ` (escaped space) is left out on purpose: joining a line that ends in `\` (an escaped line break) with a space
// produces it, and decoding it as a space would turn `"priv\\n ate"` into "priv ate" (R94-04). It fails closed.
function decodeDoubleQuoted(v) {
  const s = v.slice(1, -1);
  let out = '';
  for (let k = 0; k < s.length; k++) {
    const ch = s[k];
    if (ch === '"') throw new Error('stray quote');
    if (ch !== '\\') { out += ch; continue; }
    const e = s[++k];
    if (Object.hasOwn(DQ_ESC, e)) { out += DQ_ESC[e]; continue; }
    const n = Object.hasOwn(DQ_HEX, e) ? DQ_HEX[e] : 0;
    const h = n ? s.slice(k + 1, k + 1 + n) : '';
    // Anything else cannot be decoded: fail closed rather than keep raw text that may hide a flag (R92-07).
    if (!n || h.length !== n || !/^[0-9a-fA-F]+$/.test(h) || parseInt(h, 16) > 0x10ffff) throw new Error('undecodable escape');
    out += String.fromCodePoint(parseInt(h, 16));
    k += n;
  }
  return out;
}

function unquote(v) {
  if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') {
    const out = decodeDoubleQuoted(v);
    // An escape that spells "private" (`"\u0070rivate"`) would balance a dropped flag in the R89-06 net (R91-01).
    if (countPrivate(out) > countPrivate(v)) throw new Error('escaped private');
    return out;
  }
  if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") return v.slice(1, -1).replace(/''/g, "'");
  // An unterminated quote (`- "priv\` continued on a dropped line) is not text: fail closed (R94-04).
  if (v[0] === '"' || v[0] === "'") throw new Error('unterminated quote');
  return v;
}

/** Drops a ' # comment' outside quotes, in one linear scan (a regex is quadratic on long whitespace runs). */
function stripComment(v) {
  let q = '';
  let opens = true; // a quote starts a string only at the start of the value or of a flow-list item: Don't stays plain
  for (let k = 0; k < v.length; k++) {
    const ch = v[k];
    if (q) {
      if (q === '"' && ch === '\\') k++;
      else if (q === "'" && ch === "'" && v[k + 1] === "'") k++; // '' is an escaped quote, not the end (R93-04)
      else if (ch === q) q = '';
      continue;
    }
    if ((ch === '"' || ch === "'") && opens) q = ch;
    else if (ch === '#' && k > 0 && /\s/.test(v[k - 1])) return v.slice(0, k).trimEnd();
    if (!/\s/.test(ch)) opens = ch === '[' || ch === ',';
  }
  return v;
}

function scalar(raw) {
  const v = stripComment(raw.trim());
  if (/^\*[^\s*]/.test(v)) throw new Error('alias'); // `private: *y`: the value lives elsewhere, fail closed (R89-05)
  if (v[0] === '"' || v[0] === "'") return unquote(v);
  const bare = v;
  if (bare === 'true') return true;
  if (bare === 'false') return false;
  if (bare === 'null' || bare === '~' || bare === '') return null;
  return bare;
}

function splitInline(inner) {
  const out = [];
  let cur = '';
  let q = '';
  let closed = ''; // the quote that closed on the previous character ('' inside a single-quoted item is an escape)
  let blank = true; // cur is all whitespace so far (re-trimming cur per quote was quadratic, R93-06)
  for (const ch of inner) {
    const prev = closed;
    closed = '';
    if (q) {
      cur += ch;
      if (ch === q) { q = ''; closed = ch; continue; }
    } else if ((ch === '"' || ch === "'") && (blank || (ch === "'" && prev === "'"))) {
      // A quote opens a string only at the start of an item: [o'brien, private] is two plain items.
      q = ch;
      cur += ch;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
      blank = true;
      continue;
    } else cur += ch;
    if (!/\s/.test(ch)) blank = false;
  }
  if (cur.trim()) out.push(cur);
  return out.map((s) => scalar(s)).filter((s) => s !== null && s !== '');
}

// Linear-time key/value line matcher (a single backtracking regex was quadratic on long whitespace runs).
function matchKeyLine(line) {
  const q = line.match(/^("[^"]*"|'[^']*')[ \t]*:(?:\s+(.*))?$/);
  if (q) return q;
  if (/^[\s:#]/.test(line)) return null;
  const c = line.indexOf(':');
  if (c < 1) return null;
  const after = line.slice(c + 1);
  if (after !== '' && !/^\s/.test(after)) return null;
  return [line, line.slice(0, c).trimEnd(), after.trim() === '' ? undefined : after.trim()];
}

function parseYamlSubset(block) {
  const lines = block.split(/\r?\n/);
  const data = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line) || /^\s/.test(line)) continue;
    // An explicit key (`? private\n: true`) is beyond this subset: fail closed rather than drop it (R88-02).
    if (/^\?(\s|$)/.test(line)) throw new Error('explicit key');
    const m = matchKeyLine(line);
    if (!m) continue;
    const rawKey = m[1].trim().replace(/^(?:[&!][^\s,[\]{}]*\s+)+/, ''); // `&k private:` / `!!str private:` (R89-05)
    if (/^"[^"]*\\/.test(rawKey)) throw new Error('escaped key'); // a YAML escape this subset cannot decode: fail closed
    if (rawKey === '<<') throw new Error('merge key'); // merged keys come from elsewhere: fail closed
    const key = unquote(rawKey);
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    // A trailing comment and leading node properties (`&anchor`, `!!bool`) do not change the value (R88-01/02):
    // `private: # hide\n  true` and `tags: &t\n  - private` must not read as text and publish a private note.
    const raw = (m[2] ?? '').trim();
    const rest = (/^#(\s|$)/.test(raw) ? '' : stripComment(raw)).replace( // `#ff0000` stays a value (R9-05)
      /^(?:[&!][^\s,[\]{}]*\s*)+/, '');
    if (rest === '' || /^[|>](?:[1-9][+-]?|[+-][1-9]?)?$/.test(rest)) {
      const folded = rest !== '';
      const items = [];
      const text = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const l = lines[j];
        // The last pushed piece decides: re-joining every line here was quadratic (R92-05).
        const inFlow = !folded && text.length && text[0][0] === '[' && !text[text.length - 1].endsWith(']');
        if (l.trim() && !/^\s/.test(l) && !/^#/.test(l) && !/^-\s/.test(l) && l.trim() !== '-' && !(inFlow && !matchKeyLine(l))) break; // a column-0 comment does not end the value (R89-04)
        const li = l.match(/^\s*-\s+(.*)$/);
        if (li && !folded) items.push(scalar(li[1]));
        else if (folded && /^\s/.test(l) && l.trim()) text.push(l.trim()); // block scalar: `# heading` is content (R90-04)
        else if (!folded && l.trim() && !/^\s*#/.test(l)) {
          const t = stripComment(l.trim());
          if (t) text.push(t);
        }
      }
      i = j - 1;
      if (folded) data[key] = text.join(' ');
      else if (items.length) data[key] = items;
      else if (text.length) {
        // The value on the following, indented line(s): `private:\n  true`, `tags: [\n  work,\n  private\n]` (R87-03).
        const v = text.join(' ').trim();
        if (v[0] === '[' && v.endsWith(']')) data[key] = splitInline(v.slice(1, -1));
        else if (v[0] === '[' && !v.includes(']')) throw new Error('unclosed flow list'); // fail closed: the note is bad
        else data[key] = scalar(v); // `[WIP] long text`: not a list (invalid YAML), plain text
      } else data[key] = null;
    } else if (rest[0] === '[' && !stripComment(rest).endsWith(']')) {
      // A flow list continued on indented lines (`tags: [work,\n  private]`): join until the closing bracket.
      // Pieces are joined once at the end: growing one string and re-testing it per line was quadratic (R93-06).
      const parts = [stripComment(rest)];
      let open = true;
      let j = i + 1;
      for (; j < lines.length && open; j++) {
        if (lines[j].trim() && !/^\s/.test(lines[j]) && matchKeyLine(lines[j])) break; // flow lines may sit in column 0
        if (lines[j].trim() && !/^\s*#/.test(lines[j])) { // a comment (`# old]`) never closes the list (R89-03)
          const t = stripComment(lines[j].trim());
          parts.push(t);
          open = !t.endsWith(']');
        }
      }
      if (open) throw new Error('unclosed flow list'); // fail closed: a dropped `private` would publish the note
      i = j - 1;
      const v = parts.join(' ');
      data[key] = splitInline(v.slice(1, -1));
    } else if (rest[0] === '[' && stripComment(rest).endsWith(']')) {
      data[key] = splitInline(stripComment(rest).slice(1, -1));
    } else if (rest[0] === '{') {
      data[key] = rest;
    } else {
      // A plain or quoted scalar continued on indented lines (`summary: notes about my\n  private life`) (R91-02).
      let v = rest;
      const q = v[0] === '"' || v[0] === "'" ? v[0] : '';
      let j = i + 1;
      if (q) {
        // Each line is scanned once for the closing quote and the pieces are joined once: growing one string and
        // indexing it per line was quadratic (a 1 MiB unclosed value took minutes) (R92-04, R93-06).
        let esc = false;
        const close = (p, from) => {
          for (let x = from; x < p.length; x++) {
            if (esc) { esc = false; continue; }
            const ch = p[x];
            if (q === '"' && ch === '\\') { esc = true; continue; }
            if (ch !== q) continue;
            if (q === "'" && p[x + 1] === "'") { x++; continue; } // '' is an escaped quote
            return x;
          }
          return -1;
        };
        let at = close(rest, 1);
        let tail;
        if (at >= 0) {
          v = rest.slice(0, at + 1);
          tail = rest.slice(at + 1);
        } else {
          // Inside an open quote every line is content, a column-0 one included (R92-06).
          const parts = [rest];
          for (; j < lines.length; j++) {
            const t = lines[j].trim();
            if (!t) continue;
            let chunk = ' ' + t;
            if (esc) { // an escaped line break (`"priv\` / `ate"`) joins without a space (R93-05)
              parts[parts.length - 1] = parts[parts.length - 1].slice(0, -1);
              esc = false;
              chunk = t;
            }
            at = close(chunk, 0);
            if (at >= 0) {
              parts.push(chunk.slice(0, at + 1));
              tail = chunk.slice(at + 1);
              j++;
              break;
            }
            parts.push(chunk);
          }
          if (at < 0) throw new Error('unclosed quoted scalar');
          v = parts.join('');
        }
        // After the closing quote only a spaced comment may follow: `"private"#hide` is not YAML, fail closed (R92-08).
        if (!/^(?:\s+#.*|\s*)$/.test(tail)) throw new Error('text after closing quote');
      } else {
        const parts = [v];
        for (; j < lines.length; j++) {
          const l = lines[j];
          if (l.trim() && !/^\s/.test(l)) break;
          if (!l.trim() || /^\s*#/.test(l)) continue;
          const t = stripComment(l.trim());
          if (/:(\s|$)/.test(t)) throw new Error('mapping in plain scalar'); // invalid YAML: fail closed
          parts.push(t);
        }
        v = parts.join(' ');
      }
      i = j - 1;
      data[key] = scalar(v);
    }
  }
  // Fail-closed net (R89-06): this is a YAML SUBSET, and every construct it drops can hide a privacy flag. If the block
  // mentions "private" more often than the parsed keys and values do, something was not understood: treat the note as
  // bad (hidden when hidePrivate) rather than publish it. A note that only mentions it in a comment is over-hidden.
  // Counted after foldCase, as isPrivate compares: `PRİVATE`, `prıvate` and fullwidth spellings count too (R90-05).
  const said = (foldCase(block).match(/private/g) ?? []).length;
  if (said && said > (foldCase(JSON.stringify(data)).match(/private/g) ?? []).length) throw new Error('unexplained private');
  return data;
}

/** Finds the end index (exclusive) of a balanced JSON object starting at text[0] === '{', or -1. */
function jsonObjectEnd(text) {
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < text.length && i < 200_000; i++) {
    const ch = text[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

/** Splits leading frontmatter from the body. Returns {data, rest}; data is null when none/unparseable. */
function splitFrontmatter(input) {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  try {
    const open = text.match(/^---[ \t]*\r?\n/);
    if (open) {
      const afterOpen = text.slice(open[0].length);
      const close = afterOpen.match(/(^|\n)(---|\.\.\.)[ \t]*(\r?\n|$)/);
      if (!close) return { data: null, rest: text, bad: true };
      const block = afterOpen.slice(0, close.index);
      const rest = afterOpen.slice(close.index + close[0].length);
      if (block.trim().startsWith('{')) {
        const obj = JSON.parse(block);
        return obj && typeof obj === 'object' && !Array.isArray(obj) ? { data: obj, rest } : { data: null, rest: text };
      }
      return { data: parseYamlSubset(block), rest };
    }
    if (text.startsWith('{')) {
      const end = jsonObjectEnd(text);
      if (end > 0) {
        let obj = null;
        try {
          obj = JSON.parse(text.slice(0, end));
        } catch {
          /* `{{title}} is a template`, `{foo} bar`: ordinary body text, not frontmatter.
             A block that was plainly meant as a JSON object (`{"private": true,}`) fails closed like a bad fenced block. */
          if (/^\{\s*["']/.test(text)) return { data: null, rest: text, bad: true };
        }
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) return { data: obj, rest: text.slice(end).replace(/^\r?\n/, '') };
      }
    }
  } catch {
    /* unparseable: no metadata */
    return { data: null, rest: text, bad: true };
  }
  return { data: null, rest: text };
}

/** @param {string} text @returns {object|null} */
export function parseFrontmatter(text) {
  try {
    return splitFrontmatter(String(text)).data;
  } catch {
    return null;
  }
}

const asList = (v) => {
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  if (typeof v === 'string' && v.trim()) return v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  return [];
};

// Turkish dotted/dotless i fold to plain i, as in vault-search, so 'PRİVATE' typed with a Turkish caps lock still counts.
const foldCase = (v) => v.normalize('NFKC').replace(/[İı]/g, 'i').toLowerCase();

function isPrivate(raw) {
  if (!raw || typeof raw !== 'object') return false;
  // Keys are case-insensitive, and every spelling counts (Visibility: public + visibility: private stays hidden).
  // A list counts by its items (an Obsidian list property writes `private:` + `- true`).
  const all = (name) => Object.keys(raw).filter((k) => foldCase(k) === name).flatMap((k) => (Array.isArray(raw[k]) ? raw[k].flat(Infinity) : [raw[k]]));
  const low = (v) => (typeof v === 'string' ? foldCase(v.trim()) : v);
  if (all('visibility').some((v) => low(v) === 'private')) return true;
  // Truthy spellings as the config reader takes them (true/yes/on/1): a privacy filter should fail closed.
  if (all('private').some((v) => v === true || v === 1 || ['true', 'yes', 'on', '1'].includes(low(v)))) return true;
  if (all('kulis').some((v) => low(v) === 'private')) return true;
  // Obsidian also splits a tag string on spaces (only tags: aliases keep their spaces).
  const tags = [...all('tags'), ...all('tag')].flatMap(asList).flatMap((t) => t.split(/\s+/));
  return tags.some((t) => foldCase(t.replace(/^#/, '')) === 'private');
}

// ------------------------------------------------------------------ links

function stripCode(body) {
  const kept = [];
  let fence = '';
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = '';
      continue;
    }
    if (m) {
      fence = m[1];
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n').replace(/`+[^`\n]*`+/g, ' ');
}

/** @param {string} body @returns {{target: string, kind: 'wiki'|'embed'|'md'}[]} */
export function extractLinks(body) {
  const text = stripCode(String(body));
  const out = [];
  for (const m of text.matchAll(/(!?)\[\[([^[\]\n]+?)\]\]/g)) {
    let t = m[2].split('|')[0].split('#')[0].split('^')[0].replace(/\\$/, '').trim();
    if (t) out.push({ target: nfc(t), kind: m[1] ? 'embed' : 'wiki' });
  }
  // `<...>` targets are found with cached next-'>' / next-newline positions instead of a bounded regex run: a
  // regex scan per start was quadratic on '[a](<' runs, and excluding '<' from the target (the previous fix)
  // dropped links the renderer (web/lib/md.js parseDest) still shows.
  const re = /!?\[[^[\]\n]{0,1000}\]\((?:(<)|([^)\s[]+)(?:\s+"[^"\n]{0,1000}")?\))/g;
  const tail = /(?:\s+"[^"\n]{0,1000}")?\)/y;
  const plain = /([^)\s[]+)(?:\s+"[^"\n]{0,1000}")?\)/y;
  let gt = -1;
  let nl = -1;
  let tailAt = -1; // the '>' position the tail result below belongs to
  let tailEnd = -1; // end of the matched tail, or -1 when it did not match
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let href = m[2];
    if (m[1]) {
      const pos = re.lastIndex;
      if (gt < pos) { gt = text.indexOf('>', pos); if (gt < 0) gt = Infinity; }
      if (nl < pos) { nl = text.indexOf('\n', pos); if (nl < 0) nl = Infinity; }
      // Every start before the same '>' would rerun the tail regex over the same text: remember its result.
      if (gt !== tailAt && gt < nl) { tailAt = gt; tail.lastIndex = gt + 1; tailEnd = tail.test(text) ? tail.lastIndex : -1; }
      if (gt < nl && gt - pos >= 1 && gt - pos <= 2000 && tailEnd >= 0) {
        href = text.slice(pos, gt);
        re.lastIndex = tailEnd;
      } else {
        // not an angle target: like the old regex, try the plain form starting at the '<'
        plain.lastIndex = pos - 1;
        const pm = plain.exec(text);
        if (!pm) continue;
        href = pm[1];
        re.lastIndex = plain.lastIndex;
      }
    }
    if (!href || href[0] === '#' || href.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    href = href.split('#')[0].split('?')[0];
    try {
      href = decodeURIComponent(href);
    } catch {
      /* keep raw */
    }
    if (!NOTE_EXT.has(extOf(href))) continue;
    out.push({ target: nfc(href), kind: 'md' });
  }
  return out;
}

const cmpPath = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

/**
 * Builds a lookup structure. Accepts an iterable of rel paths, an iterable of {rel|path|id, aliases}, or an
 * object {paths|notes, aliases}. A structure returned by this function is passed through unchanged.
 */
export function buildCatalog(input) {
  if (input && input.__catalog) return input;
  let items = input;
  let extraAliases = null;
  if (input && !Array.isArray(input) && !(input instanceof Set) && typeof input === 'object' && !(Symbol.iterator in input)) {
    items = input.paths ?? input.notes ?? input.files ?? [];
    extraAliases = input.aliases ?? null;
  }
  const paths = new Set();
  const byKey = new Map();
  const aliases = new Map();
  const addAlias = (alias, rel) => {
    const k = nfc(alias).toLowerCase();
    const cur = aliases.get(k);
    if (!cur || cmpPath(rel, cur) < 0) aliases.set(k, rel);
  };
  for (const it of items || []) {
    const rel = nfc(typeof it === 'string' ? it : it.rel ?? it.path ?? it.id ?? '');
    if (!rel) continue;
    paths.add(rel);
    const key = nfc(stripNoteExt(baseOf(rel))).toLowerCase();
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(rel);
    if (typeof it === 'object') for (const a of asList(it.aliases)) addAlias(a, rel);
  }
  for (const list of byKey.values()) list.sort(cmpPath);
  if (extraAliases) {
    const entries = extraAliases instanceof Map ? [...extraAliases] : Object.entries(extraAliases);
    for (const [a, rel] of entries) if (typeof rel === 'string') addAlias(a, nfc(rel));
  }
  return { __catalog: true, paths, byKey, aliases, suffix: new Map() };
}

/** Map of 'last k path segments' (lowercase, no note extension) -> first rel in candidate order. Built lazily. */
const NO_SUFFIX = new Map();
function suffixIndex(cat, k) {
  if (!cat.suffix) cat.suffix = new Map();
  // A link deeper than every note path can match nothing: without this bound each new depth in a link farm
  // (`[[x/index]]`, `[[x/x/index]]`, ...) cost a full pass over the vault.
  if (cat.maxSegs === undefined) {
    let m = 0;
    for (const rel of cat.paths) { let n = 1; for (let i = rel.indexOf('/'); i >= 0; i = rel.indexOf('/', i + 1)) n++; if (n > m) m = n; }
    cat.maxSegs = m;
  }
  if (k > cat.maxSegs) return NO_SUFFIX;
  let idx = cat.suffix.get(k);
  if (!idx) {
    idx = new Map();
    for (const list of cat.byKey.values()) {
      for (const rel of list) {
        const segs = stripNoteExt(rel).toLowerCase().split('/');
        if (segs.length < k) continue;
        const s = segs.slice(-k).join('/');
        if (!idx.has(s)) idx.set(s, rel);
      }
    }
    cat.suffix.set(k, idx);
  }
  return idx;
}

/**
 * Resolves a link target to a vault-relative path, or null.
 * @param {string} target @param {string} fromRel @param {*} catalog
 * @param {'wiki'|'embed'|'md'} [kind]
 */
export function resolveLink(target, fromRel, catalog, kind = 'wiki') {
  const cat = buildCatalog(catalog);
  let t = nfc(String(target ?? '')).trim().replace(/^\/+/, '');
  if (!t) return null;
  const hasPath = (p) => (cat.paths.has(p) ? p : cat.paths.has(p + '.md') ? p + '.md' : cat.paths.has(p + '.markdown') ? p + '.markdown' : null);
  if (kind === 'md' || t.startsWith('./') || t.startsWith('../')) {
    const dir = path.posix.dirname(nfc(fromRel || ''));
    const joined = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, t));
    if (!joined.startsWith('..')) {
      const hit = hasPath(joined);
      if (hit) return hit;
    }
    if (kind === 'md') return hasPath(path.posix.normalize(t)) ?? null;
  }
  const exact = hasPath(t);
  if (exact) return exact;
  const key = nfc(stripNoteExt(baseOf(t))).toLowerCase();
  const cands = cat.byKey.get(key);
  if (cands && cands.length) {
    if (!t.includes('/')) return cands[0];
    // Same as the first candidate whose path ends with '/' + t, through a per-catalog index of the last k
    // segments: a scan of every same-basename note per link was O(links x notes) (46 s at 20k index.md files).
    const segs = nfc(stripNoteExt(t)).toLowerCase().split('/');
    const hit = suffixIndex(cat, segs.length).get(segs.join('/'));
    if (hit) return hit;
  }
  return cat.aliases.get(t.toLowerCase()) ?? null;
}

// ------------------------------------------------------------------ vault

function titleFrom(fm, rest, rel) {
  if (fm && typeof fm.title === 'string' && fm.title.trim()) return fm.title.trim().slice(0, 200);
  let fence = '';
  for (const line of rest.split(/\r?\n/)) {
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (f && f[1][0] === fence[0]) fence = '';
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
    // Linear scan (a regex with a lazy group and trailing \s runs is quadratic on a long whitespace run). A closing
    // # run is stripped only when a space precedes it ("# C#" keeps its #).
    const h = /^#\s+/.exec(line);
    if (h) {
      let t = line.slice(h[0].length).trimEnd();
      let k = t.length;
      while (k > 0 && t[k - 1] === '#') k--;
      if (k > 0 && k < t.length && /\s/.test(t[k - 1])) t = t.slice(0, k).trimEnd();
      if (t) return t.slice(0, 200);
    }
  }
  return stripNoteExt(baseOf(rel));
}

async function pool(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(workers);
}

const clip = (s, n) => (s.length > n ? s.slice(0, n) : s);

export function createVault({ root, fs = realFsSubset, hidePrivate = false, maxFiles = 20000, maxDepth = 12 } = {}) {
  let rev = 0;
  let rootReal = null;
  /** Parsed note cache: rel -> {abs, size, mtimeMs, title, links, aliases, private} */
  const parsed = new Map();
  /** Last walk: rel -> {abs, kind, size, mtimeMs}. */
  let files = new Map();
  let snapshot = null;
  let building = null;
  let dirty = true;
  let truncated = false;
  let textChars = 0; // body characters held for content search (counted twice: original + folded)

  function dropParsed(rel) {
    const e = parsed.get(rel);
    if (e && typeof e.text === 'string') textChars -= e.text.length * 2;
    parsed.delete(rel);
  }

  async function realRoot() {
    if (rootReal === null) rootReal = await fs.realpath(root);
    return rootReal;
  }

  async function safeResolve(rel) {
    if (typeof rel !== 'string' || !rel || rel.length > 1024) throw new VaultError('bad_path');
    const n = nfc(rel);
    const checkSegments = (s) => {
      if (s.includes('\0') || s.includes('\\') || s.startsWith('/') || /^[a-zA-Z]:/.test(s)) return false;
      return s.split('/').every((seg) => seg !== '' && !seg.startsWith('.'));
    };
    if (!checkSegments(n)) throw new VaultError('bad_path');
    let decoded = n;
    try {
      decoded = decodeURIComponent(n);
    } catch {
      /* not encoded */
    }
    if (decoded !== n && !checkSegments(decoded)) throw new VaultError('bad_path');
    const ext = extOf(n);
    const kind = NOTE_EXT.has(ext) ? 'note' : IMAGE_TYPES[ext] ? 'image' : null;
    if (!kind) throw new VaultError('bad_path');
    const base = await realRoot().catch(() => null);
    if (!base) throw new VaultError('not_found');
    const known = files.get(n);
    // Without an index walk the on-disk name may be NFD (macOS) while the request is NFC: try both forms.
    const cands = known ? [known.abs] : [...new Set([n, n.normalize('NFD'), rel])].map((x) => path.join(root, ...x.split('/')));
    let real = null;
    for (const abs of cands) {
      try {
        real = await fs.realpath(abs);
        break;
      } catch {
        /* try the next form */
      }
    }
    if (real === null) throw new VaultError('not_found');
    if (real !== base && !real.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) throw new VaultError('bad_path');
    // The target, not only the requested name, must be of the requested kind: an image-named symlink to a note would
    // otherwise serve the note's text (private or not) through /api/vault/file.
    const rk = NOTE_EXT.has(extOf(real)) ? 'note' : IMAGE_TYPES[extOf(real)] ? 'image' : null;
    if (rk !== kind) throw new VaultError('bad_path');
    const inside = path.relative(base, real).split(path.sep);
    if (inside.some((seg) => seg.startsWith('.'))) throw new VaultError('bad_path');
    let st;
    try {
      st = await fs.lstat(real);
    } catch {
      throw new VaultError('not_found');
    }
    if (!st.isFile()) throw new VaultError('bad_path');
    if (st.size > (kind === 'note' ? MAX_NOTE_BYTES : MAX_IMAGE_BYTES)) throw new VaultError('too_large');
    return { abs: real, rel: n, kind, size: st.size, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino };
  }

  /** Read the file safeResolve checked, not whatever the path names by now: a directory or the file swapped for a
   * symlink after the check must not lead outside the vault (or past the size cap). Falls back to a plain read only
   * for an injected fs without open(). */
  async function readChecked(info) {
    const cap = info.kind === 'note' ? MAX_NOTE_BYTES : MAX_IMAGE_BYTES;
    if (typeof fs.open !== 'function') return fs.readFile(info.abs);
    // O_NONBLOCK: a FIFO swapped in after the check must not block a threadpool thread in open().
    const fh = await fs.open(info.abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
    try {
      const st = await fh.stat();
      if (!st.isFile() || (info.ino !== undefined && (st.ino !== info.ino || st.dev !== info.dev))) throw new VaultError('not_found');
      if (st.size > cap) throw new VaultError('too_large');
      const buf = Buffer.alloc(st.size);
      let off = 0;
      while (off < buf.length) {
        const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
        if (!bytesRead) break;
        off += bytesRead;
      }
      return off === buf.length ? buf : buf.subarray(0, off);
    } finally {
      await fh.close().catch(() => {});
    }
  }

  async function walk() {
    const found = new Map();
    let trunc = false;
    let queue = [{ abs: root, rel: '', depth: 0 }];
    let count = 0;
    // Entries of any kind count toward a listing budget, so a vault holding node_modules or a build tree cannot
    // make every rebuild read 100k+ unrelated files; once the note cap is hit, no further directory is listed.
    let listed = 0;
    const maxListed = Math.max(1000, maxFiles * 10);
    while (queue.length) {
      // Past the note cap the walk goes on only until a note is actually skipped (that sets `trunc`), so a cap
      // reached exactly is not reported as truncated; the listing budget bounds it either way and can hide notes
      // in the folders not listed, so it marks the walk truncated.
      if (count >= maxFiles && trunc) break;
      if (listed >= maxListed) { trunc = true; break; }
      const batch = queue.splice(0, WALK_CONCURRENCY);
      const nextDirs = [];
      await Promise.all(batch.map(async (dir) => {
        let entries;
        try {
          entries = await fs.readdir(dir.abs, { withFileTypes: true });
        } catch {
          return;
        }
        listed += entries.length;
        for (const e of entries) {
          const name = e.name;
          if (name.startsWith('.') || name === 'node_modules') continue;
          const rel = dir.rel ? `${dir.rel}/${nfc(name)}` : nfc(name);
          const abs = path.join(dir.abs, name);
          if (e.isSymbolicLink()) {
            const ext = extOf(name);
            if (!NOTE_EXT.has(ext) && !IMAGE_TYPES[ext]) continue;
            let st;
            try {
              st = await fs.stat(abs);
            } catch {
              continue;
            }
            if (!st.isFile()) continue; // directory symlinks are never followed
            // A file symlink whose real target leaves the vault is not listed (reading it is blocked anyway).
            try {
              const base = await realRoot();
              const real = await fs.realpath(abs);
              if (real !== base && !real.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) continue;
              // Same rule as safeResolve: a symlink whose target is of another kind (todo.md -> todo.txt,
              // pic.png -> note.md) can never be read, so it is not listed either.
              const rk = NOTE_EXT.has(extOf(real)) ? 'note' : IMAGE_TYPES[extOf(real)] ? 'image' : null;
              if (rk !== (NOTE_EXT.has(ext) ? 'note' : 'image')) continue;
            } catch {
              continue;
            }
          } else if (e.isDirectory()) {
            if (dir.depth + 1 > maxDepth) trunc = true;
            else nextDirs.push({ abs, rel, depth: dir.depth + 1 });
            continue;
          } else if (!e.isFile()) continue;
          const ext = extOf(name);
          const kind = NOTE_EXT.has(ext) ? 'note' : IMAGE_TYPES[ext] ? 'image' : null;
          if (!kind) continue;
          if (count >= maxFiles) {
            trunc = true;
            continue;
          }
          count++;
          found.set(rel, { abs, kind });
        }
      }));
      queue = nextDirs.concat(queue);
    }
    return { found, trunc };
  }

  async function parseNote(rel, f) {
    let st;
    try {
      st = await fs.stat(f.abs);
    } catch {
      return null;
    }
    const cached = parsed.get(rel);
    // A note that missed the search budget is parsed again once room has been freed (deleted/shrunk notes).
    const starvedFits = cached?.starved && textChars + cached.starved * 2 <= SEARCH_BUDGET_CHARS; // starved = the body length it needs
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.abs === f.abs && !cached.retry && !starvedFits) return cached;
    if (cached) dropParsed(rel);
    const entry = { abs: f.abs, size: st.size, mtimeMs: st.mtimeMs, birthMs: st.birthtimeMs, title: stripNoteExt(baseOf(rel)), links: [], aliases: [], private: true, text: null, fold: null }; // fail closed until privacy is determined
    if (st.size <= MAX_NOTE_BYTES) {
      try {
        const info = await safeResolve(rel);
        let text;
        try {
          text = (await readChecked(info)).toString('utf8');
        } catch (e) {
          entry.retry = true; // transient (EMFILE, EBUSY): hidden for now, read again on the next scan
          throw e;
        }
        const { data, rest, bad } = splitFrontmatter(text);
        entry.title = titleFrom(data, rest, rel);
        entry.aliases = data ? [...asList(data.aliases), ...asList(data.alias)].slice(0, 20) : [];
        entry.private = bad === true || isPrivate(data);
        entry.links = extractLinks(rest);
        const body = clip(rest.normalize('NFC'), SEARCH_NOTE_CHARS);
        if (textChars + body.length * 2 <= SEARCH_BUDGET_CHARS) {
          entry.text = body;
          entry.fold = foldText(body);
          textChars += body.length * 2;
        } else entry.starved = Math.max(1, body.length);
      } catch {
        /* unreadable or escaping note: keep a bare entry */
      }
    }
    parsed.set(rel, entry);
    return entry;
  }

  async function build() {
    const { found, trunc } = await walk();
    files = new Map([...found].map(([rel, f]) => [rel, { ...f }]));
    const noteRels = [...found].filter(([, f]) => f.kind === 'note').map(([rel]) => rel).sort(cmpPath);
    for (const rel of [...parsed.keys()]) if (!found.has(rel)) dropParsed(rel);
    await pool(noteRels, PARSE_CONCURRENCY, async (rel) => {
      await parseNote(rel, found.get(rel));
    });
    let hidden = 0;
    const hiddenNames = new Set();
    const visible = [];
    for (const rel of noteRels) {
      const e = parsed.get(rel);
      if (!e) continue;
      if (hidePrivate && e.private) {
        hidden++;
        hiddenNames.add(baseOf(rel).toLowerCase());
      } else visible.push(rel);
    }
    const images = [...found].filter(([, f]) => f.kind === 'image').map(([rel]) => rel).sort(cmpPath);
    const catalog = buildCatalog([...visible.map((rel) => ({ rel, aliases: parsed.get(rel).aliases })), ...images]);
    const sorted = [...visible].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const visibleSet = new Set(sorted);
    const idx = new Map(sorted.map((rel, i) => [rel, i]));
    const fwd = new Map();
    const back = new Map();
    const pairs = new Set();
    const edges = [];
    for (const rel of sorted) {
      const targets = new Set();
      for (const l of parsed.get(rel).links) {
        const hit = resolveLink(l.target, rel, catalog, l.kind);
        if (hit && idx.has(hit) && hit !== rel) targets.add(hit);
      }
      fwd.set(rel, [...targets].sort());
      for (const t of targets) {
        if (!back.has(t)) back.set(t, []);
        back.get(t).push(rel);
        const i = idx.get(rel);
        const j = idx.get(t);
        const key = `${i}:${j}`;
        if (!pairs.has(key)) {
          pairs.add(key);
          edges.push([i, j]);
        }
      }
    }
    const degree = new Array(sorted.length).fill(0);
    for (const [i, j] of edges) {
      degree[i]++;
      degree[j]++;
    }
    const groups = [];
    const groupOf = new Map();
    const nodes = sorted.map((rel, i) => {
      const top = rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : ROOT_GROUP;
      if (!groupOf.has(top)) {
        groupOf.set(top, groups.length);
        groups.push(top);
      }
      const node = { id: rel, t: parsed.get(rel).title, g: groupOf.get(top), d: degree[i] };
      // m = last change, c = first seen on disk (file birth time when the filesystem has one, else m).
      // The client uses them to flash freshly written notes and to replay how the vault grew.
      const m = Math.round(parsed.get(rel).mtimeMs);
      if (Number.isFinite(m) && m > 0) {
        const b = Math.round(parsed.get(rel).birthMs);
        node.m = m;
        node.c = Number.isFinite(b) && b > 0 && b < m ? b : m;
      }
      // Aliases let the client resolve [[alias]] links exactly like the server does.
      const al = parsed.get(rel).aliases.filter((x) => typeof x === 'string' && x).slice(0, 20);
      if (al.length) node.a = al;
      return node;
    });
    // Folder tree: only folders that hold a visible note or image.
    const treeRoot = { name: path.basename(root), path: '', dirs: [], notes: [], images: [] };
    const dirMap = new Map([['', treeRoot]]);
    const dirFor = (dirRel) => {
      if (dirMap.has(dirRel)) return dirMap.get(dirRel);
      const parent = dirFor(dirRel.includes('/') ? dirRel.slice(0, dirRel.lastIndexOf('/')) : '');
      const d = { name: baseOf(dirRel), path: dirRel, dirs: [], notes: [], images: [] };
      parent.dirs.push(d);
      dirMap.set(dirRel, d);
      return d;
    };
    for (const rel of sorted) dirFor(rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '').notes.push(rel);
    for (const rel of images) dirFor(rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '').images.push(rel);
    for (const d of dirMap.values()) d.dirs.sort((a, b) => a.name.localeCompare(b.name));
    truncated = trunc;
    return {
      tree: treeRoot, nodes, groups, edges, fwd, back, hidden, hiddenNames, images: images.length, visibleSet,
      folders: dirMap.size - 1, truncated: trunc,
    };
  }

  async function ensure() {
    for (;;) {
      if (snapshot && !dirty) return snapshot;
      if (!building) {
        dirty = false;
        building = build().then((s) => { snapshot = s; return s; }).finally(() => { building = null; });
      }
      const s = await building;
      if (!dirty) return s;
    }
  }

  function invalidate(what) {
    if (what === 'rescan' || what == null) {
      // Entries stay cached; a changed mtime+size triggers a re-parse on the next build.
    } else {
      // One pass over the parsed entries, each checked against the changed set by its own ancestors
      // (O(notes x depth), not O(paths x notes): a burst of paths used to block the event loop for seconds).
      const changed = what instanceof Set ? what : new Set(what);
      if (changed.size) {
        for (const [rel, e] of [...parsed]) {
          for (let a = e.abs, prev = null; a && a !== prev; prev = a, a = path.dirname(a)) {
            if (changed.has(a)) { dropParsed(rel); break; }
          }
        }
      }
    }
    dirty = true;
    return ++rev;
  }

  const FM_MAX_KEYS = 30;
  function scalarsOf(fm) {
    const out = {};
    if (!fm) return out;
    let n = 0;
    for (const [k, v] of Object.entries(fm)) {
      if (n >= FM_MAX_KEYS) break;
      let val = v;
      if (Array.isArray(v)) val = v.filter((x) => ['string', 'number', 'boolean'].includes(typeof x)).join(', ');
      if (typeof val === 'string') val = clip(val, 200);
      else if (typeof val !== 'number' && typeof val !== 'boolean') continue;
      out[clip(k, 60)] = val;
      n++;
    }
    return out;
  }

  return {
    get rev() { return rev; },
    /** Whether private notes are hidden: callers only need to fail closed on unknown paths when they are. */
    get hidesPrivate() { return !!hidePrivate; },
    safeResolve,
    invalidate,
    async status() {
      const s = await ensure();
      return {
        connected: true,
        rootName: path.basename(root),
        counts: { notes: s.nodes.length, images: s.images, folders: s.folders, edges: s.edges.length },
        hidden: s.hidden,
        truncated: s.truncated,
        rev,
      };
    },
    /**
     * For callers that must decide whether an edited path may be named (app.js drawer): the visible note ids, the
     * lower-case basenames of hidden (private) notes, and whether the walk was truncated (then a private note may be in
     * neither set, so callers fail closed). Never sent in a payload.
     */
    async privacyView() {
      const s = await ensure();
      return { ids: s.visibleSet, hiddenNames: s.hiddenNames, truncated: !!s.truncated };
    },
    async index() {
      const s = await ensure();
      return { tree: s.tree, nodes: s.nodes, groups: s.groups, edges: s.edges, truncated: s.truncated, rev };
    },
    async note(rel) {
      const info = await safeResolve(rel);
      if (info.kind !== 'note') throw new VaultError('bad_path');
      let text;
      try {
        text = (await readChecked(info)).toString('utf8');
      } catch (e) {
        throw e instanceof VaultError ? e : new VaultError('not_found');
      }
      const { data, rest, bad } = splitFrontmatter(text);
      if (hidePrivate && (bad || isPrivate(data))) throw new VaultError('not_found');
      const s = await ensure();
      return {
        path: info.rel,
        title: titleFrom(data, rest, info.rel),
        frontmatter: scalarsOf(data),
        body: rest,
        links: s.fwd.get(info.rel) ?? [],
        backlinks: s.back.get(info.rel) ?? [],
      };
    },
    /** Content search over visible notes; see vault-search.js for matching, ranking and bounds. */
    async search(q, { limit } = {}) {
      const s = await ensure();
      let partial = 0;
      const notes = [];
      for (const nd of s.nodes) {
        const e = parsed.get(nd.id);
        if (!e) continue;
        // During a rebuild the old snapshot is served while parsed entries already hold the new bodies: a note made
        // private since the snapshot must not show its new text.
        if (hidePrivate && e.private) continue;
        if (typeof e.fold !== 'string') partial++;
        notes.push({ id: nd.id, title: nd.t, text: e.text, fold: e.fold, mtimeMs: e.mtimeMs });
      }
      const r = searchNotes(notes, q, { limit });
      return { ...r, partial, rev };
    },
    /** Absolute spellings of a visible note (server-side joins only; never put these in a response). */
    async locate(rel) {
      const info = await safeResolve(rel);
      if (info.kind !== 'note') throw new VaultError('bad_path');
      const s = await ensure();
      if (!s.visibleSet.has(info.rel) || (hidePrivate && (parsed.get(info.rel)?.private ?? true))) throw new VaultError('not_found');
      const segs = info.rel.split('/');
      const out = new Set([path.join(root, ...segs), path.join(root, ...info.rel.normalize('NFD').split('/')), info.abs]);
      const known = files.get(info.rel);
      if (known) out.add(known.abs);
      if (rootReal) out.add(path.join(rootReal, ...segs));
      return [...out];
    },
    async file(rel) {
      const info = await safeResolve(rel);
      if (info.kind !== 'image') throw new VaultError('bad_path');
      let bytes;
      try {
        bytes = await readChecked(info);
      } catch (e) {
        throw e instanceof VaultError ? e : new VaultError('not_found');
      }
      return { bytes, type: IMAGE_TYPES[extOf(info.rel)] };
    },
  };
}
