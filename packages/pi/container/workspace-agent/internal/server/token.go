package server

import (
	"io"
	"net/http"
	"os"
	"strings"
)

const (
	// DefaultTokenName is the per-boot storage token file inside the control directory. The host
	// writes it at machine start; only root and the workspace agent's UID can read it.
	DefaultTokenName = "storage-token"

	maxTokenBytes = 4096
)

// tokenTransport presents the machine's storage token to the storage host and to no other host.
type tokenTransport struct {
	base http.RoundTripper
	host string
	file string
}

func (t *tokenTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.Host != t.host {
		return t.base.RoundTrip(req)
	}
	token := readToken(t.file)
	if token == "" {
		return t.base.RoundTrip(req)
	}
	authorized := req.Clone(req.Context())
	authorized.Header.Set("Authorization", "Bearer "+token)
	return t.base.RoundTrip(authorized)
}

// readToken reads the token on each request, so a token written after the agent starts is used.
func readToken(file string) string {
	f, err := os.Open(file)
	if err != nil {
		return ""
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxTokenBytes))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func withToken(client *http.Client, host, file string) *http.Client {
	base := client.Transport
	if base == nil {
		base = http.DefaultTransport
	}
	wrapped := *client
	wrapped.Transport = &tokenTransport{base: base, host: host, file: file}
	return &wrapped
}
