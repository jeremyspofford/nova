package seats

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"time"
)

// Driver knows one agent CLI's headless mode: the fixed arguments novad runs
// it with, the oldest version that honours them, and how to read its output.
type Driver interface {
	// Args are the CLI's arguments for one turn: fixed in novad's code. Never
	// the prompt (it goes to standard input), never anything the hub sent or
	// the seat list names.
	Args() []string
	// VersionArgs ask the CLI for its version (one line on standard output).
	VersionArgs() []string
	// MinVersion is the oldest version that honours every argument in Args.
	// novad does not drive an older CLI, or one whose version it cannot read.
	MinVersion() Version
	// NewParser reads one turn's output.
	NewParser() Parser
	// AuthProbeArgs ask the CLI whether it is signed in: a zero exit status
	// says it is. Run (with ChildEnv, in Runner.ProbeDir) while a seat is
	// offered as not-signed-in, until it succeeds.
	AuthProbeArgs() []string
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

// ClaudeCode drives Claude Code's print mode with streamed JSON, the prompt
// on standard input. A chat turn is read-only by tool pinning (owner decision
// item D4); every argument below is fixed here and documented at
// https://code.claude.com/docs/en/cli-reference unless noted:
//
//   - -p --output-format stream-json --verbose --include-partial-messages:
//     headless, one JSON object per line, text deltas.
//   - --tools Read,Grep,Glob: the only built-in tools that exist in the
//     session. Bash, Edit, Write, WebFetch and the rest are not offered at all,
//     whatever any settings file allows.
//   - --disallowedTools mcp__*: --tools does not cover MCP tools; deny them all.
//   - --setting-sources user: read neither the project's .claude/settings.json
//     nor its settings.local.json (their permissions, hooks, env, apiKeyHelper)
//     nor its .mcp.json (https://code.claude.com/docs/en/permissions, "What
//     runs before you trust a folder").
//   - --settings {"disableAllHooks":true,"autoMemoryEnabled":false,"permissions":{"blockReadsOutsideWorkingDirectories":true}}:
//     no hooks from any settings file (https://code.claude.com/docs/en/hooks),
//     and no mods the owner installed: disableAllHooks outside managed
//     settings also stops the user's own mods, which could otherwise approve
//     a call past dontAsk and the read block
//     (https://code.claude.com/docs/en/settings-reference, disableAllHooks;
//     https://code.claude.com/docs/en/permissions, "Precedence among rules,
//     hooks, and mods"); auto memory off, so the turn neither reads nor writes
//     the auto memory folder (settings-reference, autoMemoryEnabled: "When
//     false, Claude doesn't read from or write to the auto memory directory";
//     CLAUDE_CODE_DISABLE_AUTO_MEMORY, which outranks it, is not in ChildEnv);
//     and Read, Grep and Glob refuse paths outside the working directories in
//     every permission mode, so a bare Read allow rule in the user's settings
//     cannot widen reads past the project. A true in any file applies, so no
//     other file can lift it (https://code.claude.com/docs/en/settings-reference,
//     permissions.blockReadsOutsideWorkingDirectories; needs 2.1.257).
//     --settings sits above user, project and local settings
//     (https://code.claude.com/docs/en/settings). Not covered: directories
//     the user's own settings add with permissions.additionalDirectories
//     count as working directories for the block (settings-reference); that
//     list merges across files and --settings cannot remove entries. Nor
//     mods from managed settings (the organization's) or built into Claude
//     Code: disableAllHooks outside managed settings leaves them running, and
//     no flag or --settings key turns them off for one run. --safe-mode does
//     not either (managed mods stay on) and it also drops CLAUDE.md; plugin
//     skills, agents and MCP servers are already out (--disable-slash-commands,
//     --tools, --strict-mcp-config); enabledPlugins only takes named plugins.
//   - --no-session-persistence: the session (the assembled context and the
//     reply) is not saved to disk and cannot be resumed; print mode only
//     (https://code.claude.com/docs/en/cli-reference).
//   - --strict-mcp-config --mcp-config {"mcpServers":{}}: no MCP servers from
//     .mcp.json, ~/.claude.json or plugins; only the (empty) list given.
//   - --disable-slash-commands: no skills or custom commands.
//   - --permission-mode dontAsk: anything that would ask is denied. A mode is
//     not what makes the turn read-only (pre-approved tools still run under
//     it); the pinned tool set is.
//
// Not --bare: bare mode does not use the subscription login
// (https://code.claude.com/docs/en/headless). MinVersion is 2.1.323, the
// first release with every fix these arguments rely on (CHANGELOG.md:
// 2.1.69 "--setting-sources user" blocks project skills; 2.1.257
// blockReadsOutsideWorkingDirectories; 2.1.274 an empty --mcp-config no
// longer holds the first turn; 2.1.290 a CLAUDE.md symlinked outside the
// working directories no longer loads under the read block; 2.1.295 --tools
// applies to built-in tools that register after launch; 2.1.314 a settings
// file excluded with --setting-sources no longer supplies saved permission
// consents; 2.1.323 long tool results of a --no-session-persistence run are
// removed from disk on exit).
type ClaudeCode struct{}

// ClaudeReadOnlyArgs is the exact argv (after the program) of every Claude Code turn.
var ClaudeReadOnlyArgs = []string{
	"-p",
	"--output-format", "stream-json",
	"--verbose",
	"--include-partial-messages",
	"--tools", "Read,Grep,Glob",
	"--disallowedTools", "mcp__*",
	"--setting-sources", "user",
	"--settings", `{"disableAllHooks":true,"autoMemoryEnabled":false,"permissions":{"blockReadsOutsideWorkingDirectories":true}}`,
	"--no-session-persistence",
	"--strict-mcp-config",
	"--mcp-config", `{"mcpServers":{}}`,
	"--disable-slash-commands",
	"--permission-mode", "dontAsk",
}

func (ClaudeCode) Args() []string { return append([]string(nil), ClaudeReadOnlyArgs...) }

func (ClaudeCode) VersionArgs() []string { return []string{"--version"} }

func (ClaudeCode) MinVersion() Version { return Version{2, 1, 323} }

// AuthProbeArgs: `claude auth status` exits 0 when signed in, 1 when not
// (https://code.claude.com/docs/en/cli-reference). It sends no prompt. The
// settings flags go before the verb: `auth status` itself rejects them
// ("unknown option"), while the top-level parser takes them and applies them
// (checked with 2.1.337: a project .claude/settings.json with an apiKeyHelper
// makes a bare `auth status` report api_key_helper and exit 0; with these
// flags it is ignored). It also runs in novad's private folder (Runner.ProbeDir).
func (ClaudeCode) AuthProbeArgs() []string {
	return []string{"--setting-sources", "user", "--settings", `{"disableAllHooks":true}`, "auth", "status"}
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
			if r := l.RateLimitInfo.ResetsAt; r != nil {
				p.limitUntil = resetTime(*r, time.Now())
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

// resetTime is a reported reset time (Unix seconds) as RFC 3339, or "" when
// it is not in (now, now+31 days]: the default limit applies then.
func resetTime(unix float64, now time.Time) string {
	if math.IsNaN(unix) || unix <= float64(now.Unix()) || unix > float64(now.Add(maxLimitAhead).Unix()) {
		return ""
	}
	return time.Unix(int64(unix), 0).UTC().Format(time.RFC3339)
}

// Version is a CLI's major.minor.patch.
type Version [3]int

var versionRE = regexp.MustCompile(`^\s*v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:[^0-9.]|$)`)

// ParseVersion reads a version from the start of a CLI's --version output,
// e.g. "2.1.337 (Claude Code)".
func ParseVersion(out string) (Version, bool) {
	m := versionRE.FindStringSubmatch(out)
	if m == nil {
		return Version{}, false
	}
	var v Version
	for i := range v {
		v[i], _ = strconv.Atoi(m[i+1])
	}
	return v, true
}

// AtLeast reports whether v >= min.
func (v Version) AtLeast(min Version) bool {
	for i := range v {
		if v[i] != min[i] {
			return v[i] > min[i]
		}
	}
	return true
}

func (v Version) String() string { return fmt.Sprintf("%d.%d.%d", v[0], v[1], v[2]) }
