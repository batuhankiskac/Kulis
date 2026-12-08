// lib/md.js - small, safe Markdown parser and DOM renderer for the Brain view.
// Invariants: pure parse (no DOM); render builds nodes only with createElement, createTextNode and
// textContent, plus setAttribute for href/src/rel/target/alt/class. Note text is never parsed as HTML:
// raw tags stay literal text. Only http(s) and mailto links are external; any other scheme becomes
// inert text. Images load only from the local vault file endpoint (via imageSrc); remote images do not load.
// Side effects: none.

const MAX_DEPTH = 8;
const IMG_EXT = /\.(png|jpe?g|gif|webp)$/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const ESCAPABLE = /[\\`*_{}[\]()#+\-.!|~<>]/;
const isAlnum = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

// ---------------------------------------------------------------- inline

// Bound every look-ahead so a crafted note cannot make inline parsing quadratic.
const MAX_SPAN = 2000;
/**
 * End of a wikilink/embed body starting at `i` (index of its closing ]]), or -1. One forward scan that stops at a
 * line break, a nested [[ or (before the | alias) a lone ], so a stray [[ never swallows following text and every
 * [[ is scanned at most up to the next [[ (linear overall). A ] inside the alias is allowed.
 */
function wikiEnd(s, i) {
  let bar = false;
  for (let k = i, end = Math.min(s.length, i + MAX_SPAN); k < end; k++) {
    const ch = s[k];
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '[' && s[k + 1] === '[') return -1;
    if (ch === '|') bar = true;
    else if (ch === ']') {
      if (s[k + 1] === ']') return k;
      if (!bar) return -1;
    }
  }
  return -1;
}

/**
 * Matching close for every open bracket of `s`, in ONE pass (stack, backslash aware): the same partner a
 * forward depth scan from the open would find, so a run of near-misses costs O(n) in total, not O(n * span).
 */
function pairsOf(s, open, close) {
  const out = new Map();
  const stack = [];
  for (let j = 0; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') { j++; continue; }
    if (c === open) stack.push(j);
    else if (c === close && stack.length) out.set(stack.pop(), j);
  }
  return out;
}

function findBracketEnd(i, pairs) {
  // s[i] === '['; the matching ']' inside the window, or -1.
  const j = pairs.get(i);
  return j !== undefined && j < i + MAX_SPAN ? j : -1;
}

function parseDest(s, i, pairs) {
  // s[i] === '('; returns {href, end} (end = index after ')') or null.
  const j = pairs.get(i);
  if (j === undefined || j >= i + MAX_SPAN) return null;
  let raw = s.slice(i + 1, j).trim();
  if (raw.startsWith('<')) { const e = raw.indexOf('>'); if (e > 0) raw = raw.slice(1, e); }
  else {
    // Strip an optional quoted title; otherwise keep the whole text (spaces in paths are tolerated).
    const t = /\s+("[^"]*"|'[^']*')$/.exec(raw);
    if (t) raw = raw.slice(0, t.index).trim();
  }
  return { href: raw, end: j + 1 };
}

function parseInline(s, depth = 0) {
  const out = [];
  let buf = '';
  const flush = () => { if (buf) { out.push({ t: 'text', v: buf }); buf = ''; } };
  const n = s.length;
  let i = 0;
  // Once a search for a closing marker finds nothing, no later start can find one either: remember that.
  const miss = new Set();
  let brackets = null, parens = null; // computed on first use
  const find = (m, from) => {
    if (miss.has(m)) return -1;
    const j = s.indexOf(m, from);
    if (j < 0) miss.add(m);
    return j;
  };
  // A code span closes at the next backtick run of the same length (CommonMark). Runs are indexed once per string:
  // looking each opener's fence up with indexOf rescanned the text per distinct length (1 MiB: ~50 s) (R94-02).
  let runs = null;
  const closeRun = (k, from) => {
    if (!runs) {
      runs = new Map();
      for (let x = 0; x < n;) {
        if (s[x] !== '`') { x++; continue; }
        let y = x;
        while (s[y] === '`') y++;
        let r = runs.get(y - x);
        if (!r) runs.set(y - x, (r = { pos: [], at: 0 }));
        r.pos.push(x);
        x = y;
      }
    }
    const r = runs.get(k);
    if (!r) return -1;
    while (r.at < r.pos.length && r.pos[r.at] < from) r.at++;
    return r.at < r.pos.length ? r.pos[r.at] : -1;
  };
  while (i < n) {
    const c = s[i];
    if (c === '\\' && i + 1 < n && ESCAPABLE.test(s[i + 1])) { buf += s[i + 1]; i += 2; continue; }
    if (c === '`') {
      let k = 1; while (s[i + k] === '`') k++;
      const fence = '`'.repeat(k);
      const close = closeRun(k, i + k);
      if (close > i + k) { flush(); out.push({ t: 'code', v: s.slice(i + k, close).replace(/^ (.*) $/, '$1') }); i = close + k; continue; }
      buf += fence; i += k; continue;
    }
    if (c === '!' && s[i + 1] === '[' && s[i + 2] === '[') {
      const j = wikiEnd(s, i + 3);
      if (j > i + 3) { flush(); out.push({ t: 'embed', target: s.slice(i + 3, j).split('|')[0].trim() }); i = j + 2; continue; }
    }
    if (c === '[' && s[i + 1] === '[') {
      const j = wikiEnd(s, i + 2);
      if (j > i + 2) {
        const inner = s.slice(i + 2, j);
        const bar = inner.indexOf('|');
        const target = (bar < 0 ? inner : inner.slice(0, bar)).trim();
        const alias = bar < 0 ? '' : inner.slice(bar + 1).trim();
        flush(); out.push({ t: 'wiki', target, alias }); i = j + 2; continue;
      }
    }
    if ((c === '!' && s[i + 1] === '[') || c === '[') {
      const isImg = c === '!';
      const open = isImg ? i + 1 : i;
      const close = findBracketEnd(open, brackets ??= pairsOf(s, '[', ']'));
      if (close > 0 && s[close + 1] === '(') {
        const dest = parseDest(s, close + 1, parens ??= pairsOf(s, '(', ')'));
        if (dest) {
          const label = s.slice(open + 1, close);
          flush();
          if (isImg) out.push({ t: 'image', alt: label, src: dest.href });
          else out.push({ t: 'link', href: dest.href, children: depth < 6 ? parseInline(label, depth + 1) : [{ t: 'text', v: label }] });
          i = dest.end; continue;
        }
      }
    }
    if (depth < 6) {
      if ((c === '*' || c === '_') && s[i + 1] === c) {
        const m = c + c;
        const j = find(m, i + 2);
        if (j > i + 2 && !/\s/.test(s[i + 2])) { flush(); out.push({ t: 'strong', children: parseInline(s.slice(i + 2, j), depth + 1) }); i = j + 2; continue; }
      }
      if (c === '~' && s[i + 1] === '~') {
        const j = find('~~', i + 2);
        if (j > i + 2) { flush(); out.push({ t: 'del', children: parseInline(s.slice(i + 2, j), depth + 1) }); i = j + 2; continue; }
      }
      if ((c === '*' || c === '_') && s[i + 1] !== c && s[i + 1] !== undefined && !/\s/.test(s[i + 1])) {
        if ((c === '*' || !isAlnum(s[i - 1])) && !miss.has('em' + c)) {
          let j = i + 1;
          for (; j < n; j++) {
            if (s[j] === '\\') { j++; continue; }
            if (s[j] === c && s[j + 1] !== c && s[j - 1] !== c && !/\s/.test(s[j - 1]) && (c === '*' || !isAlnum(s[j + 1]))) break;
          }
          if (j >= n) miss.add('em' + c);
          if (j < n && j > i + 1) { flush(); out.push({ t: 'em', children: parseInline(s.slice(i + 1, j), depth + 1) }); i = j + 1; continue; }
        }
      }
    }
    buf += c; i++;
  }
  flush();
  return out;
}

// ---------------------------------------------------------------- blocks

const RE_FENCE_RAW = /^\s{0,3}(`{3,}|~{3,})\s*([^`\s]*)(.*)$/;
// A backtick fence's info string may not contain backticks (CommonMark): "```x``` text" is an inline span.
const fenceOf = (l) => { const m = RE_FENCE_RAW.exec(l); return m && !(m[1][0] === '`' && m[3].includes('`')) ? m : null; };
const RE_FENCE = { test: (l) => fenceOf(l) !== null, exec: fenceOf };
const RE_HEAD_OPEN = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
// Linear heading parser: no backtracking on long whitespace runs.
function parseHeading(line) {
  const m = RE_HEAD_OPEN.exec(line);
  if (!m) return null;
  let rest = line.slice(m[0].length).trim();
  let e = rest.length;
  while (e > 0 && rest[e - 1] === '#') e--;
  if (e < rest.length && (e === 0 || rest[e - 1] === ' ' || rest[e - 1] === '\t')) rest = rest.slice(0, e).trim();
  return [line, m[1], rest];
}
const RE_HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const isHr = (l) => l.length <= 200 && RE_HR.test(l);
const RE_LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const RE_QUOTE = /^\s{0,3}>\s?(.*)$/;
const RE_TDELIM = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function splitRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\' && t[i + 1] === '|') { cur += '|'; i++; } else if (t[i] === '|') { cells.push(cur.trim()); cur = ''; } else cur += t[i];
  }
  cells.push(cur.trim());
  return cells;
}

const startsBlock = (l) => RE_FENCE.test(l) || parseHeading(l) || isHr(l) || RE_QUOTE.test(l) || RE_LIST.test(l);

function stripFrontmatter(lines) {
  if (lines[0]?.trim() !== '---') return lines;
  for (let i = 1; i < Math.min(lines.length, 400); i++) if (lines[i].trim() === '---' || lines[i].trim() === '...') return lines.slice(i + 1);
  return lines;
}

function parseBlocks(lines, depth) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const f = RE_FENCE.exec(line);
    if (f) {
      const mark = f[1];
      const body = [];
      i++;
      while (i < lines.length) {
        const m = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(lines[i]);
        if (m && m[1][0] === mark[0] && m[1].length >= mark.length) { i++; break; }
        body.push(lines[i]); i++;
      }
      blocks.push({ type: 'code', lang: f[2] ?? '', text: body.join('\n') });
      continue;
    }
    const h = parseHeading(line);
    if (h) { blocks.push({ type: 'heading', level: h[1].length, inline: parseInline(h[2]) }); i++; continue; }
    if (isHr(line)) { blocks.push({ type: 'hr' }); i++; continue; }
    if (RE_QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && RE_QUOTE.test(lines[i])) { inner.push(RE_QUOTE.exec(lines[i])[1]); i++; }
      blocks.push({ type: 'quote', blocks: depth < MAX_DEPTH ? parseBlocks(inner, depth + 1) : [{ type: 'para', inline: [{ t: 'text', v: inner.join(' ') }] }] });
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].length <= MAX_SPAN && RE_TDELIM.test(lines[i + 1]) && lines[i + 1].includes('-') && lines[i + 1].includes('|')) {
      const head = splitRow(line).map((c) => parseInline(c));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) { rows.push(splitRow(lines[i]).map((c) => parseInline(c))); i++; }
      blocks.push({ type: 'table', head, rows });
      continue;
    }
    const li = RE_LIST.exec(line);
    if (li) {
      const base = li[1].replace(/\t/g, '    ').length;
      const ordered = /\d/.test(li[2]);
      const items = [];
      while (i < lines.length) {
        const m = RE_LIST.exec(lines[i]);
        if (!m) break;
        const ind = m[1].replace(/\t/g, '    ').length;
        if (ind !== base && !(ind < base + 2 && ind >= base)) break;
        if (/\d/.test(m[2]) !== ordered) break;
        let first = m[3];
        let task = null;
        const t = /^\[([ xX])\]\s+(.*)$/.exec(first);
        if (t) { task = t[1] !== ' '; first = t[2]; }
        const childLines = [];
        let nextNb = -1;
        i++;
        while (i < lines.length) {
          const l = lines[i];
          if (!l.trim()) {
            // A blank line continues the item only when the next non-blank line is indented deeper.
            // nextNb caches the end of this blank run: re-scanning it from every blank line is quadratic.
            if (nextNb <= i) { nextNb = i + 1; while (nextNb < lines.length && !lines[nextNb].trim()) nextNb++; }
            const j = nextNb;
            if (j < lines.length && lines[j].replace(/\t/g, '    ').search(/\S/) > base) { childLines.push(''); i++; continue; }
            break;
          }
          const lind = l.replace(/\t/g, '    ').search(/\S/);
          // A list line indented less than two columns past this item's marker is a sibling, not a child.
          if (lind > base + 1 || (lind > base && !RE_LIST.test(l))) { childLines.push(l.replace(/\t/g, '    ').slice(Math.min(lind, base + 2))); i++; continue; }
          if (RE_LIST.test(l) || startsBlock(l)) break;
          childLines.push(l.trim()); i++; // lazy continuation
        }
        // Past MAX_DEPTH the children are kept as plain text (as quotes do), never dropped.
        const kids = !childLines.length ? [] : depth < MAX_DEPTH ? parseBlocks(childLines, depth + 1)
          : [{ type: 'para', inline: [{ t: 'text', v: childLines.map((x) => x.trim()).filter(Boolean).join(' ') }] }];
        items.push({ task, inline: parseInline(first), children: kids });
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) { para.push(lines[i].trim()); i++; }
    blocks.push({ type: 'para', inline: parseInline(para.join(' ')) });
  }
  return blocks;
}

/** Parse Markdown text into a block tree. Pure; never throws on odd input. */
export function parse(text) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  try { return parseBlocks(stripFrontmatter(src), 0); } catch { return [{ type: 'para', inline: [{ t: 'text', v: String(text ?? '') }] }]; }
}

// ---------------------------------------------------------------- render

function normalizePath(p) {
  const out = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (!out.length) return null; out.pop(); } else out.push(seg);
  }
  return out.length ? out.join('/') : null;
}

function resolveRel(href, base) {
  let p = href;
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  p = p.split('#')[0].split('?')[0];
  if (!p) return null;
  if (p.startsWith('/')) return normalizePath(p);
  const dir = base ? base.split('/').slice(0, -1).join('/') : '';
  return normalizePath(dir ? `${dir}/${p}` : p);
}

const defaultLink = (target) => '#brain/' + encodeURIComponent(target);
const defaultImage = (rel) => '/api/vault/file?path=' + encodeURIComponent(rel);

/**
 * Render a parsed tree into a DocumentFragment.
 * opts: linkFor(target, kind) -> hash|null, imageSrc(rel) -> url|null, base (rel path of the open note).
 */
export function render(tree, doc = document, opts = {}) {
  const linkFor = opts.linkFor ?? defaultLink;
  const imageSrc = opts.imageSrc ?? defaultImage;
  const base = opts.base ?? '';
  const mk = (tag, cls) => { const e = doc.createElement(tag); if (cls) e.setAttribute('class', cls); return e; };
  const text = (s) => doc.createTextNode(String(s));

  function inline(nodes, parent) {
    for (const nd of nodes) {
      switch (nd.t) {
        case 'text': parent.appendChild(text(nd.v)); break;
        case 'code': { const e = mk('code'); e.textContent = nd.v; parent.appendChild(e); break; }
        case 'strong': { const e = mk('strong'); inline(nd.children, e); parent.appendChild(e); break; }
        case 'em': { const e = mk('em'); inline(nd.children, e); parent.appendChild(e); break; }
        case 'del': { const e = mk('del'); inline(nd.children, e); parent.appendChild(e); break; }
        case 'wiki': {
          const label = nd.alias || nd.target;
          const hash = nd.target ? linkFor(nd.target.split('#')[0].trim() || nd.target, 'wiki') : null;
          if (hash) { const a = mk('a', 'wikilink'); a.setAttribute('href', hash); a.textContent = label; parent.appendChild(a); }
          else { const sp = mk('span', 'wikilink missing'); sp.textContent = label; parent.appendChild(sp); }
          break;
        }
        case 'embed': {
          if (IMG_EXT.test(nd.target)) {
            const src = imageSrc(nd.target, 'embed');
            if (src) { const im = mk('img', 'md-img'); im.setAttribute('src', src); im.setAttribute('alt', nd.target); parent.appendChild(im); break; }
            parent.appendChild(text(nd.target));
            break;
          }
          const hash = linkFor(nd.target.split('#')[0].trim() || nd.target, 'wiki');
          if (hash) { const a = mk('a', 'wikilink embed'); a.setAttribute('href', hash); a.textContent = nd.target; parent.appendChild(a); }
          else { const sp = mk('span', 'wikilink missing'); sp.textContent = nd.target; parent.appendChild(sp); }
          break;
        }
        case 'image': {
          if (!nd.src || SCHEME.test(nd.src) || nd.src.startsWith('//')) { parent.appendChild(text(nd.alt || '')); break; }
          const rel = resolveRel(nd.src, base);
          const src = rel && IMG_EXT.test(rel) ? imageSrc(rel, 'image') : null;
          if (!src) { parent.appendChild(text(nd.alt || '')); break; }
          const im = mk('img', 'md-img'); im.setAttribute('src', src); im.setAttribute('alt', nd.alt || ''); parent.appendChild(im);
          break;
        }
        case 'link': {
          const href = nd.href ?? '';
          const m = SCHEME.exec(href);
          if (m) {
            const scheme = m[0].toLowerCase();
            if (scheme === 'http:' || scheme === 'https:' || scheme === 'mailto:') {
              const a = mk('a', 'ext'); a.setAttribute('href', href); a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener');
              inline(nd.children, a); parent.appendChild(a);
            } else inline(nd.children, parent); // inert: label only
            break;
          }
          if (href.startsWith('//')) { inline(nd.children, parent); break; }
          if (href.startsWith('#')) { inline(nd.children, parent); break; }
          const rel = resolveRel(href, base);
          const hash = rel && /\.(md|markdown)$/i.test(rel) ? linkFor(rel, 'md') : null;
          if (hash) { const a = mk('a', 'wikilink'); a.setAttribute('href', hash); inline(nd.children, a); parent.appendChild(a); }
          else inline(nd.children, parent);
          break;
        }
        default: break;
      }
    }
  }

  function blocks(list, parent) {
    for (const b of list) {
      switch (b.type) {
        case 'heading': { const e = mk('h' + Math.min(6, Math.max(1, b.level))); inline(b.inline, e); parent.appendChild(e); break; }
        case 'para': { const e = mk('p'); inline(b.inline, e); parent.appendChild(e); break; }
        case 'hr': parent.appendChild(mk('hr')); break;
        case 'code': {
          const pre = mk('pre'); const code = mk('code');
          if (b.lang && /^[\w+#.-]{1,24}$/.test(b.lang)) code.setAttribute('class', 'lang-' + b.lang);
          code.textContent = b.text; pre.appendChild(code); parent.appendChild(pre); break;
        }
        case 'quote': { const e = mk('blockquote'); blocks(b.blocks, e); parent.appendChild(e); break; }
        case 'list': {
          const e = mk(b.ordered ? 'ol' : 'ul');
          for (const it of b.items) {
            const li = mk('li', it.task === null ? '' : 'task');
            if (it.task !== null) {
              const box = mk('span', 'box' + (it.task ? ' done' : ''));
              box.textContent = it.task ? '☑' : '☐';
              li.appendChild(box); li.appendChild(text(' '));
            }
            inline(it.inline, li);
            if (it.children.length) blocks(it.children, li);
            e.appendChild(li);
          }
          parent.appendChild(e); break;
        }
        case 'table': {
          const t = mk('table'); const thead = mk('thead'); const hr = mk('tr');
          for (const c of b.head) { const th = mk('th'); inline(c, th); hr.appendChild(th); }
          thead.appendChild(hr); t.appendChild(thead);
          const tb = mk('tbody');
          for (const r of b.rows) { const tr = mk('tr'); for (const c of r) { const td = mk('td'); inline(c, td); tr.appendChild(td); } tb.appendChild(tr); }
          t.appendChild(tb); parent.appendChild(t); break;
        }
        default: break;
      }
    }
  }

  const frag = doc.createDocumentFragment();
  blocks(Array.isArray(tree) ? tree : [], frag);
  return frag;
}
