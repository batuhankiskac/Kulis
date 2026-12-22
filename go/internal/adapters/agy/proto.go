package agy

import (
	"encoding/json"
	"math"
	"strings"
	"unicode/utf8"

	"kulis/internal/safe"
)

// maxFields bounds one decoded message (JS MAX_FIELDS).
const maxFields = 4096

// field is one protobuf field: a varint (val) or a length-delimited payload (bytes).
type field struct {
	num     float64
	isBytes bool
	bytes   []byte
	val     float64 // Number(BigInt) of the varint (exact below 2^53; larger values are capped by safeCount anyway)
}

type fields []field

// pbFields decodes one protobuf message, tolerantly: it returns what it could read (a truncated blob keeps the
// fields read so far). Wire types 1 and 5 are skipped, groups stop the decode.
func pbFields(buf []byte) fields {
	var out fields
	p := 0
	varint := func() (v float64, low byte, ok bool) {
		mul := 1.0
		for s := 0; p < len(buf) && s < 70; s += 7 {
			c := buf[p]
			p++
			if s == 0 {
				low = c
			}
			v += float64(float64(c&127) * mul)
			mul *= 128
			if c&128 == 0 {
				return v, low, true
			}
		}
		return 0, 0, false
	}
	for p < len(buf) && len(out) < maxFields {
		tag, low, ok := varint()
		if !ok {
			break
		}
		f := math.Floor(tag / 8)
		switch low & 7 {
		case 0:
			v, _, ok := varint()
			if !ok {
				return out
			}
			out = append(out, field{num: f, val: v})
		case 2:
			l, _, ok := varint()
			if !ok {
				return out
			}
			if float64(p)+l > float64(len(buf)) {
				return out
			}
			n := int(l)
			out = append(out, field{num: f, isBytes: true, bytes: buf[p : p+n]})
			p += n
		case 1:
			p += 8
		case 5:
			p += 4
		default:
			return out
		}
	}
	return out
}

func (fs fields) find(n float64, bytes bool) (field, bool) {
	for _, f := range fs {
		if f.num == n && f.isBytes == bytes {
			return f, true
		}
	}
	return field{}, false
}

// sub decodes the first length-delimited field n as a message.
func (fs fields) sub(n float64) (fields, bool) {
	f, ok := fs.find(n, true)
	if !ok {
		return nil, false
	}
	return pbFields(f.bytes), true
}

// int is safeCount of the first varint field n (0 when absent).
func (fs fields) int(n float64) int64 {
	f, ok := fs.find(n, false)
	if !ok {
		return 0
	}
	return safe.SafeCount(f.val)
}

// text is the first length-delimited field n decoded as UTF-8 (like Buffer.toString('utf8')).
func (fs fields) text(n float64) (string, bool) {
	f, ok := fs.find(n, true)
	if !ok {
		return "", false
	}
	return decodeUTF8(f.bytes), true
}

// tsAt reads a {seconds, nanos} timestamp message at field n as epoch ms.
func tsAt(fs fields, n float64) (float64, bool) {
	t, ok := fs.sub(n)
	if !ok {
		return 0, false
	}
	s := float64(t.int(1))
	if s == 0 || s <= 1e9 || s >= 4e9 {
		return 0, false
	}
	return float64(s*1000) + math.Floor(float64(t.int(2))/1e6), true
}

// decodeUTF8 is the WHATWG UTF-8 decoder (one U+FFFD per maximal invalid subpart), as Node's Buffer uses.
func decodeUTF8(b []byte) string {
	if utf8.Valid(b) {
		return string(b)
	}
	var sb strings.Builder
	for i := 0; i < len(b); {
		c := b[i]
		if c < 0x80 {
			sb.WriteByte(c)
			i++
			continue
		}
		need, lo, hi := 0, byte(0x80), byte(0xbf)
		switch {
		case c >= 0xc2 && c <= 0xdf:
			need = 1
		case c >= 0xe0 && c <= 0xef:
			need = 2
			if c == 0xe0 {
				lo = 0xa0
			} else if c == 0xed {
				hi = 0x9f
			}
		case c >= 0xf0 && c <= 0xf4:
			need = 3
			if c == 0xf0 {
				lo = 0x90
			} else if c == 0xf4 {
				hi = 0x8f
			}
		default:
			sb.WriteRune(utf8.RuneError)
			i++
			continue
		}
		j := i + 1
		okSeq := true
		for k := 0; k < need; k++ {
			if j >= len(b) || b[j] < lo || b[j] > hi {
				okSeq = false
				break
			}
			lo, hi = 0x80, 0xbf
			j++
		}
		if !okSeq {
			sb.WriteRune(utf8.RuneError)
			i = j
			continue
		}
		sb.Write(b[i:j])
		i = j
	}
	return sb.String()
}

func jsonString(s string) (string, error) {
	b, err := json.Marshal(s)
	return string(b), err
}
