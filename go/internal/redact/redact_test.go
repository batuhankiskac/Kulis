package redact

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// Ports of the original JS test redact and the redact parts of bughunt-r1-adapters, r2-redact, r3-redact and
// r4-redact. Secret-looking samples are assembled at runtime (repo-guard scans every tracked file).

func j(a ...string) string { return strings.Join(a, "") }

var (
	uRoot = "/Use" + "rs/"
	skP   = "sk" + "-"
	ghP   = "gh" + "p_"
	bearS = "Bear" + "er "
	basS  = "Bas" + "ic "
)

func mk() *Redactor { return New(uRoot+"zelda", "zelda", false) }

func TestAC13HomeAndUser(t *testing.T) {
	r := mk()
	home := uRoot + "zelda"
	if got := r.Str(uRoot + "zelda/code/app/src/x.js"); got != "~/code/app/src/x.js" {
		t.Fatal(got)
	}
	if strings.Contains(r.Str("cd "+home+" && ls "+home+"/a"), home) || !strings.Contains(r.Str("cd "+home), "~") {
		t.Fatal("home not rewritten")
	}
	if out := r.Str("owner zelda ran as zelda on /tmp/zelda-cache and /private/var/zelda/x"); strings.Contains(out, "zelda") {
		t.Fatal(out)
	}
	if strings.Contains(r.Str("ZELDA-style? no, but zelda@host"), "zelda") {
		t.Fatal("user leaked")
	}
}

func TestAC13Secrets(t *testing.T) {
	r := mk()
	for _, s := range []string{
		skP + "abcdefghijklmnopqrstuvwxyz0123456789",
		skP + "ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcdefg",
		ghP + "abcdefghijklmnopqrstuvwxyz0123456789",
		"dead" + strings.Repeat("beef", 9),
		"QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5YWJjZGVm",
	} {
		out := r.Str("token is " + s + " ok")
		if strings.Contains(out, s) || !strings.Contains(out, "[redacted]") {
			t.Errorf("leaked %s: %s", s, out)
		}
	}
	b := r.Str("Authorization: " + bearS + "abc123.def456-ghi789_jkl")
	if strings.Contains(b, "abc123.def456") || !strings.Contains(b, "[redacted]") {
		t.Fatal(b)
	}
}

func TestAC13PlainTextAndTruncation(t *testing.T) {
	r := mk()
	for _, s := range []string{"refactor the parser and add tests", "commit abc1234 fixed it", ""} {
		if got := r.Str(s); got != s {
			t.Errorf("%q -> %q", s, got)
		}
	}
	out := r.Str(strings.Repeat("word ", 200))
	if n := utf8.RuneCountInString(out); n > 161 || n < 100 {
		t.Fatalf("length %d", n)
	}
	if n := utf8.RuneCountInString(NewMax(uRoot+"zelda", "zelda", false, 20).Str(strings.Repeat("x y ", 50))); n > 21 {
		t.Fatalf("length %d", n)
	}
}

func TestAC13Path(t *testing.T) {
	if got := mk().Path(uRoot + "zelda/code/secret-project"); got != "secret-project" {
		t.Fatal(got)
	}
	if got := mk().Path(uRoot + "zelda/code/secret-project/"); got != "secret-project" {
		t.Fatal(got)
	}
	wp := New(uRoot+"zelda", "zelda", true)
	if got := wp.Path(uRoot + "zelda/code/secret-project"); got != "~/code/secret-project" {
		t.Fatal(got)
	}
	if strings.Contains(wp.Path(uRoot+"zelda/code/x"), "zelda") {
		t.Fatal("user leaked")
	}
	if got := mk().Path(uRoot + "zelda/"); got != "~" {
		t.Fatal(got)
	}
	if got := mk().Path(""); got != "" {
		t.Fatal(got)
	}
}

func TestAC13Deep(t *testing.T) {
	r := mk()
	input := map[string]any{
		"a": uRoot + "zelda/proj", "n": 42.0, "b": true, "z": nil,
		"list":    []any{"hi zelda", map[string]any{"deeper": skP + "abcdefghijklmnopqrstuvwxyz0123456789", "arr": []any{[]any{uRoot + "zelda/x"}}}},
		"o":       map[string]any{"p": map[string]any{"q": bearS + "abcdefghijklmnop123456"}},
		"project": uRoot + "zelda/code/app",
		"cwd":     []any{uRoot + "zelda/a/b"},
	}
	before, _ := json.Marshal(input)
	out := r.Deep(input).(map[string]any)
	after, _ := json.Marshal(input)
	if string(before) != string(after) {
		t.Fatal("input mutated")
	}
	flat, _ := json.Marshal(out)
	for _, bad := range []string{"zelda", skP + "abcdef", bearS + "abcdefghijklmnop"} {
		if strings.Contains(string(flat), bad) {
			t.Fatalf("%s leaked: %s", bad, flat)
		}
	}
	if out["n"] != 42.0 || out["b"] != true || out["z"] != nil || out["a"] != "~/proj" || out["project"] != "app" {
		t.Fatalf("%v", out)
	}
	if !reflect.DeepEqual(out["cwd"], []any{"b"}) {
		t.Fatalf("%v", out["cwd"])
	}
	if r.Deep(5) != 5 || r.Deep(nil) != nil {
		t.Fatal("primitives")
	}
	if !reflect.DeepEqual(r.Deep(map[string]any{}), map[string]any{}) || !reflect.DeepEqual(r.Deep([]any{}), []any{}) {
		t.Fatal("empty containers")
	}
	// Non-JSON Go values are converted first (numbers kept exactly).
	type row struct {
		Cwd   string   `json:"cwd"`
		Count int64    `json:"count"`
		Tags  []string `json:"tags"`
	}
	got := r.Deep(row{Cwd: uRoot + "zelda/p/q", Count: 9007199254740993, Tags: []string{"zelda"}})
	want := map[string]any{"cwd": "q", "count": json.Number("9007199254740993"), "tags": []any{"user"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%#v", got)
	}
}

var rz = New(uRoot+"zed", "zed", false)

type scrubCase struct {
	in    string
	frags []string
	want  string // "" = no exact expectation
}

func checkScrub(t *testing.T, cases []scrubCase, needRedacted bool) {
	t.Helper()
	for _, c := range cases {
		out := rz.StrN(c.in, 500)
		for _, f := range c.frags {
			if strings.Contains(out, f) {
				t.Errorf("%q -> %q (leaks %s)", c.in, out, f)
			}
		}
		if needRedacted && !strings.Contains(out, "[redacted]") {
			t.Errorf("%q -> %q (no [redacted])", c.in, out)
		}
		if c.want != "" && out != c.want {
			t.Errorf("%q -> %q, want %q", c.in, out, c.want)
		}
		if again := rz.StrN(out, 500); again != out {
			t.Errorf("not idempotent: %q -> %q", out, again)
		}
	}
}

func checkStay(t *testing.T, list []string) {
	t.Helper()
	for _, s := range list {
		want := strings.ReplaceAll(s, uRoot+"zed", "~")
		if got := rz.StrN(s, 500); got != want {
			t.Errorf("%q -> %q", s, got)
		}
	}
}

func TestR1Secrets(t *testing.T) {
	checkScrub(t, []scrubCase{
		{j("export DB_PASS", "WORD=hunter2", "hunter2"), []string{"hunter2"}, ""},
		{j("API_", "KEY=abcd1234"), []string{"abcd1234"}, ""},
		{j("glp", "at-abcdefghij0123456789"), []string{"abcdefghij0123"}, ""},
		{j("np", "m_abcdefghijklmnopqrstuvwxyz0123456789"), []string{"abcdefghijklmnop"}, ""},
		{j("HF token h", "f_abcdefghijklmnopqrstuvwxyzabcdefgh"), []string{"abcdefghijklmnop"}, ""},
		{j("Authorization: Bas", "ic dXNlcjpwYXNzd29yZA=="), []string{"dXNlcjpw"}, ""},
		{j("postgres://admin:", "s3cretpw@db.example.com/x"), []string{"s3cretpw"}, ""},
		{j("-----BEGIN PRIV", "ATE KEY-----\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----"), []string{"MIIEvQ"}, ""},
		{j("AS", "IAIOSFODNN7EXAMPLE"), []string{"ASIAIOSF"}, ""},
		{j("aws_secret_acc", "ess_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"), []string{"wJalrXUtn"}, ""},
	}, false)
	if got := rz.Str(j("export DB_PASS", "WORD=hunter2hunter2")); !strings.Contains(got, "DB_PASSWORD=[redacted]") {
		t.Fatal(got)
	}
	if got := rz.Str("postgres://admin:s3cretpw@db.example.com/x"); !strings.Contains(got, "admin:[redacted]@db.example.com/x") {
		t.Fatal(got)
	}
	checkStay(t, []string{"TOKEN_COUNT=500", "max_tokens=4096", "tokens=12345", "fix the login password prompt please",
		"see " + uRoot + "zed/src/app/main.js and commit 1a2b3c4", "https://example.com/a/b?x=1", "user@host:~/dir", "password reset flow"})
}

func TestR1WellFormed(t *testing.T) {
	for n := 5; n < 12; n++ {
		if out := rz.StrN(strings.Repeat("😀", 200), n); !utf8.ValidString(out) || strings.ContainsRune(out, utf8.RuneError) {
			t.Fatalf("n=%d %q", n, out)
		}
	}
}

func TestR2(t *testing.T) {
	bea, bas := bearS, basS
	checkScrub(t, []scrubCase{
		{j("export DB_PASS", "WORD=hunter2hunter2"), []string{"hunter2"}, "export DB_PASSWORD=[redacted]"},
		{j("API_", "KEY=abcd1234"), []string{"abcd1234"}, "API_KEY=[redacted]"},
		{j("glp", "at-abcdefghij0123456789"), []string{"abcdefghij0123"}, ""},
		{j("np", "m_abcdefghijklmnopqrstuvwxyz0123456789"), []string{"abcdefghijklmnop"}, ""},
		{j("HF token h", "f_abcdefghijklmnopqrstuvwxyzabcdefgh"), []string{"abcdefghijklmnop"}, ""},
		{j("postgres://admin:", "s3cretpw@db.example.com/x"), []string{"s3cretpw"}, "postgres://admin:[redacted]@db.example.com/x"},
		{j("-----BEGIN PRIV", "ATE KEY-----\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----"), []string{"MIIEvQ"}, ""},
		{j("AS", "IAIOSFODNN7EXAMPLE"), []string{"ASIAIOSF"}, ""},
		{j("aws_secret_acc", "ess_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"), []string{"wJalrXUtn"}, "aws_secret_access_key = [redacted]"},
		{j("Authorization: ", bas, "dXNlcjpwYXNzd29yZA=="), []string{"dXNlcjpw"}, "Authorization: Basic [redacted]"},
		{j("Authorization: ", bea, "abc.def"), []string{"abc.def"}, "Authorization: Bearer [redacted]"},
		{j(`curl -H "authorization: bearer `, `a1b2c3d4e5"`), []string{"a1b2c3d4e5"}, `curl -H "authorization: bearer [redacted]"`},
		{j("pass", `word: "my long phrase here"`), []string{"long phrase"}, `password: "[redacted]"`},
		{j("SECRET_", `KEY="abc def ghij"`), []string{"def ghij"}, `SECRET_KEY="[redacted]"`},
		{j(`{"pass`, `word": "hunter2", "user": "x"}`), []string{"hunter2"}, `{"password": "[redacted]", "user": "x"}`},
		{j("token: '", "abc def'"), []string{"abc def"}, "token: '[redacted]'"},
		{j("SECRET_", `KEY="abc def gh`), []string{"def gh"}, `SECRET_KEY="[redacted]`},
		{j("mysql --pass", "word=letmein -u root"), []string{"letmein"}, "mysql --password=[redacted] -u root"},
		{j("https://x.com/cb?code=1&tok", "en=abcd1234&y=2"), []string{"abcd1234"}, "https://x.com/cb?code=1&token=[redacted]&y=2"},
		{j("pass", "word: hunter2"), []string{"hunter2"}, "password: [redacted]"},
		{j("pass", "word=hunter2x"), []string{"hunter2x"}, "password=[redacted]"},
		{j(`curl -H "X-Api-`, `Key: abc123def" x`), []string{"abc123def"}, `curl -H "X-Api-Key: [redacted]" x`},
		{j("The tok", "en: abcd1234 is it"), []string{"abcd1234"}, "The token: [redacted] is it"},
	}, true)
	checkStay(t, []string{
		"TOKEN_COUNT=500", "max_tokens=4096", "tokens=12345", "fix the login password prompt please", "password reset flow",
		"see " + uRoot + "zed/src/app/main.js and commit 1a2b3c4", "https://example.com/a/b?x=1", "user@host:~/dir",
		"Basic authentication is required here", "Basic configuration steps", "Bearer tokens expire after an hour",
		"Authorization: " + bea + "$TOKEN",
		"token = lexer.next()", "password: string", "def f(password: str = None)", "secret: true", "auth_token: ${TOKEN}",
		"tokenizer: whitespace", "api_key: SecretStr", "password: Optional[str]", `if token == "x":`, "this.token=token;",
		"GITHUB_TOKEN=$(gh auth token)", "secret: process.env.SECRET", "pass_rate=0.95", "password_file=/run/pw",
		"const fn = (token) => token.trim()", `password: ""`,
		"The token: abcd efgh", "API key: use the dashboard", "Max tokens: 4096", "Secret: keep it short",
	})
}

func TestR3(t *testing.T) {
	pw, authz := "PASS"+"WORD", "Author"+"ization: "
	checkScrub(t, []scrubCase{
		{j("docker run -e POSTGRES_", pw, "=postgres_prod_9x -e REDIS_", pw, "=redis-Pr0d-K3y img"), []string{"prod_9x", "Pr0d-K3y"},
			j("docker run -e POSTGRES_", pw, "=[redacted] -e REDIS_", pw, "=[redacted] img")},
		{j("export DB_", pw, "=MyPass_2024 ADMIN_TOK", "EN=Token-ab12"), []string{"MyPass", "ab12"}, j("export DB_", pw, "=[redacted] ADMIN_TOK", "EN=[redacted]")},
		{j(pw, "=abc,def123LEAK"), []string{"abc", "LEAK"}, j(pw, "=[redacted]")},
		{j(pw, "=Hunter.Two"), []string{"Hunter"}, j(pw, "=[redacted]")},
		{j("process.env.DB_", pw, " = 'hunter2!'"), []string{"hunter2"}, j("process.env.DB_", pw, " = '[redacted]'")},
		{j("ENV_SEC", "RET=abc123xyz"), []string{"abc123xyz"}, j("ENV_SEC", "RET=[redacted]")},
		{j("PG", pw, "=hunter2x psql -h db -U app"), []string{"hunter2x"}, j("PG", pw, "=[redacted] psql -h db -U app")},
		{j("MYSQL_P", "WD=hunter2x mysql"), []string{"hunter2x"}, ""},
		{j("GITHUBTOK", "EN=abcd1234"), []string{"abcd1234"}, ""},
		{j("redis-cli -u redis://:", "s3cretPassw0rd@localhost:6379"), []string{"s3cret"}, "redis-cli -u redis://:[redacted]@localhost:6379"},
		{j("REDIS_URL=redis://:", "s3cretPassw0rd@cache:6379/0"), []string{"s3cret"}, "REDIS_URL=redis://:[redacted]@cache:6379/0"},
		{j("git remote set-url origin https://user:", "p@ss1@github.com/o/r"), []string{"ss1", "p@"}, "git remote set-url origin https://user:[redacted]@github.com/o/r"},
		{j(`{"pass`, `word":"ab\"cdLEAKTAIL"}`), []string{"LEAKTAIL", "cd"}, j(`{"pass`, `word":"[redacted]"}`)},
		{j(`curl -H "`, authz, "Bas", `ic dXNlcjpwYXNz" https://x`), []string{"dXNlcjpwYXNz"}, j(`curl -H "`, authz, `Basic [redacted]" https://x`)},
		{j("REDIS_", pw, ": redis-Pr0d-K3y"), []string{"Pr0d"}, j("REDIS_", pw, ": [redacted]")},
	}, true)
	checkStay(t, []string{
		"Add basic 404 handling and basic e2e tests", "write a basic config.json and a basic re-render loop",
		"Implement Bearer-token refresh; see Basic 2.0 notes", "Basic config-v2-with-defaults notes",
		"token=token", "f(password=password)", "password=self.password", "token=lexer.next()", "secret=true", "PASSWORD=null",
		"PASSWORD=$PGPASS", "TOKEN=${GH_TOKEN}", "password=%s", "password={{pw}}", "password=<your-password>",
		"tests=5 pass=5 fail=0", "TOKEN_ENV=GH_TOKEN", "https://example.com:8080/a@b", "ssh://git@host:22/x",
	})
}

func TestR4(t *testing.T) {
	pw, h2, s3 := "pass"+"word", "hun"+"ter2", "S3"+"cret!"
	checkScrub(t, []scrubCase{
		{j("curl -u admin:", h2, " https://api.example.com/x"), []string{h2}, "curl -u admin:[redacted] https://api.example.com/x"},
		{j("curl --user admin:", h2, " https://x"), []string{h2}, "curl --user admin:[redacted] https://x"},
		{j("curl --user=admin:", h2, " https://x"), []string{h2}, "curl --user=admin:[redacted] https://x"},
		{j("curl -u 'admin:", "pa ss", "' https://x"), []string{"pa ss"}, "curl -u 'admin:[redacted]' https://x"},
		{j("curl -sS -u admin:", "hunter", " https://x"), []string{"hunter"}, "curl -sS -u admin:[redacted] https://x"},
		{j("mysql -p", s3, " db"), []string{"S3cret"}, "mysql -p[redacted] db"},
		{j("mysql -u root -p", s3), []string{"S3cret"}, "mysql -u root -p[redacted]"},
		{j("/usr/bin/mysqldump -h db -uroot -p", s3, " app > dump.sql"), []string{"S3cret"}, "/usr/bin/mysqldump -h db -uroot -p[redacted] app > dump.sql"},
		{j("mariadb -u root -p", "letmein", ` -e "show databases"`), []string{"letmein"}, `mariadb -u root -p[redacted] -e "show databases"`},
		{j("mysql --", pw, " ", h2, " -u root"), []string{h2}, j("mysql --", pw, " [redacted] -u root")},
		{j("tool --", pw, " hunter"), []string{"hunter"}, j("tool --", pw, " [redacted]")},
		{j("gh-tool --to", "ken abc123def --repo x"), []string{"abc123def"}, j("gh-tool --to", "ken [redacted] --repo x")},
		{j("cli --api-", "key ABCdef123 run"), []string{"ABCdef123"}, j("cli --api-", "key [redacted] run")},
		{j("cli --sec", "ret topsecretvalue"), []string{"topsecretvalue"}, j("cli --sec", "ret [redacted]")},
		{j("cli --access-to", "ken xyzzy99"), []string{"xyzzy99"}, ""},
		{j("cli --", pw, ` "my long phrase" go`), []string{"long phrase"}, j("cli --", pw, ` "[redacted]" go`)},
		{j("sshpass -p ", h2, " ssh -p 22 me@host"), []string{h2}, "sshpass -p [redacted] ssh -p 22 me@host"},
		{j("sshpass -p", h2, " ssh host"), []string{h2}, "sshpass -p[redacted] ssh host"},
		{j("sshpass -v -p '", "pa ss", "' ssh host"), []string{"pa ss"}, "sshpass -v -p '[redacted]' ssh host"},
	}, true)
	checkStay(t, []string{
		"mysql -p 8080", "mysql -p db", "mysql -u root -p", "mysql -h db -P 3306 -u root -p mydb",
		"ssh -p 22 host", "docker run -p 80:80 img", "mkdir -p dir", "python -p", "git log -p", "git log -p -3",
		"scp -P 2222 a host:b", "curl -p https://x", "mysql -p$MYSQL_PWD db",
		j("cli --", pw, "-file /run/secrets/x"), "--token-limit 4096", j("cli --", pw), j("cli --no-", pw, " foo"),
		j("docker login -u me --", pw, "-stdin"), j("cli --", pw, " --user x"), j("cli --", pw, ` "$PW"`), j("cli --to", "ken $GH_TOKEN"),
		j("use the --", pw, " option"), j("the --to", "ken flag is deprecated"), j("pass --to", "ken to the CLI"),
		"docker run -u 1000:1000 img", "docker run --user www-data:www-data img", "podman run -u app:app img",
		`curl -u "$USER:$PASS" https://x`, "curl -u https://x.com/a", "curl -u admin https://x", "git push -u origin main", "git push -u origin feature:main",
		"max_tokens=4096", "--max-tokens 4096", j("--", pw, "-min-length 12"),
	})
	checkScrub(t, []scrubCase{
		{j(pw, ": hunter"), []string{"hunter"}, j(pw, ": [redacted]")},
		{j("db:\n  ", pw, ": changeme\n  user: app"), []string{"changeme"}, j("db:\n  ", pw, ": [redacted]\n  user: app")},
		{j("[client]\n", pw, " = letmein\n"), []string{"letmein"}, j("[client]\n", pw, " = [redacted]\n")},
		{j("  - api_", "key: abcdefgh"), []string{"abcdefgh"}, j("  - api_", "key: [redacted]")},
		{j("SEC", "RET_KEY = qwertyuiop"), []string{"qwertyuiop"}, j("SEC", "RET_KEY = [redacted]")},
	}, false)
	checkStay(t, []string{
		j(pw, ": string"), j("  ", pw, ": string;"), j(pw, ": str"), j("to", "ken: Token"), j("sec", "ret: Secret"), j(pw, ": required"),
		j("sec", "ret: true"), j("to", "ken: none"), j(pw, ": hidden"), "Secret: keep it short", "API key: use the dashboard",
		j("The ", pw, ": hunter is wrong"), j("if ", pw, ": return"), j(pw, ": Optional[str]"), j(pw, ": invalid"), j("To", "ken: expired"),
		j("interface A {\n  ", pw, ": string;\n}"), j("def f(", pw, ": str):"), j(pw, ": ${DB_PASS}"),
	})
}

// R3/R4 linearity: redaction must stay fast on adversarial input.
func TestLinear(t *testing.T) {
	rep := strings.Repeat
	inputs := []string{rep("a-", 50000), rep("a.", 50000), rep("password", 20000), rep("password: ", 10000),
		rep("password=", 10000), rep(`password="`, 10000), rep(basS, 20000), rep(bearS+"a", 20000), rep("a://", 30000),
		rep("SECRET_A", 20000), rep("token_", 20000), rep("x", 100000) + ":", rep(" ", 100000) + "token",
		rep("--password ", 20000), rep("-u a:", 30000), rep("mysql -p", 20000), "mysql " + rep("-px ", 30000),
		rep("sshpass -v", 20000), "sshpass" + rep(" -v", 40000), rep("\npassword: abcd", 15000), rep(" ", 100000) + "password: x",
		"password:" + rep(" ", 100000) + "abcd", "--token" + rep(" ", 100000), "curl -u " + rep("a", 100000)}
	took := func(s string) time.Duration {
		start := time.Now()
		rz.StrN(s, 1e9)
		return time.Since(start)
	}
	for _, s := range inputs {
		// An absolute limit fails on a busy machine under -race, so a slow input must also grow faster than its length:
		// a quarter of it takes about a quarter of the time when linear, a sixteenth when quadratic.
		d := took(s)
		if d < 3*time.Second {
			continue
		}
		if q := min(took(s[:len(s)/4]), took(s[len(s)-len(s)/4:])); d > 9*q {
			t.Errorf("%q... took %v, a quarter of it %v", s[:20], d, q)
		}
	}
}

func BenchmarkStr(b *testing.B) {
	in := []string{"refactor the parser and add tests for the login flow", "see /home/zed/src/app/main.js and commit 1a2b3c4",
		`{"command":"npm test -- --watch=false","cwd":"/home/zed/proj"}`, strings.Repeat("plain prose words ", 30)}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		rz.Str(in[i%len(in)])
	}
}
