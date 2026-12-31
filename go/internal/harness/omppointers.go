package harness

import (
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"kulis/internal/jsx"
)

// omp started with --session-dir keeps its transcripts outside ~/.omp and leaves one small file per session in
// ~/.omp/agent/custom-session-files whose whole content is the absolute path of the transcript. These pointers are the
// only way to find such sessions. They widen the read allowlist, so what a pointer can name is kept narrow: a local
// absolute path to a file with omp's own <ISOts>_<id>.jsonl name. safe still applies its denied names and link checks.

const (
	ompPointerMax   = 4096 // bytes
	ompPointerFiles = 2000
	ompPointerTTL   = 2 * time.Second
)

// OmpSessionName is the file name omp gives a transcript.
var OmpSessionName = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_[0-9A-Za-z-]+\.jsonl$`)

func ompAgentDir(env Env) string { return filepath.Join(env.Home, ".omp", "agent") }

// ompCustomDirs are the folders given with --session-dir. Such a folder can be anything, even a whole repository, so
// its area is Flat and never walked.
func ompCustomDirs(env Env) []string {
	return ompPointed(env, filepath.Dir)
}

// ompCustomNested are the folders beside those transcripts, named like them, which hold the subagent transcripts.
func ompCustomNested(env Env) []string {
	return ompPointed(env, func(p string) string { return strings.TrimSuffix(p, ".jsonl") })
}

func ompPointed(env Env, folder func(string) string) []string {
	var out []string
	seen := map[string]bool{}
	sessions := filepath.Join(ompAgentDir(env), "sessions") + string(filepath.Separator)
	for _, p := range ompPointers(filepath.Join(ompAgentDir(env), "custom-session-files")) {
		if d := folder(p); !seen[d] && !strings.HasPrefix(p, sessions) { // those are found without a pointer
			seen[d] = true
			out = append(out, d)
		}
	}
	return out
}

type ompPointerList struct {
	mtime time.Time
	read  time.Time
	paths []string
}

// The allowlist asks for the folders on every read, so the pointers are kept while their folder is unchanged, and
// never longer than the TTL: rewriting a pointer in place does not change the folder.
var ompPointerCache = struct {
	sync.Mutex
	m map[string]ompPointerList
}{m: map[string]ompPointerList{}}

func ompPointers(dir string) []string {
	st, err := os.Stat(dir)
	if err != nil || !st.IsDir() {
		return nil
	}
	ompPointerCache.Lock()
	defer ompPointerCache.Unlock()
	if c, ok := ompPointerCache.m[dir]; ok && c.mtime.Equal(st.ModTime()) && time.Since(c.read) < ompPointerTTL {
		return c.paths
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	c := ompPointerList{mtime: st.ModTime(), read: time.Now()}
	for _, e := range entries {
		if len(c.paths) >= ompPointerFiles {
			break
		}
		if !e.Type().IsRegular() {
			continue
		}
		if p := ompPointer(filepath.Join(dir, e.Name())); p != "" {
			c.paths = append(c.paths, p)
		}
	}
	ompPointerCache.m[dir] = c
	return c.paths
}

// ompPointer is the transcript path a pointer file holds, "" when it is not one.
func ompPointer(file string) string {
	f, err := os.Open(file)
	if err != nil {
		return ""
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, ompPointerMax+1))
	if err != nil || len(b) > ompPointerMax {
		return ""
	}
	p := strings.TrimSpace(string(b))
	if strings.ContainsAny(p, "\x00\r\n") || !jsx.IsAbs(p) {
		return ""
	}
	p = filepath.Clean(p)
	if strings.HasPrefix(p, `\\`) || !filepath.IsAbs(p) || !OmpSessionName.MatchString(filepath.Base(p)) {
		return "" // `\\`: looking at a network path would contact its server
	}
	return p
}
