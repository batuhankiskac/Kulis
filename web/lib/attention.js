// attention.js - pure helpers for "this session needs the human" (no DOM, tested from Node).
// Invariant: tolerant of servers that do not send `attention` yet. When the field is absent
// (undefined) a session in status 'waiting' still counts as needing the user; when the field is
// present (even null) it is the single source of truth. 'tool-quiet' is only a soft hint and
// never counts as "waiting on you".
import { fmtDuration, lastSegment } from './format.js';

/**
 * Every kind the server names, in a session's `attention` or in a `notify` event, and what the web says and does for
 * each. A missing field means the default of kindOfNotice.
 *   attention: a session can be in this state; label: the Waiting view; hudText: the mini HUD;
 *   toastClass: the toast is styled toast-k-<kind>; ttl: how long it stays; curtainBody: its text under Curtain;
 *   chime: whether it plays the sound.
 */
const KINDS = {
  input: { attention: true, label: 'Your turn', hudText: 'waiting for you', toastClass: true, ttl: 10000, curtainBody: 'An agent is waiting for you.' },
  permission: { attention: true, label: 'Approval', hudText: 'needs approval', toastClass: true, ttl: 14000, curtainBody: 'An agent is waiting for approval.' },
  stalled: { attention: true, label: 'Quiet', hudText: 'gone quiet', toastClass: true, ttl: 10000, curtainBody: 'An agent went quiet.', chime: false },
  'tool-quiet': { attention: true },
  finished: { toastClass: true, curtainBody: 'An agent finished.' },
  batch: { toastClass: true, curtainBody: 'An agent finished.' },
  alert: {}, // budget, limit, conflict and stuck alerts: an ordinary toast, with the chime
};
const DEFAULTS = { attention: false, toastClass: false, ttl: 7000, curtainBody: 'Agent update.', chime: true };
/** The row of a kind; an unknown one gets the defaults. */
export const kindOfNotice = (kind) => ({ ...DEFAULTS, ...(Object.hasOwn(KINDS, kind) ? KINDS[kind] : {}) });

const kindOf = (s) => {
  const a = s?.attention;
  return a && typeof a === 'object' && kindOfNotice(a.kind).attention ? a.kind : null;
};

/** The effective attention kind of a session, or null. Finished sessions never need anyone. */
export function attentionKind(s) {
  if (!s || s.status === 'finished') return null;
  if (s.attention === undefined) return s.status === 'waiting' ? 'input' : null;
  return kindOf(s);
}

/** True when the session needs the user (soft 'tool-quiet' hints do not count). */
export const needsUser = (s) => { const k = attentionKind(s); return k !== null && k !== 'tool-quiet'; };

const TOOL_MAX = 28;
const toolName = (a) => (typeof a?.tool === 'string' && a.tool ? (a.tool.length > TOOL_MAX ? a.tool.slice(0, TOOL_MAX - 1) + '…' : a.tool) : '');

/** Short label for a table cell or tooltip: 'Needs approval · bash'. */
export function attentionShort(s) {
  const k = attentionKind(s);
  if (!k) return '';
  const t = toolName(s.attention);
  if (k === 'permission') return t ? `Needs approval · ${t}` : 'Needs approval';
  if (k === 'input') return 'Waiting for your reply';
  if (k === 'stalled') return 'Quiet, may be stuck';
  return t ? `Quiet on ${t}` : 'Quiet on a tool call';
}

/** Duration the session has been in this state, or ''. */
export function attentionFor(s, now = Date.now()) {
  const a = s?.attention;
  if (!attentionKind(s) || !a || !Number.isFinite(a.since)) return '';
  return fmtDuration(Math.max(0, now - a.since));
}

/** Longer sentence for the drawer: why, and for how long. */
export function attentionSentence(s, now = Date.now()) {
  const k = attentionKind(s);
  if (!k) return '';
  const t = toolName(s.attention);
  const dur = attentionFor(s, now);
  const age = dur ? ` for ${dur}` : '';
  if (k === 'permission') return `A tool call is waiting for your approval${t ? ` (${t})` : ''}${age}. Nothing continues until you answer in the agent's own window.`;
  if (k === 'input') return `The agent finished its turn and is waiting for you${age}.`;
  if (k === 'stalled') return `This session has been quiet${dur ? ` for ${dur}` : ''} while it should be working. It may be stuck.`;
  return `Quiet on a tool call${t ? ` (${t})` : ''}${age}. This is only a hint: long commands are normal.`;
}

/** Count of sessions that need the user right now. */
export function countNeedingUser(sessions) {
  let n = 0;
  for (const s of sessions.values ? sessions.values() : sessions) if (needsUser(s)) n++;
  return n;
}

// ---- insight badges: same-file conflicts and stuck loops -----------------------------------------------
// These are server-computed hints on the session ({conflicts:[{peer,path,lastTs}], stuck:{reason,since}}), both optional.
// They never change needsUser()/countNeedingUser(): a stuck or conflicting agent may be running fine from the

const STUCK_TEXT = {
  repeat: 'repeating the same tool call',
  error: 'hitting the same error again and again',
  burn: 'burning tokens with no edits and nothing new',
};
const STUCK_SHORT = { repeat: 'looping', error: 'same error', burn: 'no progress' };

/** Why a session looks stuck, in words ('' when it does not). */
export function stuckText(s) {
  const st = s?.stuck;
  if (!st || typeof st !== 'object') return '';
  return STUCK_TEXT[st.reason] ?? 'looks stuck';
}

/**
 * Badges for a session row: [{kind:'conflict'|'stuck', text, short, title}]. Finished sessions get none (the episode is over).
 * `title` is the longer sentence for a tooltip; paths are the already-shortened ones from the server.
 */
export function badgesOf(s, now = Date.now()) {
  const out = [];
  if (!s || s.status === 'finished') return out;
  const st = stuckText(s);
  if (st) {
    const dur = Number.isFinite(s.stuck.since) ? fmtDuration(Math.max(0, now - s.stuck.since)) : '';
    out.push({ kind: 'stuck', text: `Stuck: ${st}`, short: `Stuck · ${STUCK_SHORT[s.stuck.reason] ?? 'check it'}`, title: `This session looks stuck: ${st}${dur ? ` (for ${dur})` : ''}. It may need a nudge.` });
  }
  const cs = Array.isArray(s.conflicts) ? s.conflicts.filter((c) => c && typeof c === 'object') : [];
  if (cs.length) {
    const first = lastSegment(cs[0].path);
    out.push({
      kind: 'conflict',
      short: cs.length === 1 ? `Conflict${first ? ` · ${first}` : ''}` : `${cs.length} conflicts`,
      text: cs.length === 1 ? `Conflict${first ? ` · ${first}` : ''}` : `${cs.length} conflicts`,
      title: `Another session edited the same file recently: ${cs.slice(0, 3).map((c) => c.path ?? '?').join(', ')}${cs.length > 3 ? ` and ${cs.length - 3} more` : ''}.`,
    });
  }
  return out;
}
