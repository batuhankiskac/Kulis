package jsx

// Helpers for API views (map[string]any): JSON null is nil, and a typed nil inside an any would not compare equal to it.

// NumOrNull is f, or null when f is NaN or infinite.
func NumOrNull(f float64) any {
	if !IsFinite(f) {
		return nil
	}
	return f
}

// StrOrNull is s, or null when it is empty.
func StrOrNull(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// PtrOrNull is *p, or null when p is nil.
func PtrOrNull[T any](p *T) any {
	if p == nil {
		return nil
	}
	return *p
}

// MapOrNull is m, or null when m is nil.
func MapOrNull(m map[string]any) any {
	if m == nil {
		return nil
	}
	return m
}

// Object is v when it is a (non-nil) JSON object.
func Object(v any) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	return m, ok && m != nil
}

// Ptr returns a pointer to v.
func Ptr[T any](v T) *T { return &v }

// NonEmpty is a pointer to s, or nil when s is empty (for typed views, where nil is null).
func NonEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// SamePtr reports whether a and b are both nil or point to equal values.
func SamePtr[T comparable](a, b *T) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}
