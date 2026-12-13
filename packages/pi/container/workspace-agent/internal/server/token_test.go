package server

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestStorageRequestsCarryTheMachineToken(t *testing.T) {
	var mu sync.Mutex
	var seen []string
	storage := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, r.Header.Get("Authorization"))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ref":"refs/heads/main","commit_id":"","tree_id":"","entries":[]}`))
	}))
	defer storage.Close()

	base := shortTempDir(t)
	ctrlDir := filepath.Join(base, "ctrl")
	srv, err := New(Config{
		ControlDir:     ctrlDir,
		WorkspaceDir:   filepath.Join(base, "ws"),
		StorageBaseURL: storage.URL,
	})
	if err != nil {
		t.Fatalf("New server failed: %v", err)
	}
	go func() { _ = srv.Serve() }()
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()
	client := NewUnixHTTPClient(srv.SocketPath())
	hydrate := func() {
		t.Helper()
		res, err := client.Post("http://agent/hydrate", "application/json", bytes.NewBufferString(`{"allow_missing_ref":true}`))
		if err != nil {
			t.Fatalf("hydrate: %v", err)
		}
		_ = res.Body.Close()
	}

	hydrate()
	if err := os.WriteFile(filepath.Join(ctrlDir, DefaultTokenName), []byte("boot-token\n"), 0o400); err != nil {
		t.Fatalf("write token: %v", err)
	}
	hydrate()

	mu.Lock()
	defer mu.Unlock()
	if len(seen) < 2 || seen[0] != "" || seen[len(seen)-1] != "Bearer boot-token" {
		t.Fatalf("authorization headers = %q, want none before the token is written and the token after", seen)
	}
}

func TestMachineTokenStaysWithTheStorageHost(t *testing.T) {
	var got string
	other := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		got = r.Header.Get("Authorization")
	}))
	defer other.Close()
	file := filepath.Join(t.TempDir(), DefaultTokenName)
	if err := os.WriteFile(file, []byte("boot-token"), 0o400); err != nil {
		t.Fatalf("write token: %v", err)
	}
	res, err := withToken(&http.Client{}, "checkfu-storage.internal", file).Get(other.URL)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	_ = res.Body.Close()
	if got != "" {
		t.Fatalf("authorization sent to another host: %q", got)
	}
}
