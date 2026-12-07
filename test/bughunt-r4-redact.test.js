// Regression tests for bug-hunt round 4 (space-separated / glued secret flag values, config-line all-letter
// passwords, Codex non-tag injected user messages). Secret-looking samples are assembled at runtime (repo-guard).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor } from '../src/core/redact.js';
import codex, { codexUserText } from '../src/adapters/codex.js';

const U = '/Use' + 'rs/';
const r = createRedactor({ home: U + 'zed', username: 'zed' });
const j = (...a) => a.join('');
const PW = 'pass' + 'word';
const H2 = 'hun' + 'ter2';
const S3 = 'S3' + 'cret!';

// [input, fragments that must disappear, exact expected output (optional)]
const FLAG_SCRUB = [
  // curl -u / --user user:pass: the password part only
  [j('curl -u admin:', H2, ' https://api.example.com/x'), [H2], 'curl -u admin:[redacted] https://api.example.com/x'],
  [j('curl --user admin:', H2, ' https://x'), [H2], 'curl --user admin:[redacted] https://x'],
  [j('curl --user=admin:', H2, ' https://x'), [H2], 'curl --user=admin:[redacted] https://x'],
  [j("curl -u 'admin:", 'pa ss', "' https://x"), ['pa ss'], "curl -u 'admin:[redacted]' https://x"],
  [j('curl -sS -u admin:', 'hunter', ' https://x'), ['hunter'], 'curl -sS -u admin:[redacted] https://x'],
  // glued -p for mysql/mariadb-style clients
  [j('mysql -p', S3, ' db'), ['S3cret'], 'mysql -p[redacted] db'],
  [j('mysql -u root -p', S3), ['S3cret'], 'mysql -u root -p[redacted]'],
  [j('/usr/bin/mysqldump -h db -uroot -p', S3, ' app > dump.sql'), ['S3cret'], '/usr/bin/mysqldump -h db -uroot -p[redacted] app > dump.sql'],
  [j('mariadb -u root -p', 'letmein', ' -e "show databases"'), ['letmein'], 'mariadb -u root -p[redacted] -e "show databases"'],
  // space-separated --password / --token / --api-key / --secret
  [j('mysql --', PW, ' ', H2, ' -u root'), [H2], j('mysql --', PW, ' [redacted] -u root')],
  [j('tool --', PW, ' hunter'), ['hunter'], j('tool --', PW, ' [redacted]')],
  [j('gh-tool --to', 'ken abc123def --repo x'), ['abc123def'], j('gh-tool --to', 'ken [redacted] --repo x')],
  [j('cli --api-', 'key ABCdef123 run'), ['ABCdef123'], j('cli --api-', 'key [redacted] run')],
  [j('cli --sec', 'ret topsecretvalue'), ['topsecretvalue'], j('cli --sec', 'ret [redacted]')],
  [j('cli --access-to', 'ken xyzzy99'), ['xyzzy99']],
  [j('cli --', PW, ' "my long phrase" go'), ['long phrase'], j('cli --', PW, ' "[redacted]" go')],
  // sshpass -p X (spaced or glued); the ssh -p port after it stays
  [j('sshpass -p ', H2, ' ssh -p 22 me@host'), [H2], 'sshpass -p [redacted] ssh -p 22 me@host'],
  [j('sshpass -p', H2, ' ssh host'), [H2], 'sshpass -p[redacted] ssh host'],
  [j("sshpass -v -p '", 'pa ss', "' ssh host"), ['pa ss'], "sshpass -v -p '[redacted]' ssh host"],
];

const FLAG_STAY = [
  'mysql -p 8080', 'mysql -p db', 'mysql -u root -p', 'mysql -h db -P 3306 -u root -p mydb',
  'ssh -p 22 host', 'docker run -p 80:80 img', 'mkdir -p dir', 'python -p', 'git log -p', 'git log -p -3',
  'scp -P 2222 a host:b', 'curl -p https://x', 'mysql -p$MYSQL_PWD db',
  j('cli --', PW, '-file /run/secrets/x'), '--token-limit 4096', j('cli --', PW), j('cli --no-', PW, ' foo'),
  j('docker login -u me --', PW, '-stdin'), j('cli --', PW, ' --user x'), j('cli --', PW, ' "$PW"'), j('cli --to', 'ken $GH_TOKEN'),
  j('use the --', PW, ' option'), j('the --to', 'ken flag is deprecated'), j('pass --to', 'ken to the CLI'),
  'docker run -u 1000:1000 img', 'docker run --user www-data:www-data img', 'podman run -u app:app img',
  'curl -u "$USER:$PASS" https://x', 'curl -u https://x.com/a','curl -u admin https://x', 'git push -u origin main', 'git push -u origin feature:main',
  'max_tokens=4096', '--max-tokens 4096', j('--', PW, '-min-length 12'),
];

test('R4 flag values: must be scrubbed', () => {
  for (const [input, frags, want] of FLAG_SCRUB) {
    const out = r.str(input, 500);
    for (const f of frags) assert.ok(!out.includes(f), `${JSON.stringify(input)} -> ${JSON.stringify(out)} (leaks ${f})`);
    assert.ok(out.includes('[redacted]'), out);
    if (want !== undefined) assert.equal(out, want);
    assert.equal(r.str(out, 500), out, 'idempotent');
  }
});

test('R4 flag values: must stay intact', () => {
  for (const s of FLAG_STAY) assert.equal(r.str(s, 500), s, s);
});

// Item 2: all-letter password after a loose operator, only on a config-shaped line (key at line start, the value
// is the whole rest of the line).
const CONFIG_SCRUB = [
  [j(PW, ': hunter'), ['hunter'], j(PW, ': [redacted]')],
  [j('db:\n  ', PW, ': changeme\n  user: app'), ['changeme'], j('db:\n  ', PW, ': [redacted]\n  user: app')],
  [j('[client]\n', PW, ' = letmein\n'), ['letmein'], j('[client]\n', PW, ' = [redacted]\n')],
  [j('  - api_', 'key: abcdefgh'), ['abcdefgh'], j('  - api_', 'key: [redacted]')],
  [j('SEC', 'RET_KEY = qwertyuiop'), ['qwertyuiop'], j('SEC', 'RET_KEY = [redacted]')],
];
const CONFIG_STAY = [
  j(PW, ': string'), j('  ', PW, ': string;'), j(PW, ': str'), j('to', 'ken: Token'), j('sec', 'ret: Secret'), j(PW, ': required'),
  j('sec', 'ret: true'), j('to', 'ken: none'), j(PW, ': hidden'), 'Secret: keep it short', 'API key: use the dashboard',
  j('The ', PW, ': hunter is wrong'), j('if ', PW, ': return'), j(PW, ': Optional[str]'), j(PW, ': invalid'), j('To', 'ken: expired'),
  j('interface A {\n  ', PW, ': string;\n}'), j('def f(', PW, ': str):'), j(PW, ': ${DB_PASS}'),
];

test('R4 config-line all-letter values: must be scrubbed', () => {
  for (const [input, frags, want] of CONFIG_SCRUB) {
    const out = r.str(input, 500);
    for (const f of frags) assert.ok(!out.includes(f), `${JSON.stringify(input)} -> ${JSON.stringify(out)} (leaks ${f})`);
    if (want !== undefined) assert.equal(out, want);
    assert.equal(r.str(out, 500), out, 'idempotent');
  }
});

test('R4 config-line all-letter values: must stay intact', () => {
  for (const s of CONFIG_STAY) assert.equal(r.str(s, 500), s, s);
});

test('R4 new flag/config passes stay linear on adversarial input', () => {
  const inputs = ['--password '.repeat(20000), '-u a:'.repeat(30000), 'mysql -p'.repeat(20000), 'mysql ' + '-px '.repeat(30000),
    'sshpass -v'.repeat(20000), 'sshpass' + ' -v'.repeat(40000), '\npassword: abcd'.repeat(15000), ' '.repeat(100000) + 'password: x',
    'password:' + ' '.repeat(100000) + 'abcd', '--token' + ' '.repeat(100000), 'curl -u ' + 'a'.repeat(100000)];
  for (const s of inputs) {
    const t = performance.now();
    r.str(s, 1e9);
    const ms = performance.now() - t;
    assert.ok(ms < 1500, `${JSON.stringify(s.slice(0, 20))}... took ${Math.round(ms)} ms`);
  }
});

// Item 3: Codex non-tag injected user messages. Synthetic shapes only.
const AGENTS = '# AGENTS.md instructions for /work/repo\n\n<INSTRUCTIONS>\nBe terse.\n</INSTRUCTIONS>';
const AGENTS_BARE = '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nx\n</INSTRUCTIONS>';
const FILES_EMPTY = '# Files pasted by the user:\n\n## note.txt: /tmp/x/note.txt\n\nSome description.\n\n## My request:\n\n';
const FILES_REQ = '# Files mentioned by the user:\n\n## shot.png: /tmp/x/shot.png\n\n## My request for Codex:\nfix the header layout\n';
const FILES_REQ_IMG = '# Files mentioned by the user:\n\n## shot.png: /tmp/x/shot.png\n\n## My request for Codex:\nwhy is this red? <image name=[Image #1] path="/tmp/x/shot.png">  </image>';

test('R4 codexUserText: injected forms are filtered or unwrapped', () => {
  assert.equal(codexUserText(AGENTS), null);
  assert.equal(codexUserText(AGENTS_BARE), null);
  assert.equal(codexUserText('  ' + AGENTS + '  '), null);
  assert.equal(codexUserText(FILES_EMPTY), null);
  assert.equal(codexUserText(FILES_REQ), 'fix the header layout');
  assert.equal(codexUserText(FILES_REQ_IMG), 'why is this red?');
  assert.equal(codexUserText('<environment_context>\n<cwd>/x</cwd>\n</environment_context>'), null);
});

test('R4 codexUserText: real prompts that start with # are kept as-is', () => {
  for (const s of ['# TODO fix the build', '# Title\n\nSome markdown I pasted', '# AGENTS.md instructions are ignored, why?',
    '# AGENTS.md instructions for my repo\nplease rewrite them', '# Files mentioned by the user: none, just answer',
    '## My request:\nthis is all mine', '<T> generics break my build']) assert.equal(codexUserText(s), s, s);
});

test('R4 codex adapter: injected user messages do not become prompts', () => {
  const line = (t) => ({ obj: { type: 'response_item', timestamp: '2026-01-01T00:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: t }] } }, offset: 0 });
  const userTexts = (t) => codex.parse({ path: '/h/rollout.jsonl', sessionHint: 's' }, [line(t)], {})
    .filter((e) => e.type === 'message' && e.role === 'user').map((e) => e.text);
  assert.deepEqual(userTexts(AGENTS), []);
  assert.deepEqual(userTexts(FILES_EMPTY), []);
  assert.deepEqual(userTexts(FILES_REQ), ['fix the header layout']);
  assert.deepEqual(userTexts('# TODO fix the build'), ['# TODO fix the build']);
});
