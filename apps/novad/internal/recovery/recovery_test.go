package recovery

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func request(method, path, host, from, to string) *http.Request {
	r := httptest.NewRequest(method, path, nil)
	r.Host, r.RemoteAddr = host, from
	return r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, net.Addr(net.TCPAddrFromAddrPort(netip.MustParseAddrPort(to)))))
}

func serve(p *Page, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	p.ServeHTTP(w, r)
	return w
}

func TestWhoIsAnswered(t *testing.T) {
	p := &Page{Names: func() []string { return []string{"beelink.example.headscale.net", "beelink", ""} }}
	const lo, loTo, ts4, ts4To = "127.0.0.1:5000", "127.0.0.1:7310", "100.101.102.103:5000", "100.99.1.2:7310"
	self, _ := os.Hostname()
	for _, c := range []struct {
		host, from, to string
		want           int
	}{
		{"127.0.0.1:7310", lo, loTo, 200},
		{"localhost:7310", lo, loTo, 200},
		{"[::1]:7310", "[::1]:5000", "[::1]:7310", 200},
		{"100.99.1.2:7310", ts4, ts4To, 200},
		{"[fd7a:115c:a1e0::5]:7310", "[fd7a:115c:a1e0::9]:5000", "[fd7a:115c:a1e0::5]:7310", 200},
		{"Beelink.tail1234.ts.net.:7310", ts4, ts4To, 200},
		{"beelink:7310", ts4, ts4To, 200},
		{"beelink.example.headscale.net", ts4, ts4To, 200},
		{self, lo, loTo, 200},
		{"100.99.1.2:7310", "[::ffff:100.101.102.103]:5000", "[::ffff:100.99.1.2]:7310", 200},
		// A web page that pointed its own name here.
		{"evil.example:7310", lo, loTo, 421},
		{"evilts.net", lo, loTo, 421},
		{"localhost.evil.example", lo, loTo, 421},
		{"", lo, loTo, 421},
		{"192.168.1.5:7310", lo, loTo, 421},
		// The LAN or the internet, whatever novad listens on and whatever the Host says.
		{"192.168.1.5:7310", "192.168.1.9:5000", "192.168.1.5:7310", 403},
		{"localhost:7310", "192.168.1.9:5000", "192.168.1.5:7310", 403},
		{"100.99.1.2:7310", "192.168.1.9:5000", ts4To, 403},
		{"100.99.1.2:7310", ts4, "192.168.1.5:7310", 403},
		{"100.99.1.2:7310", "8.8.8.8:5000", ts4To, 403},
		{"100.99.1.2:7310", "100.128.0.1:5000", ts4To, 403},
	} {
		if got := serve(p, request("GET", "/recovery", c.host, c.from, c.to)).Code; got != c.want {
			t.Errorf("Host %q, from %s to %s: %d, want %d", c.host, c.from, c.to, got, c.want)
		}
	}
	if got := serve(p, httptest.NewRequest("GET", "/recovery", nil)).Code; got != 403 {
		t.Errorf("a connection whose end is not known: %d", got)
	}
	for listen, want := range map[string]bool{"127.0.0.1:0": true, "localhost:7310": true, "[::1]:7310": true, "100.99.1.2:7310": true, "0.0.0.0:7310": false, ":7310": false, "[::]:7310": false, "192.168.1.5:7310": false, "example.com:7310": false, "7310": false} {
		if CheckListen(listen) != want {
			t.Errorf("--listen %s: %v", listen, !want)
		}
	}
}

func TestOnlyReads(t *testing.T) {
	p := &Page{}
	get := func(method, path string) *httptest.ResponseRecorder {
		return serve(p, request(method, path, "localhost", "127.0.0.1:5000", "127.0.0.1:7310"))
	}
	for _, m := range []string{"POST", "PUT", "DELETE", "PATCH", "OPTIONS"} {
		if w := get(m, "/recovery"); w.Code != 405 || w.Header().Get("Allow") != "GET, HEAD" || w.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Errorf("%s: %d %v", m, w.Code, w.Header())
		}
	}
	if w := get("GET", "/recovery/x"); w.Code != 404 {
		t.Error(w.Code)
	}
	for _, w := range []*httptest.ResponseRecorder{get("GET", "/recovery"), get("HEAD", "/recovery")} {
		h := w.Header()
		if w.Code != 200 || !strings.HasPrefix(h.Get("Content-Security-Policy"), "default-src 'none'") || h.Get("Cache-Control") != "no-store" || h.Get("X-Content-Type-Options") != "nosniff" || h.Get("Cross-Origin-Resource-Policy") != "same-origin" || h.Get("Referrer-Policy") != "no-referrer" {
			t.Errorf("%d %v", w.Code, h)
		}
	}
	body := get("GET", "/recovery").Body.String()
	for _, bad := range []string{"<script", "http://", "https://", "url(", "@import", "<form"} {
		if strings.Contains(body, bad) {
			t.Errorf("the page has %q", bad)
		}
	}
	if !strings.Contains(body, "--nova-color-canvas") || !strings.Contains(body, ".nova-status-text") {
		t.Error("the design system's styles are not inlined")
	}
	if s := NewServer(nil); s.ReadTimeout == 0 || s.WriteTimeout == 0 || s.IdleTimeout == 0 || s.ReadHeaderTimeout == 0 || s.MaxHeaderBytes == 0 {
		t.Error("a server without limits")
	}
}

func TestTheFileIsNotTrusted(t *testing.T) {
	// Text anywhere the schema allows only ids, codes and times: refused, never shown.
	for name, change := range map[string]func(o obj){
		"code":     func(o obj) { o["lastBackup"].(obj)["code"] = "<b>my PIN 1234</b>" },
		"engine":   func(o obj) { o["engine"] = "/mnt/1234" },
		"zone":     func(o obj) { o["schedule"].(obj)["timeZone"] = "../../1234" },
		"snapshot": func(o obj) { o["latestSnapshot"].(obj)["id"] = "1234/../x" },
		"leftover": func(o obj) { o["leftovers"] = []string{"/home/1234"} },
		"unread":   func(o obj) { o["lastRestore"] = obj{"at": ts(0), "outcome": "ok", "unreadFolders": []string{"1234 x"}} },
		"state":    func(o obj) { o["repository"].(obj)["state"] = "1234" },
		"config":   func(o obj) { o["lastRestore"] = obj{"at": ts(0), "outcome": "ok", "hubConfig": "1234"} },
		"count":    func(o obj) { o["snapshots"] = -1 },
		"time":     func(o obj) { o["updatedAt"] = "1234" },
		"no time":  func(o obj) { delete(o, "updatedAt") },
		"no count": func(o obj) { delete(o, "snapshots") },
		"null":     func(o obj) { o["lastBackup"].(obj)["finishedAt"] = nil },
	} {
		raw, _ := json.Marshal(with(change))
		in := Input{Told: true, Now: testNow, Hub: up, Folder: hubRuns}
		in.Status, in.Err = ReadStatus(write(t, string(raw)))
		if !errors.Is(in.Err, ErrUnknown) || strings.Contains(draw(t, in), "1234") {
			t.Errorf("%s: %v", name, in.Err)
		}
	}
	// A field it does not know is not shown, whatever it holds.
	raw, _ := json.Marshal(with(func(o obj) {
		o["note"] = "<img src=x onerror=alert(1)>"
		o["lastBackup"].(obj)["where"] = "rest:https://u:pw@h"
	}))
	s, err := ReadStatus(write(t, string(raw)))
	if err != nil || !s.Newer {
		t.Fatal(err)
	}
	if body := draw(t, Input{Status: s, Told: true, Now: testNow, Hub: up, Folder: hubRuns}); strings.Contains(body, "onerror") || strings.Contains(body, "rest:") {
		t.Error("an unknown field is shown")
	}
	// Whatever does get as far as the template is escaped.
	var b bytes.Buffer
	_ = Render(&b, PageView{Top: &Notice{Text: "<script>1</script>", Command: "<script>2</script>"}, Hub: []Row{{Label: "<script>3</script>", Status: `"><script>4</script>`, Text: "<script>5</script>", Details: []string{"<script>6</script>"}}}})
	if strings.Contains(b.String(), "<script") {
		t.Error("not escaped")
	}

	raw, _ = json.Marshal(healthy())
	for text, want := range map[string]error{
		string(raw[:len(raw)/2]):              ErrTorn,
		"":                                    ErrTorn,
		string(raw) + "x":                     ErrTorn,
		"[]":                                  ErrUnknown,
		"null":                                ErrUnknown,
		strings.Repeat(" ", MaxStatusBytes+1): ErrUnknown,
		strings.Repeat("[", 20000):            ErrTorn,
	} {
		if _, err := ReadStatus(write(t, text)); !errors.Is(err, want) {
			t.Errorf("%.30q: %v, want %v", text, err, want)
		}
	}
	if _, err := ReadStatus(filepath.Join(t.TempDir(), "none")); !errors.Is(err, ErrNoStatus) {
		t.Error(err)
	}
	if _, err := ReadStatus(t.TempDir()); !errors.Is(err, ErrUnreadable) {
		t.Errorf("a folder: %v", err)
	}
	if os.Getuid() > 0 {
		f := write(t, string(raw))
		_ = os.Chmod(f, 0)
		if _, err := ReadStatus(f); !errors.Is(err, ErrUnreadable) {
			t.Errorf("no permission: %v", err)
		}
	}
	// A pipe in its place is not waited for.
	fifo := filepath.Join(t.TempDir(), "backup-status.json")
	if exec.Command("mkfifo", fifo).Run() == nil {
		if _, err := ReadStatus(fifo); !errors.Is(err, ErrUnreadable) {
			t.Errorf("a pipe: %v", err)
		}
	}
	// As many replaced folders as the schema allows.
	many := make([]obj, 1000)
	for i := range many {
		many[i] = obj{"source": "memory", "since": ts(0)}
	}
	raw, _ = json.MarshalIndent(with(func(o obj) { o["replacedFolders"] = many }), "", "  ")
	if _, err := ReadStatus(write(t, string(raw))); err != nil {
		t.Errorf("%d bytes the schema allows: %v", len(raw), err)
	}
}

func TestReadFolder(t *testing.T) {
	here := thisPlace()
	me := func() obj {
		o := obj{"holder": "hub", "pid": os.Getpid(), "token": "t", "startedAt": ts(0)}
		for k, v := range map[string]*string{"bootId": here.bootID, "machineId": here.machineID, "hostname": here.hostname, "pidNs": here.pidNs, "containerId": here.containerID} {
			if v != nil {
				o[k] = *v
			}
		}
		if p := procStart(os.Getpid()); p != "" {
			o["procStart"] = p
		}
		return o
	}
	lock := func(change func(o obj)) Folder {
		dir := t.TempDir()
		o := me()
		change(o)
		raw, _ := json.Marshal(o)
		_ = os.WriteFile(filepath.Join(dir, "data.lock"), raw, 0o600)
		return ReadFolder(dir)
	}
	gone := exec.Command("true")
	if err := gone.Run(); err != nil {
		t.Skip(err)
	}
	check := func(name string, f Folder, wantLock, wantAlive string) {
		t.Helper()
		if f.Lock != wantLock || f.Alive != wantAlive {
			t.Errorf("%s: %s %s", name, f.Lock, f.Alive)
		}
	}
	check("running", lock(func(o obj) {}), "hub", "yes")
	check("a restore", lock(func(o obj) { o["holder"] = "restore" }), "restore", "yes")
	check("gone", lock(func(o obj) { o["pid"] = gone.Process.Pid }), "hub", "dead")
	check("another host", lock(func(o obj) { o["hostname"] = "elsewhere" }), "hub", "unknown")
	check("a container", lock(func(o obj) { o["containerId"] = strings.Repeat("a", 64) }), "hub", "unknown")
	if here.bootID != nil {
		check("pid reused", lock(func(o obj) { o["procStart"] = "1" }), "hub", "dead")
		if here.machineID != nil {
			check("restarted", lock(func(o obj) { o["bootId"] = "another" }), "hub", "dead")
		}
		check("another machine", lock(func(o obj) { o["bootId"] = "another"; o["machineId"] = "another" }), "hub", "unknown")
	}
	check("no holder", lock(func(o obj) { delete(o, "holder") }), "unreadable", "")
	check("none", ReadFolder(t.TempDir()), "free", "")
	check("no folder", ReadFolder(filepath.Join(t.TempDir(), "gone")), "free", "")

	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "restore-in-progress.json"), []byte("{"), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "data.lock"), nil, 0o600)
	if f := ReadFolder(dir); !f.Steps || f.Lock != "unreadable" || f.Stuck {
		t.Errorf("%+v", f)
	}
	_ = os.WriteFile(filepath.Join(dir, "data.lock.takeover-aa"), nil, 0o600)
	if f := ReadFolder(dir); !f.Stuck {
		t.Errorf("%+v", f)
	}
	if os.Getuid() > 0 {
		_ = os.Chmod(dir, 0)
		f := ReadFolder(dir)
		_ = os.Chmod(dir, 0o700)
		if f.Lock != "" || f.Steps {
			t.Errorf("a folder novad may not look into: %+v", f)
		}
	}
}

// A hub that ran and stopped between two looks is not one that runs without backups.
func TestAHubThatRanBetweenTwoLooks(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "backup-status.json")
	raw, _ := json.Marshal(healthy())
	if err := os.WriteFile(file, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	now, hub := testNow, down
	p := &Page{StatusFile: file, Now: func() time.Time { return now }, Hub: func() Hub { return hub }}
	p.look()
	first := now
	// It starts, answers a heartbeat and stops; its lock came and went.
	_ = os.Chtimes(dir, now.Add(time.Minute), now.Add(time.Minute))
	hub = Hub{State: "answering", LastTry: now.Add(time.Minute)}
	now = now.Add(70 * time.Second)
	if in := p.look(); hubNow(in, times{in.Now, time.UTC}).noBackups {
		t.Error("it is said to run without backups")
	}
	// One that does run without them answers again, and nothing changes there.
	hub.LastTry = now.Add(10 * time.Second)
	now = now.Add(20 * time.Second)
	if in := p.look(); !hubNow(in, times{in.Now, time.UTC}).noBackups || !in.Folder.Unheld.After(first) {
		t.Error("a hub that runs without backups is not said to")
	}
}
