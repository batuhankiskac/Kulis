// Package watcher produces rescan hints for the registry.
//
// The original Node server combined fs.watch (fast, unreliable) with a periodic rescan (the source of
// correctness). This package keeps only the periodic rescan: the registry's discovery is stat-only and
// the tailer reads only appended bytes, so a short interval gives the same liveness without OS-specific
// watch APIs or an extra dependency. Hints are coalesced: a tick that fires while the previous scan is
// still running is dropped (the caller merges requests into one follow-up scan anyway).
package watcher

import (
	"sync"
	"time"
)

// Options configure a Watcher. Interval defaults to 1500 ms.
type Options struct {
	Interval time.Duration
	OnHint   func()
}

// Watcher calls OnHint every Interval until Stop.
type Watcher struct {
	o    Options
	once sync.Once
	stop chan struct{}
	done chan struct{}
}

// New returns a stopped watcher.
func New(o Options) *Watcher {
	if o.Interval <= 0 {
		o.Interval = 1500 * time.Millisecond
	}
	return &Watcher{o: o, stop: make(chan struct{}), done: make(chan struct{})}
}

// Start begins ticking. Calling it twice is a no-op.
func (w *Watcher) Start() {
	started := false
	w.once.Do(func() { started = true })
	if !started {
		return
	}
	go func() {
		defer close(w.done)
		t := time.NewTicker(w.o.Interval)
		defer t.Stop()
		for {
			select {
			case <-w.stop:
				return
			case <-t.C:
				if w.o.OnHint != nil {
					func() {
						defer func() { _ = recover() }() // a buggy consumer must not kill the watcher
						w.o.OnHint()
					}()
				}
			}
		}
	}()
}

// Stop ends ticking and waits for the ticker goroutine. Safe to call more than once or before Start.
func (w *Watcher) Stop() {
	select {
	case <-w.stop:
		return
	default:
		close(w.stop)
	}
	started := true
	w.once.Do(func() { started = false })
	if started {
		<-w.done
	}
}
