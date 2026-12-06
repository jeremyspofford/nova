// Package seats is novad's side of seat driving (docs/plans/phase1-seat-driving.md):
// the owner's allow-list of seats this machine may run, the drivers that
// know each agent CLI's headless mode, the host that starts a CLI, and the
// runner that turns the hub's commands into turns and their events.
//
// Nothing the hub sends is ever a program, an argument or a path. A command
// names a seat id and a project id; this package maps them through the
// allow-list the owner wrote on this machine, and builds the CLI's arguments
// itself from the agent kind. The prompt goes to the CLI's standard input,
// never on its command line. The CLI keeps its own login; novad never reads
// it and nothing about it leaves the machine.
package seats

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
)

// SeatConfig is one seat in the owner's allow-list.
type SeatConfig struct {
	// ID is the hub's seat id, e.g. "claude-sub".
	ID string `json:"id"`
	// Agent is the agent kind, e.g. "claude-code"; it picks the driver.
	Agent string `json:"agent"`
	// Command is the CLI's absolute path, e.g. "/home/me/.local/bin/claude".
	Command string `json:"command"`
	// Projects maps a project id the hub may name to an absolute folder.
	Projects map[string]string `json:"projects"`
	// PermissionMode is what the CLI may do without asking (Claude Code:
	// "dontAsk", the default, or "plan"). Editing modes are not allowed yet.
	PermissionMode string `json:"permissionMode,omitempty"`
	// TurnTimeoutSeconds caps one turn. Default 1800.
	TurnTimeoutSeconds int `json:"turnTimeoutSeconds,omitempty"`
}

// Config is the allow-list file, <state-dir>/seats.json by default.
type Config struct {
	Seats []SeatConfig `json:"seats"`
}

var idRE = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// PermissionModes are the Claude Code permission modes the allow-list may
// name. Owner decision item D4: no editing mode until approval tiers exist.
var PermissionModes = map[string]bool{"dontAsk": true, "plan": true}

// Load reads and checks the allow-list. It refuses a file that others can
// write (it decides what runs on this machine), unknown fields, ids that are
// not identifiers, relative paths, and folders that do not exist.
func Load(path string) (*Config, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("seat list: %w", err)
	}
	if info.Mode().Perm()&0o022 != 0 {
		return nil, fmt.Errorf("seat list %s can be written by other users (mode %o); it decides what runs on this machine: chmod 600 it", path, info.Mode().Perm())
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("seat list: %w", err)
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var c Config
	if err := dec.Decode(&c); err != nil {
		return nil, fmt.Errorf("seat list %s: %w", path, err)
	}
	if err := c.check(); err != nil {
		return nil, fmt.Errorf("seat list %s: %w", path, err)
	}
	return &c, nil
}

func (c *Config) check() error {
	if len(c.Seats) > 32 {
		return errors.New("at most 32 seats")
	}
	seen := map[string]bool{}
	for i := range c.Seats {
		s := &c.Seats[i]
		at := fmt.Sprintf("seats[%d]", i)
		if !idRE.MatchString(s.ID) || len(s.ID) > 64 {
			return fmt.Errorf("%s.id must be an identifier like \"claude-sub\"", at)
		}
		if seen[s.ID] {
			return fmt.Errorf("seat %q is listed twice", s.ID)
		}
		seen[s.ID] = true
		if !idRE.MatchString(s.Agent) || len(s.Agent) > 64 {
			return fmt.Errorf("%s.agent must be an agent kind like \"claude-code\"", at)
		}
		if !filepath.IsAbs(s.Command) {
			return fmt.Errorf("%s.command must be the CLI's absolute path", at)
		}
		if len(s.Projects) == 0 || len(s.Projects) > 64 {
			return fmt.Errorf("%s.projects must map 1 to 64 project ids to folders", at)
		}
		for id, dir := range s.Projects {
			if !idRE.MatchString(id) || len(id) > 64 {
				return fmt.Errorf("%s.projects: %q is not a project id", at, id)
			}
			if !filepath.IsAbs(dir) {
				return fmt.Errorf("%s.projects.%s must be an absolute folder", at, id)
			}
			if st, err := os.Stat(dir); err != nil || !st.IsDir() {
				return fmt.Errorf("%s.projects.%s: %s is not a folder", at, id, dir)
			}
		}
		if s.PermissionMode == "" {
			s.PermissionMode = "dontAsk"
		}
		if !PermissionModes[s.PermissionMode] {
			return fmt.Errorf("%s.permissionMode must be \"dontAsk\" or \"plan\" (editing modes wait for approval tiers)", at)
		}
		if s.TurnTimeoutSeconds == 0 {
			s.TurnTimeoutSeconds = 1800
		}
		if s.TurnTimeoutSeconds < 1 || s.TurnTimeoutSeconds > 24*3600 {
			return fmt.Errorf("%s.turnTimeoutSeconds must be 1 to 86400", at)
		}
	}
	return nil
}

// Seat returns the seat with that id.
func (c *Config) Seat(id string) (SeatConfig, bool) {
	for _, s := range c.Seats {
		if s.ID == id {
			return s, true
		}
	}
	return SeatConfig{}, false
}

// ProjectIDs is the seat's project ids, sorted.
func (s SeatConfig) ProjectIDs() []string {
	out := make([]string, 0, len(s.Projects))
	for id := range s.Projects {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}
