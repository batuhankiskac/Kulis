package agy

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/harness"
)

// R99-C1: reading a conversation database leaves an empty -wal file next to it, stamped with the time of the read. It
// must not count as activity of the conversation; one with content does.
func TestEmptyWalIsNoActivity(t *testing.T) {
	home := t.TempDir()
	conv := filepath.Join(home, ".gemini", "antigravity", "conversations")
	if err := os.MkdirAll(conv, 0o755); err != nil {
		t.Fatal(err)
	}
	db := filepath.Join(conv, "11111111-1111-4111-8111-111111111111.db")
	now := time.Now()
	old := now.Add(-48 * time.Hour)
	for p, body := range map[string]string{db: "x", db + "-wal": ""} {
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chtimes(db, old, old); err != nil {
		t.Fatal(err)
	}
	env := harness.Env{Home: home, Now: float64(now.UnixMilli())}
	ad := New().(adapter)
	refs := ad.Discover(env, adapters.DiscoverOpts{})
	if len(refs) != 1 || refs[0].Path != db {
		t.Fatalf("refs = %+v, want the database itself", refs)
	}
	cutoff := env.Now - 24*3600e3
	if p := ad.SQLitePaths(env, cutoff); len(p) != 0 {
		t.Errorf("an unchanged database is read: %v", p)
	}
	if err := os.WriteFile(db+"-wal", []byte("frames"), 0o600); err != nil {
		t.Fatal(err)
	}
	if refs = ad.Discover(env, adapters.DiscoverOpts{}); len(refs) != 1 || refs[0].Path != db+"-wal" {
		t.Errorf("refs = %+v, want the -wal file", refs)
	}
	if p := ad.SQLitePaths(env, cutoff); len(p) != 1 {
		t.Errorf("a database with new frames is not read: %v", p)
	}
}
