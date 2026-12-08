// story.js - pure helpers that turn session snapshots into the Stage's "story": what each agent is doing
// (tool category, short action for its music stand), who handed what to whom, and plain-word ticker lines.
//
// Invariants (for the AI maintainer):
//  - Pure: no DOM, no clock reads (pass `now`), no network. Tested from Node (test/stage-story.test.js).
//  - Input is the redacted snapshot the browser already has (activity[] items {ts, type, text}; text of a tool
//    item is "<name> <summary>"). Nothing here fetches more detail.
//  - Privacy: every string produced is SHORT (clipped titles, basenames, first command line, URL host). A tool
//    summary can be a whole patch (codex apply_patch) or a heredoc; only the file name or the first line, clipped,
//    ever leaves these helpers. Subagent titles can be the start of the delegation prompt, so they are cut to a
//    short first clause; the parent's own Task description (already short) is preferred when present.
//  - All text is drawn with canvas fillText or DOM textContent by callers, never as HTML.
import { shortModel, hLabel, clip, head, isLiveMeasured } from './format.js';
import { attentionKind, attentionShort, needsUser } from './attention.js';

/** Note glyph and colour per tool category (legend order). `message` is assistant/user text, not a tool. */
export const NOTE_CATS = {
  read: { glyph: '♩', color: '#8ecbff', label: 'read / search' },
  edit: { glyph: '♫', color: '#ffcf70', label: 'edit / write' },
  shell: { glyph: '♯', color: '#7cf0b8', label: 'shell' },
  web: { glyph: '♮', color: '#e0a8ff', label: 'web' },
  spawn: { glyph: '♬', color: '#ffffff', label: 'delegate' },
  other: { glyph: '♭', color: '#b8b0cc', label: 'other tool' },
  message: { glyph: '♪', color: '#efe2d0', label: 'message' },
};
export const NOTE_ORDER = ['read', 'edit', 'shell', 'web', 'spawn', 'other', 'message'];

const SEARCH_RE = /^(grep|rg|search|glob|find|codebase_search|file_search|search_files|list|ls|list_dir|list_files)/;

/** Category of a tool by name, across harnesses (Claude Code, omp, codex, vibe, MCP tools). */
export function toolCategory(name) {
  const full = String(name ?? '').toLowerCase().trim();
  const n = full.startsWith('mcp__') ? full.split('__').pop() ?? full : full; // mcp__server__tool -> tool
  if (!n) return 'other';
  if (full.startsWith('mcp__') && /browser|playwright|puppeteer|fetch/.test(full)) return 'web';
  if (/^(task|agent|spawn|delegate|dispatch_agent|subagent|new_task|launch_agent)/.test(n) || n.startsWith('subagent:')) return 'spawn';
  if (/todo/.test(n)) return 'other';
  if (/web|fetch|browse|browser|http_get|url/.test(n)) return 'web';
  if (/^(bash|shell|sh|zsh|exec|run|terminal|command|execute|local_shell|powershell|cmd)/.test(n)) return 'shell';
  if (/(edit|write|patch|replace|create_file|insert|str_replace|apply|rename|delete_file|move_file)/.test(n)) return 'edit';
  if (/(read|view|cat|open|grep|glob|search|find|list|ls|lsp|outline|symbols|head|tail)/.test(n)) return 'read';
  return 'other';
}

/** Split an activity item into { cat, tool, arg }. Messages get cat 'message'. */
export function parseActivity(a) {
  if (!a) return null;
  if (a.type !== 'tool') return { cat: 'message', tool: '', arg: '' };
  const text = String(a.text ?? '');
  const sp = text.indexOf(' ');
  const tool = sp < 0 ? text : text.slice(0, sp);
  const arg = sp < 0 ? '' : text.slice(sp + 1).trim();
  return { cat: toolCategory(tool), tool, arg };
}

const firstLine = (s) => String(s ?? '').split(/\r?\n/, 1)[0].trim();
/** Last path segment ('src/a/b.ts' -> 'b.ts'); '' when the input is not path-like. */
export function basename(p) {
  const s = firstLine(p).replace(/^["'`]|["'`]$/g, '');
  if (!s) return '';
  const parts = s.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : s;
}
/** File named by a patch header (codex apply_patch), never any patch content. */
function patchFile(arg) {
  const m = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(\S+)/.exec(arg);
  return m ? basename(m[1]) : '';
}
function host(arg) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/\s?#]+)/i.exec(firstLine(arg));
  return m ? m[1].replace(/^www\./, '') : '';
}
const isSearch = (tool) => SEARCH_RE.test(String(tool).toLowerCase().replace(/^mcp__.*__/, ''));

/** Glyph shown on a music stand before the action, per category (search gets its own lens). */
export const CARD_GLYPH = { read: '≡', search: '⌕', edit: '✎', shell: '$', web: '⇢', spawn: '⤳', other: '•', message: '♪' };

/**
 * Short action text for a music stand: "✎ store.js", "$ npm test", "⌕ grep attention", "⇢ web: docs.x".
 * Never longer than ~34 chars before the caller's own pixel ellipsizing.
 */
export function shortAction(a) {
  const p = parseActivity(a);
  if (!p) return '';
  const { cat, tool, arg } = p;
  switch (cat) {
    case 'edit': {
      const f = /patch/i.test(tool) ? patchFile(arg) : basename(arg);
      return `${CARD_GLYPH.edit} ${clip(f || tool, 30)}`;
    }
    case 'read':
      if (isSearch(tool)) return `${CARD_GLYPH.search} ${clip(`${tool.toLowerCase()}${arg ? ` ${firstLine(arg)}` : ''}`, 30)}`;
      return `${CARD_GLYPH.read} ${clip(basename(arg) || tool, 30)}`;
    case 'shell': return `${CARD_GLYPH.shell} ${clip(firstLine(arg) || tool, 30)}`;
    case 'web': return `${CARD_GLYPH.web} web: ${clip(host(arg) || firstLine(arg) || tool, 26)}`;
    case 'spawn': return `${CARD_GLYPH.spawn} ${clip(shortTitle(arg) || 'delegating', 30)}`;
    case 'message': return `${CARD_GLYPH.message} writing`;
    default: return `${CARD_GLYPH.other} ${clip(tool, 30)}`;
  }
}

/** Past-tense phrase for the ticker ("edited app.js", "ran `npm test`"); '' for things the ticker skips. */
export function pastTense(a) {
  const p = parseActivity(a);
  if (!p || p.cat === 'message' || p.cat === 'spawn') return '';
  const { cat, tool, arg } = p;
  if (cat === 'edit') { const f = /patch/i.test(tool) ? patchFile(arg) : basename(arg); return f ? `edited ${clip(f, 36)}` : `used ${clip(tool, 24)}`; }
  if (cat === 'read') {
    if (isSearch(tool)) return arg ? `searched for '${clip(firstLine(arg), 28)}'` : 'searched the code';
    const f = basename(arg); return f ? `read ${clip(f, 36)}` : `used ${clip(tool, 24)}`;
  }
  if (cat === 'shell') return arg ? `ran \`${clip(firstLine(arg), 32)}\`` : 'ran a command';
  if (cat === 'web') { const h = host(arg); return h ? `fetched ${clip(h, 32)}` : arg ? `searched the web for '${clip(firstLine(arg), 28)}'` : 'went to the web'; }
  return `used ${clip(tool, 24)}`;
}

/** A short title: first line, first clause when that is long enough, at most n chars. */
export function shortTitle(t, n = 32) {
  let s = firstLine(t);
  if (!s) return '';
  const cut = /^(.{12,}?)[.;:!?](\s|$)/.exec(s);
  if (cut && cut[1].length < s.length) s = cut[1];
  return s.length > n ? `${head(s, n - 1).trimEnd()}…` : s;
}

/** Who an agent is in plain words: its short model name, else the harness label. */
export const who = (s) => (s?.model ? shortModel(s.model) : '') || hLabel(s?.harness);

/**
 * Short title of the task a parent handed to child `s`: the parent's own delegation call (Task <description>)
 * closest to the child's start, else the child's title cut short.
 */
export function delegationTitle(parent, s) {
  const t0 = Number(s?.startedAt) || 0;
  let best = null;
  for (const a of parent?.activity ?? []) {
    const p = parseActivity(a);
    if (p?.cat !== 'spawn' || !p.arg || a.ts > t0 + 5000 || a.ts < t0 - 120000) continue;
    if (!best || Math.abs(a.ts - t0) < Math.abs(best.ts - t0)) best = { ts: a.ts, arg: p.arg };
  }
  return shortTitle(best?.arg || s?.title || '', 32) || 'a task';
}

const SPAWN_FRESH_MS = 120000;
const newestAct = (s) => (s?.activity ?? []).reduce((m, a) => (!m || a.ts > m.ts ? a : m), null);

/**
 * Story events from one session update. prev is the record returned last time for this id (undefined when the
 * session is new to the viewer); `parentOf(id)` returns the parent session or null.
 * Returns { events, next }; feed `next` back as prev. Events: spawn | start | finish | attn | tool.
 * A finish is reported once (subagent: its turn ended, i.e. it handed its result back; root: status finished)
 * and re-armed only if the session runs again.
 */
export function storyEvents(prev, s, { now, parentOf = () => null } = {}) {
  const events = [];
  const last = newestAct(s);
  const parent = s.parentId ? parentOf(s.parentId) : null;
  // A subagent whose turn ended is handing back to its parent, not waiting on the human.
  const need = needsUser(s) && !(s.parentId && s.status === 'waiting');
  const next = { status: s.status, actTs: last?.ts ?? 0, done: prev?.done ?? false, need };
  const title = shortTitle(s.title || s.project || '', 32);
  if (!prev) {
    const fresh = s.status !== 'finished' && now - (Number(s.startedAt) || 0) < SPAWN_FRESH_MS;
    if (fresh && parent) events.push({ kind: 'spawn', id: s.id, parent: parent.id, who: who(s), parentWho: who(parent), title: delegationTitle(parent, s), model: shortModel(s.model) });
    else if (fresh) events.push({ kind: 'start', id: s.id, who: who(s), title });
    if (s.status === 'finished' || (s.parentId && s.status === 'waiting')) next.done = true;
    return { events, next };
  }
  if (s.status === 'running') next.done = false;
  const ended = s.status === 'finished' || (!!s.parentId && s.status === 'waiting');
  if (ended && !next.done && (prev.status === 'running' || prev.status === 'waiting' || prev.status === 'idle')) {
    next.done = true;
    events.push({ kind: 'finish', id: s.id, parent: parent?.id ?? null, who: who(s), parentWho: parent ? who(parent) : '', title: parent ? delegationTitle(parent, s) : title });
  }
  if (need && !prev.need) {
    const k = attentionKind(s);
    events.push({ kind: 'attn', id: s.id, who: who(s), attn: k, tool: typeof s.attention?.tool === 'string' ? clip(s.attention.tool, 24) : '', text: attentionShort(s) });
  }
  if (last && last.ts > (prev.actTs ?? 0) && last.type === 'tool') {
    const phrase = pastTense(last);
    if (phrase) events.push({ kind: 'tool', id: s.id, who: who(s), cat: parseActivity(last).cat, phrase });
  }
  return { events, next };
}

/** One plain-words ticker line for a story event. */
export function tickerText(ev) {
  switch (ev?.kind) {
    case 'spawn': return `${ev.parentWho} → handed '${ev.title}' to ${ev.who}`;
    case 'start': return ev.title ? `${ev.who} walked on: '${ev.title}'` : `${ev.who} walked on`;
    case 'finish': return ev.parentWho ? `${ev.who} finished '${ev.title}' → back to ${ev.parentWho}` : ev.title ? `${ev.who} finished '${ev.title}'` : `${ev.who} finished`;
    case 'attn':
      if (ev.attn === 'permission') return `${ev.who} needs your approval${ev.tool ? ` for ${ev.tool}` : ''}`;
      if (ev.attn === 'input') return `${ev.who} is waiting for your reply`;
      if (ev.attn === 'stalled') return `${ev.who} has gone quiet`;
      return `${ev.who}: ${ev.text}`;
    case 'tool': return `${ev.who} ${ev.phrase}`;
    default: return '';
  }
}

/**
 * Ticker buffer: keeps the last `max` lines. Hand-offs, finishes and attention always enter; tool lines are
 * sampled (at most one per toolGapMs) so a busy stage does not turn the strip into a blur.
 */
export function createTicker({ max = 3, toolGapMs = 1800 } = {}) {
  const lines = [];
  let lastTool = -Infinity;
  return {
    push(ev, now) {
      const text = tickerText(ev);
      if (!text) return false;
      // A clock stepped back must not keep lastTool in the future (that would mute tool lines until it caught up).
      if (ev.kind === 'tool') { if (now >= lastTool && now - lastTool < toolGapMs) return false; lastTool = now; }
      lines.push({ text, kind: ev.kind, cat: ev.cat ?? null, attn: ev.attn ?? null, ts: now });
      while (lines.length > max) lines.shift();
      return true;
    },
    lines: () => lines.slice(),
  };
}

/**
 * Music-stand content for an agent, or null when it has no card (idle, finished).
 * { action, cat, tps, attn } - attn set when the agent waits on the human (then action is the reason).
 * An action older than staleMs reads as "thinking…" (the model is generating, no tool in flight).
 */
export function cardFor(s, now, staleMs = 90000) {
  if (!s || (s.status !== 'running' && s.status !== 'waiting')) return null;
  if (needsUser(s)) return { action: attentionShort(s), cat: null, tps: null, attn: attentionKind(s) };
  const a = newestAct(s);
  const fresh = a && now - a.ts < staleMs;
  const tps = isLiveMeasured(s, now) && Number.isFinite(s.speed?.tps) ? Math.round(s.speed.tps) : null;
  if (!fresh) return { action: s.status === 'waiting' ? 'turn done' : '… thinking', cat: null, tps, attn: null };
  return { action: shortAction(a), cat: parseActivity(a).cat, tps, attn: null };
}
