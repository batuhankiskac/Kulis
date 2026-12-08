// lib/drawer.js - pure models for the session drawer: summary card, subagent cost tree, vault note links.
// Invariants (for the AI maintainer): no DOM, no clock (now is passed in), importable from Node (tested); never throws
// on missing or odd fields, and returns plain strings/numbers only. File names come from the server already shortened;
// shortName() keeps only the last segment so nothing path-like is shown. Vault links use the Brain view's own
// '#brain/<encodeURIComponent(rel)>' hash (see lib/nav.js parseHash), never a raw path in the text. Tree walks are
// bounded (TREE_MAX nodes, visited set) so a cycle or a huge fan-out cannot hang the drawer.
import { fmtDuration, fmtUsd, fmtAgo, shortModel } from './format.js';
import { stuckText, needsUser, attentionSentence } from './attention.js';

export const TREE_MAX = 200;
const fin = (v) => typeof v === 'number' && Number.isFinite(v);
/** A session's API-equivalent cost, or null when it is unpriced (unknown, never $0). */
// basis first: the server sends apiEquivalentUsd 0 (a number) for an unpriced-only session.
const costOf = (s) => (s?.cost?.basis === 'unpriced' ? null : fin(s?.cost?.apiEquivalentUsd) ? Math.max(0, s.cost.apiEquivalentUsd) : 0);

/** Last path segment ('' for nothing). */
export function shortName(p) {
  const parts = String(p ?? '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/** Display label of a session: title, then short model, then the id prefix. */
export function sessionLabel(s, id = '') {
  if (s?.title) return String(s.title);
  if (s?.model) return shortModel(s.model);
  return String(s?.id ?? id).slice(0, 8);
}

/**
 * Subagent cost tree under `rootId`: rows in depth-first order [{id, depth, label, status, own, total, share}].
 * own = the node's API-equivalent cost, total = own + all descendants, share = total / root total (null when the
 * root total is 0). Unpriced is unknown, never $0: own is null for an unpriced node, total is null when nothing in
 * the subtree is priced, and partial is true when only part of it is (the total is then a lower bound). Children are sorted by subtree total, largest first. `hidden` counts nodes beyond TREE_MAX.
 * Returns null when the root has no known children.
 */
export function costTree(rootId, getSession, max = TREE_MAX) {
  const root = getSession(rootId);
  if (!root || !Array.isArray(root.children) || !root.children.length) return null;
  const seen = new Set([rootId]);
  const nodes = new Map(); // id -> {id, s, kids: []}
  let hidden = 0;
  const queue = [rootId];
  nodes.set(rootId, { id: rootId, s: root, kids: [] });
  while (queue.length) {
    const n = nodes.get(queue.shift());
    for (const c of Array.isArray(n.s.children) ? n.s.children : []) {
      if (typeof c !== 'string' || seen.has(c)) continue;
      seen.add(c);
      const cs = getSession(c);
      if (!cs) continue;
      if (nodes.size >= max) { hidden++; continue; }
      const k = { id: c, s: cs, kids: [] };
      nodes.set(c, k); n.kids.push(k); queue.push(c);
    }
  }
  if (nodes.size < 2) return null;
  const totals = new Map();
  const totalOf = (n) => {
    // iterative post-order to avoid deep recursion
    const stack = [[n, false]];
    while (stack.length) {
      const [x, done] = stack.pop();
      if (done) {
        const own = costOf(x.s);
        const t = { usd: own ?? 0, priced: own !== null, unpriced: own === null || x.s?.cost?.partial === true };
        for (const k of x.kids) {
          const kt = totals.get(k.id);
          t.usd += kt.usd; t.priced ||= kt.priced; t.unpriced ||= kt.unpriced;
        }
        totals.set(x.id, t);
        continue;
      }
      stack.push([x, true]);
      for (const k of x.kids) stack.push([k, false]);
    }
    return totals.get(n.id);
  };
  const rootNode = nodes.get(rootId);
  const g = totalOf(rootNode);
  const grand = g.priced ? g.usd : null;
  const val = (t) => (t.priced ? t.usd : null);
  const rows = [];
  const walk = [[rootNode, 0]];
  while (walk.length) {
    const [n, depth] = walk.pop();
    const t = totals.get(n.id);
    const total = val(t);
    rows.push({ id: n.id, depth, label: sessionLabel(n.s, n.id), status: n.s.status ?? '', own: costOf(n.s), total, partial: t.priced && t.unpriced, share: grand > 0 && total !== null ? total / grand : null });
    const kids = [...n.kids].sort((a, b) => totals.get(b.id).usd - totals.get(a.id).usd || (a.id < b.id ? -1 : 1));
    for (let i = kids.length - 1; i >= 0; i--) walk.push([kids[i], depth + 1]);
  }
  return { rows, total: grand, partial: g.priced && g.unpriced, hidden };
}

/** Number of known descendants (ids missing from the snapshot are not counted; bounded by TREE_MAX). */
export function descendantCount(rootId, getSession, max = TREE_MAX) {
  const seen = new Set([rootId]);
  const queue = [rootId];
  let n = 0;
  while (queue.length && n < max) {
    for (const c of getSession(queue.shift())?.children ?? []) {
      if (typeof c !== 'string' || seen.has(c)) continue;
      seen.add(c);
      if (!getSession(c)) continue;
      n++; queue.push(c);
      if (n >= max) break;
    }
  }
  return n;
}

const STUCK_TOOL = { repeat: (t) => ` (${t})`, error: (t) => ` (last call: ${t})` };

/** Where the session got stuck, in words, or '' when it never did. Prefers the detail episode over the live flag. */
export function stuckLine(s, detail, now) {
  const ep = detail?.stuckLast;
  if (ep && typeof ep === 'object' && ep.reason) {
    const what = stuckText({ stuck: { reason: ep.reason } });
    const tool = ep.tool && STUCK_TOOL[ep.reason] ? STUCK_TOOL[ep.reason](String(ep.tool)) : '';
    if (ep.active && s?.status !== 'finished') return `Stuck now: ${what}${tool}${fin(ep.since) ? `, for ${fmtDuration(Math.max(0, now - ep.since))}` : ''}.`;
    const span = fin(ep.since) && fin(ep.until) && ep.until > ep.since ? ` for ${fmtDuration(ep.until - ep.since)}` : '';
    const more = fin(ep.episodes) && ep.episodes > 1 ? ` (${ep.episodes} episodes in total)` : '';
    const when = fin(ep.since) ? ` ${fmtAgo(ep.since, now)}` : '';
    return `Got stuck${when}${span}: ${what}${tool}${more}.`;
  }
  const live = stuckText(s);
  if (live && s?.status !== 'finished') return `Stuck now: ${live}${fin(s.stuck.since) ? `, for ${fmtDuration(Math.max(0, now - s.stuck.since))}` : ''}.`;
  return '';
}

/**
 * Summary card model: {live, title, stats: [{value, label}], files: [{name, edits, sub}], filesMore, stuck, attention}.
 * Running/waiting/idle sessions read as "so far"; finished ones as totals.
 */
export function summaryModel(s, detail, getSession, now) {
  if (!s) return null;
  const live = s.status !== 'finished';
  const end = live ? now : s.lastActivityAt;
  const dur = fin(s.startedAt) && fin(end) ? fmtDuration(Math.max(0, end - s.startedAt)) : fmtDuration(null);
  const tree = costTree(s.id, getSession);
  const ownCost = costOf(s);
  const allCost = tree ? tree.total : ownCost;
  // Past the tree cap the totals leave sessions out: both read as lower bounds (R42-01).
  const partialCost = tree ? tree.partial || tree.hidden > 0 : s.cost?.partial === true && ownCost !== null;
  const subs = descendantCount(s.id, getSession);
  const subsMore = subs >= TREE_MAX || (tree ? tree.hidden > 0 : false);
  const files = Array.isArray(detail?.files) ? detail.files.filter((f) => f && typeof f.path === 'string').map((f) => ({ name: shortName(f.path), edits: fin(f.edits) ? f.edits : 0, sub: fin(f.sub) ? f.sub : 0 })) : null;
  const filesMore = fin(detail?.filesMore) ? detail.filesMore : 0;
  const nFiles = files ? files.length + filesMore : null;
  const stats = [
    { value: dur, label: live ? 'running so far' : 'run time' },
    { value: allCost === null ? 'unpriced' : fmtUsd(allCost) + (partialCost ? '+' : ''), label: (live ? 'spent so far' : 'spent') + (subs ? ' incl. subagents' : '') + ' (API-equiv.)' },
    { value: nFiles === null ? (detail === false ? '—' : '…') : String(nFiles), label: nFiles === 1 ? 'file edited' : 'files edited' },
    { value: String(subs) + (subsMore ? '+' : ''), label: subs === 1 && !subsMore ? 'subagent' : 'subagents' },
  ];
  return {
    live,
    title: live ? 'So far' : 'Summary',
    stats,
    files,
    filesMore,
    stuck: stuckLine(s, detail, now),
    attention: needsUser(s) ? attentionSentence(s, now) : '',
  };
}

/** Brain links for the vault notes a session edited: [{href, name, folder, edits}]. Bad entries are skipped. */
export function vaultLinks(detail) {
  const out = [];
  for (const n of Array.isArray(detail?.vaultNotes) ? detail.vaultNotes : []) {
    if (!n || typeof n.path !== 'string' || !n.path) continue;
    const parts = n.path.split('/');
    const name = parts.pop().replace(/\.(md|markdown)$/i, '');
    out.push({ href: '#brain/' + encodeURIComponent(n.path), name, folder: parts.join('/'), edits: fin(n.edits) ? n.edits : 0 });
  }
  return out;
}
