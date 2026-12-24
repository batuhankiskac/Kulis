// Package ordmap is an insertion-ordered map with the semantics of a JS Map. Every bounded cache of Kulis that drops its
// oldest entry is one: Set keeps the place of a key that is there (first in, first out), Renew moves it to the newest end
// (least recently used).
package ordmap

import "iter"

// Map is the ordered map; the zero value is empty and ready. All operations are O(1) (amortized). Not safe for concurrent
// use; do not copy a Map that holds entries.
type Map[K comparable, V any] struct {
	idx   map[K]int
	ents  []entry[K, V] // deleted entries stay as dead slots until compact
	dead  int
	head  int // no live entry before this index
	iters int // running All loops: no compaction, so that their index stays right
}

type entry[K comparable, V any] struct {
	k    K
	v    V
	live bool
}

// Len is map.size.
func (m *Map[K, V]) Len() int { return len(m.idx) }

// Has is map.has(k).
func (m *Map[K, V]) Has(k K) bool { _, ok := m.idx[k]; return ok }

// Get is map.get(k).
func (m *Map[K, V]) Get(k K) (v V, ok bool) {
	if i, found := m.idx[k]; found {
		return m.ents[i].v, true
	}
	return v, false
}

// Set is map.set(k, v): a new key goes last, a key that is there keeps its place.
func (m *Map[K, V]) Set(k K, v V) {
	if i, ok := m.idx[k]; ok {
		m.ents[i].v = v
		return
	}
	if m.idx == nil {
		m.idx = map[K]int{}
	}
	m.idx[k] = len(m.ents)
	m.ents = append(m.ents, entry[K, V]{k, v, true})
}

// Renew is map.delete(k); map.set(k, v): k becomes the newest entry.
func (m *Map[K, V]) Renew(k K, v V) {
	m.Delete(k)
	m.Set(k, v)
}

// Touch makes k the newest entry when it is there.
func (m *Map[K, V]) Touch(k K) {
	if i, ok := m.idx[k]; ok && i != len(m.ents)-1 {
		m.Renew(k, m.ents[i].v)
	}
}

// Delete is map.delete(k).
func (m *Map[K, V]) Delete(k K) bool {
	i, ok := m.idx[k]
	if !ok {
		return false
	}
	delete(m.idx, k)
	m.ents[i] = entry[K, V]{}
	m.dead++
	if m.iters == 0 && m.dead > 32 && m.dead*2 > len(m.ents) {
		m.compact()
	}
	return true
}

func (m *Map[K, V]) compact() {
	ents := make([]entry[K, V], 0, len(m.idx))
	for _, e := range m.ents {
		if e.live {
			m.idx[e.k] = len(ents)
			ents = append(ents, e)
		}
	}
	m.ents, m.dead, m.head = ents, 0, 0
}

// Oldest is the first key (map.keys().next().value).
func (m *Map[K, V]) Oldest() (k K, ok bool) {
	for m.head < len(m.ents) && !m.ents[m.head].live {
		m.head++
	}
	if m.head == len(m.ents) {
		return k, false
	}
	return m.ents[m.head].k, true
}

// DropOldest deletes the first key and returns it.
func (m *Map[K, V]) DropOldest() (K, bool) {
	k, ok := m.Oldest()
	if ok {
		m.Delete(k)
	}
	return k, ok
}

// Trim drops the oldest entries beyond n.
func (m *Map[K, V]) Trim(n int) {
	for len(m.idx) > max(n, 0) {
		m.DropOldest()
	}
}

// Clear is map.clear().
func (m *Map[K, V]) Clear() { m.idx, m.ents, m.dead, m.head = nil, nil, 0, 0 }

// All iterates in insertion order. As in JS, the loop body may change the map: a deleted entry is not visited and a new
// one is.
func (m *Map[K, V]) All() iter.Seq2[K, V] {
	return func(yield func(K, V) bool) {
		m.iters++
		defer func() { m.iters-- }()
		for i := m.head; i < len(m.ents); i++ {
			if e := m.ents[i]; e.live && !yield(e.k, e.v) {
				return
			}
		}
	}
}

// TTL is a Map whose entries are good for TtlMs, at most Max of them: a hit makes an entry the newest, the oldest goes
// first. Callers pass their clock.
type TTL[K comparable, V any] struct {
	Max   int
	TtlMs float64
	m     Map[K, stamped[V]]
}

type stamped[V any] struct {
	v  V
	at float64
}

// Get returns the value of k when it is still good.
func (c *TTL[K, V]) Get(k K, now float64) (v V, ok bool) {
	e, ok := c.m.Get(k)
	if !ok {
		return v, false
	}
	if age := now - e.at; age > c.TtlMs || age < 0 { // age < 0: the clock stepped back, the entry's age is unknown
		c.m.Delete(k)
		return v, false
	}
	c.m.Touch(k)
	return e.v, true
}

// Set stores v as the newest entry.
func (c *TTL[K, V]) Set(k K, v V, now float64) {
	c.m.Renew(k, stamped[V]{v, now})
	c.m.Trim(c.Max)
}
