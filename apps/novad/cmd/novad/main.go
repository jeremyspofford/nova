// novad: Nova's per-device daemon (#5a). This first slice pairs the machine
// with the hub, keeps its presence, reports its health and its mesh honestly,
// and reaches the peers the hub introduces directly over the mesh.
//
//	novad pair   --hub <url> --hub-fingerprint <fp> [--name <name>]
//	             asks for the pairing code (from the hub) on stdin, claims it,
//	             prints this machine's key fingerprint, and waits until the
//	             owner confirms that fingerprint on the hub
//	novad run    [--mesh tailscale|loopback-dev|off] [--listen 127.0.0.1:7310]
//	novad status
//	novad unpair [--forget]
//	novad version
//
// Every command takes --state-dir (default $XDG_STATE_HOME/nova/novad or
// ~/.local/state/nova/novad). The pairing code is read from stdin, never from
// the command line, so it is not left in shell history or the process list,
// and novad never prints it.
package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/jeremyspofford/nova/apps/novad/internal/agent"
	"github.com/jeremyspofford/nova/apps/novad/internal/hubclient"
	"github.com/jeremyspofford/nova/apps/novad/internal/identity"
	"github.com/jeremyspofford/nova/apps/novad/internal/mesh"
	"github.com/jeremyspofford/nova/apps/novad/internal/state"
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
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	logf := func(format string, a ...any) {
		fmt.Fprintf(stderr, "%s novad: %s\n", time.Now().UTC().Format(time.RFC3339), fmt.Sprintf(format, a...))
	}
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: novad pair|run|status|unpair|version [flags]")
		return exitUsage
	}
	cmd, rest := args[0], args[1:]
	fs := flag.NewFlagSet("novad "+cmd, flag.ContinueOnError)
	fs.SetOutput(stderr)
	stateDir := fs.String("state-dir", state.DefaultDir(), "where novad keeps its key and pairing (0700)")
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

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
		if fs.Parse(rest) != nil {
			return exitUsage
		}
		if *hub == "" || identity.NormalizeFingerprint(*hubFP) == "" {
			fmt.Fprintln(stderr, "novad pair needs --hub and --hub-fingerprint: copy the whole command the hub shows when you start a pairing")
			return exitUsage
		}
		if err := pair(ctx, *stateDir, *hub, *hubFP, *name, *wait, *poll, stdin, stdout); err != nil {
			fmt.Fprintf(stderr, "novad pair: %v\n", err)
			return exitFailed
		}
		return exitOK

	case "run":
		meshKind := fs.String("mesh", "tailscale", "mesh client to read: tailscale, loopback-dev (development stand-in) or off")
		tsBin := fs.String("tailscale-bin", "tailscale", "the tailscale CLI")
		listen := fs.String("listen", "127.0.0.1:7310", `local status address (GET /health); "off" for none`)
		if fs.Parse(rest) != nil {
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
			Hub: hubclient.New(st.HubURL), Mesh: provider, Listen: *listen, Log: logf,
		}
		logf("running as %s (%s), hub %s", st.DeviceID, st.Name, st.HubURL)
		err = a.Run(ctx)
		if errors.Is(err, agent.ErrUnpaired) {
			logf("%v; forgetting the pairing on this machine. Pair again to rejoin.", err)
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

	case "status":
		if fs.Parse(rest) != nil {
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
		if fs.Parse(rest) != nil {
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
		err = hubclient.New(st.HubURL).Unpair(ctx, key, st.DeviceID)
		if err != nil && !hubclient.IsUnauthorized(err) && !*forget {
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
	fmt.Fprintf(stderr, "unknown command %q (pair, run, status, unpair, version)\n", cmd)
	return exitUsage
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

func pair(ctx context.Context, dir, hubURL, hubFP, name string, wait, poll time.Duration, stdin io.Reader, stdout io.Writer) error {
	if st, err := state.Load(dir); err == nil && st.Paired() {
		return fmt.Errorf("this machine is already paired as %s; run novad unpair first", st.DeviceID)
	}
	fmt.Fprint(stdout, "Pairing code from the hub: ")
	line, err := bufio.NewReader(stdin).ReadString('\n')
	if err != nil && line == "" {
		return errors.New("no pairing code given")
	}
	code := strings.ToUpper(strings.TrimSpace(line))
	fmt.Fprintln(stdout)
	if !codeRE.MatchString(code) {
		return errors.New("that is not a pairing code (eight letters and digits, like K7QM-3XWD)")
	}
	key, err := identity.NewKey()
	if err != nil {
		return err
	}
	client := hubclient.New(hubURL)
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
	for {
		s, err := client.PairingStatus(ctx, key, res.PairingID)
		if err == nil {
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
		} else if hubclient.IsUnauthorized(err) {
			_ = state.Forget(dir)
			return errors.New("the hub no longer knows this pairing (it ended or the hub restarted); start a new one there")
		}
		if time.Now().After(deadline) {
			return errors.New("the owner did not confirm in time; start a new pairing on the hub")
		}
		select {
		case <-ctx.Done():
			return errors.New("stopped before the owner confirmed")
		case <-time.After(poll):
		}
	}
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
