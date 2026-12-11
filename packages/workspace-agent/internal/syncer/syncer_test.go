package syncer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type mockRepoLineageServer struct {
	server *httptest.Server

	requiredToken string
	artificialLag time.Duration
	corruptBlob   string

	mu            sync.Mutex
	blobs         map[string][]byte
	refs          map[string]TreeManifest
	blobGets      map[string]int
	blobPuts      map[string]int
	commitSeq     int
	lastCommitReq createCommitPayload

	inFlight    atomic.Int32
	maxInFlight atomic.Int32
}

func newMockRepoLineageServer(t *testing.T, token string) *mockRepoLineageServer {
	t.Helper()
	m := &mockRepoLineageServer{
		requiredToken: token,
		blobs:         make(map[string][]byte),
		refs:          make(map[string]TreeManifest),
		blobGets:      make(map[string]int),
		blobPuts:      make(map[string]int),
	}
	m.server = httptest.NewServer(http.HandlerFunc(m.handle))
	t.Cleanup(m.server.Close)
	return m
}

func (m *mockRepoLineageServer) seedRef(ref, commitID string, files map[string][]byte, modes map[string]uint32) {
	m.mu.Lock()
	defer m.mu.Unlock()
	entries := make([]TreeEntry, 0, len(files))
	for p, data := range files {
		sum := sha256.Sum256(data)
		sha := hex.EncodeToString(sum[:])
		copied := append([]byte(nil), data...)
		m.blobs[sha] = copied
		mode := uint32(0o644)
		if modes != nil && modes[p] != 0 {
			mode = modes[p]
		}
		entries = append(entries, TreeEntry{
			Path:   p,
			SHA256: sha,
			Size:   int64(len(copied)),
			Mode:   mode,
		})
	}
	m.refs[ref] = TreeManifest{
		Ref:      ref,
		CommitID: commitID,
		TreeID:   "tree-" + commitID,
		Entries:  entries,
	}
}

func (m *mockRepoLineageServer) resetConcurrencyMetrics() {
	m.inFlight.Store(0)
	m.maxInFlight.Store(0)
}

func (m *mockRepoLineageServer) trackConcurrency() func() {
	cur := m.inFlight.Add(1)
	for {
		prev := m.maxInFlight.Load()
		if cur <= prev || m.maxInFlight.CompareAndSwap(prev, cur) {
			break
		}
	}
	return func() {
		m.inFlight.Add(-1)
	}
}

func (m *mockRepoLineageServer) handle(w http.ResponseWriter, r *http.Request) {
	if m.requiredToken != "" && r.Header.Get("Authorization") != "Bearer "+m.requiredToken {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/tree":
		ref := r.URL.Query().Get("ref")
		if ref == "" {
			ref = DefaultRef
		}
		m.mu.Lock()
		manifest, ok := m.refs[ref]
		m.mu.Unlock()
		if !ok {
			http.Error(w, "ref not found", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(manifest)

	case r.Method == http.MethodPost && r.URL.Path == "/blobs/check":
		var req checkBlobsRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		m.mu.Lock()
		var missing []string
		for _, sha := range req.SHA256s {
			if _, ok := m.blobs[sha]; !ok {
				missing = append(missing, sha)
			}
		}
		m.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(checkBlobsResponse{Missing: missing})

	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/blobs/"):
		done := m.trackConcurrency()
		defer done()
		if m.artificialLag > 0 {
			time.Sleep(m.artificialLag)
		}
		sha := strings.TrimPrefix(r.URL.Path, "/blobs/")
		m.mu.Lock()
		data, ok := m.blobs[sha]
		m.blobGets[sha]++
		corrupt := m.corruptBlob == sha
		m.mu.Unlock()
		if !ok {
			http.Error(w, "blob not found", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		if corrupt {
			_, _ = w.Write([]byte("corrupted-bytes"))
			return
		}
		_, _ = w.Write(data)

	case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/blobs/"):
		done := m.trackConcurrency()
		defer done()
		if m.artificialLag > 0 {
			time.Sleep(m.artificialLag)
		}
		sha := strings.TrimPrefix(r.URL.Path, "/blobs/")
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		sum := sha256.Sum256(body)
		if hex.EncodeToString(sum[:]) != sha {
			http.Error(w, "sha256 mismatch", http.StatusBadRequest)
			return
		}
		m.mu.Lock()
		m.blobs[sha] = body
		m.blobPuts[sha]++
		m.mu.Unlock()
		w.WriteHeader(http.StatusCreated)

	case r.Method == http.MethodPost && r.URL.Path == "/commits":
		var req createCommitPayload
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		m.mu.Lock()
		m.commitSeq++
		commitID := fmt.Sprintf("commit-%04d", m.commitSeq)
		treeID := fmt.Sprintf("tree-%04d", m.commitSeq)
		m.refs[req.Ref] = TreeManifest{
			Ref:      req.Ref,
			CommitID: commitID,
			TreeID:   treeID,
			Entries:  req.Entries,
		}
		m.lastCommitReq = req
		m.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(createCommitResponse{
			CommitID: commitID,
			TreeID:   treeID,
			Ref:      req.Ref,
		})

	default:
		http.NotFound(w, r)
	}
}

func TestHydrateSkipsMatchingRemovesStalePreservesDeps(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t, "secret-lineage-token")

	unchangedBytes := []byte("console.log('already-present');\n")
	unchangedSum := sha256.Sum256(unchangedBytes)
	unchangedSHA := hex.EncodeToString(unchangedSum[:])

	mock.seedRef(DefaultRef, "commit-0001", map[string][]byte{
		"src/unchanged.js": unchangedBytes,
		"src/updated.js":   []byte("export const x = 2;\n"),
		"scripts/run.sh":   []byte("#!/bin/sh\necho ok\n"),
		"empty.txt":        []byte{},
	}, map[string]uint32{
		"scripts/run.sh": 0o755,
	})

	ws := t.TempDir()
	// Pre-populate matching file, outdated file, stale file, and excluded dep dirs.
	mustWrite := func(rel string, data []byte) {
		t.Helper()
		full := filepath.Join(ws, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	mustWrite("src/unchanged.js", unchangedBytes)
	mustWrite("src/updated.js", []byte("export const x = 1;\n"))
	mustWrite("src/stale.js", []byte("should be deleted"))
	mustWrite("node_modules/pkg/index.js", []byte("module.exports = 42;\n"))
	mustWrite(".venv/bin/activate", []byte("# venv"))

	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state")})
	res, err := s.Hydrate(ctx, HydrateRequest{
		RepoEndpoint: mock.server.URL,
		Ref:          DefaultRef,
		TargetDir:    ws,
		AuthToken:    "secret-lineage-token",
	})
	if err != nil {
		t.Fatalf("Hydrate failed: %v", err)
	}

	if res.TotalFiles != 4 {
		t.Fatalf("TotalFiles = %d, want 4", res.TotalFiles)
	}
	if res.SkippedFiles != 1 {
		t.Fatalf("SkippedFiles = %d, want 1", res.SkippedFiles)
	}
	if res.DownloadedFiles != 3 {
		t.Fatalf("DownloadedFiles = %d, want 3", res.DownloadedFiles)
	}
	if res.RemovedFiles != 1 {
		t.Fatalf("RemovedFiles = %d, want 1", res.RemovedFiles)
	}

	// Verify unchanged blob was NEVER fetched over HTTP.
	mock.mu.Lock()
	gets := mock.blobGets[unchangedSHA]
	mock.mu.Unlock()
	if gets != 0 {
		t.Fatalf("matching local blob was fetched %d times, want 0", gets)
	}

	// Verify updated content, executable bit, empty file, stale removal, and preserved deps.
	gotUpdated, err := os.ReadFile(filepath.Join(ws, "src/updated.js"))
	if err != nil || string(gotUpdated) != "export const x = 2;\n" {
		t.Fatalf("updated.js = %q (err=%v)", gotUpdated, err)
	}
	scriptInfo, err := os.Lstat(filepath.Join(ws, "scripts/run.sh"))
	if err != nil {
		t.Fatalf("stat run.sh: %v", err)
	}
	if scriptInfo.Mode().Perm() != 0o755 {
		t.Fatalf("run.sh mode = %04o, want 0755", scriptInfo.Mode().Perm())
	}
	emptyInfo, err := os.Lstat(filepath.Join(ws, "empty.txt"))
	if err != nil || emptyInfo.Size() != 0 {
		t.Fatalf("empty.txt size = %v, err = %v", emptyInfo, err)
	}
	if _, err := os.Lstat(filepath.Join(ws, "src/stale.js")); !os.IsNotExist(err) {
		t.Fatalf("stale.js should have been removed, err=%v", err)
	}
	if _, err := os.ReadFile(filepath.Join(ws, "node_modules/pkg/index.js")); err != nil {
		t.Fatalf("node_modules was not preserved: %v", err)
	}
	if _, err := os.ReadFile(filepath.Join(ws, ".venv/bin/activate")); err != nil {
		t.Fatalf(".venv was not preserved: %v", err)
	}
}

func TestHydrateDetectsDigestMismatch(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t, "tok")
	payload := []byte("valid-content")
	sum := sha256.Sum256(payload)
	sha := hex.EncodeToString(sum[:])

	mock.seedRef(DefaultRef, "c1", map[string][]byte{"a.txt": payload}, nil)
	mock.corruptBlob = sha

	s := New(Config{})
	_, err := s.Hydrate(ctx, HydrateRequest{
		RepoEndpoint: mock.server.URL,
		TargetDir:    t.TempDir(),
		AuthToken:    "tok",
	})
	if !errors.Is(err, ErrDigestMismatch) {
		t.Fatalf("expected ErrDigestMismatch, got %v", err)
	}
}

func TestIncrementalSingleFileCommitFastUnder500ms(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t, "tok")

	// Seed 1,000 files into RepoLineageDO and hydrate workspace.
	files := make(map[string][]byte, 1000)
	for i := 0; i < 1000; i++ {
		name := fmt.Sprintf("dir-%02d/file-%03d.ts", i/50, i%50)
		files[name] = []byte(fmt.Sprintf("export const id = %d;\n", i))
	}
	mock.seedRef(DefaultRef, "commit-base", files, nil)

	ws := t.TempDir()
	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state")})
	if _, err := s.Hydrate(ctx, HydrateRequest{
		RepoEndpoint: mock.server.URL,
		Ref:          DefaultRef,
		TargetDir:    ws,
		AuthToken:    "tok",
	}); err != nil {
		t.Fatalf("Hydrate failed: %v", err)
	}

	// Edit exactly 1 file and add an excluded dependency file (which must be ignored).
	if err := os.WriteFile(filepath.Join(ws, "dir-10/file-005.ts"), []byte("export const id = 999999; // edited\n"), 0o644); err != nil {
		t.Fatalf("edit file: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(ws, "node_modules/ignored"), 0o755); err != nil {
		t.Fatalf("mkdir node_modules: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "node_modules/ignored/big.js"), []byte("ignored"), 0o644); err != nil {
		t.Fatalf("write ignored: %v", err)
	}

	start := time.Now()
	commitRes, err := s.Commit(ctx, CommitRequest{
		RepoEndpoint: mock.server.URL,
		Ref:          DefaultRef,
		TargetDir:    ws,
		AuthToken:    "tok",
		Message:      "single-file edit",
	})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("Commit failed: %v", err)
	}
	t.Logf("1-file incremental commit across 1,000 files: total=%v scan_ms=%d commit_ms=%d", elapsed, commitRes.ScanMS, commitRes.CommitMS)

	if elapsed >= 500*time.Millisecond {
		t.Fatalf("1-file incremental commit took %v, expected < 500ms", elapsed)
	}
	if commitRes.ChangedFiles != 1 {
		t.Fatalf("ChangedFiles = %d, want 1", commitRes.ChangedFiles)
	}
	if commitRes.DeletedFiles != 0 {
		t.Fatalf("DeletedFiles = %d, want 0", commitRes.DeletedFiles)
	}
	if commitRes.UploadedBlobs != 1 {
		t.Fatalf("UploadedBlobs = %d, want 1", commitRes.UploadedBlobs)
	}
	if commitRes.HashedFiles != 1 {
		t.Fatalf("HashedFiles = %d, want 1", commitRes.HashedFiles)
	}
	if commitRes.TotalFiles != 1000 {
		t.Fatalf("TotalFiles = %d, want 1000", commitRes.TotalFiles)
	}
	if mock.lastCommitReq.ParentCommitID != "commit-base" {
		t.Fatalf("ParentCommitID = %q, want commit-base", mock.lastCommitReq.ParentCommitID)
	}

	// Delete 1 file and commit again: 0 blobs uploaded, 1 deleted.
	if err := os.Remove(filepath.Join(ws, "dir-00/file-000.ts")); err != nil {
		t.Fatalf("remove file: %v", err)
	}
	delRes, err := s.Commit(ctx, CommitRequest{
		RepoEndpoint: mock.server.URL,
		Ref:          DefaultRef,
		TargetDir:    ws,
		AuthToken:    "tok",
	})
	if err != nil {
		t.Fatalf("delete Commit failed: %v", err)
	}
	if delRes.ChangedFiles != 0 || delRes.DeletedFiles != 1 || delRes.UploadedBlobs != 0 {
		t.Fatalf("unexpected delete commit stats: %+v", delRes)
	}
	if mock.lastCommitReq.ParentCommitID != commitRes.CommitID {
		t.Fatalf("ParentCommitID = %q, want %q", mock.lastCommitReq.ParentCommitID, commitRes.CommitID)
	}
}

func TestBoundedConcurrencyMaxSixInFlight(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t, "tok")
	mock.artificialLag = 15 * time.Millisecond

	files := make(map[string][]byte, 36)
	for i := 0; i < 36; i++ {
		files[fmt.Sprintf("f-%02d.txt", i)] = []byte(fmt.Sprintf("blob-content-%02d", i))
	}
	mock.seedRef(DefaultRef, "c1", files, nil)

	ws := t.TempDir()
	s := New(Config{DefaultConcurrency: 20}) // Must clamp to MaxConcurrency (6).

	mock.resetConcurrencyMetrics()
	if _, err := s.Hydrate(ctx, HydrateRequest{
		RepoEndpoint: mock.server.URL,
		Ref:          DefaultRef,
		TargetDir:    ws,
		AuthToken:    "tok",
		Concurrency:  24, // Deliberately request > 6 to verify hard ceiling.
	}); err != nil {
		t.Fatalf("Hydrate failed: %v", err)
	}
	hydrateMax := mock.maxInFlight.Load()
	t.Logf("Hydrate peak in-flight requests = %d", hydrateMax)
	if hydrateMax > MaxConcurrency {
		t.Fatalf("Hydrate exceeded max concurrency: got %d, want <= %d", hydrateMax, MaxConcurrency)
	}
	if hydrateMax < 2 {
		t.Fatalf("Hydrate did not run in parallel: peak in-flight = %d", hydrateMax)
	}

	// Modify all 36 files and commit with Concurrency: 24 -> verify upload peak <= 6.
	for i := 0; i < 36; i++ {
		p := filepath.Join(ws, fmt.Sprintf("f-%02d.txt", i))
		if err := os.WriteFile(p, []byte(fmt.Sprintf("modified-blob-content-%02d-v2", i)), 0o644); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}

	mock.resetConcurrencyMetrics()
	commitRes, err := s.Commit(ctx, CommitRequest{
		RepoEndpoint: mock.server.URL,
		Ref:          DefaultRef,
		TargetDir:    ws,
		AuthToken:    "tok",
		Concurrency:  24,
	})
	if err != nil {
		t.Fatalf("Commit failed: %v", err)
	}
	if commitRes.UploadedBlobs != 36 {
		t.Fatalf("UploadedBlobs = %d, want 36", commitRes.UploadedBlobs)
	}
	uploadMax := mock.maxInFlight.Load()
	t.Logf("Commit upload peak in-flight requests = %d", uploadMax)
	if uploadMax > MaxConcurrency {
		t.Fatalf("Commit exceeded max concurrency: got %d, want <= %d", uploadMax, MaxConcurrency)
	}
	if uploadMax < 2 {
		t.Fatalf("Commit uploads did not run in parallel: peak in-flight = %d", uploadMax)
	}
}

func TestSecondRefHarnessHomeIsolation(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t, "tok")

	const harnessRef = "refs/heads/harness-home"
	mock.seedRef(DefaultRef, "main-1", map[string][]byte{
		"README.md": []byte("# project repo\n"),
	}, nil)
	mock.seedRef(harnessRef, "home-1", map[string][]byte{
		"settings.json": []byte(`{"theme":"dark"}`),
		"state/mem.txt": []byte("session-note-1"),
	}, nil)

	workspaceDir := filepath.Join(t.TempDir(), "workspace")
	harnessHomeDir := filepath.Join(t.TempDir(), "harness-home")
	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state")})

	// Hydrate both refs into separate directories.
	if _, err := s.Hydrate(ctx, HydrateRequest{
		RepoEndpoint: mock.server.URL,
		Ref:          DefaultRef,
		TargetDir:    workspaceDir,
		AuthToken:    "tok",
	}); err != nil {
		t.Fatalf("hydrate main: %v", err)
	}
	homeHydrate, err := s.Hydrate(ctx, HydrateRequest{
		RepoEndpoint: mock.server.URL,
		Ref:          harnessRef,
		TargetDir:    harnessHomeDir,
		AuthToken:    "tok",
	})
	if err != nil {
		t.Fatalf("hydrate harness-home: %v", err)
	}
	if homeHydrate.TotalFiles != 2 || homeHydrate.Ref != harnessRef {
		t.Fatalf("unexpected harness-home hydrate result: %+v", homeHydrate)
	}

	// Update a file in harness-home and commit ONLY refs/heads/harness-home.
	if err := os.WriteFile(filepath.Join(harnessHomeDir, "state/mem.txt"), []byte("session-note-2-updated"), 0o644); err != nil {
		t.Fatalf("edit harness-home: %v", err)
	}
	homeCommit, err := s.Commit(ctx, CommitRequest{
		RepoEndpoint: mock.server.URL,
		Ref:          harnessRef,
		TargetDir:    harnessHomeDir,
		AuthToken:    "tok",
	})
	if err != nil {
		t.Fatalf("commit harness-home: %v", err)
	}
	if homeCommit.Ref != harnessRef || homeCommit.ChangedFiles != 1 || homeCommit.UploadedBlobs != 1 {
		t.Fatalf("unexpected harness-home commit result: %+v", homeCommit)
	}

	// Main ref should remain completely untouched and have 0 changes.
	mainCommit, err := s.Commit(ctx, CommitRequest{
		RepoEndpoint: mock.server.URL,
		Ref:          DefaultRef,
		TargetDir:    workspaceDir,
		AuthToken:    "tok",
	})
	if err != nil {
		t.Fatalf("commit main: %v", err)
	}
	if mainCommit.ChangedFiles != 0 || mainCommit.DeletedFiles != 0 || mainCommit.UploadedBlobs != 0 {
		t.Fatalf("main ref should be clean, got: %+v", mainCommit)
	}

	// Hydrating harness-home into a fresh container dir restores the updated harness state.
	freshHomeDir := filepath.Join(t.TempDir(), "fresh-harness-home")
	if _, err := s.Hydrate(ctx, HydrateRequest{
		RepoEndpoint: mock.server.URL,
		Ref:          harnessRef,
		TargetDir:    freshHomeDir,
		AuthToken:    "tok",
	}); err != nil {
		t.Fatalf("re-hydrate harness-home: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(freshHomeDir, "state/mem.txt"))
	if err != nil || string(got) != "session-note-2-updated" {
		t.Fatalf("restored harness-home state/mem.txt = %q (err=%v)", got, err)
	}
}
