package server

import (
	"net/http"
	"sync"
	"time"
)

// Bus is a tiny synchronous pub/sub for server frames: patch, stats, health, notify, limits, vault.
type Bus struct {
	mu   sync.Mutex
	subs map[int]func(typ string, payload any)
	next int
}

// NewBus creates a Bus.
func NewBus() *Bus { return &Bus{subs: map[int]func(string, any){}} }

// Subscribe registers fn and returns the unsubscribe function.
func (b *Bus) Subscribe(fn func(typ string, payload any)) func() {
	b.mu.Lock()
	id := b.next
	b.next++
	b.subs[id] = fn
	b.mu.Unlock()
	return func() { b.mu.Lock(); delete(b.subs, id); b.mu.Unlock() }
}

// Emit delivers (typ, payload) to every subscriber. A nil payload for stats/limits/health means "compute it".
func (b *Bus) Emit(typ string, payload any) {
	b.mu.Lock()
	fns := make([]func(string, any), 0, len(b.subs))
	for _, f := range b.subs {
		fns = append(fns, f)
	}
	b.mu.Unlock()
	for _, f := range fns {
		func() {
			defer func() { _ = recover() }()
			f(typ, payload)
		}()
	}
}

// Patch is the payload of a 'patch' bus event: changed sessions and removed ids (tombstones).
type Patch struct {
	Sessions []map[string]any
	Removed  []string
}

type client struct {
	s       *Server
	mu      sync.Mutex
	seq     int
	queue   [][]byte
	queued  int
	allow   int
	initial bool
	dropped bool
	wake    chan struct{}
	done    chan struct{}
}

func (c *client) enqueue(frame []byte, counts bool) {
	c.mu.Lock()
	if c.dropped {
		c.mu.Unlock()
		return
	}
	if c.initial && counts {
		c.allow += len(frame)
	}
	c.queue = append(c.queue, frame)
	c.queued += len(frame)
	over := c.queued > c.s.o.MaxClientBuffer+c.allow
	c.mu.Unlock()
	if over {
		c.drop()
		return
	}
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *client) writeFrame(typ string, data any) {
	c.mu.Lock()
	if c.dropped {
		c.mu.Unlock()
		return
	}
	c.seq++
	seq := c.seq
	c.mu.Unlock()
	b, err := JSON(map[string]any{"v": APIVersion, "type": typ, "seq": seq, "data": data})
	if err != nil {
		return
	}
	frame := make([]byte, 0, len(b)+8)
	frame = append(frame, "data: "...)
	frame = append(frame, b...)
	frame = append(frame, "\n\n"...)
	c.enqueue(frame, true)
}

func (c *client) drop() {
	c.mu.Lock()
	if c.dropped {
		c.mu.Unlock()
		return
	}
	c.dropped = true
	c.queue = nil
	c.mu.Unlock()
	close(c.done)
	c.s.mu.Lock()
	delete(c.s.clients, c)
	c.s.mu.Unlock()
}

func (s *Server) broadcast(typ string, data any) {
	s.mu.Lock()
	cs := make([]*client, 0, len(s.clients))
	for c := range s.clients {
		cs = append(cs, c)
	}
	s.mu.Unlock()
	for _, c := range cs {
		c.writeFrame(typ, data)
	}
}

func (s *Server) onBus(typ string, payload any) {
	switch typ {
	case "patch":
		p, ok := payload.(Patch)
		if !ok || (len(p.Sessions) == 0 && len(p.Removed) == 0) {
			return
		}
		s.pmu.Lock()
		if s.pending == nil {
			s.pending = map[string]any{}
			s.pendingOrder = nil
		}
		put := func(k string, v any) {
			if _, ok := s.pending[k]; !ok {
				s.pendingOrder = append(s.pendingOrder, k)
			}
			s.pending[k] = v
		}
		for _, sess := range p.Sessions {
			id, _ := sess["id"].(string)
			if id == "" {
				id = "__anon" + itoa(s.anon)
				s.anon++
			}
			put(id, sess)
		}
		for _, id := range p.Removed {
			if id != "" {
				put(id, map[string]any{"id": id, "removed": true})
			}
		}
		if s.pendingTimer == nil {
			s.pendingTimer = time.AfterFunc(time.Duration(s.o.PatchCoalesceMs)*time.Millisecond, s.flushPatch)
		}
		s.pmu.Unlock()
	case "stats", "limits", "health":
		data := payload
		if data == nil {
			func() {
				defer func() { _ = recover() }()
				switch typ {
				case "stats":
					data = s.o.API.Stats()
				case "health":
					data = s.o.API.Health()
				case "limits":
					if s.o.API.Limits != nil {
						data = s.o.API.Limits()
					}
				}
			}()
		}
		s.broadcast(typ, data)
	case "notify":
		s.broadcast("notify", payload)
	case "vault":
		// Vault live-update hint: {rev} only, never note names or text.
		rev := any(nil)
		if m, ok := payload.(map[string]any); ok {
			rev = m["rev"]
		}
		s.broadcast("vault", map[string]any{"rev": rev})
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}

func (s *Server) flushPatch() {
	s.pmu.Lock()
	s.pendingTimer = nil
	if s.pending == nil {
		s.pmu.Unlock()
		return
	}
	sessions := make([]any, 0, len(s.pendingOrder))
	for _, k := range s.pendingOrder {
		sessions = append(sessions, s.pending[k])
	}
	s.pending = nil
	s.pendingOrder = nil
	s.pmu.Unlock()
	s.broadcast("patch", map[string]any{"sessions": sessions})
}

func (s *Server) openStream(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	securityHeaders(h)
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-store, no-transform")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	if r.Method == http.MethodHead {
		return
	}
	flusher, _ := w.(http.Flusher)
	rc := http.NewResponseController(w)
	if flusher != nil {
		flusher.Flush()
	}
	snapshot := s.o.API.Snapshot()
	c := &client{s: s, initial: true, wake: make(chan struct{}, 1), done: make(chan struct{})}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.clients[c] = struct{}{}
	s.mu.Unlock()
	c.writeFrame("hello", map[string]any{"apiVersion": APIVersion, "snapshot": snapshot})
	// Limits change slowly: give a new client the current state now.
	if s.o.API.Limits != nil {
		func() {
			defer func() { _ = recover() }()
			if l := s.o.API.Limits(); l != nil {
				c.writeFrame("limits", l)
			}
		}()
	}
	c.mu.Lock()
	c.initial = false
	c.mu.Unlock()

	hb := time.NewTicker(time.Duration(s.o.HeartbeatMs) * time.Millisecond)
	defer hb.Stop()
	defer c.drop()
	for {
		// Write everything queued.
		for {
			c.mu.Lock()
			if c.dropped {
				c.mu.Unlock()
				return
			}
			if len(c.queue) == 0 {
				if !c.initial {
					c.allow = 0 // everything written so far has been flushed: the initial allowance no longer applies
				}
				c.mu.Unlock()
				break
			}
			frame := c.queue[0]
			c.queue[0] = nil
			c.queue = c.queue[1:]
			c.mu.Unlock()
			// A client that never reads must not pin this goroutine: a stalled write fails after the deadline.
			_ = rc.SetWriteDeadline(time.Now().Add(30 * time.Second))
			if _, err := w.Write(frame); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
			c.mu.Lock()
			c.queued -= len(frame)
			c.mu.Unlock()
		}
		select {
		case <-c.wake:
		case <-hb.C:
			c.enqueue([]byte(": heartbeat\n\n"), false)
		case <-c.done:
			return
		case <-r.Context().Done():
			return
		}
	}
}
