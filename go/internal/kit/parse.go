package kit

import (
	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/jv"
	"kulis/internal/safe"
)

// EachRecord hands the records to fn. A panic ends the batch and counts as one unknown record.
func EachRecord(fs *adapters.FileState, records []adapters.Record, fn func(adapters.Record)) {
	defer func() {
		if recover() != nil {
			fs.Unknown++
		}
	}()
	for _, rec := range records {
		fn(rec)
	}
}

// MtimeEvent is the mtime-only fallback session event.
func MtimeEvent(id, sessionID string, stamp float64) event.Event {
	return event.Event{Harness: id, SessionID: sessionID, Ts: stamp, Key: id + ":" + sessionID + ":mtime", Type: "session"}
}

// FallbackMtime adds MtimeEvent when the file gave nothing recognisable so far, or is an mtime ref: the session still
// shows up.
func FallbackMtime(events []event.Event, fs *adapters.FileState, ref adapters.SourceRef, id, sessionID string, stamp float64) []event.Event {
	if fs.Recognized == 0 || ref.Kind == "mtime" {
		events = append(events, MtimeEvent(id, sessionID, stamp))
	}
	return events
}

// ArgSummary is the short text shown for a tool call: the first non-empty string among the arguments keys. The order
// of keys matters and differs per harness.
func ArgSummary(args jv.Raw, keys []string) string {
	o := args.Obj()
	for _, k := range keys {
		if s, ok := o.Get(k).NonEmpty(); ok {
			return safe.Clip(s, 100)
		}
	}
	return ""
}
