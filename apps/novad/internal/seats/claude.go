package seats

import (
	"encoding/json"
	"regexp"
	"time"
)

// Driver knows one agent CLI's headless mode: the fixed arguments novad runs
// it with, and how to read its output.
type Driver interface {
	// Args are the CLI's arguments for one turn. Never the prompt (it goes to
	// standard input), never anything the hub sent.
	Args(seat SeatConfig) []string
	// NewParser reads one turn's output.
	NewParser() Parser
}

// Outcome is a parsed piece of a turn: reply text, or how the turn ended.
// Seq and TurnID are filled in by the runner.
type Outcome = Event

// Parser reads a CLI's output line by line.
type Parser interface {
	// Line handles one line of standard output. It returns text and, at most
	// once, a terminal outcome.
	Line(line []byte) []Outcome
	// End is called when the process has exited without a terminal outcome
	// from Line; exitOK reports a zero exit status. It returns the terminal outcome.
	End(exitOK bool) Outcome
}

// Drivers are the agent kinds this novad can drive.
var Drivers = map[string]Driver{
	"claude-code": ClaudeCode{},
}

// ClaudeCode drives Claude Code's print mode with streamed JSON:
//
//	claude -p --output-format stream-json --verbose --include-partial-messages --permission-mode <mode>
//
// with the prompt on standard input. Not --bare: bare mode does not use the
// subscription login (https://code.claude.com/docs/en/headless).
type ClaudeCode struct{}

func (ClaudeCode) Args(seat SeatConfig) []string {
	return []string{"-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", seat.PermissionMode}
}

func (ClaudeCode) NewParser() Parser { return &claudeParser{} }

type claudeParser struct {
	model      string
	sawJSON    bool
	sawDelta   bool
	sawText    bool
	limited    bool
	limitUntil string
	authFailed bool
}

// The stream-json lines novad reads. Unknown types and fields are ignored.
type claudeLine struct {
	Type            string          `json:"type"`
	Subtype         string          `json:"subtype"`
	Model           string          `json:"model"`
	ParentToolUseID *string         `json:"parent_tool_use_id"`
	Event           json.RawMessage `json:"event"`
	Message         *struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	} `json:"message"`
	Error         string `json:"error"`
	RateLimitInfo *struct {
		Status   string   `json:"status"`
		ResetsAt *float64 `json:"resetsAt"`
	} `json:"rate_limit_info"`
	IsError        bool   `json:"is_error"`
	APIErrorStatus *int   `json:"api_error_status"`
	Result         string `json:"result"`
	Usage          *struct {
		InputTokens  int64 `json:"input_tokens"`
		OutputTokens int64 `json:"output_tokens"`
	} `json:"usage"`
	ModelUsage map[string]json.RawMessage `json:"modelUsage"`
}

type claudeStreamEvent struct {
	Type  string `json:"type"`
	Delta *struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"delta"`
}

var modelRE = regexp.MustCompile(`^[A-Za-z0-9._:/@-]{1,128}$`)

func (p *claudeParser) Line(raw []byte) []Outcome {
	var l claudeLine
	if json.Unmarshal(raw, &l) != nil {
		return nil
	}
	p.sawJSON = true
	// Subagents' messages carry the tool call that started them; only the main conversation is the reply.
	if l.ParentToolUseID != nil && *l.ParentToolUseID != "" {
		return nil
	}
	switch l.Type {
	case "system":
		if l.Subtype == "init" && modelRE.MatchString(l.Model) {
			p.model = l.Model
		}
	case "stream_event":
		var e claudeStreamEvent
		if json.Unmarshal(l.Event, &e) == nil && e.Type == "content_block_delta" && e.Delta != nil && e.Delta.Type == "text_delta" && e.Delta.Text != "" {
			p.sawDelta, p.sawText = true, true
			return []Outcome{{Type: "text", Text: e.Delta.Text}}
		}
	case "rate_limit_event":
		if l.RateLimitInfo != nil && l.RateLimitInfo.Status == "rejected" {
			p.limited = true
			if r := l.RateLimitInfo.ResetsAt; r != nil && *r > 0 {
				p.limitUntil = time.Unix(int64(*r), 0).UTC().Format(time.RFC3339)
			}
			return []Outcome{p.limitOutcome()}
		}
	case "assistant":
		switch l.Error {
		case "rate_limit":
			p.limited = true
			return []Outcome{p.limitOutcome()}
		case "authentication_failed", "oauth_org_not_allowed":
			p.authFailed = true
			return []Outcome{{Type: "failed", Code: CodeNotSignedIn}}
		}
		// Without partial messages (an older CLI), the whole message is the text.
		if !p.sawDelta && l.Message != nil {
			var out []Outcome
			for _, c := range l.Message.Content {
				if c.Type == "text" && c.Text != "" {
					p.sawText = true
					out = append(out, Outcome{Type: "text", Text: c.Text})
				}
			}
			return out
		}
	case "result":
		if l.IsError || l.Subtype != "success" {
			switch {
			case p.limited || (l.APIErrorStatus != nil && *l.APIErrorStatus == 429):
				p.limited = true
				return []Outcome{p.limitOutcome()}
			case p.authFailed:
				return []Outcome{{Type: "failed", Code: CodeNotSignedIn}}
			}
			return []Outcome{{Type: "failed", Code: CodeCLIFailed}}
		}
		var out []Outcome
		if !p.sawText && l.Result != "" {
			out = append(out, Outcome{Type: "text", Text: l.Result})
		}
		u := &Usage{}
		if l.Usage != nil {
			u.InputTokens, u.OutputTokens = l.Usage.InputTokens, l.Usage.OutputTokens
		}
		u.Model = p.model
		for name := range l.ModelUsage {
			if modelRE.MatchString(name) && u.Model == "" {
				u.Model = name
			}
		}
		return append(out, Outcome{Type: "done", Usage: u})
	}
	return nil
}

func (p *claudeParser) limitOutcome() Outcome {
	return Outcome{Type: "usage-limited", Until: p.limitUntil}
}

func (p *claudeParser) End(exitOK bool) Outcome {
	switch {
	case p.limited:
		return p.limitOutcome()
	case p.authFailed:
		return Outcome{Type: "failed", Code: CodeNotSignedIn}
	case !p.sawJSON:
		return Outcome{Type: "failed", Code: CodeBadOutput}
	}
	return Outcome{Type: "failed", Code: CodeCLIFailed}
}
