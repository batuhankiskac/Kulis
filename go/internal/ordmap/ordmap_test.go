package ordmap

import (
	"math/rand"
	"slices"
	"testing"
)

func keys(m *Map[int, int]) (ks []int) {
	for k := range m.All() {
		ks = append(ks, k)
	}
	return ks
}

// Every operation is compared with a plain slice of keys in order.
func TestAgainstModel(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	var m Map[int, int]
	var want []int
	vals := map[int]int{}
	drop := func(k int) {
		want = slices.DeleteFunc(want, func(x int) bool { return x == k })
	}
	for i := 0; i < 200000; i++ {
		k := r.Intn(200)
		switch r.Intn(8) {
		case 0, 1, 2:
			if !slices.Contains(want, k) {
				want = append(want, k)
			}
			vals[k] = i
			m.Set(k, i)
		case 3:
			drop(k)
			want = append(want, k)
			vals[k] = i
			m.Renew(k, i)
		case 4:
			if slices.Contains(want, k) {
				drop(k)
				want = append(want, k)
			}
			m.Touch(k)
		case 5, 6:
			had := slices.Contains(want, k)
			drop(k)
			if m.Delete(k) != had {
				t.Fatal("Delete")
			}
		case 7:
			if r.Intn(50) == 0 {
				want = want[max(len(want)-20, 0):]
				m.Trim(20)
			}
		}
		if m.Len() != len(want) {
			t.Fatal("Len", m.Len(), len(want))
		}
		if o, ok := m.Oldest(); ok != (len(want) > 0) || ok && o != want[0] {
			t.Fatal("Oldest")
		}
		if i%97 == 0 && !slices.Equal(keys(&m), want) {
			t.Fatal("order", keys(&m), want)
		}
		if v, ok := m.Get(k); ok && v != vals[k] {
			t.Fatal("Get")
		}
	}
	if len(m.ents) > 2*m.Len()+66 {
		t.Fatal("dead slots pile up", len(m.ents), m.Len())
	}
}

func TestChangeWhileIterating(t *testing.T) {
	var m Map[int, int]
	for i := range 100 {
		m.Set(i, i)
	}
	var seen []int
	for k := range m.All() {
		seen = append(seen, k)
		m.Delete(k)
		if k == 10 {
			m.Delete(11)
			m.Set(1000, 0)
		}
	}
	if len(seen) != 100 || slices.Contains(seen, 11) || seen[99] != 1000 || m.Len() != 0 {
		t.Fatal(seen, m.Len())
	}
}
