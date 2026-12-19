// Pure "story" helpers behind the Stage: tool categories (note glyphs), music-stand text, hand-off detection and
// the ticker's plain-words lines (web/lib/story.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { toolCategory, shortAction, pastTense, shortTitle, storyEvents, tickerText, createTicker, cardFor, delegationTitle, NOTE_CATS, NOTE_ORDER } from '../web/lib/story.js';

const tool = (text, ts = 1000) => ({ ts, type: 'tool', text });

test('toolCategory maps tool names across harnesses', () => {
  const cases = {
    read: ['Read', 'read_file', 'read', 'Grep', 'Glob', 'search', 'view', 'list_dir', 'mcp__fs__read_text_file'],
    edit: ['Edit', 'MultiEdit', 'Write', 'write_file', 'apply_patch', 'edit', 'NotebookEdit', 'str_replace_editor'],
    shell: ['Bash', 'bash', 'shell', 'exec_command', 'local_shell', 'run_command'],
    web: ['WebFetch', 'WebSearch', 'web_search', 'fetch', 'mcp__browser__navigate'],
    spawn: ['Task', 'Agent', 'spawn_agent', 'subagent:reviewer', 'delegate'],
    other: ['TodoWrite', 'Skill', '', null, 'mcp'],
  };
  for (const [cat, names] of Object.entries(cases)) for (const n of names) assert.equal(toolCategory(n), cat, `${n} -> ${cat}`);
  for (const c of NOTE_ORDER) assert.ok(NOTE_CATS[c]?.glyph && NOTE_CATS[c]?.color, c);
});

test('shortAction: compact music-stand text per category', () => {
  assert.equal(shortAction(tool('Edit /home/u/proj/src/core/store.js')), '✎ store.js');
  assert.equal(shortAction(tool('Bash npm test')), '$ npm test');
  assert.equal(shortAction(tool('Grep attention')), '⌕ grep attention');
  assert.equal(shortAction(tool('WebFetch https://www.docs.example.dev/api/x?y=1')), '⇢ web: docs.example.dev');
  assert.equal(shortAction(tool('Read web/app.js')), '≡ app.js');
  assert.equal(shortAction(tool('TodoWrite')), '• TodoWrite');
  assert.equal(shortAction({ ts: 1, type: 'message', text: 'secret plan here' }), '♪ writing');
  assert.ok(shortAction(tool('Bash ' + 'x'.repeat(200))).length <= 32);
});

test('privacy: patches, heredocs and long prompts never leak past a file name, first line or short clause', () => {
  const patch = shortAction(tool('apply_patch *** Begin Patch *** Update File: src/routes/orders.ts @@ -1 +1 @@ -const SECRET=1 +const SECRET=2'));
  assert.equal(patch, '✎ orders.ts');
  assert.equal(pastTense(tool('apply_patch *** Begin Patch *** Add File: lib/new.js +hello')), 'edited new.js');
  assert.equal(shortAction(tool('apply_patch +just content')), '✎ apply_patch');
  const here = shortAction(tool('Bash cat <<EOF > notes.txt\nline with private text\nEOF'));
  assert.equal(here, '$ cat <<EOF > notes.txt');
  const long = shortTitle('Investigate the flaky checkout test. Here is the full context you need: the payment mock returns 500 when...');
  assert.equal(long, 'Investigate the flaky checkout…');
  assert.ok(long.length <= 32);
});

test('pastTense wording for the ticker', () => {
  assert.equal(pastTense(tool('Edit web/app.js')), 'edited app.js');
  assert.equal(pastTense(tool('Bash npm test')), 'ran `npm test`');
  assert.equal(pastTense(tool('Grep parseOrder')), "searched for 'parseOrder'");
  assert.equal(pastTense(tool('WebSearch vitest flaky retry')), "searched the web for 'vitest flaky retry'");
  assert.equal(pastTense(tool('WebFetch https://docs.example.dev/a')), 'fetched docs.example.dev');
  assert.equal(pastTense(tool('Task Fix flaky test')), '', 'delegation is told by the spawn event');
  assert.equal(pastTense({ ts: 1, type: 'message', text: 'hello' }), '', 'messages are never quoted on the ticker');
});

const NOW = 10_000_000;
const parent = { id: 'p', harness: 'claude', model: 'claude-opus-5-5', status: 'running', title: 'Ship v2', startedAt: NOW - 600000, activity: [tool('Task Fix flaky test', NOW - 2000)] };
const child = { id: 'c', parentId: 'p', harness: 'claude', model: 'claude-haiku-4-5', status: 'running', title: 'You are a test fixer. The checkout spec fails 1 in 5 runs because...', startedAt: NOW - 1000, activity: [] };
const parentOf = (id) => (id === 'p' ? parent : null);

test('storyEvents: hand-off, work, hand-back and attention, each told once', () => {
  let r = storyEvents(undefined, child, { now: NOW, parentOf });
  assert.deepEqual(r.events.map((e) => e.kind), ['spawn']);
  assert.equal(tickerText(r.events[0]), "opus-5-5 → handed 'Fix flaky test' to haiku-4-5");
  assert.equal(r.events[0].model, 'haiku-4-5');

  const working = { ...child, activity: [tool('Edit web/app.js', NOW + 500)] };
  r = storyEvents(r.next, working, { now: NOW + 600, parentOf });
  assert.equal(tickerText(r.events[0]), 'haiku-4-5 edited app.js');
  const again = storyEvents(r.next, working, { now: NOW + 700, parentOf });
  assert.equal(again.events.length, 0, 'no repeat for the same activity');

  const done = { ...working, status: 'waiting' };
  r = storyEvents(again.next, done, { now: NOW + 900, parentOf });
  assert.deepEqual(r.events.map((e) => e.kind), ['finish']);
  assert.equal(tickerText(r.events[0]), "haiku-4-5 finished 'Fix flaky test' → back to opus-5-5");
  const later = storyEvents(r.next, { ...done, status: 'finished' }, { now: NOW + 30000, parentOf });
  assert.equal(later.events.length, 0, 'the later finished status does not repeat the hand-back');

  const root = { id: 'r', harness: 'claude', model: 'claude-sonnet-4-5', status: 'running', title: 'Draft release notes', startedAt: NOW - 50000, activity: [] };
  const r1 = storyEvents(undefined, root, { now: NOW });
  assert.equal(tickerText(r1.events[0]), "sonnet-4-5 walked on: 'Draft release notes'");
  const r2 = storyEvents(r1.next, { ...root, status: 'finished' }, { now: NOW + 1 });
  assert.equal(tickerText(r2.events[0]), "sonnet-4-5 finished 'Draft release notes'");

  const asking = { ...root, status: 'running', attention: { kind: 'permission', since: NOW, tool: 'bash' } };
  const r3 = storyEvents(r1.next, asking, { now: NOW + 2 });
  assert.equal(tickerText(r3.events.find((e) => e.kind === 'attn')), 'sonnet-4-5 needs your approval for bash');
});

test('storyEvents: sessions already on stage at connect (old start) are a baseline, not news', () => {
  const old = { ...child, startedAt: NOW - 10 * 60000 };
  assert.equal(storyEvents(undefined, old, { now: NOW, parentOf }).events.length, 0);
  const fin = { ...child, status: 'finished' };
  const r = storyEvents(undefined, fin, { now: NOW, parentOf });
  assert.equal(r.events.length, 0);
  assert.equal(r.next.done, true);
});

test('delegationTitle prefers the parent Task description, else a short child title', () => {
  assert.equal(delegationTitle(parent, child), 'Fix flaky test');
  assert.equal(delegationTitle({ activity: [] }, child), 'You are a test fixer');
  assert.equal(delegationTitle(null, { title: '' }), 'a task');
});

test('ticker keeps the last lines, always admits hand-offs, samples tool lines', () => {
  const t = createTicker({ max: 3, toolGapMs: 1000 });
  assert.ok(t.push({ kind: 'tool', who: 'a', phrase: 'read x' }, 0));
  assert.ok(!t.push({ kind: 'tool', who: 'b', phrase: 'read y' }, 500), 'tool lines are sampled');
  assert.ok(t.push({ kind: 'spawn', who: 'k', parentWho: 'p', title: 'T' }, 600));
  assert.ok(t.push({ kind: 'finish', who: 'k', parentWho: 'p', title: 'T' }, 700));
  assert.ok(t.push({ kind: 'tool', who: 'c', phrase: 'ran `ls`' }, 1200));
  assert.deepEqual(t.lines().map((l) => l.text), ["p → handed 'T' to k", "k finished 'T' → back to p", 'c ran `ls`']);
  assert.ok(!t.push({ kind: 'nope' }, 2000));
});

test('cardFor: running and waiting agents get a stand, idle and finished do not', () => {
  const s = { status: 'running', activity: [tool('Bash npm test', NOW - 1000)], speed: { tps: 46.4, basis: 'measured', ts: NOW - 500 } };
  assert.deepEqual(cardFor(s, NOW), { action: '$ npm test', cat: 'shell', tps: 46, attn: null });
  assert.equal(cardFor({ ...s, status: 'idle' }, NOW), null);
  assert.equal(cardFor({ ...s, status: 'finished' }, NOW), null);
  assert.equal(cardFor({ ...s, activity: [tool('Bash npm test', NOW - 200000)] }, NOW).action, '… thinking');
  assert.equal(cardFor({ ...s, speed: { tps: 40, basis: 'estimated', ts: NOW } }, NOW).tps, null, 'estimated speeds never shown as live');
  const w = cardFor({ ...s, status: 'waiting', attention: { kind: 'input', since: NOW } }, NOW);
  assert.equal(w.attn, 'input');
  assert.equal(w.action, 'Waiting for your reply');
});
