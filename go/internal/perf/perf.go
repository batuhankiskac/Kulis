// Package perf: per-call token speed, error classification, cache and context-fill
// helpers, and the sparse log-bucket histograms the stats package keeps per model cell. Pure functions.
package perf

import (
	"math"
	"regexp"
	"sort"
	"strconv"

	"kulis/internal/jsx"
)

const (
	WarnPct = 80
	CritPct = 95

	maxTps           = 2000
	minTps           = 0.1
	maxTtftMs        = 600000
	minPrefillTtftMs = 50
	maxErrChars      = 120
)

// SpeedInput is the subset of a usage record callSpeed reads.
type SpeedInput struct {
	In, Out     int64
	DurationMs  *float64
	TtftMs      *float64
	SpeedBasis  string
	StopReason  string
	ErrorStatus *int
}

// Speed is one call's speed sample.
type Speed struct {
	Tps        float64
	TtftMs     *float64
	PrefillTps *float64
	Basis      string
}

// CallSpeed returns the speed of one call or nil.
func CallSpeed(r SpeedInput) *Speed {
	basis := r.SpeedBasis
	if basis != "measured" && basis != "estimated" {
		return nil
	}
	if r.StopReason == "error" || r.ErrorStatus != nil {
		return nil
	}
	out := float64(r.Out)
	if out <= 0 || r.DurationMs == nil || !jsx.IsFinite(*r.DurationMs) || *r.DurationMs <= 0 {
		return nil
	}
	dur := *r.DurationMs
	if basis == "estimated" {
		tps := out / (dur / 1000)
		if !(tps >= minTps && tps <= maxTps) {
			return nil
		}
		return &Speed{Tps: tps, Basis: basis}
	}
	if r.TtftMs == nil || !jsx.IsFinite(*r.TtftMs) {
		return nil
	}
	ttft := *r.TtftMs
	if ttft < 0 || ttft > maxTtftMs || dur <= ttft {
		return nil
	}
	tps := out / ((dur - ttft) / 1000)
	if !(tps >= minTps && tps <= maxTps) {
		return nil
	}
	s := &Speed{Tps: tps, TtftMs: &ttft, Basis: basis}
	if ttft >= minPrefillTtftMs && r.In > 0 {
		p := float64(r.In) / (ttft / 1000)
		s.PrefillTps = &p
	}
	return s
}

// ErrClass is an error classification.
type ErrClass struct {
	Kind   string
	Status *int
}

const ws = `[` + jsx.SpaceClass + `]`

// errorText tells the class of a failed call from its message, the most telling class first.
var errorText = []struct {
	kind string
	re   *regexp.Regexp
}{
	{"rate_limit", regexp.MustCompile(`(?i)rate(?:` + ws + `|[_-])?limit|too many requests|quota|throttl`)},
	{"auth", regexp.MustCompile(`(?i)unauthori[sz]ed|forbidden|invalid api key|api(?:` + ws + `|[_-])?key|authenticat|permission denied`)},
	{"timeout", regexp.MustCompile(`(?i)time(d)?(?:` + ws + `|-)?out|etimedout|deadline exceeded`)},
	{"overloaded", reOverloaded},
	{"network", regexp.MustCompile(`(?i)network|econn(reset|refused|aborted)|enotfound|eai_again|\bdns\b|socket hang up|fetch failed|connection (reset|refused|closed|error)|offline`)},
	{"server", regexp.MustCompile(`(?i)internal server|bad gateway|service unavailable|server error`)},
}

var reOverloaded = regexp.MustCompile(`(?i)overloaded`)

// ClassifyError classifies a failed call; nil when it is not an error ('aborted' and normal stops are not). A status
// that names the reason decides; for the vague ones (another 4xx, none at all) the message is asked first.
func ClassifyError(stopReason string, status *int, text string) *ErrClass {
	if status == nil && stopReason != "error" {
		return nil
	}
	if status == nil {
		return &ErrClass{kindOf(0, text), nil}
	}
	st := *status
	return &ErrClass{kindOf(st, text), &st}
}

func kindOf(status int, text string) string {
	switch {
	case status == 429:
		return "rate_limit"
	case status == 401 || status == 403:
		return "auth"
	case status == 408:
		return "timeout"
	case status == 529 && reOverloaded.MatchString(text): // a provider's own code, inside the range of the tunnel's
		return "overloaded"
	case status >= 520 && status <= 530:
		return "tunnel"
	case status >= 500 && status <= 599:
		return "server"
	}
	for _, c := range errorText {
		if c.re.MatchString(text) {
			return c.kind
		}
	}
	if status >= 400 && status <= 499 {
		return "client"
	}
	return "other"
}

// CacheRatio is cacheRead / (in + cacheRead + cacheWrite); nil without prompt tokens.
func CacheRatio(in, cacheRead, cacheWrite float64) *float64 {
	c := func(v float64) float64 {
		if jsx.IsFinite(v) && v > 0 {
			return v
		}
		return 0
	}
	d := c(in) + c(cacheRead) + c(cacheWrite)
	if d <= 0 {
		return nil
	}
	r := c(cacheRead) / d
	return &r
}

// Rates are list prices per million tokens (pricing.Pricer.Rates).
type Rates struct {
	InputPerM     *float64
	CacheReadPerM *float64
}

// CacheSavingsUsd is the notional USD saved by cache reads vs the input price; nil when a price is unknown.
func CacheSavingsUsd(cacheRead float64, r *Rates) *float64 {
	if r == nil || r.InputPerM == nil || r.CacheReadPerM == nil || !jsx.IsFinite(*r.InputPerM) || !jsx.IsFinite(*r.CacheReadPerM) {
		return nil
	}
	cr := 0.0
	if jsx.IsFinite(cacheRead) && cacheRead > 0 {
		cr = cacheRead
	}
	v := float64(cr*(*r.InputPerM-*r.CacheReadPerM)) / 1e6
	return &v
}

// ContextFill is {tokens, window, pct, level} as a JSON view.
func ContextFill(tokens float64, window *float64) map[string]any {
	tk := 0.0
	if jsx.IsFinite(tokens) && tokens > 0 {
		tk = tokens
	}
	if window == nil || !jsx.IsFinite(*window) || *window <= 0 {
		return map[string]any{"tokens": tk, "window": nil, "pct": nil, "level": "unknown"}
	}
	raw := float64(100*tk) / *window
	pct := math.Round(float64(raw*10)) / 10
	level := "ok"
	if raw >= CritPct {
		level = "crit"
	} else if raw >= WarnPct {
		level = "warn"
	}
	return map[string]any{"tokens": tk, "window": *window, "pct": pct, "level": level}
}

// ---------------------------------------------------------------- histograms

const (
	TpsBins  = 24
	TtftBins = 24
)

type rng struct {
	n      int
	lo, hi float64
}

func rangeOf(kind string) rng {
	if kind == "ttft" {
		return rng{TtftBins, minPrefillTtftMs, maxTtftMs}
	}
	return rng{TpsBins, 1, maxTps}
}

// Hist is a sparse {bin: count} histogram (JSON keys are the bin numbers).
type Hist map[int]int64

// BinOf is the bin index for v (clamped to the edge bins; NaN/non-positive land in bin 0).
func BinOf(kind string, v float64) int {
	r := rangeOf(kind)
	if !jsx.IsFinite(v) || v <= r.lo {
		return 0
	}
	if v >= r.hi {
		return r.n - 1
	}
	b := int(math.Floor(float64(math.Log(v/r.lo) / math.Log(r.hi/r.lo) * float64(r.n))))
	if b > r.n-1 {
		b = r.n - 1
	}
	return b
}

// HistAddBin adds sign to bin (deleting it at <= 0) and returns bin.
func HistAddBin(h Hist, bin int, sign int64) int {
	next := h[bin] + sign
	if next > 0 {
		h[bin] = next
	} else {
		delete(h, bin)
	}
	return bin
}

// HistQuantile is quantile p in [0,1] with geometric interpolation inside the bin; nil when empty.
func HistQuantile(h Hist, kind string, p float64) *float64 {
	r := rangeOf(kind)
	var bins []int
	for b, c := range h {
		if b >= 0 && b < r.n && c > 0 {
			bins = append(bins, b)
		}
	}
	sort.Ints(bins)
	var total int64
	for _, b := range bins {
		total += h[b]
	}
	if total == 0 {
		return nil
	}
	target := float64(math.Min(math.Max(p, 0), 1) * float64(total))
	ratio := r.hi / r.lo
	acc := 0.0
	for _, b := range bins {
		c := float64(h[b])
		if acc+c >= target {
			frac := math.Min(math.Max((target-acc)/c, 0), 1)
			v := float64(r.lo * math.Pow(ratio, (float64(b)+frac)/float64(r.n)))
			return &v
		}
		acc += c
	}
	v := r.hi
	return &v
}

// HistMerge returns a + b (new map).
func HistMerge(a, b Hist) Hist {
	out := Hist{}
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		out[k] += v
	}
	return out
}

// HistFromJSON validates a persisted {binIndex: positive integer} object (JS histValid) and converts it.
func HistFromJSON(obj any) (Hist, bool) {
	m, ok := obj.(map[string]any)
	if !ok {
		return nil, false
	}
	h := Hist{}
	for k, v := range m {
		n, err := strconv.Atoi(k)
		if err != nil || n < 0 || n >= 64 || strconv.Itoa(n) != k && !allDigits(k) {
			return nil, false
		}
		f, ok := jsx.Finite(v)
		if !ok || f <= 0 || f != math.Trunc(f) {
			return nil, false
		}
		h[n] = int64(f)
	}
	return h, true
}

func allDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
