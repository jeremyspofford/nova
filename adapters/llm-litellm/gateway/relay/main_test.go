package main

import (
	"bufio"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

var only = map[string]bool{"gemma4:latest": true}

func post(t *testing.T, url, body string) (int, string) {
	t.Helper()
	res, err := http.Post(url, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

func TestBackPassesOnlyAListedChat(t *testing.T) {
	var got []string
	ollama := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = append(got, r.URL.Path+" "+string(b))
	}))
	defer ollama.Close()
	s := httptest.NewServer(back(ollama.URL, only))
	defer s.Close()

	for _, c := range []struct{ path, body string }{
		{"/api/pull", `{"model":"evil.example/x/y"}`},
		{"/api/push", `{"model":"gemma4:latest"}`},
		{"/api/create", `{"model":"gemma4:latest"}`},
		{"/api/generate", `{"model":"gemma4:latest"}`},
		{"/v1/chat/completions", `{"model":"gemma4:latest"}`},
		{"/api/chat/", `{"model":"gemma4:latest"}`},
		{"/api/../api/pull", `{"model":"gemma4:latest"}`},
		{"/api/chat?x=1", `{"model":"gemma4:latest"}`},
		{"/api/chat", `{"model":"gpt-oss:120b-cloud"}`},
		{"/api/chat", `{"messages":[]}`},
		{"/api/chat", `{"model":["gemma4:latest"]}`},
		{"/api/chat", `{"model":"gemma4:latest","Model":"gpt-oss:120b-cloud"}`},
		{"/api/chat", `{"model":"gemma4:latest","model":"gpt-oss:120b-cloud"}`},
		{"/api/chat", `{"model":"gemma4:latest","keep_alive":-1}`},
		{"/api/chat", `[]`},
		{"/api/chat", `null`},
		{"/api/chat", `nonsense`},
	} {
		if st, _ := post(t, s.URL+c.path, c.body); st != http.StatusForbidden {
			t.Errorf("%s %s: status %d", c.path, c.body, st)
		}
	}
	if len(got) != 0 {
		t.Fatalf("reached Ollama: %v", got)
	}
	if st, _ := post(t, s.URL+"/api/chat", `{"model":"x","model":"gemma4:latest","messages":[{"role":"user","content":"hi"}],"stream":true,"think":false,"options":{"num_ctx":8}}`); st != 200 {
		t.Fatalf("a listed chat: %d", st)
	}
	if len(got) != 1 || strings.Count(got[0], `"model"`) != 1 {
		t.Fatalf("got %v", got)
	}
	var sent map[string]any
	_ = json.Unmarshal([]byte(strings.SplitN(got[0], " ", 2)[1]), &sent)
	if sent["model"] != "gemma4:latest" || sent["truncate"] != false || sent["shift"] != false || sent["think"] != false {
		t.Fatalf("sent %v", sent)
	}
}

func TestFrontPassesOnlyTheAdaptersCalls(t *testing.T) {
	elsewhere := 0
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { elsewhere++ }))
	defer other.Close()
	var auth, cookie string
	lite := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth, cookie = r.Header.Get("Authorization"), r.Header.Get("Cookie")
		w.Header().Set("Location", other.URL)
		w.Header().Set("X-Other", "1")
		w.WriteHeader(http.StatusFound)
	}))
	defer lite.Close()
	s := httptest.NewServer(front(lite.URL))
	defer s.Close()
	for _, p := range []string{"POST /config/update", "GET /", "GET /v1/models/", "GET /v1/models?x=1", "POST /v1/models", "GET /ui", "POST /model/new"} {
		m, path, _ := strings.Cut(p, " ")
		req, _ := http.NewRequest(m, s.URL+path, nil)
		res, err := http.DefaultClient.Do(req)
		if err != nil || res.StatusCode != http.StatusNotFound {
			t.Errorf("%s: %v %v", p, res, err)
		}
	}
	req, _ := http.NewRequest("GET", s.URL+"/v1/models", nil)
	req.Header.Set("Authorization", "Bearer k")
	req.Header.Set("Cookie", "c")
	res, err := http.DefaultTransport.RoundTrip(req)
	if err != nil || res.StatusCode != http.StatusFound || res.Header.Get("Location") != "" || res.Header.Get("X-Other") != "" {
		t.Fatalf("%v %v", res, err)
	}
	if auth != "Bearer k" || cookie != "" || elsewhere != 0 {
		t.Fatalf("auth %q cookie %q elsewhere %d", auth, cookie, elsewhere)
	}
}

func TestStreamsAsItArrivesBreaksWhenCutAndStopsWhenTheCallerLeaves(t *testing.T) {
	gone := make(chan struct{})
	cut := false
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "first\n")
		_ = http.NewResponseController(w).Flush()
		if cut {
			panic(http.ErrAbortHandler)
		}
		<-r.Context().Done()
		close(gone)
	}))
	defer up.Close()
	s := httptest.NewServer(back(up.URL, only))
	defer s.Close()
	open := func() *http.Response {
		res, err := http.Post(s.URL+"/api/chat", "application/json", strings.NewReader(`{"model":"gemma4:latest"}`))
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	res := open()
	if l, _ := bufio.NewReader(res.Body).ReadString('\n'); l != "first\n" {
		t.Fatalf("got %q", l)
	}
	res.Body.Close()
	select {
	case <-gone:
	case <-time.After(5 * time.Second):
		t.Fatal("the upstream call went on after the caller left")
	}
	cut = true
	res = open()
	if _, err := io.ReadAll(res.Body); err == nil {
		t.Fatal("a cut reply read as a complete one")
	}
}

func TestACloudModelIsNeverListed(t *testing.T) {
	for _, l := range []string{"", ",", "a,gpt-oss:120b-cloud", "x:cloud", "x:CLOUD"} {
		if _, err := listed(l); err == nil {
			t.Errorf("%q was accepted", l)
		}
	}
	if m, err := listed("a,b"); err != nil || !m["a"] || !m["b"] {
		t.Error("a list of two")
	}
}
