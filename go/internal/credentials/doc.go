package credentials

import (
	"bytes"
	"encoding/json"
	"errors"
)

// Doc is a parsed JSON object that keeps its key order and its member values as raw JSON, so that a credentials
// document written back carries every key the caller did not change untouched (and in its original order), the way
// the JS code's {...base, claudeAiOauth: next} spread does.
type Doc struct {
	keys []string
	vals map[string]json.RawMessage
}

// NewDoc is an empty object.
func NewDoc() *Doc { return &Doc{vals: map[string]json.RawMessage{}} }

var errNotObject = errors.New("not a JSON object")

// ParseDoc parses text as a JSON object; nil when it is not one (or not valid JSON).
func ParseDoc(text string) *Doc {
	d, err := parseObject([]byte(text))
	if err != nil {
		return nil
	}
	return d
}

func parseObject(b []byte) (*Doc, error) {
	dec := json.NewDecoder(bytes.NewReader(b))
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	if dl, ok := tok.(json.Delim); !ok || dl != '{' {
		return nil, errNotObject
	}
	d := NewDoc()
	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			return nil, err
		}
		k, _ := kt.(string)
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			return nil, err
		}
		d.Set(k, raw)
	}
	if _, err := dec.Token(); err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(b[dec.InputOffset():])) > 0 {
		return nil, errNotObject
	}
	return d, nil
}

// Keys lists the member names in order.
func (d *Doc) Keys() []string { return append([]string(nil), d.keys...) }

// Has reports whether k is a member.
func (d *Doc) Has(k string) bool { _, ok := d.vals[k]; return ok }

// Raw is the raw JSON of member k.
func (d *Doc) Raw(k string) (json.RawMessage, bool) {
	v, ok := d.vals[k]
	return v, ok
}

// Get decodes member k into a generic value (nil when absent or JSON null).
func (d *Doc) Get(k string) any {
	raw, ok := d.vals[k]
	if !ok {
		return nil
	}
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return nil
	}
	return v
}

// Object is member k as a Doc, or nil when it is not an object.
func (d *Doc) Object(k string) *Doc {
	raw, ok := d.vals[k]
	if !ok {
		return nil
	}
	o, err := parseObject(raw)
	if err != nil {
		return nil
	}
	return o
}

// Set sets member k to raw JSON (an existing key keeps its position, like a JS object).
func (d *Doc) Set(k string, raw json.RawMessage) {
	if d.vals == nil {
		d.vals = map[string]json.RawMessage{}
	}
	if _, ok := d.vals[k]; !ok {
		d.keys = append(d.keys, k)
	}
	var c bytes.Buffer
	if json.Compact(&c, raw) == nil {
		raw = c.Bytes()
	}
	d.vals[k] = append(json.RawMessage(nil), raw...)
}

// SetValue sets member k to v encoded as JSON (no HTML escaping, like JSON.stringify).
func (d *Doc) SetValue(k string, v any) error {
	raw, err := marshal(v)
	if err != nil {
		return err
	}
	d.Set(k, raw)
	return nil
}

// Delete removes member k.
func (d *Doc) Delete(k string) {
	if _, ok := d.vals[k]; !ok {
		return
	}
	delete(d.vals, k)
	for i, x := range d.keys {
		if x == k {
			d.keys = append(d.keys[:i:i], d.keys[i+1:]...)
			break
		}
	}
}

// Clone is a copy that shares nothing mutable with d.
func (d *Doc) Clone() *Doc {
	if d == nil {
		return nil
	}
	c := NewDoc()
	for _, k := range d.keys {
		c.Set(k, d.vals[k])
	}
	return c
}

// MarshalJSON is the compact JSON text, members in order.
func (d *Doc) MarshalJSON() ([]byte, error) {
	if d == nil {
		return []byte("null"), nil
	}
	var b bytes.Buffer
	b.WriteByte('{')
	for i, k := range d.keys {
		if i > 0 {
			b.WriteByte(',')
		}
		kb, err := marshal(k)
		if err != nil {
			return nil, err
		}
		b.Write(kb)
		b.WriteByte(':')
		b.Write(d.vals[k])
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// Text is the compact JSON text ("" on error).
func (d *Doc) Text() string {
	b, err := d.MarshalJSON()
	if err != nil {
		return ""
	}
	return string(b)
}

// String hides the content (a credentials document must never reach a log through %v).
func (d *Doc) String() string { return "credentials.Doc{redacted}" }

// GoString hides the content too.
func (d *Doc) GoString() string { return d.String() }

func marshal(v any) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(b.Bytes(), "\n"), nil
}
