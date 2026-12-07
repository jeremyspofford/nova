// novad: Nova's per-device daemon (#5a). This first slice pairs the machine
// with the hub, keeps its presence, reports its health and its mesh honestly,
// and reaches the peers the hub introduces directly over the mesh.
//
//	novad pair   --hub <url> --hub-fingerprint <fp> [--name <name>]
//	             asks for the pairing code (from the hub) on stdin, claims it,
//	             prints this machine's key fingerprint, and waits until the
//	             owner confirms that fingerprint on the hub
//	novad run    [--mesh tailscale|loopback-dev|off] [--listen 127.0.0.1:7310] [--seats <file>]
//	             with a seat list (default <state-dir>/seats.json when it exists),
//	             also drives those seats for the hub (docs/plans/phase1-seat-driving.md)
//	             --backup-status <file>: on the hub machine, the hub's backup status
//	             file; GET /recovery on --listen shows it (the recovery page)
//	novad recovery [--listen 127.0.0.1:7310] --backup-status <file>
//	             serves only the recovery page, needs no pairing: for a hub
//	             machine whose novad state is gone too
//	novad status
//	novad unpair [--forget]
//	novad version
//
// Every command takes --state-dir (default $XDG_STATE_HOME/nova-novad or
// ~/.local/state/nova-novad), and refuses a directory that holds another
// daemon's identity.json. The pairing code is read from stdin, never from the
// command line, so it is not left in shell history or the process list; on a
// terminal it is not echoed while typed, and novad never prints it.
//
// novad forgets its key only when the hub, answering with the key pinned at
// pairing, says it does not know this machine. Any other refusal (clock
// skew, a replay, an answer not signed by that key) keeps the key.
package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/jeremyspofford/nova/apps/novad/internal/agent"
	"github.com/jeremyspofford/nova/apps/novad/internal/hubclient"
	"github.com/jeremyspofford/nova/apps/novad/internal/identity"
	"github.com/jeremyspofford/nova/apps/novad/internal/mesh"
	"github.com/jeremyspofford/nova/apps/novad/internal/recovery"
	"github.com/jeremyspofford/nova/apps/novad/internal/seats"
	"github.com/jeremyspofford/nova/apps/novad/internal/state"
	"github.com/jeremyspofford/nova/apps/novad/internal/term"
)

// Version is novad's own version (set with -ldflags "-X main.Version=...").
var Version = "0.1.0"

// Exit codes.
const (
	exitOK       = 0
	exitFailed   = 1
	exitUsage    = 2
	exitUnpaired = 3
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := run(ctx, os.Args[1:], os.Stdin, os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

func run(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	logf := func(format string, a ...any) {
		fmt.Fprintf(stderr, "%s novad: %s\n", time.Now().UTC().Format(time.RFC3339), fmt.Sprintf(format, a...))
	}
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: novad pair|run|recovery|status|unpair|version [flags]")
		return exitUsage
	}
	cmd, rest := args[0], args[1:]
	fs := flag.NewFlagSet("novad "+cmd, flag.ContinueOnError)
	fs.SetOutput(stderr)
	stateDir := fs.String("state-dir", state.DefaultDir(), "where novad keeps its key and pairing (0700)")
	parse := func() bool {
		if fs.Parse(rest) != nil {
			return false
		}
		if err := state.CheckDir(*stateDir); err != nil {
			fmt.Fprintf(stderr, "novad %s: %v\n", cmd, err)
			return false
		}
		return true
	}

	switch cmd {
	case "version":
		fmt.Fprintln(stdout, Version)
		return exitOK

	case "pair":
		hub := fs.String("hub", "", "the hub's address, from the pairing command")
		hubFP := fs.String("hub-fingerprint", "", "the hub's key fingerprint, from the pairing command")
		name := fs.String("name", defaultName(), "the name the owner knows this machine by")
		wait := fs.Duration("wait", 10*time.Minute, "how long to wait for the owner's confirmation")
		poll := fs.Duration("poll", time.Second, "how often to ask the hub while waiting")
		if !parse() {
			return exitUsage
		}
		if *hub == "" || identity.NormalizeFingerprint(*hubFP) == "" {
			fmt.Fprintln(stderr, "novad pair needs --hub and --hub-fingerprint: copy the whole command the hub shows when you start a pairing")
			return exitUsage
		}
		if err := pair(ctx, *stateDir, *hub, *hubFP, *name, *wait, *poll, stdin, stdout, stderr); err != nil {
			fmt.Fprintf(stderr, "novad pair: %v\n", err)
			return exitFailed
		}
		return exitOK

	case "run":
		meshKind := fs.String("mesh", "tailscale", "mesh client to read: tailscale, loopback-dev (development stand-in) or off")
		tsBin := fs.String("tailscale-bin", "tailscale", "the tailscale CLI")
		listen := fs.String("listen", "127.0.0.1:7310", `local status address (GET /health); "off" for none`)
		seatsFile := fs.String("seats", "", "the owner's seat list: which seats, projects and CLIs the hub may drive here (default <state-dir>/seats.json when it exists)")
		backupStatus := fs.String("backup-status", "", "on the hub machine: the hub's backup status file (<backup stateDir>/backup-status.json), shown at GET /recovery")
		if !parse() {
			return exitUsage
		}
		var provider mesh.Provider
		switch *meshKind {
		case "tailscale":
			provider = mesh.Tailscale{Bin: *tsBin}
		case "loopback-dev":
			provider = mesh.LoopbackDev{}
			logf("mesh: loopback-dev stand-in (development only; reported as such to the hub)")
		case "off":
			provider = mesh.Off{}
		default:
			fmt.Fprintf(stderr, "unknown --mesh %q\n", *meshKind)
			return exitUsage
		}
		st, key, err := loadPaired(*stateDir)
		if err != nil {
			fmt.Fprintf(stderr, "novad run: %v\n", err)
			return exitFailed
		}
		if *listen == "off" {
			*listen = ""
		}
		a := &agent.Agent{
			Version: Version, StateDir: *stateDir, State: st, Key: key,
			Hub: hubclient.New(st.HubURL, st.HubPublicKey), Mesh: provider, Listen: *listen, Log: logf,
			BackupStatus: *backupStatus,
		}
		path := *seatsFile
		if path == "" {
			if p := filepath.Join(*stateDir, "seats.json"); fileExists(p) {
				path = p
			}
		}
		if path != "" {
			cfg, err := seats.Load(path)
			if err != nil {
				fmt.Fprintf(stderr, "novad run: %v\n", err)
				return exitFailed
			}
			// The CLI's version check and sign-in probe run in a folder of novad's
			// own (0700), never in a shared one such as /tmp.
			probeDir, err := filepath.Abs(filepath.Join(*stateDir, "cli-probe"))
			if err != nil {
				fmt.Fprintf(stderr, "novad run: %v\n", err)
				return exitFailed
			}
			a.Seats = &seats.Runner{Config: cfg, Host: seats.ProcessHost{}, Log: logf, ProbeDir: probeDir}
		}
		logf("running as %s (%s), hub %s", st.DeviceID, st.Name, st.HubURL)
		err = a.Run(ctx)
		if errors.Is(err, agent.ErrUnpaired) {
			logf("%v; forgetting the key and the pairing on this machine. Pair again to rejoin.", err)
			if ferr := state.Forget(*stateDir); ferr != nil {
				logf("could not remove the state file: %v", ferr)
			}
			return exitUnpaired
		}
		if err != nil {
			logf("%v", err)
			return exitFailed
		}
		logf("stopped")
		return exitOK

	case "recovery":
		listen := fs.String("listen", "127.0.0.1:7310", "address for the recovery page (GET /recovery)")
		backupStatus := fs.String("backup-status", "", "the hub's backup status file (<backup stateDir>/backup-status.json)")
		if fs.Parse(rest) != nil {
			return exitUsage
		}
		if err := serveRecovery(ctx, *listen, *backupStatus, logf); err != nil {
			logf("%v", err)
			return exitFailed
		}
		return exitOK

	case "status":
		if !parse() {
			return exitUsage
		}
		st, err := state.Load(*stateDir)
		if errors.Is(err, state.ErrNone) {
			fmt.Fprintln(stdout, "not paired")
			return exitOK
		}
		if err != nil {
			fmt.Fprintln(stderr, err)
			return exitFailed
		}
		key, err := identity.KeyFromSeed(st.KeySeed)
		if err != nil {
			fmt.Fprintln(stderr, err)
			return exitFailed
		}
		if st.Paired() {
			fmt.Fprintf(stdout, "paired as %s (%s)\nhub %s (fingerprint %s)\nthis machine's fingerprint %s\n", st.DeviceID, st.Name, st.HubURL, st.HubFingerprint, key.Fingerprint())
		} else {
			fmt.Fprintf(stdout, "waiting for the owner to confirm pairing %s on %s\nthis machine's fingerprint %s\n", st.PairingID, st.HubURL, key.Fingerprint())
		}
		return exitOK

	case "unpair":
		forget := fs.Bool("forget", false, "forget the pairing here even if the hub cannot be reached")
		if !parse() {
			return exitUsage
		}
		st, key, err := loadPaired(*stateDir)
		if err != nil {
			if *forget {
				_ = state.Forget(*stateDir)
				fmt.Fprintln(stdout, "forgotten on this machine")
				return exitOK
			}
			fmt.Fprintf(stderr, "novad unpair: %v\n", err)
			return exitFailed
		}
		err = hubclient.New(st.HubURL, st.HubPublicKey).Unpair(ctx, key, st.DeviceID)
		if err != nil && !hubclient.IsUnknownDevice(err) && !*forget {
			fmt.Fprintf(stderr, "novad unpair: %v (use --forget to forget it here anyway)\n", err)
			return exitFailed
		}
		if err := state.Forget(*stateDir); err != nil {
			fmt.Fprintf(stderr, "novad unpair: %v\n", err)
			return exitFailed
		}
		fmt.Fprintln(stdout, "unpaired")
		return exitOK
	}
	fmt.Fprintf(stderr, "unknown command %q (pair, run, recovery, status, unpair, version)\n", cmd)
	return exitUsage
}

// serveRecovery serves only the recovery page until ctx ends. It needs no
// pairing and never contacts the hub.
func serveRecovery(ctx context.Context, listen, statusFile string, logf func(string, ...any)) error {
	if !recovery.CheckListen(listen) {
		return fmt.Errorf("recovery page: --listen must be this machine (127.0.0.1:7310) or its tailnet address (100.x.y.z:7310): the page has no sign-in")
	}
	ln, err := net.Listen("tcp", listen)
	if err != nil {
		return fmt.Errorf("recovery page: %w", err)
	}
	mux := http.NewServeMux()
	mux.Handle("/recovery", &recovery.Page{StatusFile: statusFile})
	srv := recovery.NewServer(mux)
	failed := make(chan error, 1)
	go func() { failed <- srv.Serve(ln) }()
	logf("recovery page on http://%s/recovery", ln.Addr())
	select {
	case err := <-failed:
		return fmt.Errorf("recovery page: %w", err)
	case <-ctx.Done():
		return srv.Close()
	}
}

func loadPaired(dir string) (*state.State, identity.Key, error) {
	st, err := state.Load(dir)
	if err != nil {
		return nil, identity.Key{}, err
	}
	if !st.Paired() {
		return nil, identity.Key{}, errors.New("pairing is not confirmed yet; finish novad pair first")
	}
	key, err := identity.KeyFromSeed(st.KeySeed)
	return st, key, err
}

var codeRE = regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}$`)

func pair(ctx context.Context, dir, hubURL, hubFP, name string, wait, poll time.Duration, stdin io.Reader, stdout, stderr io.Writer) error {
	if st, err := state.Load(dir); err == nil && st.Paired() {
		return fmt.Errorf("this machine is already paired as %s; run novad unpair first", st.DeviceID)
	}
	code, err := readCode(ctx, stdin, stdout)
	if err != nil {
		return err
	}
	if !codeRE.MatchString(code) {
		return errors.New("that is not a pairing code (eight letters and digits, like K7QM-3XWD)")
	}
	key, err := identity.NewKey()
	if err != nil {
		return err
	}
	client := hubclient.New(hubURL, "")
	nonce := identity.Nonce()
	res, err := client.Claim(ctx, hubclient.ClaimRequest{
		Code: code, PublicKey: key.PublicKey(), Name: name,
		Platform: hubclient.Platform{OS: runtime.GOOS, Arch: runtime.GOARCH}, Nonce: nonce,
	}, hubFP)
	if err != nil {
		return err
	}
	st := &state.State{
		KeySeed: key.Seed(), HubURL: client.BaseURL, HubPublicKey: res.Hub.PublicKey,
		HubFingerprint: res.Hub.Fingerprint, Name: name, PairingID: res.PairingID,
	}
	if err := state.Save(dir, st); err != nil {
		return fmt.Errorf("saving the pairing: %w", err)
	}
	fmt.Fprintf(stdout, "Claimed pairing %s. On the hub, check that this machine's fingerprint reads:\n\n    %s\n\nand confirm it there. Waiting...\n", res.PairingID, key.Fingerprint())

	deadline := time.Now().Add(wait)
	lastProblem := ""
	for {
		s, err := client.PairingStatus(ctx, key, res.PairingID)
		switch {
		case err == nil:
			switch s.State {
			case "confirmed":
				st.DeviceID = s.DeviceID
				if err := state.Save(dir, st); err != nil {
					return fmt.Errorf("saving the pairing: %w", err)
				}
				fmt.Fprintf(stdout, "Paired as %s. Start novad run to keep this machine present.\n", s.DeviceID)
				return nil
			case "cancelled", "expired":
				_ = state.Forget(dir)
				return fmt.Errorf("the pairing was %s on the hub; start a new one there", s.State)
			}
		case hubclient.IsUnknownDevice(err):
			_ = state.Forget(dir)
			return errors.New("the hub (answering with its own key) no longer knows this pairing: it ended or the hub restarted; start a new one there")
		default:
			// Clock skew, an unsigned answer, the hub unreachable: say so once, keep the key, keep waiting.
			if msg := err.Error(); msg != lastProblem {
				fmt.Fprintf(stderr, "novad pair: %s; the pairing is kept, still waiting\n", msg)
				lastProblem = msg
			}
		}
		if time.Now().After(deadline) {
			if lastProblem != "" {
				return fmt.Errorf("the owner's confirmation did not arrive in time (last problem: %s); start a new pairing on the hub", lastProblem)
			}
			return errors.New("the owner did not confirm in time; start a new pairing on the hub")
		}
		select {
		case <-ctx.Done():
			return errors.New("stopped before the owner confirmed")
		case <-time.After(poll):
		}
	}
}

// readCode asks for the pairing code. On a terminal the code is not echoed.
func readCode(ctx context.Context, stdin io.Reader, stdout io.Writer) (string, error) {
	restore, isTTY := func() {}, false
	if f, ok := stdin.(*os.File); ok {
		restore, isTTY = term.NoEcho(f.Fd())
	}
	defer restore()
	if isTTY {
		fmt.Fprint(stdout, "Pairing code from the hub (not shown as you type): ")
	} else {
		fmt.Fprint(stdout, "Pairing code from the hub: ")
	}
	type read struct {
		line string
		err  error
	}
	got := make(chan read, 1)
	go func() {
		line, err := bufio.NewReader(stdin).ReadString('\n')
		got <- read{line, err}
	}()
	select {
	case <-ctx.Done():
		fmt.Fprintln(stdout)
		return "", errors.New("stopped before a pairing code was given")
	case r := <-got:
		fmt.Fprintln(stdout)
		if r.err != nil && r.line == "" {
			return "", errors.New("no pairing code given")
		}
		return strings.ToUpper(strings.TrimSpace(r.line)), nil
	}
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

var nameRE = regexp.MustCompile(`[^A-Za-z0-9 ._'-]`)

// defaultName is the host name, cut to what the hub accepts.
func defaultName() string {
	h, err := os.Hostname()
	if err != nil || h == "" {
		return "machine"
	}
	h = nameRE.ReplaceAllString(h, "-")
	h = strings.TrimLeft(h, " ._'-")
	if len(h) > 64 {
		h = h[:64]
	}
	if h == "" {
		return "machine"
	}
	return h
}
