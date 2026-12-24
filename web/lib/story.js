// story.js - pure helpers that turn session snapshots into the Score's "story": what each agent is doing
// (tool category, short action for its music stand, a past-tense phrase for its notes).
//
// Invariants (for the AI maintainer):
//  - Pure: no DOM, no clock reads (pass `now`), no network. Tested from Node (test/story.test.js).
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
  spawn: { glyph: '♬', color: '#ffffff', label: 'delegate', server: 'agent' }, // `server`: the name replay frames use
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

/** The latest activity item of a session, or null. */
export const newestAct = (s) => (s?.activity ?? []).reduce((m, a) => (!m || a.ts > m.ts ? a : m), null);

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
