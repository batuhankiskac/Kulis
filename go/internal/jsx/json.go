package jsx

import (
	"encoding/json"
	"errors"
)

// ParseJSON decodes b like JSON.parse for a file the user edits: a number beyond float64 (1e999, Infinity in JS) is
// only a type error in Go. That one value is dropped and the rest is used, so it cannot switch off a whole config.
func ParseJSON(b []byte, v *any) error {
	var te *json.UnmarshalTypeError
	if err := json.Unmarshal(b, v); err != nil && !errors.As(err, &te) {
		return err
	}
	return nil
}
