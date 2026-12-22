package vault

// Live-update hint for the vault (port of src/core/vault-watch.js, by polling).
//
// The reference uses a recursive fs.watch plus a periodic root-identity check. Go's standard library has no
// file-change notification, so this watcher polls instead: every PollInterval it lists the vault (same skips and
// bounds as the index walk: dot entries, node_modules, depth, a listing budget) and keeps ONE 64-bit fingerprint
// per folder (names, kinds, sizes, mtimes and change times of its notes, images and subfolders). A listing that takes
// long is repeated less often (at most about 5% of the time goes into it). When any fingerprint changes,
// it waits Debounce (restarted by further changes, at most MaxWait after the first), then calls
// vault.Invalidate(nil) (a rescan: the vault re-parses only notes whose mtime, size or change time changed, which is
// everything a poll can see) and OnRev({rev}). The payload is exactly {rev}: no file names and no text leave this file.
// A root that is removed and re-created simply shows up as a changed fingerprint set, so no re-attach logic is
// needed. Errors are swallowed; Stop is idempotent and releases the goroutine and timers before it returns, unless a
// folder on a dead mount holds the goroutine (then it ends by itself when the read does).
//
// Memory: one map entry per folder (path + uint64), never per file.

import (
	"hash/fnv"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"kulis/internal/safe"
)

// Invalidator is the part of *Vault the watcher needs.
type Invalidator interface {
	Invalidate(paths []string) int
}

// WatchOptions configure NewWatcher.
type WatchOptions struct {
	Root         string
	Vault        Invalidator
	OnRev        func(payload map[string]any) // payload is exactly {"rev": n}
	PollInterval time.Duration                // <= 0: 2s
	Debounce     time.Duration                // <= 0: 500ms
	MaxWait      time.Duration                // <= 0: max(10*Debounce, 5s)
	MaxDepth     int                          // <= 0: 12
	MaxListed    int                          // <= 0: 200,000 listed entries per poll

	readDir func(string) ([]os.DirEntry, error) // tests only; nil: safe.ReadDir
}

// Watcher is a running vault watcher.
type Watcher struct {
	o        WatchOptions
	stopOnce sync.Once
	stop     chan struct{}
	wg       sync.WaitGroup

	fireMu  sync.Mutex // held while a notification runs, so Stop can wait for it
	mu      sync.Mutex
	closed  bool
	timer   *time.Timer
	burstAt time.Time
}

// NewWatcher starts polling root (createVaultWatcher). The first poll only records the baseline.
func NewWatcher(o WatchOptions) *Watcher {
	if o.PollInterval <= 0 {
		o.PollInterval = 2 * time.Second
	}
	if o.Debounce <= 0 {
		o.Debounce = 500 * time.Millisecond
	}
	if o.MaxWait <= 0 {
		o.MaxWait = time.Duration(math.Max(float64(10*o.Debounce), float64(5*time.Second)))
	}
	if o.MaxDepth <= 0 {
		o.MaxDepth = 12
	}
	if o.MaxListed <= 0 {
		o.MaxListed = 200_000
	}
	if o.readDir == nil {
		o.readDir = safe.ReadDir
	}
	w := &Watcher{o: o, stop: make(chan struct{})}
	w.wg.Add(1)
	go w.loop()
	return w
}

func (w *Watcher) loop() {
	defer w.wg.Done()
	defer func() { _ = recover() }()
	start := time.Now()
	prev := w.scan()
	// An index built before this baseline may be older than it: nobody would report what changed in between.
	if x, ok := w.o.Vault.(interface{ Indexed() bool }); ok && x.Indexed() {
		w.changed()
	}
	t := time.NewTimer(w.pause(time.Since(start)))
	defer t.Stop()
	for {
		select {
		case <-w.stop:
			return
		case <-t.C:
		}
		start = time.Now()
		cur := w.scan()
		if !sameFingerprints(prev, cur) {
			w.changed()
		}
		prev = cur
		t.Reset(w.pause(time.Since(start)))
	}
}

const (
	pollLoad = 20 // a pause is this many times as long as the listing before it, up to maxPause
	maxPause = 30 * time.Second
)

// pause is the time until the next poll after one that took d.
func (w *Watcher) pause(d time.Duration) time.Duration {
	return max(w.o.PollInterval, min(d*pollLoad, maxPause))
}

func sameFingerprints(a, b map[string]uint64) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if bv, ok := b[k]; !ok || bv != v {
			return false
		}
	}
	return true
}

// scan lists the vault and returns folder -> fingerprint (empty when the root is unreadable).
func (w *Watcher) scan() map[string]uint64 {
	out := map[string]uint64{}
	type dir struct {
		abs   string
		depth int
	}
	queue := []dir{{abs: w.o.Root}}
	listed := 0
	for len(queue) > 0 && listed < w.o.MaxListed {
		select {
		case <-w.stop:
			return out
		default:
		}
		d := queue[0]
		queue = queue[1:]
		ents, err := w.o.readDir(d.abs)
		if err != nil {
			continue
		}
		listed += len(ents)
		h := fnv.New64a() // ReadDir lists in name order, so the hash is stable
		for _, e := range ents {
			name := e.Name()
			if strings.HasPrefix(name, ".") || name == "node_modules" {
				continue
			}
			abs := filepath.Join(d.abs, name)
			fi, err := os.Lstat(abs)
			if err != nil {
				continue
			}
			m := fi.Mode()
			switch {
			case m.IsDir():
				h.Write([]byte("d\x00" + name + "\x00"))
				if d.depth+1 <= w.o.MaxDepth {
					queue = append(queue, dir{abs: abs, depth: d.depth + 1})
				}
				continue
			case m&os.ModeSymlink != 0:
				if kindOf(name) == "" {
					continue
				}
				if fi, err = os.Stat(abs); err != nil || !regular(fi.Mode()) {
					continue
				}
			case !regular(m) || kindOf(name) == "":
				continue
			}
			h.Write([]byte("f\x00" + name + "\x00" + strconv.FormatInt(fi.Size(), 10) + "\x00" + strconv.FormatInt(fi.ModTime().UnixNano(), 10) + "\x00" + strconv.FormatInt(ctimeNs(fi), 10) + "\x00"))
		}
		out[d.abs] = h.Sum64()
	}
	return out
}

func (w *Watcher) changed() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return
	}
	now := time.Now()
	if w.burstAt.IsZero() {
		w.burstAt = now
	}
	delay := w.o.Debounce
	if now.Sub(w.burstAt) >= w.o.MaxWait {
		delay = 0
	}
	if w.timer != nil {
		w.timer.Stop()
	}
	w.timer = time.AfterFunc(delay, w.fire)
}

func (w *Watcher) fire() {
	w.fireMu.Lock()
	defer w.fireMu.Unlock()
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.timer = nil
	w.burstAt = time.Time{}
	w.mu.Unlock()
	var rev int
	ok := func() (ok bool) {
		defer func() {
			if recover() != nil {
				ok = false
			}
		}()
		rev = w.o.Vault.Invalidate(nil)
		return true
	}()
	if !ok || w.o.OnRev == nil {
		return
	}
	func() {
		defer func() { _ = recover() }() // consumer errors must not break the watcher
		w.o.OnRev(map[string]any{"rev": rev})
	}()
}

// stopWait bounds how long Stop waits for a listing that does not answer.
const stopWait = time.Second

// Stop ends polling, cancels a pending notification and waits for the polling goroutine (at most stopWait) and a
// running notification; no OnRev call happens after it returns. Safe to call twice.
func (w *Watcher) Stop() {
	w.stopOnce.Do(func() {
		w.mu.Lock()
		w.closed = true
		if w.timer != nil {
			w.timer.Stop()
			w.timer = nil
		}
		w.mu.Unlock()
		close(w.stop)
		idle := make(chan struct{})
		go func() {
			w.wg.Wait()
			close(idle)
		}()
		t := time.NewTimer(stopWait)
		defer t.Stop()
		select {
		case <-idle:
		case <-t.C:
		}
		w.fireMu.Lock() // a notification already running finishes before Stop returns
		w.fireMu.Unlock()
	})
}
