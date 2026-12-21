// Native notification senders per platform: argv shape, no text inside the PowerShell script, error swallowing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createNotifier, notifySendSend, powershellSend, windowsAppId, TOAST_SCRIPT, POWERSHELL_AUMID, KULIS_AUMID,
} from '../src/core/notifier.js';

const fake = () => {
  const calls = [];
  const impl = (prog, args, opts, cb) => { calls.push({ prog, args, opts }); return { on() {} }; };
  return { calls, impl };
};

test('linux: notify-send argv, clipped and control chars stripped', () => {
  const { calls, impl } = fake();
  notifySendSend('Ti\ntle', 'x'.repeat(300), impl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].prog, 'notify-send');
  assert.deepEqual(calls[0].args.slice(0, 2), ['--app-name=Kulis', 'Ti tle']);
  assert.equal(calls[0].args[2].length, 200);
  assert.ok(calls[0].opts.timeout > 0);
  assert.equal(calls[0].opts.shell, undefined);
});

test('win32: text only travels in env, never inside the -Command string', () => {
  const { calls, impl } = fake();
  const title = 'T"; Remove-Item -Recurse C:\\ #';
  const body = "b'<x>&\n$(calc)";
  powershellSend(title, body, impl, { exists: () => false, env: { APPDATA: 'C:\\A', PATH: 'p' } });
  const [c] = calls;
  assert.equal(c.prog, 'powershell.exe');
  assert.deepEqual(c.args.slice(0, 6), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden']);
  assert.equal(c.args[6], '-Command');
  assert.equal(c.args[7], TOAST_SCRIPT);
  assert.equal(c.args.length, 8);
  for (const a of c.args) { assert.ok(!a.includes('Remove-Item')); assert.ok(!a.includes('calc')); }
  assert.equal(c.opts.windowsHide, true);
  assert.equal(c.opts.env.KULIS_NOTE_TITLE, title);
  assert.equal(c.opts.env.KULIS_NOTE_BODY, "b'<x>& $(calc)");
  assert.equal(c.opts.env.KULIS_NOTE_APPID, POWERSHELL_AUMID);
  assert.equal(c.opts.env.PATH, 'p');
  assert.match(TOAST_SCRIPT, /SecurityElement\]::Escape/);
  assert.match(TOAST_SCRIPT, /CreateToastNotifier\(\$env:KULIS_NOTE_APPID\)/);
});

test('win32: appId is Kulis.Kulis only when the Start menu shortcut exists', () => {
  const seen = [];
  const env = { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' };
  assert.equal(windowsAppId({ exists: (p) => { seen.push(p); return true; }, env }), KULIS_AUMID);
  assert.match(seen[0].replace(/\\/g, '/'), /Microsoft\/Windows\/Start Menu\/Programs\/Kulis\.lnk$/);
  assert.equal(windowsAppId({ exists: () => false, env }), POWERSHELL_AUMID);
  assert.equal(windowsAppId({ exists: () => true, env: {} }), POWERSHELL_AUMID);
  assert.equal(windowsAppId({ exists: () => { throw new Error('x'); }, env }), POWERSHELL_AUMID);
  const { calls, impl } = fake();
  powershellSend('t', 'b', impl, { exists: () => true, env });
  assert.equal(calls[0].opts.env.KULIS_NOTE_APPID, 'Kulis.Kulis');
});

test('senders swallow sync throws and async ENOENT errors', () => {
  const boom = () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); };
  assert.doesNotThrow(() => notifySendSend('t', 'b', boom));
  assert.doesNotThrow(() => powershellSend('t', 'b', boom, { exists: () => false, env: {} }));
  let handler;
  const impl = () => ({ on: (ev, fn) => { if (ev === 'error') handler = fn; } });
  notifySendSend('t', 'b', impl);
  assert.equal(typeof handler, 'function');
  assert.doesNotThrow(() => handler(new Error('ENOENT')));
  assert.doesNotThrow(() => notifySendSend('t', 'b', () => undefined));
});

test('nativeEnabled per platform (observed through item.native)', () => {
  for (const [platform, want] of [['darwin', true], ['linux', true], ['win32', true], ['freebsd', false]]) {
    const sent = [];
    const n = createNotifier({ now: () => 1, platform, send: (t, b) => sent.push([t, b]) });
    n.markReady();
    const out = n.observe([{ id: 'a', from: 'running', to: 'finished', isRoot: true, label: 'A', lastActivityAt: 1 }]);
    assert.equal(out[0].native, want, platform);
    assert.equal(sent.length, want ? 1 : 0, platform);
  }
});
