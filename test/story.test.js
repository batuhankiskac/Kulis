// Pure "story" helpers behind the Stage: tool categories (note glyphs), music-stand text and the past-tense
// phrases of the notes (web/lib/story.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { toolCategory, shortAction, pastTense, shortTitle, cardFor, NOTE_CATS, NOTE_ORDER } from '../web/lib/story.js';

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
