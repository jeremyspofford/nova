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
	"strings"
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
	// TurnTimeoutSeconds caps one turn. Default 1800.
	TurnTimeoutSeconds int `json:"turnTimeoutSeconds,omitempty"`
}

// Config is the allow-list file, <state-dir>/seats.json by default.
type Config struct {
	Seats []SeatConfig `json:"seats"`
}

var idRE = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// Load reads and checks the allow-list. It decides what runs on this
// machine, so it refuses a file (or a folder holding it) that is not owned by
// this user or that group or others can write (every link on the way
// included), unknown fields, ids that are not identifiers, relative paths,
// folders that do not exist, project folders that are too wide (the root, a
// top-level folder, the home folder or one of its ancestors), and a CLI that
// is not owned by this user or root or that group or others can write.
//
// There is no permission mode to choose: a chat turn is read-only by the
// driver's fixed arguments (owner decision item D4).
func Load(path string) (*Config, error) {
	if err := privateFile(path, false); err != nil {
		return nil, fmt.Errorf("seat list %s %w; it decides what runs on this machine: chown it to you and chmod 600 it (and its folder go-w)", path, err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("seat list: %w", err)
	}
	if bytes.Contains(raw, []byte(`"permissionMode"`)) {
		return nil, fmt.Errorf("seat list %s: permissionMode is gone: a chat turn is always read-only (novad pins the CLI's tools); remove it", path)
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
			if why := tooWide(dir); why != "" {
				return fmt.Errorf("%s.projects.%s: %s is too wide for a project folder (%s); name the project's own folder", at, id, dir, why)
			}
		}
		if commandProblem(s.Command) == CodeCLIUnsafe {
			return fmt.Errorf("%s.command %s, or the folder holding it, is not owned by you or root or can be written by group or others", at, s.Command)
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

// tooWide says why a project folder would open too much of the machine to a
// turn ("" when it does not): the root, a top-level folder (/home, /usr,
// /etc, /tmp, C:\Users...), the home folder or one of its ancestors. The
// folder is judged as written and after links.
func tooWide(dir string) string {
	var homes []string
	if h, err := os.UserHomeDir(); err == nil && filepath.IsAbs(h) {
		homes = append(homes, filepath.Clean(h))
		if real, err := filepath.EvalSymlinks(h); err == nil {
			homes = append(homes, real)
		}
	}
	cands := []string{filepath.Clean(dir)}
	if real, err := filepath.EvalSymlinks(dir); err == nil {
		cands = append(cands, real)
	}
	for _, c := range cands {
		parent := filepath.Dir(c)
		switch {
		case parent == c:
			return "the root folder"
		case filepath.Dir(parent) == parent:
			return "a top-level folder"
		}
		for _, h := range homes {
			if c == h {
				return "the home folder"
			}
			if strings.HasPrefix(h, c+string(filepath.Separator)) {
				return "it holds the home folder"
			}
		}
	}
	return ""
}

// maxLinkHops bounds a link chain novad follows by hand.
const maxLinkHops = 40

// linkHops is path and every link it leads through, in order, each as an
// absolute path whose folder has no links (the last is the file itself).
func linkHops(path string) ([]string, error) {
	hops := []string{path}
	p := path
	for range maxLinkHops {
		st, err := os.Lstat(p)
		if err != nil {
			return nil, err
		}
		if st.Mode()&os.ModeSymlink == 0 {
			return hops, nil
		}
		target, err := os.Readlink(p)
		if err != nil {
			return nil, err
		}
		if !filepath.IsAbs(target) {
			dir, err := filepath.EvalSymlinks(filepath.Dir(p))
			if err != nil {
				return nil, err
			}
			target = filepath.Join(dir, target)
		}
		p = filepath.Clean(target)
		hops = append(hops, p)
	}
	return nil, fmt.Errorf("is a chain of more than %d links", maxLinkHops)
}

// privateFile checks that path (after links), the folder holding it, and the
// folder holding every link on the way (each hop of a chain, not only the
// first) are owned by this user (or root, when allowRoot) and not writable
// by group or others: whoever can write one of those folders can swap what
// novad reads. The error says what is wrong.
func privateFile(path string, allowRoot bool) error {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return fmt.Errorf("cannot be read: %w", err)
	}
	hops, err := linkHops(path)
	if err != nil {
		return fmt.Errorf("cannot be read: %w", err)
	}
	check := []string{real, filepath.Dir(real)}
	for _, h := range hops {
		check = append(check, filepath.Dir(h))
	}
	for _, p := range uniq(check...) {
		st, err := os.Stat(p)
		if err != nil {
			return fmt.Errorf("cannot be read: %w", err)
		}
		if !ownedBySelf(st, allowRoot) {
			return fmt.Errorf("is not owned by you (%s)", p)
		}
		if st.Mode().Perm()&0o022 != 0 {
			return fmt.Errorf("can be written by group or others (%s, mode %o)", p, st.Mode().Perm())
		}
	}
	return nil
}

func uniq(paths ...string) []string {
	var out []string
	seen := map[string]bool{}
	for _, p := range paths {
		if !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	return out
}

// commandProblem is "" for a CLI novad may run, cli-missing when it is not
// an executable file, cli-unsafe when it (after links) or a folder holding it
// is not owned by this user or root, or is writable by group or others.
func commandProblem(path string) string {
	st, err := os.Stat(path)
	if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0o111 == 0 {
		return CodeCLIMissing
	}
	if privateFile(path, true) != nil {
		return CodeCLIUnsafe
	}
	return ""
}
