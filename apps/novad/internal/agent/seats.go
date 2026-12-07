package agent

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/jeremyspofford/nova/apps/novad/internal/hubclient"
	"github.com/jeremyspofford/nova/apps/novad/internal/seats"
)

// Seat driving (docs/plans/phase1-seat-driving.md): novad pulls. One loop
// polls the hub with what this machine offers and runs, and carries out the
// commands it gets back (only those that fit the seat-drive schema); another
// posts the turns' events in order, one turn per post, batching what piles up
// while a post is in flight. Both use the signed device routes; a correctly
// signed unknown-device ends them (the heartbeat loop then ends novad). Logs
// carry ids and codes only.

const (
	maxBatchEvents = 256
	// maxBatchBytes bounds one post's marshalled events.
	maxBatchBytes = 512 << 10
	// shutdownTurns is how long novad waits for stopped turns to end on shutdown;
	// shutdownSend how long it then has to post their final events.
	shutdownTurns = 10 * time.Second
	shutdownSend  = 5 * time.Second
)

type outbox struct {
	mu     sync.Mutex
	events []seats.Event
	// abandoned turns: the hub refused their events; nothing more is sent for them.
	abandoned map[string]bool
	closed    bool
	ready     chan struct{}
}

func newOutbox() *outbox {
	return &outbox{ready: make(chan struct{}, 1), abandoned: map[string]bool{}}
}

func (o *outbox) signal() {
	select {
	case o.ready <- struct{}{}:
	default:
	}
}

func (o *outbox) put(e seats.Event) {
	o.mu.Lock()
	if !o.abandoned[e.TurnID] {
		o.events = append(o.events, e)
	}
	o.mu.Unlock()
	o.signal()
}

// close says no more events will come: the sender posts what is left and ends.
func (o *outbox) close() {
	o.mu.Lock()
	o.closed = true
	o.mu.Unlock()
	o.signal()
}

// take removes the next batch: the oldest waiting turn's events, in order, at
// most maxBatchEvents and maxBatchBytes of marshalled JSON (one event always
// goes, whatever its size: the runner keeps each well under the bound).
func (o *outbox) take() []seats.Event {
	o.mu.Lock()
	defer o.mu.Unlock()
	if len(o.events) == 0 {
		return nil
	}
	turn := o.events[0].TurnID
	var batch []seats.Event
	rest := o.events[:0:0]
	size := len(`{"events":[]}`)
	full := false
	for _, e := range o.events {
		if full || e.TurnID != turn {
			rest = append(rest, e)
			continue
		}
		raw, _ := json.Marshal(e)
		if len(batch) > 0 && (len(batch) >= maxBatchEvents || size+len(raw)+1 > maxBatchBytes) {
			full = true
			rest = append(rest, e)
			continue
		}
		size += len(raw) + 1
		batch = append(batch, e)
	}
	o.events = rest
	return batch
}

// putBack returns a batch that could not be posted, ahead of anything newer.
func (o *outbox) putBack(batch []seats.Event) {
	o.mu.Lock()
	o.events = append(append([]seats.Event(nil), batch...), o.events...)
	o.mu.Unlock()
}

// abandon drops a turn's waiting events and any that come later.
func (o *outbox) abandon(turnID string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.abandoned[turnID] = true
	kept := o.events[:0]
	for _, e := range o.events {
		if e.TurnID != turnID {
			kept = append(kept, e)
		}
	}
	o.events = kept
}

func (o *outbox) state() (pending, closed bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return len(o.events) > 0, o.closed
}

func (a *Agent) runSeats(ctx context.Context) {
	box := newOutbox()
	a.Seats.Emit = box.put
	// The sender outlives ctx: on shutdown it still posts the stopped turns' ends, for at most shutdownSend.
	sendCtx, stopSend := context.WithCancel(context.WithoutCancel(ctx))
	defer stopSend()
	polled, sent := make(chan struct{}), make(chan struct{})
	go func() { defer close(polled); a.seatPoll(ctx) }()
	go func() { defer close(sent); a.seatSend(sendCtx, box) }()
	<-ctx.Done()
	a.Seats.StopAll()
	if !a.Seats.Wait(shutdownTurns) {
		a.Log("seats: some turns did not end within %s of shutdown", shutdownTurns)
	}
	<-polled
	box.close()
	select {
	case <-sent:
	case <-time.After(shutdownSend):
		a.Log("seats: the last turn events were not posted within %s of shutdown", shutdownSend)
		stopSend()
		<-sent
	}
}

func (a *Agent) seatPoll(ctx context.Context) {
	failures := 0
	instance := rand.Text()
	for ctx.Err() == nil {
		var res seats.PollResponse
		req := seats.PollRequest{Offers: a.Seats.Offers(), Running: a.Seats.Running(), Instance: instance}
		var err error
		if a.pollSeats != nil {
			err = a.pollSeats(ctx, req, &res)
		} else {
			err = a.Hub.SeatPoll(ctx, a.Key, a.State.DeviceID, req, &res)
		}
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if hubclient.IsUnknownDevice(err) {
				a.Log("seats: the hub no longer knows this machine; seat driving stops")
				return
			}
			failures++
			wait := pollRetryWait(err, failures)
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
		for _, c := range validCommands(res.Commands, a.Log) {
			a.Seats.Handle(ctx, c)
		}
	}
}

// pollRetryWait is how long to wait after a failed poll. A 404 signed by the
// paired hub is a hub without seat driving: a minute. Anything else,
// including an unsigned 404 (anyone on the path can forge one), backs off as
// a transient failure.
func pollRetryWait(err error, failures int) time.Duration {
	var he *hubclient.HubError
	if errors.As(err, &he) && he.Signed && he.Status == 404 {
		return time.Minute
	}
	return backoff(failures)
}

// validCommands is the hub's commands that fit SeatCommand (at most 64);
// the rest are ignored and logged by code.
func validCommands(cmds []seats.Command, log func(string, ...any)) []seats.Command {
	if len(cmds) > 64 {
		log("seats: the hub sent %d commands; acting on the first 64 (bad-command)", len(cmds))
		cmds = cmds[:64]
	}
	out := make([]seats.Command, 0, len(cmds))
	for _, c := range cmds {
		if !c.Valid() {
			log("seats: ignored a command that does not fit the seat-drive schema (bad-command)")
			continue
		}
		out = append(out, c)
	}
	return out
}

// postEvents posts one batch; a field so tests can stand in for the hub.
func (a *Agent) postEvents(ctx context.Context, req seats.EventsRequest, res *seats.EventsResponse) error {
	if a.postSeatEvents != nil {
		return a.postSeatEvents(ctx, req, res)
	}
	return a.Hub.SeatEvents(ctx, a.Key, a.State.DeviceID, req, res)
}

// refused: the paired hub refused the batch itself (a 4xx, signed with the
// pinned hub key, that is not about authentication or rate): sending it again
// cannot help. An unsigned refusal may not come from the hub (over plain HTTP
// anyone on the path can forge one), so it never ends a turn: the batch is
// sent again with back-off, like any transient failure.
func refused(err error) (*hubclient.HubError, bool) {
	var he *hubclient.HubError
	if errors.As(err, &he) && he.Signed && he.Status >= 400 && he.Status < 500 && he.Status != 401 && he.Status != 429 {
		return he, true
	}
	return nil, false
}

func (a *Agent) seatSend(ctx context.Context, box *outbox) {
	failures := 0
	for {
		pending, closed := box.state()
		if !pending {
			if closed {
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-box.ready:
			}
			continue
		}
		batch := box.take()
		if len(batch) == 0 {
			continue
		}
		var res seats.EventsResponse
		postCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := a.postEvents(postCtx, seats.EventsRequest{Events: batch}, &res)
		cancel()
		if err != nil {
			if hubclient.IsUnknownDevice(err) {
				return
			}
			if he, ok := refused(err); ok {
				a.refusedTurn(ctx, box, batch, he)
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
			if seats.ValidTurnID(id) {
				a.Seats.Stop(id)
			}
		}
	}
}

// refusedTurn handles a turn whose events the hub refused: the turn's reply
// cannot reach the hub whole, so it ends there with a terminal failure (in
// place of the first refused event, so the hub sees no gap), nothing more of
// it is sent, and its CLI is stopped. A terminal event is never dropped
// silently: if the hub refuses even that, the hub's own timeouts end the turn
// and the log says so.
func (a *Agent) refusedTurn(ctx context.Context, box *outbox, batch []seats.Event, he *hubclient.HubError) {
	turn := batch[0].TurnID
	a.Log("seats: the hub refused %d event(s) of turn %s (%d %s); ending the turn", len(batch), turn, he.Status, he.Code)
	box.abandon(turn)
	a.Seats.Stop(turn)
	end := seats.Event{TurnID: turn, Seq: batch[0].Seq, Type: "failed", Code: seats.CodeBadOutput}
	var res seats.EventsResponse
	postCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	err := a.postEvents(postCtx, seats.EventsRequest{Events: []seats.Event{end}}, &res)
	cancel()
	if err != nil {
		a.Log("seats: could not end turn %s on the hub (%v); the hub's own timeout will", turn, err)
	}
}

func sleep(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}
