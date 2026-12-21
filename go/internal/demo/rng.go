package demo

import (
	"math"
	"strconv"
	"strings"
	"unicode/utf16"
)

// rng is makeRng (mulberry32): uint32 arithmetic reproduces Math.imul / |0 / >>> 0 bit for bit.
type rng struct{ a uint32 }

func makeRng(seed int) *rng { return &rng{a: uint32(int64(seed))} }

func (r *rng) f() float64 {
	r.a += 0x6d2b79f5
	a := r.a
	t := (a ^ (a >> 15)) * (1 | a)
	t = (t + (t^(t>>7))*(61|t)) ^ t
	return float64(t^(t>>14)) / 4294967296
}

func (r *rng) intn(lo, hi int) int { return lo + int(math.Floor(float64(r.f()*float64(hi-lo+1)))) }

func (r *rng) chance(p float64) bool { return r.f() < p }

func pick[T any](r *rng, arr []T) T { return arr[int(math.Floor(float64(r.f()*float64(len(arr)))))] }

// id is Math.floor(f() * 36 ** 6).toString(36).padStart(6, '0').
func (r *rng) id() string {
	n := int64(math.Floor(float64(r.f() * 2176782336)))
	return padStart(strconv.FormatInt(n, 36), 6)
}

func padStart(s string, n int) string {
	if len(s) >= n {
		return s
	}
	return strings.Repeat("0", n-len(s)) + s
}

// h01 is the deterministic FNV-style string hash to [0,1) (UTF-16 code units, like charCodeAt).
func h01(str string, salt uint32) float64 {
	h := uint32(2166136261) ^ salt
	for _, c := range utf16.Encode([]rune(str)) {
		h = (h ^ uint32(c)) * 16777619
	}
	h ^= h >> 15
	h *= 2246822519
	h ^= h >> 13
	return float64(h) / 4294967296
}

// lerp keeps the product unfused (float64 conversion) so arm64 FMA cannot change the last bit vs JS.
func lerp(lohi [2]float64, u float64) float64 { return lohi[0] + float64((lohi[1]-lohi[0])*u) }

// jsRound is Math.round (halves toward +Infinity).
func jsRound(x float64) float64 {
	f := math.Floor(x)
	if x-f >= 0.5 {
		return f + 1
	}
	return f
}

func hexPad(v float64, n int) string {
	return padStart(strconv.FormatInt(int64(v), 16), n)
}
