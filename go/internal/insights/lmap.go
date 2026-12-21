package insights

// lmap is an insertion-ordered map (JS Map semantics: set on an existing key keeps its position, iteration is in
// insertion order) with O(1) delete, move-to-back and oldest-first eviction.
type lnode[K comparable, V any] struct {
	k          K
	v          V
	prev, next *lnode[K, V]
}

type lmap[K comparable, V any] struct {
	m          map[K]*lnode[K, V]
	head, tail *lnode[K, V]
}

func (l *lmap[K, V]) len() int { return len(l.m) }

func (l *lmap[K, V]) get(k K) (V, bool) {
	if n, ok := l.m[k]; ok {
		return n.v, true
	}
	var zero V
	return zero, false
}

func (l *lmap[K, V]) unlink(n *lnode[K, V]) {
	if n.prev != nil {
		n.prev.next = n.next
	} else {
		l.head = n.next
	}
	if n.next != nil {
		n.next.prev = n.prev
	} else {
		l.tail = n.prev
	}
	n.prev, n.next = nil, nil
}

func (l *lmap[K, V]) pushBack(n *lnode[K, V]) {
	n.prev = l.tail
	if l.tail != nil {
		l.tail.next = n
	} else {
		l.head = n
	}
	l.tail = n
}

// set stores v under k; a new key goes last, an existing key keeps its position.
func (l *lmap[K, V]) set(k K, v V) {
	if n, ok := l.m[k]; ok {
		n.v = v
		return
	}
	if l.m == nil {
		l.m = map[K]*lnode[K, V]{}
	}
	n := &lnode[K, V]{k: k, v: v}
	l.m[k] = n
	l.pushBack(n)
}

// toBack moves k to the newest position (delete + set in JS).
func (l *lmap[K, V]) toBack(k K) {
	if n, ok := l.m[k]; ok && l.tail != n {
		l.unlink(n)
		l.pushBack(n)
	}
}

func (l *lmap[K, V]) del(k K) bool {
	n, ok := l.m[k]
	if !ok {
		return false
	}
	l.unlink(n)
	delete(l.m, k)
	return true
}

// dropOldest removes the first key (map.delete(map.keys().next().value)).
func (l *lmap[K, V]) dropOldest() (K, bool) {
	if l.head == nil {
		var zero K
		return zero, false
	}
	k := l.head.k
	l.del(k)
	return k, true
}

// each visits entries oldest first; fn returns false to stop.
func (l *lmap[K, V]) each(fn func(k K, v V) bool) {
	for n := l.head; n != nil; {
		next := n.next
		if !fn(n.k, n.v) {
			return
		}
		n = next
	}
}
