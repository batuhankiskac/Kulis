package costs

import (
	"cmp"
	"slices"

	"kulis/internal/event"
	"kulis/internal/ordmap"
)

// Reason is why a call cannot be priced yet.
type Reason int

const (
	NoModel Reason = iota // a subagent's call whose parent's model is not read yet
	NoPrice               // no price is known for its model yet
	reasons
)

// maxNoModel and maxNoPrice bound the calls that wait. NoModel is looked through after every batch, so it is the
// smaller one.
const (
	maxNoModel = 2000
	maxNoPrice = 20_000
)

// Pending keeps the calls to apply again later, at most one version and one reason per usage key.
type Pending struct {
	calls [reasons]ordmap.Map[string, event.Event]
}

// Wait keeps ev in place of an older version of the call.
func (p *Pending) Wait(why Reason, ev event.Event) {
	for r := range p.calls {
		if Reason(r) != why {
			p.calls[r].Delete(ev.Key)
		}
	}
	m := &p.calls[why]
	if why == NoModel && m.Len() >= maxNoModel && !m.Has(ev.Key) {
		return
	}
	m.Set(ev.Key, ev)
	if why == NoPrice && m.Len() > maxNoPrice { // the newest are kept
		for _, old := range p.List(NoPrice)[:maxNoPrice/10] {
			m.Delete(old.Key)
		}
	}
}

// Done drops a call that needs nothing more: an older version must not replace it later.
func (p *Pending) Done(key string) {
	for r := range p.calls {
		p.calls[r].Delete(key)
	}
}

// Len is the number of calls that wait for one reason.
func (p *Pending) Len(why Reason) int { return p.calls[why].Len() }

// List returns the calls that wait for one reason: NoModel in the order they came, NoPrice oldest first (one without a
// valid time counts as the oldest).
func (p *Pending) List(why Reason) []event.Event {
	out := make([]event.Event, 0, p.calls[why].Len())
	for _, ev := range p.calls[why].All() {
		out = append(out, ev)
	}
	if why == NoPrice {
		slices.SortFunc(out, func(x, y event.Event) int {
			return cmp.Or(cmp.Compare(x.Ts, y.Ts), cmp.Compare(x.Key, y.Key)) // NaN sorts first
		})
	}
	return out
}

// forget drops the calls of one session: applied later, they would bring its cost back into every view (R97-A3).
func (p *Pending) forget(sid string) {
	for r := range p.calls {
		for k, ev := range p.calls[r].All() {
			if ev.SessionID == sid {
				p.calls[r].Delete(k)
			}
		}
	}
}
