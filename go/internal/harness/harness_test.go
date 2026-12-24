package harness

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"testing"
)

func read(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestTableIsComplete(t *testing.T) {
	seen := map[string]bool{}
	for _, s := range All {
		if !regexp.MustCompile(`^[a-z]+$`).MatchString(s.ID) || seen[s.ID] {
			t.Errorf("id %q is not unique lowercase", s.ID)
		}
		seen[s.ID] = true
		if s.Label == "" || s.Confidence == "" || !regexp.MustCompile(`^#[0-9a-f]{6}$`).MatchString(s.Color) {
			t.Errorf("%s: label %q, colour %q, confidence %q", s.ID, s.Label, s.Color, s.Confidence)
		}
		if len(s.Dirs(Env{Home: "/h"})) == 0 {
			t.Errorf("%s has no folder with sessions", s.ID)
		}
	}
}

// The UI shows the table of web/lib/format.js until the first health payload: a different value there would flash.
func TestWebFallbackMatches(t *testing.T) {
	rows := regexp.MustCompile(`(?m)^  (\w+): \{ label: '([^']*)', color: '([^']*)' \},$`).FindAllStringSubmatch(read(t, "web/lib/format.js"), -1)
	if len(rows) < 5 {
		t.Fatalf("only %d rows of HARNESS found", len(rows))
	}
	for _, r := range rows {
		if s, ok := Get(r[1]); !ok || s.Label != r[2] || s.Color != r[3] {
			t.Errorf("web shows %s as %q %s, the table says %q %s", r[1], r[2], r[3], s.Label, s.Color)
		}
	}
}

func TestDocsMatch(t *testing.T) {
	want, wantReadme := map[string]string{}, map[string]string{}
	for _, s := range All {
		want[s.ID], wantReadme[s.Label+" "+s.ID] = s.Confidence, s.Confidence
	}
	for _, c := range []struct {
		file, row string
		want      map[string]string
	}{
		{"README.md", "(?m)^\\| ([^|]+) \\(`(\\w+)`\\) \\| ([^|]+) \\|", wantReadme},
		{"docs/ADAPTERS.md", "(?m)^\\| ()`([a-z]+)` \\| ([^|]+) \\|", want},
	} {
		got := map[string]string{}
		for _, r := range regexp.MustCompile(c.row).FindAllStringSubmatch(read(t, c.file), -1) {
			k := r[2]
			if r[1] != "" {
				k = r[1] + " " + k
			}
			if _, known := Get(r[2]); known || c.file == "README.md" {
				got[k] = r[3]
			}
		}
		for k, v := range c.want {
			if got[k] != v {
				t.Errorf("%s lists %s as %q, the table says %q", c.file, k, got[k], v)
			}
		}
		for k := range got {
			if _, ok := c.want[k]; !ok {
				t.Errorf("%s lists %s, which is not in the table", c.file, k)
			}
		}
	}
}

// The app takes only the variables of EnvVarNames from the environment: one that is read but not listed would never
// be set, silently.
func TestEnvVarsAreListed(t *testing.T) {
	f, err := parser.ParseFile(token.NewFileSet(), "table.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var read []string
	ast.Inspect(f, func(n ast.Node) bool {
		c, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if sel, ok := c.Fun.(*ast.SelectorExpr); ok && slices.Contains([]string{"path", "pathOr", "Var"}, sel.Sel.Name) {
			lit, ok := c.Args[0].(*ast.BasicLit)
			if !ok {
				t.Error("a variable name that is not a literal cannot be checked")
				return true
			}
			name, _ := strconv.Unquote(lit.Value)
			read = append(read, name)
		}
		return true
	})
	listed := EnvVarNames()
	slices.Sort(read)
	slices.Sort(listed)
	if read = slices.Compact(read); !slices.Equal(read, slices.Compact(listed)) {
		t.Errorf("read %v, listed %v", read, listed)
	}
}
