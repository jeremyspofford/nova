package agent

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/jeremyspofford/nova/apps/novad/internal/hubclient"
	"github.com/jeremyspofford/nova/apps/novad/internal/seats"
)

// Seat driving (docs/plans/phase1-seat-driving.md): novad pulls. One loop
// polls the hub with what this machine offers and runs, and carries out the
// commands it gets back; another posts the turns' events in order, batching
// what piles up while a post is in flight. Both use the signed device routes;
// a correctly signed unknown-device ends them (the heartbeat loop then ends
// novad). Logs carry ids and codes only.

const (
	maxBatchEvents = 256
	maxBatchBytes  = 512 << 10
)

type outbox struct {
	mu     sync.Mutex
	events []seats.Event
	ready  chan struct{}
}

func newOutbox() *outbox { return &outbox{ready: make(chan struct{}, 1)} }

func (o *outbox) put(e seats.Event) {
	o.mu.Lock()
	o.events = append(o.events, e)
	o.mu.Unlock()
	select {
	case o.ready <- struct{}{}:
	default:
	}
}

// take removes the next batch: at most maxBatchEvents, about maxBatchBytes of text.
func (o *outbox) take() []seats.Event {
	o.mu.Lock()
	defer o.mu.Unlock()
	n, size := 0, 0
	for n < len(o.events) && n < maxBatchEvents {
		size += len(o.events[n].Text) + 128
		if n > 0 && size > maxBatchBytes {
			break
		}
		n++
	}
	batch := append([]seats.Event(nil), o.events[:n]...)
	o.events = o.events[n:]
	return batch
}

// putBack returns a batch that could not be posted, ahead of anything newer.
func (o *outbox) putBack(batch []seats.Event) {
	o.mu.Lock()
	o.events = append(append([]seats.Event(nil), batch...), o.events...)
	o.mu.Unlock()
}

func (o *outbox) pending() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return len(o.events) > 0
}

func (a *Agent) runSeats(ctx context.Context) {
	box := newOutbox()
	a.Seats.Emit = box.put
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); a.seatPoll(ctx) }()
	go func() { defer wg.Done(); a.seatSend(ctx, box) }()
	<-ctx.Done()
	a.Seats.StopAll()
	wg.Wait()
}

func (a *Agent) seatPoll(ctx context.Context) {
	failures := 0
	for ctx.Err() == nil {
		var res seats.PollResponse
		req := seats.PollRequest{Offers: a.Seats.Offers(), Running: a.Seats.Running()}
		err := a.Hub.SeatPoll(ctx, a.Key, a.State.DeviceID, req, &res)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if hubclient.IsUnknownDevice(err) {
				a.Log("seats: the hub no longer knows this machine; seat driving stops")
				return
			}
			failures++
			wait := backoff(failures)
			var he *hubclient.HubError
			if errors.As(err, &he) && he.Status == 404 {
				wait = time.Minute // a hub without seat driving
			}
			if failures == 1 || failures%10 == 0 {
				a.Log("seats: poll failed: %v (retrying in %s)", err, wait)
			}
			sleep(ctx, wait)
			continue
		}
		if failures > 0 {
			a.Log("seats: polling the hub again")
		}
		failures = 0
		for _, c := range res.Commands {
			a.Seats.Handle(ctx, c)
		}
	}
}

func (a *Agent) seatSend(ctx context.Context, box *outbox) {
	failures := 0
	for {
		if !box.pending() {
			select {
			case <-ctx.Done():
				return
			case <-box.ready:
			}
		}
		batch := box.take()
		if len(batch) == 0 {
			continue
		}
		var res seats.EventsResponse
		// Events still go out for a moment after novad is told to stop, so a stopped turn's end reaches the hub.
		postCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		err := a.Hub.SeatEvents(postCtx, a.Key, a.State.DeviceID, seats.EventsRequest{Events: batch}, &res)
		cancel()
		if err != nil {
			var he *hubclient.HubError
			if hubclient.IsUnknownDevice(err) {
				return
			}
			if errors.As(err, &he) && he.Status >= 400 && he.Status < 500 && he.Status != 401 && he.Status != 429 {
				// The hub refused the batch itself (it does not fit the schema): sending it again cannot help.
				a.Log("seats: the hub refused %d event(s) (%d %s); dropped", len(batch), he.Status, he.Code)
				continue
			}
			if ctx.Err() != nil {
				return
			}
			box.putBack(batch)
			failures++
			if failures == 1 || failures%10 == 0 {
				a.Log("seats: posting events failed: %v (retrying)", err)
			}
			sleep(ctx, backoff(failures))
			continue
		}
		failures = 0
		for _, id := range res.Stop {
			a.Seats.Stop(id)
		}
	}
}

func sleep(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}
