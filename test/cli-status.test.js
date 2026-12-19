// CLI status tests: spawn bin/kulis.js against local loopback HTTP servers. No external network, no app launch.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/kulis.js', import.meta.url));

function startServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const closeServer = (server) => new Promise((resolve) => {
  server.closeAllConnections?.();
  server.close(() => resolve());
});

function runCli(args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ status: null, stdout, stderr: String(e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}

test('status --json reports a running server summary', async () => {
  const summary = {
    running: 2,
    waiting: 1,
    attention: [{ id: 's1', label: 'demo', kind: 'input' }],
    today: { apiEquivalentUsd: 1.5, billedUsd: 0, tokens: 1000 },
    limits: [{ id: 'claude', label: 'Claude · 5h', usedPct: 42, estimated: true }],
  };
  const { server, port } = await startServer((req, res) => {
    assert.equal(req.url, '/api/summary');
    assert.equal(req.headers.host, `127.0.0.1:${port}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(summary));
  });
  try {
    const r = await runCli(['status', '--port', String(port), '--json']);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out, { running: true, port, url: `http://127.0.0.1:${port}`, summary });
  } finally { await closeServer(server); }
});

test('status human output summarises counts, attention and limits', async () => {
  const summary = {
    running: 3,
    waiting: 2,
    attention: [
      { id: 'a', label: 'alpha', kind: 'input' },
      { id: 'b', label: 'beta', kind: 'permission' },
      { id: 'c', label: 'gamma', kind: 'stalled' },
    ],
    today: { apiEquivalentUsd: 0.25, billedUsd: 0, tokens: 10 },
    limits: [
      { id: 'claude', label: 'Claude · 5h', usedPct: 42, estimated: true },
      { id: 'codex', label: 'Codex · weekly', usedPct: 10, estimated: false },
    ],
  };
  const { server, port } = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(summary));
  });
  try {
    const r = await runCli(['status', '--port', String(port)]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^Kulis is running at http://127\\.0\\.0\\.1:${port}$`, 'm'));
    assert.match(r.stdout, /Running: 3 · Waiting on you: 2 · Today: \$0\.25/);
    assert.match(r.stdout, /- alpha — waiting for input/);
    assert.match(r.stdout, /- beta — waiting for permission/);
    assert.match(r.stdout, /- gamma — stalled/);
    assert.match(r.stdout, /- Claude · 5h: 42% \(est\.\)/);
    assert.match(r.stdout, /- Codex · weekly: 10%/);
  } finally { await closeServer(server); }
});

test('status falls back to /api/snapshot when /api/summary is 404', async () => {
  const { server, port } = await startServer((req, res) => {
    if (req.url === '/api/snapshot') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ totals: { running: 4, waiting: 1 } }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  try {
    const r = await runCli(['status', '--port', String(port), '--json']);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.running, true);
    assert.deepEqual(out.summary, { running: 4, waiting: 1, attention: [], today: null, limits: [] });
  } finally { await closeServer(server); }
});

test('status --json reports not answering on a closed port', async () => {
  const { server, port } = await startServer((req, res) => { res.writeHead(500); res.end(); });
  await closeServer(server);
  const r = await runCli(['status', '--port', String(port), '--json']);
  assert.equal(r.status, 1);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out, { running: false, port, url: `http://127.0.0.1:${port}`, error: 'not_answering' });
});

test('status rejects --port 0 and inline boolean values', async () => {
  const zero = await runCli(['status', '--port', '0']);
  assert.equal(zero.status, 2);
  const inline = await runCli(['status', '--json=1']);
  assert.equal(inline.status, 2);
  assert.match(inline.stderr, /takes no value/);
});

test('--help lists the status command', async () => {
  const r = await runCli(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^\s+status\s+ask the running Kulis server/m);
});
