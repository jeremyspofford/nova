package seats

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

// Event is SeatTurnEvent. Type is "text", "done", "usage-limited" or "failed".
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
func (e Event) Terminal() bool { return e.Type != "text" }

// Failure codes (SeatTurnEvent.code).
const (
	CodeCLIMissing   = "cli-missing"
	CodeNotSignedIn  = "not-signed-in"
	CodeCLIFailed    = "cli-failed"
	CodeBadOutput    = "bad-output"
	CodeRefused      = "refused"
	CodeBusy         = "busy"
	CodeStopped      = "stopped"
	CodeTimeout      = "timeout"
	maxTextPerEvent  = 65536
	maxPromptLength  = 400000
	maxRunningListed = 64
)
