package seats

import (
	"regexp"
	"time"
	"unicode/utf8"
)

// The shapes of contracts/schemas/seat-drive.schema.json, as novad sends and
// reads them.

// Offer is SeatOffer.
type Offer struct {
	SeatID   string   `json:"seatId"`
	Agent    string   `json:"agent"`
	Projects []string `json:"projects"`
	State    string   `json:"state"`
	Until    string   `json:"until,omitempty"`
	Problem  string   `json:"problem,omitempty"`
}

// PollRequest is SeatPollRequest.
type PollRequest struct {
	Offers  []Offer  `json:"offers"`
	Running []string `json:"running"`
	// Instance is this run of novad: made when it starts, so the hub sees a restart.
	Instance string `json:"instance,omitempty"`
}

// Command is SeatCommand.
type Command struct {
	Kind    string `json:"kind"`
	TurnID  string `json:"turnId"`
	SeatID  string `json:"seatId,omitempty"`
	Project string `json:"project,omitempty"`
	Prompt  string `json:"prompt,omitempty"`
}

// PollResponse is SeatPollResponse.
type PollResponse struct {
	Commands []Command `json:"commands"`
}

// Usage is SeatTurnUsage.
type Usage struct {
	Model        string `json:"model,omitempty"`
	InputTokens  int64  `json:"inputTokens"`
	OutputTokens int64  `json:"outputTokens"`
}

// Event is SeatTurnEvent. Type is "started" (the CLI was spawned), "text",
// "done", "usage-limited" or "failed".
type Event struct {
	TurnID string `json:"turnId"`
	Seq    int    `json:"seq"`
	Type   string `json:"type"`
	Text   string `json:"text,omitempty"`
	Usage  *Usage `json:"usage,omitempty"`
	Until  string `json:"until,omitempty"`
	Code   string `json:"code,omitempty"`
}

// EventsRequest is SeatEventsRequest.
type EventsRequest struct {
	Events []Event `json:"events"`
}

// EventsResponse is SeatEventsResponse.
type EventsResponse struct {
	Stop []string `json:"stop"`
}

// Terminal reports whether an event ends its turn.
func (e Event) Terminal() bool {
	return e.Type == "done" || e.Type == "usage-limited" || e.Type == "failed"
}

// Failure codes (SeatTurnEvent.code).
const (
	CodeCLIMissing  = "cli-missing"
	CodeNotSignedIn = "not-signed-in"
	CodeCLIFailed   = "cli-failed"
	CodeBadOutput   = "bad-output"
	CodeRefused     = "refused"
	CodeBusy        = "busy"
	CodeStopped     = "stopped"
	CodeTimeout     = "timeout"
	// CodeCLIUnsupported: the CLI's version could not be confirmed to honour
	// novad's fixed read-only arguments (below the driver's minimum, or unreadable).
	CodeCLIUnsupported = "cli-unsupported"
	// CodeCLIUnsafe: the CLI file or its folder is not owned by this user (or
	// root) or can be written by group or others.
	CodeCLIUnsafe = "cli-unsafe"
	// CodeOutputTooLong: a line of the CLI's output, or the turn's event count, passed novad's bound.
	CodeOutputTooLong = "output-too-long"

	maxTextPerEvent  = 65536
	maxPromptLength  = 400000
	maxRunningListed = 64
	maxSeq           = 1000000
	maxCommands      = 64
	maxTokens        = 1 << 50
	// A reported reset time further out than this is not believed (the default limit applies).
	maxLimitAhead = 31 * 24 * time.Hour
)

var (
	turnIDRE     = regexp.MustCompile(`^turn-[a-z0-9]{10,40}$`)
	identifierRE = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	failCodes    = map[string]bool{CodeCLIMissing: true, CodeNotSignedIn: true, CodeCLIFailed: true, CodeBadOutput: true, CodeRefused: true, CodeBusy: true, CodeStopped: true, CodeTimeout: true, CodeCLIUnsupported: true, CodeCLIUnsafe: true, CodeOutputTooLong: true}
)

// ValidTurnID reports whether s is a TurnId.
func ValidTurnID(s string) bool { return turnIDRE.MatchString(s) }

// Valid reports whether a command from the hub fits SeatCommand. novad acts
// only on commands that do; the rest are ignored.
func (c Command) Valid() bool {
	if !ValidTurnID(c.TurnID) {
		return false
	}
	switch c.Kind {
	case "stop-turn":
		return c.SeatID == "" && c.Project == "" && c.Prompt == ""
	case "start-turn":
		n := utf8.RuneCountInString(c.Prompt)
		return validIdentifier(c.SeatID) && validIdentifier(c.Project) && n >= 1 && n <= maxPromptLength && utf8.ValidString(c.Prompt)
	}
	return false
}

func validIdentifier(s string) bool { return len(s) <= 64 && identifierRE.MatchString(s) }

// clean makes an event fit SeatTurnEvent before it is numbered and sent:
// token counts are clamped to 0..maxTokens, a model name that is not one is
// dropped, a reset time outside (now, now+31 days] is dropped (the default
// limit applies), an unknown failure code becomes cli-failed. It reports
// false for an event that cannot be made to fit (empty text, unknown type).
func (e Event) clean(now time.Time) (Event, bool) {
	out := Event{Type: e.Type}
	switch e.Type {
	case "started":
	case "text":
		if e.Text == "" || utf8.RuneCountInString(e.Text) > maxTextPerEvent {
			return Event{}, false
		}
		out.Text = e.Text
	case "done":
		u := Usage{}
		if e.Usage != nil {
			u = *e.Usage
		}
		u.InputTokens, u.OutputTokens = clampTokens(u.InputTokens), clampTokens(u.OutputTokens)
		if !modelRE.MatchString(u.Model) {
			u.Model = ""
		}
		out.Usage = &u
	case "usage-limited":
		if t, err := time.Parse(time.RFC3339, e.Until); err == nil && t.After(now) && !t.After(now.Add(maxLimitAhead)) {
			out.Until = t.UTC().Format(time.RFC3339)
		}
	case "failed":
		out.Code = e.Code
		if !failCodes[out.Code] {
			out.Code = CodeCLIFailed
		}
	default:
		return Event{}, false
	}
	return out, true
}

func clampTokens(n int64) int64 {
	switch {
	case n < 0:
		return 0
	case n > maxTokens:
		return maxTokens
	}
	return n
}
