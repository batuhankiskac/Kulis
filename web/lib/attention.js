// attention.js - pure helpers for "this session needs the human" (no DOM, tested from Node).
// Invariant: tolerant of servers that do not send `attention` yet. When the field is absent
// (undefined) a session in status 'waiting' still counts as needing the user; when the field is
// present (even null) it is the single source of truth. 'tool-quiet' is only a soft hint and
// never counts as "waiting on you".
import { fmtDuration } from './format.js';

export const ATTENTION_KINDS = ['input', 'permission', 'stalled', 'tool-quiet'];

const kindOf = (s) => {
  const a = s?.attention;
  return a && typeof a === 'object' && ATTENTION_KINDS.includes(a.kind) ? a.kind : null;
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
