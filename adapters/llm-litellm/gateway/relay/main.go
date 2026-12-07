// The relay is the only thing the LiteLLM container can talk to, and the only
// way to talk to it. LiteLLM sits on a Docker network with no way out; this
// program sits on that network and on an ordinary one, and passes on exactly
// two things:
//
//	front  hub -> LiteLLM   the four calls Nova's adapter makes
//	back   LiteLLM -> Ollama   POST /api/chat, for the listed models only
//
// So LiteLLM, whatever it does, cannot reach the internet, pull or push a
// model (Ollama would fetch from any host named in it), or use one of
// Ollama's cloud-hosted models. A chat's body is rebuilt from the fields below, never
// copied, so what this program checks is what Ollama reads. It also tells
// Ollama never to drop the start of a conversation that does not fit:
// Ollama refuses it instead.
//
// It logs nothing about a request, follows no redirect and uses no proxy.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"log"
	"net/http"
	"strings"
	"time"
)

const maxBody = 8 << 20

var frontCalls = map[string]bool{
	"GET /v1/models":            true,
	"GET /v1/model/info":        true,
	"GET /health/liveliness":    true,
	"POST /v1/chat/completions": true,
}

// What a chat may carry to Ollama. Anything else is refused.
var chatFields = map[string]bool{"model": true, "messages": true, "options": true, "stream": true, "think": true, "format": true}

// RoundTrip is used directly, so a redirect is never followed.
var transport = &http.Transport{Proxy: nil, DisableCompression: true, MaxIdleConnsPerHost: 8, IdleConnTimeout: 30 * time.Second}

func refuse(w http.ResponseWriter, status int, why string) {
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": why})
}

// pass sends a request built here and copies the answer back as it arrives.
// The upstream call ends when the caller goes away.
func pass(w http.ResponseWriter, r *http.Request, url string, body []byte, headers ...string) {
	out, err := http.NewRequestWithContext(r.Context(), r.Method, url, bytes.NewReader(body))
	if err != nil {
		refuse(w, http.StatusBadRequest, "bad request")
		return
	}
	for _, h := range headers {
		if v := r.Header.Get(h); v != "" {
			out.Header.Set(h, v)
		}
	}
	res, err := transport.RoundTrip(out)
	if err != nil {
		refuse(w, http.StatusBadGateway, "nova-relay: the server behind the relay did not answer")
		return
	}
	defer res.Body.Close()
	for k, v := range res.Header {
		l := strings.ToLower(k)
		if l == "content-type" || l == "retry-after" || l == "x-litellm-response-cost" {
			w.Header()[k] = v
		}
	}
	w.WriteHeader(res.StatusCode)
	f := http.NewResponseController(w)
	buf := make([]byte, 32<<10)
	for {
		n, err := res.Body.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return
			}
			_ = f.Flush()
		}
		if errors.Is(err, io.EOF) {
			return
		}
		if err != nil {
			// Cut off: the caller must see a broken connection, not a tidy end.
			panic(http.ErrAbortHandler)
		}
	}
}

func readBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		refuse(w, http.StatusRequestEntityTooLarge, "nova-relay: the request is too large")
		return nil, false
	}
	return b, true
}

func front(litellm string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !frontCalls[r.Method+" "+r.URL.Path] || r.URL.RawQuery != "" {
			refuse(w, http.StatusNotFound, "nova-relay: no such call")
			return
		}
		b, ok := readBody(w, r)
		if !ok {
			return
		}
		pass(w, r, litellm+r.URL.Path, b, "Authorization", "Content-Type")
	})
}

func back(ollama string, models map[string]bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/chat" || r.URL.RawQuery != "" {
			refuse(w, http.StatusForbidden, "nova-relay: no such call")
			return
		}
		b, ok := readBody(w, r)
		if !ok {
			return
		}
		safe, why := rebuild(b, models)
		if why != "" {
			refuse(w, http.StatusForbidden, "nova-relay: "+why)
			return
		}
		pass(w, r, ollama+"/api/chat", safe, "Content-Type")
	})
}

// rebuild returns the chat with only known fields, or why it may not pass.
// Field names are matched exactly: Ollama would also read "Model".
func rebuild(body []byte, models map[string]bool) ([]byte, string) {
	var in map[string]json.RawMessage
	if err := json.Unmarshal(body, &in); err != nil {
		return nil, "the chat is not a JSON object"
	}
	out := map[string]any{}
	for k, v := range in {
		if !chatFields[k] {
			return nil, "a field the relay does not pass"
		}
		out[k] = v
	}
	var model string
	if err := json.Unmarshal(in["model"], &model); err != nil || !models[model] {
		return nil, "a model that is not listed"
	}
	out["model"] = model
	out["truncate"] = false
	out["shift"] = false
	b, err := json.Marshal(out)
	if err != nil {
		return nil, "the chat cannot be read"
	}
	return b, ""
}

// listed turns "a,b" into a set. A cloud-hosted Ollama model is never listed.
func listed(list string) (map[string]bool, error) {
	out := map[string]bool{}
	for _, m := range strings.Split(list, ",") {
		if m == "" {
			continue
		}
		if l := strings.ToLower(m); strings.HasSuffix(l, "-cloud") || strings.HasSuffix(l, ":cloud") {
			return nil, errors.New("a cloud-hosted model is listed: " + m)
		}
		out[m] = true
	}
	if len(out) == 0 {
		return nil, errors.New("no model is listed")
	}
	return out, nil
}

func main() {
	litellm := flag.String("litellm", "", "LiteLLM's address")
	ollama := flag.String("ollama", "", "Ollama's address")
	list := flag.String("models", "", "Ollama models a chat may use, comma-separated")
	flag.Parse()
	models, err := listed(*list)
	if err != nil {
		log.Fatal(err)
	}
	serve := func(addr string, h http.Handler) error {
		return (&http.Server{Addr: addr, Handler: h, ReadHeaderTimeout: 10 * time.Second, ErrorLog: log.New(io.Discard, "", 0)}).ListenAndServe()
	}
	failed := make(chan error, 2)
	go func() { failed <- serve(":4000", front(*litellm)) }()
	go func() { failed <- serve(":11434", back(*ollama, models)) }()
	log.Fatal(<-failed)
}
