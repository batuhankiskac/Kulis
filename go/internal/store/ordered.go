package store

// Small insertion-ordered containers that mirror the JS Map/Set semantics the store relies on (iteration in
// insertion order, "delete the oldest" eviction, re-setting an existing key keeps its position).

// fifoSet is a Set with insertion order and oldest-first eviction (no arbitrary delete).
type fifoSet struct {
	m map[string]struct{}
	q []string
}

func (s *fifoSet) has(k string) bool { _, ok := s.m[k]; return ok }
func (s *fifoSet) size() int         { return len(s.m) }

// add inserts k (no-op when present).
func (s *fifoSet) add(k string) {
	if s.m == nil {
		s.m = map[string]struct{}{}
	}
	if _, ok := s.m[k]; ok {
		return
	}
	s.m[k] = struct{}{}
	s.q = append(s.q, k)
}

// dropOldest removes the first inserted key.
func (s *fifoSet) dropOldest() {
	if len(s.q) == 0 {
		return
	}
	k := s.q[0]
	s.q[0] = ""
	s.q = s.q[1:]
	delete(s.m, k)
	if cap(s.q) > 64 && len(s.q) < cap(s.q)/4 {
		s.q = append([]string(nil), s.q...)
	}
}

// omap is an insertion-ordered map with oldest-first eviction (no arbitrary delete).
type omap[V any] struct {
	m    map[string]V
	keys []string
}

func (o *omap[V]) get(k string) (V, bool) { v, ok := o.m[k]; return v, ok }
func (o *omap[V]) has(k string) bool      { _, ok := o.m[k]; return ok }
func (o *omap[V]) size() int              { return len(o.m) }

func (o *omap[V]) set(k string, v V) {
	if o.m == nil {
		o.m = map[string]V{}
	}
	if _, ok := o.m[k]; !ok {
		o.keys = append(o.keys, k)
	}
	o.m[k] = v
}

func (o *omap[V]) dropOldest() {
	if len(o.keys) == 0 {
		return
	}
	k := o.keys[0]
	o.keys = o.keys[1:]
	delete(o.m, k)
	if cap(o.keys) > 64 && len(o.keys) < cap(o.keys)/4 {
		o.keys = append([]string(nil), o.keys...)
	}
}

// capTo keeps at most n entries (JS capMap).
func (o *omap[V]) capTo(n int) {
	for len(o.m) > n {
		o.dropOldest()
	}
}

// fmap is an insertion-ordered float64 -> float64 map with oldest-first eviction (futureSeen).
type fmap struct {
	m    map[float64]float64
	keys []float64
}

func (o *fmap) get(k float64) (float64, bool) { v, ok := o.m[k]; return v, ok }

func (o *fmap) setNew(k, v float64) {
	if o.m == nil {
		o.m = map[float64]float64{}
	}
	o.m[k] = v
	o.keys = append(o.keys, k)
}

func (o *fmap) dropOldest() {
	k := o.keys[0]
	o.keys = o.keys[1:]
	delete(o.m, k)
}
