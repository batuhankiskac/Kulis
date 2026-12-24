// views/commits.js - repository reflog timeline matched to nearby sessions.
// Data: GET /api/commits -> {generatedAt, total, projects:[{key, name, branch, commits:[{sha, short,
//   ts, message, kind, ref?, matched:{id, harness, distanceMs}|null}]}]}.
// Invariants:
//  - Read-only; same-origin fetch via injected fetchJson; every text node via textContent/el().
//  - Polls only while visible (15 s) with a generation guard; hide() clears the timer, stale responses drop.
//  - Malformed payloads keep prior data; with none show loading/error/empty.
//  - A matched session gets a button only when matched.id exists; clicking calls select(id).
import { harnessChip } from '../lib/charts.js';
import { fmtAgo, clip, DASH, num, str } from '../lib/format.js';
import { el, emptyCard } from '../lib/dom.js';
import { pollView } from '../lib/view.js';

const POLL_MS = 15000;
const KINDS = new Set(['commit', 'merge', 'checkout', 'reset', 'other']);

function commitRow(commit, now, select) {
  const li = el('li', 'commit-row');
  const time = num(commit.ts);
  const timeSpan = el('span', 'commit-time sub', time !== null ? fmtAgo(time, now) : DASH);
  const sha = str(commit.short) || str(commit.sha).slice(0, 7);
  const shaSpan = el('span', 'commit-sha mono', sha ? clip(sha, 12) : DASH);
  const kind = KINDS.has(commit.kind) ? commit.kind : 'other';
  const kindSpan = el('span', `commit-kind kind-${kind}`, kind);
  const message = str(commit.message);
  const msgSpan = el('span', 'commit-msg', message ? clip(message, 120) : DASH);
  if (message) msgSpan.title = message;
  li.append(timeSpan, shaSpan, kindSpan, msgSpan);

  const matched = commit.matched && typeof commit.matched === 'object' ? commit.matched : null;
  if (matched) {
    const wrap = el('span', 'commit-match');
    if (str(matched.harness)) wrap.append(harnessChip(matched.harness));
    const id = matched.id;
    if (id !== undefined && id !== null && id !== '') {
      const btn = el('button', 'icon-btn commit-open', 'Open session');
      btn.type = 'button';
      btn.addEventListener('click', () => { if (typeof select === 'function') select(id); });
      wrap.append(btn);
    }
    li.append(wrap);
  }
  return li;
}

function projectCard(project, now, select) {
  const card = el('div', 'card commit-proj');
  const head = el('div', 'commit-proj-head');
  const name = str(project.name) || str(project.key);
  const title = el('h3', 'commit-proj-title', name ? clip(name, 80) : DASH);
  if (name) title.title = name;
  head.append(title);
  const branch = str(project.branch);
  if (branch) {
    const b = el('span', 'chip commit-branch mono', clip(branch, 60));
    b.title = branch;
    head.append(b);
  }
  card.append(head);

  const commits = (Array.isArray(project.commits) ? project.commits : []).filter((c) => c && typeof c === 'object');
  if (!commits.length) {
    card.append(el('div', 'empty', 'No commits in this repository yet.'));
    return card;
  }
  const ul = el('ul', 'commit-list');
  for (const c of commits.slice(0, 100)) ul.append(commitRow(c, now, select));
  card.append(ul);
  return card;
}

function render(body, data, select) {
  const now = num(data.generatedAt) ?? Date.now();
  const projects = (Array.isArray(data.projects) ? data.projects : []).filter((p) => p && typeof p === 'object');
  if (!projects.length) {
    body.append(emptyCard('No commits observed yet.'));
    return;
  }
  for (const project of projects) body.append(projectCard(project, now, select));
}

export function createCommitsView(root, { fetchJson, select } = {}) {
  return pollView(root, {
    path: '/api/commits', ms: POLL_MS, fetchJson,
    title: 'Commits',
    sub: 'Recent repository activity from local reflogs, matched to nearby sessions. Read-only.',
    bodyClass: 'an-body commits-body', errorText: 'Could not load commits.',
    accept: (d) => (Array.isArray(d?.projects) && !Array.isArray(d) ? d : null),
    render: (body, data) => render(body, data, select),
  });
}
