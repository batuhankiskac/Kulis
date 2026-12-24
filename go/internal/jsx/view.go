package jsx

// Helpers for API views (map[string]any): JSON null is nil, and a typed nil inside an any would not compare equal to it.

func NumOrNull(f float64) any {
	if !IsFinite(f) {
		return nil
	}
	return f
}

func StrOrNull(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func PtrOrNull[T any](p *T) any {
	if p == nil {
		return nil
	}
	return *p
}

func MapOrNull(m map[string]any) any {
	if m == nil {
		return nil
	}
	return m
}

func Object(v any) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	return m, ok && m != nil
}

func Ptr[T any](v T) *T { return &v }

// NonEmpty is a pointer to s, or nil when s is empty (for typed views, where nil is null).
func NonEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func SamePtr[T comparable](a, b *T) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}
