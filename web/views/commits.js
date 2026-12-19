// views/commits.js - repository reflog timeline matched to nearby sessions.
// Data: GET /api/commits -> {generatedAt, total, projects:[{key, name, branch, commits:[{sha, short,
//   ts, message, kind, ref?, matched:{id, harness, distanceMs}|null}]}]}.
// Invariants:
//  - Read-only; same-origin fetch via injected fetchJson; every text node via textContent/el().
//  - Polls only while visible (15 s) with a generation guard; hide() clears the timer, stale responses drop.
//  - Malformed payloads keep prior data; with none show loading/error/empty.
//  - A matched session gets a button only when matched.id exists; clicking calls select(id).
import { el, harnessChip } from '../lib/charts.js';
import { fmtAgo, clip } from '../lib/format.js';

const POLL_MS = 15000;
const DASH = '\u2014';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' ? v : '');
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

export function createCommitsView(root, { fetchJson, select } = {}) {
  let data = null, visible = false, loading = false, failed = false, gen = 0, timer = 0;

  const head = el('div', 'toolbar');
  head.append(el('h2', 'view-title', 'Commits'));
  head.append(el('span', 'sub', 'Recent repository activity from local reflogs, matched to nearby sessions. Read-only.'));
  const body = el('div', 'an-body commits-body');
  root.append(head, body);

  function schedule() {
    clearTimeout(timer); timer = 0;
    if (!visible) return;
    timer = setTimeout(() => { timer = 0; refetch(); }, POLL_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function refetch() {
    if (!visible) return;
    const my = ++gen;
    let d = null;
    try { d = await fetchJson('/api/commits'); } catch { d = null; }
    if (my !== gen || !visible) return;
    const ok = d && typeof d === 'object' && !Array.isArray(d) && Array.isArray(d.projects);
    if (ok) { data = d; failed = false; }
    else if (!data) failed = true;
    loading = false;
    draw();
    schedule();
  }

  function draw() {
    body.replaceChildren();
    if (!data) {
      const card = el('div', 'card');
      card.append(el('div', 'empty', failed ? 'Could not load commits.' : loading ? 'Loading\u2026' : ''));
      body.append(card);
      return;
    }
    const now = num(data.generatedAt) ?? Date.now();
    const projects = (Array.isArray(data.projects) ? data.projects : []).filter((p) => p && typeof p === 'object');
    if (!projects.length) {
      const card = el('div', 'card');
      card.append(el('div', 'empty', 'No commits observed yet.'));
      body.append(card);
      return;
    }
    for (const project of projects) body.append(projectCard(project, now, select));
  }

  return {
    show() {
      visible = true;
      root.hidden = false;
      if (!data) { loading = true; failed = false; }
      draw();
      refetch();
    },
    hide() {
      visible = false;
      root.hidden = true;
      gen++;
      clearTimeout(timer); timer = 0;
    },
    update() { /* polled while visible; no extra refetch needed */ },
  };
}
