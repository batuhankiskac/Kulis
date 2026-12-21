// Generates corpus.json: input -> output pairs from the JS redactor (src/core/redact.js, the reference), which the
// Go tests replay. Usage (from the repo root):
//   node go/internal/redact/testdata/gen_corpus.mjs [recorded.jsonl]
// recorded.jsonl (optional) holds {fn, s|t, ...} calls captured from a run of the Node test suite with an
// instrumented redact.js. Strings are stored rot13/rot5-encoded so no secret-shaped literal sits in the repo
// (repo-guard), and every sample below is assembled at runtime for the same reason.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { userInfo } from 'node:os';
import { createRedactor, cutText, scrubSecretText } from '../../../../src/core/redact.js';

const out = fileURLToPath(new URL('./corpus.json', import.meta.url));
// rot13 on ASCII letters, rot5 on digits: keeps the corpus small and readable-ish while no secret-shaped literal
// (key prefixes, auth headers, PEM markers, long hex) survives in the file.
const rot = (s) => s.replace(/[A-Za-z0-9]/g, (c) => {
  const x = c.charCodeAt(0);
  if (x <= 57) return String.fromCharCode(48 + ((x - 48 + 5) % 10));
  const b = x <= 90 ? 65 : 97;
  return String.fromCharCode(b + ((x - b + 13) % 26));
});
const HOME = '/ho' + 'me/' + 'zed';
const j = (...a) => a.join('');

const cases = [];
const seen = new Set();
function add(c) {
  const s = c.s ?? c.t;
  if (typeof s !== 'string' || !s.isWellFormed() || s.length > 3000) return;
  const k = JSON.stringify([c.fn, s, c.n, c.max, c.more, c.split, c.showPaths, c.maxSnippet, c.home, c.username]);
  if (seen.has(k)) return;
  seen.add(k);
  cases.push(c);
}

// 1. Calls recorded from the Node test suite.
if (process.argv[2]) {
  for (const l of readFileSync(process.argv[2], 'utf8').split('\n')) {
    if (!l) continue;
    const o = JSON.parse(l);
    if (o.fn === 'str' || o.fn === 'path') {
      // Homes of the recording run (temp dirs, the machine's own) are replaced by a synthetic one, in the text too,
      // and the machine's own user name by a synthetic one.
      const s = typeof o.home === 'string' && o.home.length > 1 ? o.s.split(o.home).join(HOME) : o.s;
      const username = o.username === userInfo().username ? 'zed' : o.username;
      add({ ...o, s, home: typeof o.home === 'string' ? HOME : undefined, username });
    } else add(o);
  }
}

// 2. Hand-written tricky strings.
const PW = 'pass' + 'word', TOK = 'to' + 'ken', SEC = 'sec' + 'ret', AUTHZ = 'Author' + 'ization', BEA = 'Bear' + 'er', BAS = 'Bas' + 'ic';
const SK = 'sk' + '-', GH = 'gh' + 'p_', AK = 'AK' + 'IA', JWT = 'ey' + 'J';
const LONGTOK = 'Ab1' + 'Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3';
const HEX = 'deadbeef'.repeat(5);
const hand = [
  j(SK, 'ant-api03-', LONGTOK), j(GH, LONGTOK), j(AK, 'ABCDEFGHIJKLMNOP'), j(JWT, 'hbGciOiJIUzI1NiJ9.', JWT, 'zdWIiOiIxMjM0NTY3ODkwIn0.sig_nature'),
  HEX, 'commit ' + HEX.slice(0, 31) + ' and ' + HEX.slice(0, 33), 'tok_' + HEX, 'x' + HEX + 'y',
  j('https://hooks.slack.com/', 'services/T000/B000/XXXX'), j('-----BEGIN RSA PRIV', 'ATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'),
  j('-----BEGIN PRIV', 'ATE KEY-----\nMIIEvQ clipped'), j('postgres://u:', 'p@ss@db/x'), j('redis://:', 'pw@h'), 'ftp://user:pa/ss@host',
  j('curl -H "', AUTHZ, ': ', BEA, ' ', LONGTOK, '" https://api.example.com'), j("curl -H '", AUTHZ, ': ', BAS, " dXNlcjpwYXNz' x"),
  j(AUTHZ, ': Token abc def; next'), j('"', AUTHZ, '": "Bot abc.def"'), j('{\\"', AUTHZ.toLowerCase(), '\\":\\"ApiKey zz\\"}'),
  j(AUTHZ, ' => [ "Key q1"]'), j(AUTHZ, '= Token token="abc def" x'), j(BEA, ' ', LONGTOK), j(BEA.toLowerCase(), ' ', LONGTOK), j(BAS, ' QUJDREVGR0g='),
  j('export ', PW.toUpperCase(), '=hunter2 && echo'), j(PW, '="a\\"b c"'), j(PW, "='x'"), j(PW, '=\'\'') , j('{"', PW, '":"x\\\\"}'),
  j('curl -d "{\\"', PW, '\\":\\"ab\\\\\\"cd\\"}"'), j('curl -d "{\\"', TOK, '\\":\\"\\"}"'), j(TOK, ': ${X}'), j(TOK, '=<x>'), j(TOK, '=***'),
  j('db.', PW, ' = "x y"'), j('env.', SEC, '=abc123'), j('my', SEC, 'Key: abc1'), j('API_KEY=', LONGTOK), j('apiKey: "', LONGTOK, '"'),
  j('mysql -u root -p"pa ss" db; ls'), j("mysql -p'it''s' db"), j('mysqldump -pabc | gzip'), j('mariadb -e "select 1" -pX1 ; y'),
  j('sshpass -p "$PW" ssh h'), j('sshpass -f file -p x1 ssh'), j('curl -u "a:b c" x'), j('sudo -u www:data x'), j('curl --auth a:b'),
  j('cli --', TOK, '=abc --', PW, ' "" x'), j('cli --', SEC, '-key \'q w\''), j('cli --', PW, ' a.'), j('--', TOK, ' id=x'),
  j('  ', PW, ': hunter\n'), j('- ', TOK, ': abcdefgh'), j('x ', PW, ': hunter'), j(PW, ': Hunter'), j(PW, ': hunTer'),
  'a\u00a0' + PW + '\u00a0=\u00a0hunter2', PW + '=\u2028abc', PW + '=abc\u3000def', PW + '=ab\ufeffcd', PW + '=ab\u0085cd',
  j(BEA, '\u00a0', LONGTOK), j(BEA, '\u0085', LONGTOK), j('\u212Aey: abc1'), j(PW, ': \u0130nt'), j(PW, ': ma\u212Aed'),
  '😀'.repeat(50), '中文'.repeat(100) + LONGTOK, 'é' + LONGTOK + 'é', LONGTOK + '/' + LONGTOK + '/short', 'a/b/' + 'Q'.repeat(40) + '1a',
  'word '.repeat(60), j(PW, '=', '😀'.repeat(300)), j(PW, ': "', 'x'.repeat(400), '"'), j('see ', HOME, '/src and zed@host'), HOME, HOME + '/',
  j('{"cwd":"', HOME, '/p","', TOK, '":"abc"}'), 'C:\\Users\\zed\\proj', 'a://b:c@d', 'x://y:' + 'z'.repeat(50),
  ...[30, 31, 32, 33, 34].flatMap((k) => [LONGTOK.slice(0, k), LONGTOK.slice(0, k) + '=', LONGTOK.slice(0, k) + '===', 'a/' + LONGTOK.slice(0, k) + '/b',
    HEX.repeat(2).slice(0, k), '_' + HEX.repeat(2).slice(0, k) + 'g', 'z' + LONGTOK.slice(0, k)]),
];
const cfgs = [{ home: HOME, username: 'zed' }, { home: HOME, username: 'zed', showPaths: true }, { home: '/', username: 'ab' }, {}];
for (const s of hand) for (const c of cfgs) {
  for (const max of [undefined, 33, 500]) add({ fn: 'str', ...c, s, max });
  add({ fn: 'path', ...c, s });
}
for (const s of hand) add({ fn: 'scrub', s });

// 3. Seeded fuzz over secret-relevant fragments.
let seed = 42;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const FR = [PW, TOK, SEC, 'api_key', 'API_KEY', '=', '=', ':', ': ', ' ', ' ', '"', "'", '\\', '\\"', '-p', ' -p', 'mysql ', 'sshpass ', '--' + TOK + ' ',
  '--' + PW + '=', ' -u ', 'a:b', '@', '://', 'https', 'A', 'z', '9', '0', '/', '\n', '\t', '😀', '\u00a0', 'é', '中', SK, GH, BEA + ' ', BAS + ' ',
  AUTHZ + ': ', '-H "', LONGTOK, HEX.slice(0, 33), 'abc', 'Key', '$X', '${Y}', '(', ')', ',', ';', '&', '|', '.', '-', '_', '=='];
for (let i = 0; i < 1500; i++) {
  let s = '';
  const k = 1 + rnd(14);
  for (let q = 0; q < k; q++) s += FR[rnd(FR.length)];
  add({ fn: 'str', home: HOME, username: 'zed', s, max: 500 });
  add({ fn: 'str', home: HOME, username: 'zed', s, max: 1 + rnd(40) });
  add({ fn: 'scrub', s });
}

// 4. cutText over several n and option combinations.
const CUTS = [...hand, 'plain words here and there', 'id=' + LONGTOK, 'path/to/' + LONGTOK, 'fix-login-bug-2024-01', 'handler_v2_final_x9',
  'a "' + LONGTOK + '"', '{"a":"b","url":"https://u:pw', 'https://u:pa/ss', '😀a😀b😀c😀d😀', 'x'.repeat(30) + ' ' + LONGTOK];
for (const t0 of CUTS) for (const n of [0, 1, 2, 5, 9, 10, 17, 24, 40, 80]) for (const more of [false, true]) for (const split of [false, true]) {
  const t = t0.length > 120 ? t0.slice(0, 120 + (/[\uD800-\uDBFF]/.test(t0[119]) ? 1 : 0)) : t0; // n <= 80 never looks further
  add({ fn: 'cut', t, n, more, split });
}

const groups = new Map();
for (const c of cases) {
  const s = c.s ?? c.t;
  let res;
  if (c.fn === 'scrub') res = scrubSecretText(s);
  else if (c.fn === 'cut') res = cutText(s, c.n, { more: c.more, split: c.split });
  else {
    const r = createRedactor({ home: c.home, username: c.username, showPaths: !!c.showPaths, ...(c.maxSnippet !== undefined ? { maxSnippet: c.maxSnippet } : {}) });
    res = c.fn === 'path' ? r.path(s) : c.max === undefined ? r.str(s) : r.str(s, c.max);
  }
  const g = { fn: c.fn };
  if (c.fn === 'str' || c.fn === 'path') {
    g.home = c.home ?? '';
    g.user = c.username ?? '';
    g.showPaths = !!c.showPaths;
    g.maxSnippet = c.maxSnippet ?? 160;
    g.max = c.max ?? -1; // -1: default (maxSnippet)
  }
  if (c.fn === 'cut') Object.assign(g, { n: c.n, more: !!c.more, split: !!c.split });
  const k = JSON.stringify(g);
  if (!groups.has(k)) groups.set(k, { ...g, rows: [] });
  groups.get(k).rows.push([rot(s), rot(res)]);
}
const list = [...groups.values()];
writeFileSync(out, '[\n' + list.map((g) => JSON.stringify(g)).join(',\n') + '\n]\n');
console.log(`${cases.length} cases in ${list.length} groups -> ${out}`);
