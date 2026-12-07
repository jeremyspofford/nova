// Package recovery serves Nova's recovery page (#5a: "recovery page that
// works when Nova is down"; docs/plans/phase1-backup-restore.md, "The recovery
// page"). novad on the hub machine serves it at GET /recovery, so it answers
// while the hub process is down or its data is gone.
//
// It goes by three things, and asks nobody else: the hub's backup status file
// (status.go), the lock and the journal of steps beside it (folder.go), and
// whether the hub answered novad's last heartbeat. view.go turns them into
// plain words: what is wrong, and the one thing to do next. What the hub wrote
// is judged by novad's own clock, and only a hub known to be running makes
// anything look fine: the file may be days old.
//
// Read-only: a restore is started from the hub machine's shell (D5). There
// is no sign-in (the hub, which does that, may be down), so the page is served
// only to this machine and the tailnet (guard), and shows ids, times, counts and
// codes only: no content, no path, no repository location. Plain HTML with the
// design system's styles inlined (copies, npm run sync:recovery-css); no
// script, no outside request.
package recovery

import (
	"bytes"
	_ "embed"
	"html/template"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	_ "time/tzdata" // the schedule's time zone, on a machine without a zoneinfo database

	"github.com/jeremyspofford/nova/apps/novad/internal/mesh"
)

//go:embed tokens.css
var tokensCSS string

//go:embed components.css
var componentsCSS string

// Page serves GET /recovery.
type Page struct {
	// StatusFile is the hub's <backup stateDir>/backup-status.json; "" when this
	// machine was not told where it is.
	StatusFile string
	Hub        func() Hub
	// Names this machine goes by on the mesh, besides its host name.
	Names func() []string
	Now   func() time.Time

	mu     sync.Mutex
	unheld time.Time // Folder.Unheld
	seen   time.Time // Folder.Changed then
}

// NewServer is an HTTP server with limits: what it serves is small and quick.
func NewServer(h http.Handler) *http.Server {
	return &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}
}

// Private reports whether an address is this machine's own (loopback) or the tailnet's.
func Private(a netip.Addr) bool {
	a = a.Unmap()
	return a.IsLoopback() || mesh.IsTailnet(a)
}

// CheckListen refuses an address the page would be open to the LAN or the
// internet on.
func CheckListen(listen string) bool {
	host, _, err := net.SplitHostPort(listen)
	if err != nil {
		return false
	}
	if host == "localhost" {
		return true
	}
	a, err := netip.ParseAddr(host)
	return err == nil && Private(a)
}

func addrOf(hostPort string) (netip.Addr, bool) {
	ap, err := netip.ParseAddrPort(hostPort)
	return ap.Addr(), err == nil
}

// guard answers 0, or the status to refuse a request with. Both ends of the
// connection must be this machine or the tailnet, whatever --listen says
// (a LAN neighbour can send packets to a tailnet address). The Host must be
// a name or address of this machine, so that a web page elsewhere cannot point
// its own name here and read this one (DNS rebinding).
func (p *Page) guard(r *http.Request) int {
	local, _ := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	if local == nil {
		return http.StatusForbidden
	}
	to, ok1 := addrOf(local.String())
	from, ok2 := addrOf(r.RemoteAddr)
	if !ok1 || !ok2 || !Private(to) || !Private(from) {
		return http.StatusForbidden
	}
	host := r.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.ToLower(strings.TrimSuffix(strings.Trim(host, "[]"), "."))
	if a, err := netip.ParseAddr(host); err == nil {
		if Private(a) {
			return 0
		}
		return http.StatusMisdirectedRequest
	}
	names := []string{"localhost"}
	if h, err := os.Hostname(); err == nil {
		names = append(names, h)
	}
	if p.Names != nil {
		names = append(names, p.Names()...)
	}
	for _, n := range names {
		if n != "" && host == strings.ToLower(n) {
			return 0
		}
	}
	// Only Tailscale hands out names under ts.net, and only for a tailnet's own machines.
	if strings.HasSuffix(host, ".ts.net") {
		return 0
	}
	return http.StatusMisdirectedRequest
}

func (p *Page) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
	if code := p.guard(r); code != 0 {
		http.Error(w, "This page is shown only on this machine and on your tailnet, by this machine's own name or address.", code)
		return
	}
	if r.URL.Path != "/recovery" {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		h.Set("Allow", "GET, HEAD")
		http.Error(w, "This page can only be read.", http.StatusMethodNotAllowed)
		return
	}
	var buf bytes.Buffer
	if err := Render(&buf, View(p.look())); err != nil {
		http.Error(w, "The recovery page could not be drawn.", http.StatusInternalServerError)
		return
	}
	h.Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write(buf.Bytes())
}

// reading bounds the reads that wait on a disk that does not answer.
var reading = make(chan struct{}, 16)

const readTimeout = 3 * time.Second

func (p *Page) look() Input {
	in := Input{Err: ErrNoStatus, Told: p.StatusFile != "", Hub: Hub{State: "not-checked"}, Now: time.Now()}
	if p.Now != nil {
		in.Now = p.Now()
	}
	if p.Hub != nil {
		in.Hub = p.Hub()
	}
	if !in.Told {
		return in
	}
	type found struct {
		status *Status
		err    error
		folder Folder
	}
	got := make(chan found, 1)
	select {
	case reading <- struct{}{}:
		go func() {
			defer func() { <-reading }()
			var f found
			f.status, f.err = ReadStatus(p.StatusFile)
			f.folder = ReadFolder(filepath.Dir(p.StatusFile))
			got <- f
		}()
	default:
	}
	select {
	case f := <-got:
		in.Status, in.Err, in.Folder = f.status, f.err, f.folder
		p.mu.Lock()
		if !f.folder.unheld() {
			p.unheld = time.Time{}
		} else if p.unheld.IsZero() || !f.folder.Changed.Equal(p.seen) {
			// Seen now, or a hub may have run and stopped since it was seen.
			p.unheld, p.seen = in.Now, f.folder.Changed
		}
		in.Folder.Unheld = p.unheld
		p.mu.Unlock()
	case <-time.After(readTimeout):
		in.Err = ErrSlow
	}
	return in
}

var page = template.Must(template.New("recovery").Parse(`{{define "command"}}<pre class="recovery-command"><code>{{.Command}}</code></pre>{{if .Note}}<p class="recovery-small">{{.Note}}</p>{{end}}{{end -}}
{{define "notice"}}<div class="nova-notice"{{if .Tone}} data-tone="{{.Tone}}"{{end}}><div class="nova-notice-text"><p>{{.Text}}</p>{{if .Command}}{{template "command" .}}{{end}}{{if .After}}<p>{{.After}}</p>{{end}}</div></div>{{end -}}
{{define "rows"}}<dl class="recovery-rows">{{range .}}
        <dt>{{.Label}}</dt>
        <dd><span class="nova-status-text" data-status="{{.Status}}"><span class="nova-dot" data-status="{{.Status}}" aria-hidden="true"></span>{{.Text}}</span>{{if or .Details .Command}}<div class="recovery-detail">{{range .Details}}<p>{{.}}</p>{{end}}{{if .Command}}{{template "command" .}}{{end}}</div>{{end}}</dd>{{end}}
      </dl>{{end -}}
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>Nova recovery</title>
<style>{{.TokensCSS}}</style>
<style>{{.ComponentsCSS}}</style>
<style>
  /* Page layout only; every colour, size and space is a design-system token. */
  body { display: flex; flex-direction: column; }
  p { margin: 0; }
  .recovery-read { white-space: normal; }
  .recovery-read a { color: var(--nova-color-accent-text, var(--nova-color-accent)); display: inline-block; }
  /* A 44px touch target that takes no room in the line. */
  @media (pointer: coarse) { .recovery-read { overflow: visible; } .recovery-read a { display: inline; padding: 15px 0; } }
  /* No script and no reload: a page left open says so itself, and stops showing anything as fine. */
  .recovery-old { visibility: hidden; font-size: 0; animation: recovery-old 0s 120s forwards; }
  .nova-dot[data-status="live"] { animation: recovery-dot-old 0s 120s forwards; }
  @keyframes recovery-old { to { visibility: visible; font-size: var(--nova-text-sm-size); } }
  @keyframes recovery-dot-old { to { background: transparent; box-shadow: inset 0 0 0 1.5px var(--nova-color-border-strong); } }
  .nova-notice { border: 1px solid var(--nova-color-border); border-radius: var(--nova-radius-md); padding: var(--nova-space-3) var(--nova-space-4); font-size: var(--nova-text-md-size); line-height: var(--nova-text-md-line); }
  .nova-notice-text { display: flex; flex-direction: column; gap: var(--nova-space-2); }
  .recovery-backups { display: flex; flex-direction: column; }
  .recovery-backups .nova-notice { margin-bottom: var(--nova-space-4); }
  .recovery-rows { margin: 0; display: grid; grid-template-columns: minmax(120px, max-content) minmax(0, 1fr); border-top: 1px solid var(--nova-color-border); }
  .recovery-rows dt, .recovery-rows dd { margin: 0; padding: var(--nova-space-3) 0; border-bottom: 1px solid var(--nova-color-border); }
  .recovery-rows dt { color: var(--nova-color-text-muted); padding-right: var(--nova-space-4); }
  .recovery-rows dd .nova-status-text { color: var(--nova-color-text); }
  .recovery-rows dd .nova-status-text[data-status="down"] { color: var(--nova-color-critical); }
  .recovery-rows .nova-status-text { align-items: flex-start; }
  .recovery-rows .nova-dot { margin-top: calc((var(--nova-text-md-line) - var(--nova-space-2)) / 2); }
  .nova-section-title { flex-wrap: wrap; }
  .nova-section-meta { line-height: var(--nova-text-sm-line); }
  .recovery-detail { display: flex; flex-direction: column; gap: var(--nova-space-1); color: var(--nova-color-text-muted); font-size: var(--nova-text-sm-size); line-height: var(--nova-text-sm-line); padding: var(--nova-space-0-5) 0 0 calc(var(--nova-space-2) + var(--nova-space-1-5)); }
  .recovery-steps { margin: 0; padding-left: var(--nova-space-5); display: flex; flex-direction: column; gap: var(--nova-space-3); }
  .recovery-steps code { font-family: var(--nova-font-mono); font-size: var(--nova-text-sm-size); }
  .recovery-command { margin: var(--nova-space-1) 0 0; padding: var(--nova-space-2) var(--nova-space-3); background: var(--nova-color-surface); color: var(--nova-color-text); border: 1px solid var(--nova-color-border); border-radius: var(--nova-radius-md); white-space: pre-wrap; overflow-wrap: break-word; user-select: all; -webkit-user-select: all; }
  .nova-notice .recovery-command { margin: 0; background: var(--nova-color-canvas); }
  .recovery-command code { font-family: var(--nova-font-mono); font-size: var(--nova-text-sm-size); line-height: var(--nova-text-sm-line); }
  .recovery-small { color: var(--nova-color-text-muted); font-size: var(--nova-text-sm-size); line-height: var(--nova-text-sm-line); }
  .recovery-steps .recovery-small, .recovery-steps + .recovery-small { margin-top: var(--nova-space-2); }
  .recovery-steps + .recovery-small { margin-top: var(--nova-space-4); }
  @media (max-width: 760px) {
    .recovery-rows { grid-template-columns: minmax(0, 1fr); }
    .recovery-rows dt { padding-bottom: 0; border-bottom: 0; font-size: var(--nova-text-sm-size); }
    .recovery-rows dd { padding-top: var(--nova-space-0-5); }
  }
</style>
</head>
<body>
<header class="nova-header">
  <div class="nova-header-row">
    <div class="nova-header-text">
      <h1 class="nova-header-title">Recovery</h1>
      <div class="nova-header-meta recovery-read"><span>As it was {{.Read}}.</span> <a href="/recovery">Check again</a> <span class="recovery-old">That is a while ago.</span></div>
    </div>
  </div>
</header>
<main class="nova-page" tabindex="0" aria-label="Recovery">
  <div class="nova-page-column" data-width="reading">
    {{with .Top}}{{template "notice" .}}{{end}}
    <section class="nova-section" aria-label="Hub">
      <h2 class="nova-section-title"><span>Hub</span></h2>
      {{template "rows" .Hub}}
    </section>
    <section class="nova-section recovery-backups" aria-label="Backups">
      <h2 class="nova-section-title"><span>Backups</span>{{if .Written}}<span class="nova-section-meta">{{.Written}}</span>{{end}}</h2>
      {{with .BackupNotice}}{{template "notice" .}}{{end}}
      {{template "rows" .Backups}}
    </section>
    <section class="nova-section" aria-label="Restore a backup">
      <h2 class="nova-section-title"><span>Restore a backup</span></h2>
      {{if .Blocked}}<p>{{.Blocked}}</p>{{else}}<ol class="recovery-steps">
        {{if .Lost}}<li>Connect the disk your backups are on. Put the hub's config file and your copy of the backup key where they were: a restore needs both.</li>
        {{else}}<li>Stop the hub, if it is running (Ctrl-C in its terminal, or stop its service).</li>{{end}}
        <li>See the backups you can go back to:
          <pre class="recovery-command"><code>{{.RestoreCmd}} --list</code></pre>
          <p class="recovery-small">{{.TypeNote}}</p></li>
        {{if .Before}}<li>Restore the newest from before the hub started without its data, and type <code>restore</code> when it asks:
          <pre class="recovery-command"><code>{{.RestoreCmd}} --snapshot {{.Before}}</code></pre>
          <p class="recovery-small">For another one, use its id from the list.</p></li>{{else}}<li>Restore the newest, and type <code>restore</code> when it asks:
          <pre class="recovery-command"><code>{{.RestoreCmd}}</code></pre>
          <p class="recovery-small">Look at the dates and the number of files first. If the hub ran for a while without your data, its newest backups do not hold it: choose one from before. For an older one, add --snapshot and its id from the list.</p></li>{{end}}
        <li>Start the hub again. Your machines reconnect by themselves.</li>
      </ol>
      <p class="recovery-small">The data there now is not thrown away: it is kept beside the restored data. The restore stops and says why when it cannot be sure that a backup is whole, or that what you deleted since stays deleted.</p>{{end}}
    </section>
  </div>
</main>
</body>
</html>
`))

// Render writes the page.
func Render(w io.Writer, v PageView) error {
	return page.Execute(w, v)
}
