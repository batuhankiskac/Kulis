package app

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// Requests, event streams, ingest, ticks and shutdown at the same time (meaningful with -race).
func TestConcurrentRequestsIngestAndClose(t *testing.T) {
	home := t.TempDir()
	id := writeClaudeSession(t, home)
	var stop = make(chan struct{})
	var wg sync.WaitGroup
	spawn := func(fn func()) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					fn()
				}
			}
		}()
	}
	client := &http.Client{Timeout: 5 * time.Second}
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true, History: true, OnListening: func(p int) {
		fetch := func(path string) {
			res, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d%s", p, path))
			if err == nil {
				_, _ = io.Copy(io.Discard, res.Body)
				res.Body.Close()
			}
		}
		paths := []string{"/api/snapshot", "/api/health", "/api/stats", "/api/limits", "/api/summary", "/api/pricing", "/api/context",
			"/api/models?window=30d", "/api/activity", "/api/projects?range=30d", "/api/budget", "/api/waiting", "/api/tools", "/api/tests", "/api/waste",
			"/api/trends", "/api/today", "/api/runs", "/api/setup", "/api/provider-status", "/api/commits", "/api/archive", "/api/search?q=parser",
			"/api/replay", "/api/session?id=" + id, "/api/hotspots?key=proj", "/api/vault/status", "/"}
		for g := 0; g < 3; g++ {
			i := g * 7
			spawn(func() { fetch(paths[i%len(paths)]); i++ })
		}
		spawn(func() { // short-lived event streams
			res, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/api/events", p))
			if err == nil {
				_, _ = io.CopyN(io.Discard, res.Body, 4096)
				res.Body.Close()
			}
		})
	}})
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	f := filepath.Join(home, ".claude", "projects", "-work-proj", id+".jsonl")
	_ = os.MkdirAll(filepath.Dir(f), 0o755)
	spawn(func() {
		n++
		h, err := os.OpenFile(f, os.O_APPEND|os.O_WRONLY|os.O_CREATE, 0o644)
		if err == nil {
			ts := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
			fmt.Fprintf(h, `{"type":"assistant","sessionId":"%s","cwd":"/work/proj","timestamp":"%s","uuid":"b%d","message":{"id":"n%d","role":"assistant","model":"claude-sonnet-4-5","content":[{"type":"tool_use","id":"t%d","name":"Edit","input":{"file_path":"/work/proj/a.go"}}],"usage":{"input_tokens":10,"output_tokens":2}}}`+"\n", id, ts, n, n, n)
			h.Close()
		}
		a.runScan(true)
		a.mu.Lock()
		a.tickOnce(false, 0)
		a.mu.Unlock()
	})
	time.Sleep(2 * time.Second)
	a.Close()
	close(stop)
	wg.Wait()
}
