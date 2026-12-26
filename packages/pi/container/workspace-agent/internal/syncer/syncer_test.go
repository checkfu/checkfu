package syncer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/scanner"
)

// The storage proxy's limits on one POST /blobs/check (WorkspaceStorageProxy.ts), which the mock keeps too.
const (
	proxyBlobsCheckBytes = 1 << 20
	proxyBlobsCheckCount = 10_000
)

type mockRepoLineageServer struct {
	server *httptest.Server

	artificialLag time.Duration
	corruptBlob   string
	// onBlobsCheck runs between a commit's scan and its uploads, with the number of the check.
	onBlobsCheck func(check int)
	refuseBlobs  bool

	mu            sync.Mutex
	blobs         map[string][]byte
	refs          map[string]TreeManifest
	blobGets      map[string]int
	blobPuts      map[string]int
	commitSeq     int
	blobChecks    int
	lastCommitReq mockCommit

	inFlight    atomic.Int32
	maxInFlight atomic.Int32
}

// mockCommit is a commit the mock made: the changes it was sent and the tree they made.
type mockCommit struct {
	Ref     string
	Parent  string
	Replace bool
	Changes []map[string]any
	Entries []TreeEntry
}

func newMockRepoLineageServer(t *testing.T) *mockRepoLineageServer {
	t.Helper()
	m := &mockRepoLineageServer{
		blobs:    make(map[string][]byte),
		refs:     make(map[string]TreeManifest),
		blobGets: make(map[string]int),
		blobPuts: make(map[string]int),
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
	if r.Header.Get("Authorization") != "" {
		http.Error(w, "unexpected authorization header", http.StatusBadRequest)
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
		body, err := io.ReadAll(io.LimitReader(r.Body, proxyBlobsCheckBytes+1))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if len(body) > proxyBlobsCheckBytes {
			http.Error(w, "blobs/check payload exceeds 1048576-byte limit", http.StatusRequestEntityTooLarge)
			return
		}
		var req checkBlobsRequest
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if len(req.SHA256s) > proxyBlobsCheckCount {
			http.Error(w, "too many digests", http.StatusBadRequest)
			return
		}
		m.mu.Lock()
		m.blobChecks++
		if m.onBlobsCheck != nil {
			m.onBlobsCheck(m.blobChecks)
		}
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
		if m.refuseBlobs {
			http.Error(w, "storage unavailable", http.StatusServiceUnavailable)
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
		query := r.URL.Query()
		commit := mockCommit{
			Ref:     query.Get("ref"),
			Parent:  query.Get("parent_commit_id"),
			Replace: query.Get("replace") == "true",
		}
		decoder := json.NewDecoder(r.Body)
		for decoder.More() {
			var change map[string]any
			if err := decoder.Decode(&change); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			commit.Changes = append(commit.Changes, change)
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		head := m.refs[commit.Ref]
		if commit.Parent != "" && commit.Parent != head.CommitID {
			http.Error(w, `{"error":"the ref's head is not the expected parent commit"}`, http.StatusConflict)
			return
		}
		if !commit.Replace && commit.Parent == "" && head.CommitID != "" {
			http.Error(w, "changes need the parent they apply to", http.StatusBadRequest)
			return
		}
		tree := make(map[string]TreeEntry)
		if !commit.Replace {
			for _, entry := range head.Entries {
				tree[entry.Path] = entry
			}
		}
		previous := ""
		for _, change := range commit.Changes {
			p, _ := change["path"].(string)
			if previous != "" && p <= previous {
				http.Error(w, "changes are not in path order", http.StatusBadRequest)
				return
			}
			previous = p
			if change["deleted"] == true {
				delete(tree, p)
				continue
			}
			sha, _ := change["sha256"].(string)
			size, _ := change["size"].(float64)
			mode, _ := change["mode"].(float64)
			tree[p] = TreeEntry{Path: p, SHA256: sha, Size: int64(size), Mode: uint32(mode)}
		}
		entries := make([]TreeEntry, 0, len(tree))
		for _, entry := range tree {
			entries = append(entries, entry)
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
		commit.Entries = entries
		m.commitSeq++
		commitID := fmt.Sprintf("commit-%04d", m.commitSeq)
		treeID := fmt.Sprintf("tree-%04d", m.commitSeq)
		m.refs[commit.Ref] = TreeManifest{
			Ref:      commit.Ref,
			CommitID: commitID,
			TreeID:   treeID,
			Entries:  entries,
		}
		m.lastCommitReq = commit
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(createCommitResponse{
			CommitID: commitID,
			TreeID:   treeID,
			Ref:      commit.Ref,
		})

	default:
		http.NotFound(w, r)
	}
}

func TestHydrateSkipsMatchingRemovesStalePreservesDeps(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)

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

	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	res, err := s.Hydrate(ctx, HydrateRequest{
		Ref:       DefaultRef,
		TargetDir: ws,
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
	mock := newMockRepoLineageServer(t)
	payload := []byte("valid-content")
	sum := sha256.Sum256(payload)
	sha := hex.EncodeToString(sum[:])

	mock.seedRef(DefaultRef, "c1", map[string][]byte{"a.txt": payload}, nil)
	mock.corruptBlob = sha

	s := New(Config{RepoEndpoint: mock.server.URL})
	_, err := s.Hydrate(ctx, HydrateRequest{
		TargetDir: t.TempDir(),
	})
	if !errors.Is(err, ErrDigestMismatch) {
		t.Fatalf("expected ErrDigestMismatch, got %v", err)
	}
}

func TestIncrementalSingleFileCommitFastUnder500ms(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)

	// Seed 1,000 files into RepoLineageDO and hydrate workspace.
	files := make(map[string][]byte, 1000)
	modes := make(map[string]uint32, 1000)
	for i := 0; i < 1000; i++ {
		name := fmt.Sprintf("dir-%02d/file-%03d.ts", i/50, i%50)
		files[name] = []byte(fmt.Sprintf("export const id = %d;\n", i))
		modes[name] = scanner.ModeRegular | 0o644
	}
	mock.seedRef(DefaultRef, "commit-base", files, modes)

	ws := t.TempDir()
	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := s.Hydrate(ctx, HydrateRequest{
		Ref:       DefaultRef,
		TargetDir: ws,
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
		Ref:       DefaultRef,
		TargetDir: ws,
		Message:   "single-file edit",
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
	if mock.lastCommitReq.Parent != "commit-base" {
		t.Fatalf("parent = %q, want commit-base", mock.lastCommitReq.Parent)
	}
	// A workspace hydrated from its parent sends only the change, not the 1,000 entries.
	if mock.lastCommitReq.Replace || len(mock.lastCommitReq.Changes) != 1 || len(mock.lastCommitReq.Entries) != 1000 {
		t.Fatalf("commit replace=%v changes=%d entries=%d, want only the one change", mock.lastCommitReq.Replace, len(mock.lastCommitReq.Changes), len(mock.lastCommitReq.Entries))
	}

	// Delete 1 file and commit again: 0 blobs uploaded, 1 deleted.
	if err := os.Remove(filepath.Join(ws, "dir-00/file-000.ts")); err != nil {
		t.Fatalf("remove file: %v", err)
	}
	delRes, err := s.Commit(ctx, CommitRequest{
		Ref:       DefaultRef,
		TargetDir: ws,
	})
	if err != nil {
		t.Fatalf("delete Commit failed: %v", err)
	}
	if delRes.ChangedFiles != 0 || delRes.DeletedFiles != 1 || delRes.UploadedBlobs != 0 {
		t.Fatalf("unexpected delete commit stats: %+v", delRes)
	}
	if deleted := mock.lastCommitReq.Changes; len(deleted) != 1 || deleted[0]["path"] != "dir-00/file-000.ts" || deleted[0]["deleted"] != true || len(mock.lastCommitReq.Entries) != 999 {
		t.Fatalf("delete commit sent %v and made %d entries, want one deletion of 999", deleted, len(mock.lastCommitReq.Entries))
	}
	if mock.lastCommitReq.Parent != commitRes.CommitID {
		t.Fatalf("parent = %q, want %q", mock.lastCommitReq.Parent, commitRes.CommitID)
	}
}

func TestBoundedConcurrencyMaxSixInFlight(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)
	mock.artificialLag = 15 * time.Millisecond

	files := make(map[string][]byte, 36)
	for i := 0; i < 36; i++ {
		files[fmt.Sprintf("f-%02d.txt", i)] = []byte(fmt.Sprintf("blob-content-%02d", i))
	}
	mock.seedRef(DefaultRef, "c1", files, nil)

	ws := t.TempDir()
	s := New(Config{RepoEndpoint: mock.server.URL, DefaultConcurrency: 20}) // Must clamp to MaxConcurrency (6).

	mock.resetConcurrencyMetrics()
	if _, err := s.Hydrate(ctx, HydrateRequest{
		Ref:         DefaultRef,
		TargetDir:   ws,
		Concurrency: 24, // Deliberately request > 6 to verify hard ceiling.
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
		Ref:         DefaultRef,
		TargetDir:   ws,
		Concurrency: 24,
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
	mock := newMockRepoLineageServer(t)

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
	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})

	// Hydrate both refs into separate directories.
	if _, err := s.Hydrate(ctx, HydrateRequest{
		Ref:       DefaultRef,
		TargetDir: workspaceDir,
	}); err != nil {
		t.Fatalf("hydrate main: %v", err)
	}
	homeHydrate, err := s.Hydrate(ctx, HydrateRequest{
		Ref:       harnessRef,
		TargetDir: harnessHomeDir,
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
		Ref:       harnessRef,
		TargetDir: harnessHomeDir,
	})
	if err != nil {
		t.Fatalf("commit harness-home: %v", err)
	}
	if homeCommit.Ref != harnessRef || homeCommit.ChangedFiles != 1 || homeCommit.UploadedBlobs != 1 {
		t.Fatalf("unexpected harness-home commit result: %+v", homeCommit)
	}

	// Main ref should remain completely untouched and have 0 changes.
	mainCommit, err := s.Commit(ctx, CommitRequest{
		Ref:       DefaultRef,
		TargetDir: workspaceDir,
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
		Ref:       harnessRef,
		TargetDir: freshHomeDir,
	}); err != nil {
		t.Fatalf("re-hydrate harness-home: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(freshHomeDir, "state/mem.txt"))
	if err != nil || string(got) != "session-note-2-updated" {
		t.Fatalf("restored harness-home state/mem.txt = %q (err=%v)", got, err)
	}
}

func TestCommitSavesFilesThatChangeBetweenTheirHashAndTheirUpload(t *testing.T) {
	ctx := context.Background()
	const before = "line 1\nline 2\n"
	// More than one read of the uploading client, so that a wrong length would be seen.
	long := strings.Repeat("x", 1<<20)
	for name, tc := range map[string]struct {
		first  string
		change func(path string, check int) error
		// saved is the file's content in the commit; nil when the commit does not hold it.
		saved  *string
		checks int
		fails  bool
	}{
		"a log that grows is saved as it was hashed": {
			first: before,
			change: func(path string, _ int) error {
				f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
				if err != nil {
					return err
				}
				defer f.Close()
				_, err = f.WriteString("line 3\n")
				return err
			},
			saved:  ptr(before),
			checks: 1,
		},
		"a file rewritten once is saved as it is then": {
			first: before,
			change: func(path string, check int) error {
				if check > 1 {
					return nil
				}
				return os.WriteFile(path, []byte("other 1\nother 2\n"), 0o644)
			},
			saved:  ptr("other 1\nother 2\n"),
			checks: 2,
		},
		"a file cut short once is saved as it is then": {
			first: long,
			change: func(path string, check int) error {
				if check > 1 {
					return nil
				}
				return os.Truncate(path, 5)
			},
			saved:  ptr("xxxxx"),
			checks: 2,
		},
		"a file removed once is not saved": {
			first: before,
			change: func(path string, check int) error {
				if check > 1 {
					return nil
				}
				return os.Remove(path)
			},
			checks: 2,
		},
		"a file rewritten at both tries fails the commit": {
			first: before,
			change: func(path string, check int) error {
				return os.WriteFile(path, []byte(fmt.Sprintf("rewritten %d\n", check)), 0o644)
			},
			checks: 2,
			fails:  true,
		},
	} {
		t.Run(name, func(t *testing.T) {
			mock := newMockRepoLineageServer(t)
			ws := t.TempDir()
			path := filepath.Join(ws, "process.log")
			for file, content := range map[string]string{path: tc.first, filepath.Join(ws, "keep.txt"): "keep\n"} {
				if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			mock.onBlobsCheck = func(check int) {
				if err := tc.change(path, check); err != nil {
					t.Error(err)
				}
			}
			s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
			_, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws})
			if (err != nil) != tc.fails {
				t.Fatalf("Commit error = %v, want failure %v", err, tc.fails)
			}
			if mock.blobChecks != tc.checks {
				t.Errorf("scans = %d, want %d", mock.blobChecks, tc.checks)
			}
			if tc.fails {
				if mock.commitSeq != 0 {
					t.Errorf("commits = %d, want none", mock.commitSeq)
				}
				return
			}
			saved := map[string]string{}
			for _, entry := range mock.refs[DefaultRef].Entries {
				content := mock.blobs[entry.SHA256]
				if int64(len(content)) != entry.Size {
					t.Errorf("%s: size %d, blob has %d bytes", entry.Path, entry.Size, len(content))
				}
				saved[entry.Path] = string(content)
			}
			want := map[string]string{"keep.txt": "keep\n"}
			if tc.saved != nil {
				want["process.log"] = *tc.saved
			}
			if !reflect.DeepEqual(saved, want) {
				t.Errorf("saved %d files %.80q, want %.80q", len(saved), saved, want)
			}

			// The next commit saves what came later.
			mock.onBlobsCheck = nil
			if _, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
				t.Fatal(err)
			}
			now, err := os.ReadFile(path)
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				t.Fatal(err)
			}
			for _, entry := range mock.refs[DefaultRef].Entries {
				if entry.Path == "process.log" && string(mock.blobs[entry.SHA256]) != string(now) {
					t.Errorf("the next commit saved %.80q, want %.80q", mock.blobs[entry.SHA256], now)
				}
			}
		})
	}
}

func TestCommitDoesNotScanAgainWhenTheStorageRefusesAnUnchangedFile(t *testing.T) {
	mock := newMockRepoLineageServer(t)
	mock.refuseBlobs = true
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "a.txt"), []byte("a"), 0o644); err != nil {
		t.Fatal(err)
	}
	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	_, err := s.Commit(context.Background(), CommitRequest{Ref: DefaultRef, TargetDir: ws})
	if !errors.Is(err, ErrUpstream) {
		t.Fatalf("Commit error = %v, want ErrUpstream", err)
	}
	if mock.blobChecks != 1 {
		t.Errorf("scans = %d, want 1", mock.blobChecks)
	}
}

func ptr(s string) *string { return &s }

func TestUploadSingleBlobAndCommitDoNotBlockOnFIFO(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)

	ws := t.TempDir()
	legitBytes := []byte("hello world\n")
	if err := os.WriteFile(filepath.Join(ws, "legit.txt"), legitBytes, 0o644); err != nil {
		t.Fatalf("write legit.txt: %v", err)
	}
	// 1. Static FIFO in workspace must be skipped immediately by Commit.
	if err := syscall.Mkfifo(filepath.Join(ws, "hang.fifo"), 0o600); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}

	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	commitDone := make(chan error, 1)
	go func() {
		res, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws})
		if err == nil && res.TotalFiles != 1 {
			err = fmt.Errorf("TotalFiles = %d, want 1", res.TotalFiles)
		}
		commitDone <- err
	}()
	select {
	case err := <-commitDone:
		if err != nil {
			t.Fatalf("Commit with static FIFO failed: %v", err)
		}
	case <-time.After(1 * time.Second):
		t.Fatalf("Commit blocked on static FIFO")
	}

	// 2. Concurrent regular-file <-> FIFO swap between Lstat and Open must never block uploadSingleBlob.
	payload := []byte("blob-payload")
	sum := sha256.Sum256(payload)
	sha := hex.EncodeToString(sum[:])
	targetPath := filepath.Join(ws, "swapped.txt")
	if err := os.WriteFile(targetPath, payload, 0o644); err != nil {
		t.Fatalf("write swapped.txt: %v", err)
	}

	root, err := os.OpenRoot(ws)
	if err != nil {
		t.Fatalf("OpenRoot: %v", err)
	}
	defer root.Close()

	baseURL, err := url.Parse(mock.server.URL)
	if err != nil {
		t.Fatalf("parse url: %v", err)
	}

	stopSwap := make(chan struct{})
	var swapWG sync.WaitGroup
	swapWG.Add(1)
	go func() {
		defer swapWG.Done()
		regTmp := filepath.Join(ws, ".swap-reg")
		fifoTmp := filepath.Join(ws, ".swap-fifo")
		for {
			select {
			case <-stopSwap:
				return
			default:
			}
			_ = os.Remove(fifoTmp)
			if err := syscall.Mkfifo(fifoTmp, 0o600); err == nil {
				_ = os.Rename(fifoTmp, targetPath)
			}
			if err := os.WriteFile(regTmp, payload, 0o644); err == nil {
				_ = os.Rename(regTmp, targetPath)
			}
		}
	}()

	raceDone := make(chan struct{})
	go func() {
		defer close(raceDone)
		entry := scanner.IndexEntry{Path: "swapped.txt", SHA256: sha, Size: int64(len(payload))}
		for i := 0; i < 200; i++ {
			_, _ = s.uploadSingleBlob(ctx, baseURL, root, entry)
		}
	}()

	select {
	case <-raceDone:
		close(stopSwap)
		swapWG.Wait()
	case <-time.After(2 * time.Second):
		close(stopSwap)
		swapWG.Wait()
		if w, err := os.OpenFile(targetPath, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			_ = w.Close()
		}
		t.Fatalf("uploadSingleBlob deadlocked on FIFO swapped between Lstat and Open")
	}
}

func TestSyncerUsesNoHostPathOSCallsInsideWorkspace(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "syncer.go", nil, 0)
	if err != nil {
		t.Fatalf("parse syncer.go: %v", err)
	}
	// Functions operating exclusively on the 0700 control stateDir (never workspace paths).
	stateOnlyFuncs := map[string]bool{
		"loadState": true,
		"saveState": true,
	}
	forbiddenWorkspaceCalls := map[string]bool{
		"Chmod":     true,
		"Chtimes":   true,
		"Rename":    true,
		"RemoveAll": true,
		"Remove":    true,
		"Symlink":   true,
		"Link":      true,
		"Lstat":     true,
		"Stat":      true,
		"Readlink":  true,
		"Open":      true,
		"OpenFile":  true,
		"Create":    true,
		"WriteFile": true,
		"ReadFile":  true,
	}
	var violations []string
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		if stateOnlyFuncs[fn.Name.Name] {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			ident, ok := sel.X.(*ast.Ident)
			if !ok {
				return true
			}
			if ident.Name == "os" && forbiddenWorkspaceCalls[sel.Sel.Name] {
				pos := fset.Position(call.Pos())
				violations = append(violations, fmt.Sprintf("%s (%s): os.%s", pos.String(), fn.Name.Name, sel.Sel.Name))
			}
			if ident.Name == "root" && sel.Sel.Name == "Open" {
				pos := fset.Position(call.Pos())
				violations = append(violations, fmt.Sprintf("%s (%s): root.Open (must use safefs.OpenRegularNoBlock)", pos.String(), fn.Name.Name))
			}
			return true
		})
	}
	if len(violations) > 0 {
		t.Fatalf("found forbidden host-path os.* calls on workspace paths in syncer.go:\n%s", strings.Join(violations, "\n"))
	}
}

func TestHydrateRootContainedOperationsAndSymlinkParentRejection(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)

	// Outside directory simulating UID 1002's 0700 control directory.
	outsideDir := t.TempDir()
	outsideSecret := filepath.Join(outsideDir, "control-secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("do-not-delete"), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}

	ws := t.TempDir()
	// Create a conflicting directory at "conflict" containing a symlink pointing to outsideDir.
	conflictDir := filepath.Join(ws, "conflict")
	if err := os.MkdirAll(conflictDir, 0o755); err != nil {
		t.Fatalf("mkdir conflict: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(conflictDir, "link-to-outside")); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	// Pre-populate a matching file with wrong mode to exercise matchLocalFile fchmod path.
	matchedBytes := []byte("#!/bin/sh\necho hi\n")
	if err := os.MkdirAll(filepath.Join(ws, "bin"), 0o755); err != nil {
		t.Fatalf("mkdir bin: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "bin/tool.sh"), matchedBytes, 0o644); err != nil {
		t.Fatalf("write tool.sh: %v", err)
	}

	mock.seedRef(DefaultRef, "c-root-safe", map[string][]byte{
		"conflict":    []byte("now-a-regular-file"),
		"bin/tool.sh": matchedBytes,
	}, map[string]uint32{
		"conflict":    0o644,
		"bin/tool.sh": 0o755,
	})

	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	res, err := s.Hydrate(ctx, HydrateRequest{Ref: DefaultRef, TargetDir: ws})
	if err != nil {
		t.Fatalf("Hydrate failed: %v", err)
	}
	if res.SkippedFiles != 1 || res.DownloadedFiles != 1 {
		t.Fatalf("unexpected hydrate stats: %+v", res)
	}
	// Outside secret MUST be completely untouched.
	gotSecret, err := os.ReadFile(outsideSecret)
	if err != nil || string(gotSecret) != "do-not-delete" {
		t.Fatalf("outside secret was mutated/deleted! got=%q err=%v", gotSecret, err)
	}
	// Matched file mode must have been updated to the manifest's 0755 without re-downloading.
	toolInfo, err := os.Lstat(filepath.Join(ws, "bin/tool.sh"))
	if err != nil || toolInfo.Mode().Perm() != 0o755 {
		t.Fatalf("bin/tool.sh mode = %04o (err=%v), want 0755", toolInfo.Mode().Perm(), err)
	}
	// Conflicting directory was replaced by regular file.
	gotConflict, err := os.ReadFile(filepath.Join(ws, "conflict"))
	if err != nil || string(gotConflict) != "now-a-regular-file" {
		t.Fatalf("conflict = %q (err=%v), want now-a-regular-file", gotConflict, err)
	}

	// Verify verifyNoSymlinkParents rejects a symlinked parent directory pointing outside root.
	ws2 := t.TempDir()
	if err := os.Symlink(outsideDir, filepath.Join(ws2, "escape-parent")); err != nil {
		t.Fatalf("symlink parent: %v", err)
	}
	root2, err := os.OpenRoot(ws2)
	if err != nil {
		t.Fatalf("OpenRoot: %v", err)
	}
	defer root2.Close()
	if err := verifyNoSymlinkParents(root2, "escape-parent/control-secret.txt"); err == nil {
		t.Fatalf("expected verifyNoSymlinkParents to reject symlink parent")
	}
	// Also verify root.Rename refuses to rename across an external symlink parent.
	if err := os.WriteFile(filepath.Join(ws2, "tmp.txt"), []byte("x"), 0o644); err != nil {
		t.Fatalf("write tmp.txt: %v", err)
	}
	if err := root2.Rename("tmp.txt", "escape-parent/pwned.txt"); err == nil {
		t.Fatalf("expected root.Rename to refuse escaping through symlink parent")
	}
	if _, statErr := os.Lstat(filepath.Join(outsideDir, "pwned.txt")); !os.IsNotExist(statErr) {
		t.Fatalf("pwned.txt was created in outsideDir!")
	}
}

func TestHydrateRestoresExactModesAndCommitsThem(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)

	prevUmask := syscall.Umask(0o022)
	t.Cleanup(func() { syscall.Umask(prevUmask) })

	mock.seedRef(DefaultRef, "c-perms", map[string][]byte{
		"src/app.ts":      []byte("export const a = 1;\n"),
		"src/git-reg.txt": []byte("from git mode\n"),
		"bin/run.sh":      []byte("#!/bin/sh\necho ok\n"),
		"bin/git-exec.sh": []byte("#!/bin/sh\necho git\n"),
		"readonly.txt":    []byte("immutable\n"),
		"private.txt":     []byte("mine\n"),
	}, map[string]uint32{
		"src/app.ts":      0o644,
		"src/git-reg.txt": 0o100664,
		"bin/run.sh":      0o755,
		"bin/git-exec.sh": 0o100775,
		"readonly.txt":    0o100444,
		"private.txt":     0o100600,
	})

	ws := t.TempDir()
	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := s.Hydrate(ctx, HydrateRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
		t.Fatalf("Hydrate failed: %v", err)
	}

	// Directories the tree does not name get 0755 whatever the umask.
	for _, dir := range []string{"src", "bin"} {
		info, err := os.Lstat(filepath.Join(ws, dir))
		if err != nil {
			t.Fatalf("lstat dir %s: %v", dir, err)
		}
		if info.Mode().Perm() != 0o755 {
			t.Fatalf("dir %s mode = %04o, want 0755", dir, info.Mode().Perm())
		}
	}

	// Files get exactly the permissions the tree names; a mode without type bits is a regular file.
	wantFileModes := map[string]os.FileMode{
		"src/app.ts":      0o644,
		"src/git-reg.txt": 0o664,
		"bin/run.sh":      0o755,
		"bin/git-exec.sh": 0o775,
		"readonly.txt":    0o444,
		"private.txt":     0o600,
	}
	for rel, want := range wantFileModes {
		info, err := os.Lstat(filepath.Join(ws, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("lstat %s: %v", rel, err)
		}
		if info.Mode().Perm() != want {
			t.Fatalf("%s mode = %04o, want %04o", rel, info.Mode().Perm(), want)
		}
	}

	// Unchanged commit immediately after hydrate must report 0 hashed files; the legacy
	// modes without type bits are rewritten with them.
	cleanCommit, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws})
	if err != nil {
		t.Fatalf("clean Commit failed: %v", err)
	}
	if cleanCommit.HashedFiles != 0 {
		t.Fatalf("expected no hashing after hydrate, got %+v", cleanCommit)
	}

	if err := os.Chmod(filepath.Join(ws, "src/app.ts"), 0o640); err != nil {
		t.Fatalf("chmod app.ts: %v", err)
	}
	if _, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
		t.Fatalf("edit Commit failed: %v", err)
	}
	gotCommittedModes := make(map[string]uint32, len(mock.lastCommitReq.Entries))
	for _, entry := range mock.lastCommitReq.Entries {
		gotCommittedModes[entry.Path] = entry.Mode
	}
	wantCommitted := map[string]uint32{
		"src/app.ts":      0o100640,
		"src/git-reg.txt": 0o100664,
		"bin/run.sh":      0o100755,
		"bin/git-exec.sh": 0o100775,
		"readonly.txt":    0o100444,
		"private.txt":     0o100600,
	}
	for rel, want := range wantCommitted {
		if gotCommittedModes[rel] != want {
			t.Fatalf("committed %s mode = %o, want %o", rel, gotCommittedModes[rel], want)
		}
	}
}

type treeNode struct {
	kind   string
	perm   os.FileMode
	data   string
	target string
}

// snapshotTree describes every path under dir except excluded dependency directories.
func snapshotTree(t *testing.T, dir string) map[string]treeNode {
	t.Helper()
	out := make(map[string]treeNode)
	err := filepath.WalkDir(dir, func(full string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, full)
		if rel == "." {
			return nil
		}
		if d.IsDir() && d.Name() == "node_modules" {
			return filepath.SkipDir
		}
		info, err := os.Lstat(full)
		if err != nil {
			return err
		}
		switch {
		case info.Mode()&os.ModeSymlink != 0:
			target, err := os.Readlink(full)
			if err != nil {
				return err
			}
			out[filepath.ToSlash(rel)] = treeNode{kind: "link", target: target}
		case info.IsDir():
			out[filepath.ToSlash(rel)] = treeNode{kind: "dir", perm: info.Mode().Perm()}
		default:
			data, err := os.ReadFile(full)
			if err != nil {
				return err
			}
			out[filepath.ToSlash(rel)] = treeNode{kind: "file", perm: info.Mode().Perm(), data: string(data)}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("snapshot %s: %v", dir, err)
	}
	return out
}

func TestCommitThenHydrateRoundTripsModesLinksAndEmptyDirs(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)
	prevUmask := syscall.Umask(0o022)
	t.Cleanup(func() { syscall.Umask(prevUmask) })

	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("outside the workspace"), 0o600); err != nil {
		t.Fatalf("write outside: %v", err)
	}

	src := t.TempDir()
	write := func(rel string, data string, perm os.FileMode) {
		t.Helper()
		full := filepath.Join(src, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(data), perm); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
		if err := os.Chmod(full, perm); err != nil {
			t.Fatalf("chmod %s: %v", rel, err)
		}
	}
	link := func(target, rel string) {
		t.Helper()
		if err := os.Symlink(target, filepath.Join(src, filepath.FromSlash(rel))); err != nil {
			t.Fatalf("symlink %s: %v", rel, err)
		}
	}
	mkdir := func(rel string, perm os.FileMode) {
		t.Helper()
		full := filepath.Join(src, filepath.FromSlash(rel))
		if err := os.MkdirAll(full, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.Chmod(full, perm); err != nil {
			t.Fatalf("chmod %s: %v", rel, err)
		}
	}
	write("README.md", "# hello\n", 0o644)
	write("bin/run.sh", "#!/bin/sh\necho run\n", 0o755)
	write("bin/shared.sh", "#!/bin/sh\necho shared\n", 0o775)
	write("config/readonly.json", "{}\n", 0o444)
	write("config/private.key", "key\n", 0o600)
	write("same.txt", "# hello\n", 0o640)
	link("README.md", "readme-link")
	link("../config/private.key", "bin/key-link")
	link(outside, "outside-link")
	link("does/not/exist", "dangling")
	link("bin", "bin-link")
	mkdir("only-links", 0o755)
	link("../README.md", "only-links/readme")
	mkdir("empty", 0o755)
	mkdir("nested/empty/deep", 0o755)
	mkdir("locked", 0o700)
	write("locked/inside.txt", "inside\n", 0o644)
	mkdir("shared-dir", 0o775)
	write("shared-dir/a.txt", "a\n", 0o644)
	mkdir("pkg", 0o755)
	write("pkg/node_modules/dep/index.js", "module.exports = 1\n", 0o644)
	want := snapshotTree(t, src)

	s1 := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := s1.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: src}); err != nil {
		t.Fatalf("Commit failed: %v", err)
	}
	modes := make(map[string]uint32)
	for _, entry := range mock.lastCommitReq.Entries {
		modes[entry.Path] = entry.Mode
	}
	for rel, mode := range map[string]uint32{
		"readme-link":       scanner.ModeSymlink,
		"empty":             scanner.ModeDir | 0o755,
		"nested/empty/deep": scanner.ModeDir | 0o755,
		"locked":            scanner.ModeDir | 0o700,
		"shared-dir":        scanner.ModeDir | 0o775,
		"pkg":               scanner.ModeDir | 0o755,
		"bin/shared.sh":     scanner.ModeRegular | 0o775,
	} {
		if modes[rel] != mode {
			t.Fatalf("committed %s mode = %o, want %o", rel, modes[rel], mode)
		}
	}
	for _, implied := range []string{"nested", "nested/empty", "bin", "config"} {
		if _, ok := modes[implied]; ok {
			t.Fatalf("directory %s holds entries and must not be saved on its own", implied)
		}
	}
	if blob := mock.blobs[scanner.SHA256Hex([]byte(outside))]; string(blob) != outside {
		t.Fatalf("outside-link must be saved as its target, got %q", blob)
	}

	dst := t.TempDir()
	s2 := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := s2.Hydrate(ctx, HydrateRequest{Ref: DefaultRef, TargetDir: dst}); err != nil {
		t.Fatalf("Hydrate failed: %v", err)
	}
	got := snapshotTree(t, dst)
	delete(want, "pkg/node_modules")
	for rel, node := range want {
		if got[rel] != node {
			t.Fatalf("%s restored as %+v, want %+v", rel, got[rel], node)
		}
	}
	for rel := range got {
		if _, ok := want[rel]; !ok {
			t.Fatalf("unexpected restored path %s", rel)
		}
	}

	again, err := s2.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: dst})
	if err != nil {
		t.Fatalf("clean Commit failed: %v", err)
	}
	if again.ChangedFiles != 0 || again.DeletedFiles != 0 || again.HashedFiles != 0 {
		t.Fatalf("expected a clean commit after hydrate, got %+v", again)
	}

	// Re-pointing a link and emptying a directory are changes.
	if err := os.Remove(filepath.Join(dst, "readme-link")); err != nil {
		t.Fatalf("remove link: %v", err)
	}
	if err := os.Symlink("same.txt", filepath.Join(dst, "readme-link")); err != nil {
		t.Fatalf("relink: %v", err)
	}
	if err := os.Remove(filepath.Join(dst, "shared-dir/a.txt")); err != nil {
		t.Fatalf("remove a.txt: %v", err)
	}
	changed, err := s2.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: dst})
	if err != nil {
		t.Fatalf("change Commit failed: %v", err)
	}
	if changed.ChangedFiles != 1 || changed.DeletedFiles != 1 {
		t.Fatalf("expected the link changed and a.txt deleted, got %+v", changed)
	}
}

func TestHydrateRefusesEntriesBeneathLinksAndReplacesWhatIsInTheWay(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)
	outsideDir := t.TempDir()

	target := []byte(outsideDir)
	mock.mu.Lock()
	mock.blobs[scanner.SHA256Hex(target)] = target
	mock.blobs[scanner.SHA256Hex([]byte("pwned"))] = []byte("pwned")
	mock.refs[DefaultRef] = TreeManifest{Ref: DefaultRef, CommitID: "c-escape", Entries: []TreeEntry{
		{Path: "escape", SHA256: scanner.SHA256Hex(target), Size: int64(len(target)), Mode: scanner.ModeSymlink},
		{Path: "escape/pwned.txt", SHA256: scanner.SHA256Hex([]byte("pwned")), Size: 5, Mode: scanner.ModeRegular | 0o644},
	}}
	mock.mu.Unlock()

	ws := t.TempDir()
	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := s.Hydrate(ctx, HydrateRequest{Ref: DefaultRef, TargetDir: ws}); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("expected ErrInvalidRequest for an entry beneath a link, got %v", err)
	}
	if _, err := os.Lstat(filepath.Join(outsideDir, "pwned.txt")); !os.IsNotExist(err) {
		t.Fatalf("hydrate wrote through a link outside the workspace")
	}

	mock.mu.Lock()
	mock.refs[DefaultRef] = TreeManifest{Ref: DefaultRef, CommitID: "c-kinds", Entries: []TreeEntry{
		{Path: "was-dir", SHA256: scanner.SHA256Hex(target), Size: int64(len(target)), Mode: scanner.ModeSymlink},
		{Path: "was-file", SHA256: scanner.EmptySHA256, Mode: scanner.ModeDir | 0o750},
		{Path: "bad-mode", SHA256: scanner.EmptySHA256, Mode: 0o010644},
	}}
	mock.mu.Unlock()
	if _, err := s.Hydrate(ctx, HydrateRequest{Ref: DefaultRef, TargetDir: ws}); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("expected ErrInvalidRequest for a FIFO mode, got %v", err)
	}

	mock.mu.Lock()
	manifest := mock.refs[DefaultRef]
	manifest.Entries = manifest.Entries[:2]
	mock.refs[DefaultRef] = manifest
	mock.mu.Unlock()
	if err := os.MkdirAll(filepath.Join(ws, "was-dir/sub"), 0o755); err != nil {
		t.Fatalf("mkdir was-dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "was-dir/sub/node_modules"), []byte("x"), 0o644); err != nil {
		t.Fatalf("write was-dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "was-file"), []byte("file"), 0o644); err != nil {
		t.Fatalf("write was-file: %v", err)
	}
	if _, err := s.Hydrate(ctx, HydrateRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
		t.Fatalf("Hydrate failed: %v", err)
	}
	if got, err := os.Readlink(filepath.Join(ws, "was-dir")); err != nil || got != outsideDir {
		t.Fatalf("was-dir = %q (err=%v), want a link to %q", got, err, outsideDir)
	}
	if info, err := os.Lstat(filepath.Join(ws, "was-file")); err != nil || !info.IsDir() || info.Mode().Perm() != 0o750 {
		t.Fatalf("was-file = %v (err=%v), want a 0750 directory", info, err)
	}
	if entries, _ := os.ReadDir(outsideDir); len(entries) != 0 {
		t.Fatalf("hydrate touched the link's target: %v", entries)
	}
}

func TestCommitSavesNestedGitDirectoriesWithoutFollowingLinks(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)
	prevUmask := syscall.Umask(0o022)
	t.Cleanup(func() { syscall.Umask(prevUmask) })

	outsideDir := t.TempDir()
	secret := "secret outside the workspace"
	if err := os.WriteFile(filepath.Join(outsideDir, "HEAD"), []byte(secret), 0o644); err != nil {
		t.Fatalf("write outside: %v", err)
	}

	src := t.TempDir()
	files := map[string]struct {
		data string
		perm os.FileMode
	}{
		"repo/README.md":                 {"# repo\n", 0o644},
		"repo/.git/HEAD":                 {"ref: refs/heads/main\n", 0o644},
		"repo/.git/config":               {"[core]\n\tbare = false\n", 0o644},
		"repo/.git/refs/heads/main":      {"0123456789abcdef0123456789abcdef01234567\n", 0o644},
		"repo/.git/objects/01/23456789":  {"compressed object", 0o444},
		"repo/.git/hooks/pre-commit":     {"#!/bin/sh\nexit 0\n", 0o755},
		"repo/sub/.git":                  {"gitdir: ../.git/modules/sub\n", 0o644},
		"repo/.git/modules/sub/HEAD":     {"ref: refs/heads/main\n", 0o644},
		"repo/.git/modules/sub/packed":   {"packed-refs\n", 0o644},
		"repo/.git/modules/sub/info/ext": {"x\n", 0o644},
		// Named like dependency directories, which are left out only outside .git.
		"repo/.git/refs/heads/target/fix":      {"89abcdef0123456789abcdef0123456789abcdef\n", 0o644},
		"repo/.git/logs/refs/heads/target/fix": {"created\n", 0o644},
		"repo/.git/modules/.next/HEAD":         {"ref: refs/heads/main\n", 0o644},
	}
	for rel, f := range files {
		full := filepath.Join(src, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(f.data), f.perm); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	for _, dir := range []string{"repo/.git/refs/tags", "repo/.git/objects/info", "repo/.git/branches"} {
		if err := os.MkdirAll(filepath.Join(src, filepath.FromSlash(dir)), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	if err := os.MkdirAll(filepath.Join(src, "linked"), 0o755); err != nil {
		t.Fatalf("mkdir linked: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(src, "linked/.git")); err != nil {
		t.Fatalf("symlink .git: %v", err)
	}
	want := snapshotTree(t, src)

	s1 := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := s1.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: src}); err != nil {
		t.Fatalf("Commit failed: %v", err)
	}
	modes := make(map[string]uint32)
	for _, entry := range mock.lastCommitReq.Entries {
		modes[entry.Path] = entry.Mode
	}
	if modes["repo/.git/refs/tags"] != scanner.ModeDir|0o755 || modes["repo/.git/objects/01/23456789"] != scanner.ModeRegular|0o444 {
		t.Fatalf("the repository's .git was not saved whole: %v", modes)
	}
	if modes["linked/.git"] != scanner.ModeSymlink {
		t.Fatalf("a linked .git must be saved as a link, got %o", modes["linked/.git"])
	}
	if _, ok := modes["linked/.git/HEAD"]; ok {
		t.Fatalf("the scanner followed a linked .git out of the workspace")
	}
	mock.mu.Lock()
	for sha, blob := range mock.blobs {
		if string(blob) == secret {
			t.Fatalf("blob %s holds a file from outside the workspace", sha)
		}
	}
	mock.mu.Unlock()

	dst := t.TempDir()
	// An older image left this branch out of its save, so this machine alone has it.
	unsaved := filepath.Join(dst, "repo/.git/refs/heads/target/unsaved")
	if err := os.MkdirAll(filepath.Dir(unsaved), 0o755); err != nil {
		t.Fatalf("mkdir unsaved branch: %v", err)
	}
	if err := os.WriteFile(unsaved, []byte("unsaved\n"), 0o644); err != nil {
		t.Fatalf("write unsaved branch: %v", err)
	}
	s2 := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := s2.Hydrate(ctx, HydrateRequest{Ref: DefaultRef, TargetDir: dst}); err != nil {
		t.Fatalf("Hydrate failed: %v", err)
	}
	if data, err := os.ReadFile(unsaved); err != nil || string(data) != "unsaved\n" {
		t.Fatalf("the restore took the unsaved branch away: %q, %v", data, err)
	}
	if err := os.Remove(unsaved); err != nil {
		t.Fatalf("remove unsaved branch: %v", err)
	}
	got := snapshotTree(t, dst)
	if len(got) != len(want) {
		t.Fatalf("restored %d paths, want %d", len(got), len(want))
	}
	for rel, node := range want {
		if got[rel] != node {
			t.Fatalf("%s restored as %+v, want %+v", rel, got[rel], node)
		}
	}
	if entries, _ := os.ReadDir(outsideDir); len(entries) != 1 {
		t.Fatalf("hydrate touched the linked .git's target: %v", entries)
	}
}

func TestCommitRefusesWorkspaceOverStorageLimitsBeforeUploading(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "small.txt"), []byte("small"), 0o644); err != nil {
		t.Fatalf("write small: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "big.pack"), []byte("0123456789"), 0o644); err != nil {
		t.Fatalf("write big: %v", err)
	}

	tight := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL, MaxBlobBytes: 9})
	_, err := tight.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws})
	if !errors.Is(err, ErrTooLarge) || !strings.Contains(err.Error(), `"big.pack" is 10 bytes`) {
		t.Fatalf("expected ErrTooLarge naming big.pack, got %v", err)
	}

	narrow := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL, MaxCommitBytes: 64})
	if _, err := narrow.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("expected ErrTooLarge for a commit over the limit, got %v", err)
	}

	mock.mu.Lock()
	puts := len(mock.blobPuts)
	commits := mock.commitSeq
	mock.mu.Unlock()
	if puts != 0 || commits != 0 {
		t.Fatalf("a refused workspace uploaded %d blobs and %d commits", puts, commits)
	}

	roomy := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := roomy.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
		t.Fatalf("Commit within limits failed: %v", err)
	}
}

// put writes a file of the workspace ws, and the directories above it.
func put(t *testing.T, ws, rel, data string) {
	t.Helper()
	full := filepath.Join(ws, rel)
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
}

// trackDependencies has Git track node_modules in ws, and leaves only the index of the repository, so
// that no other file of Git counts. It returns the size of the index.
func trackDependencies(t *testing.T, ws string) int {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	for _, args := range [][]string{{"init", "-q"}, {"add", "node_modules"}} {
		if out, err := exec.Command("git", append([]string{"-C", ws}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	index, err := os.ReadFile(filepath.Join(ws, ".git/index"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(ws, ".git")); err != nil {
		t.Fatal(err)
	}
	put(t, ws, ".git/index", string(index))
	return len(index)
}

// refuseDependencies is the storage of mock, which finds each commit with node_modules too large.
func refuseDependencies(t *testing.T, mock *mockRepoLineageServer) string {
	t.Helper()
	refusing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/commits" {
			body, _ := io.ReadAll(r.Body)
			if bytes.Contains(body, []byte("node_modules")) {
				http.Error(w, "Tree too large", http.StatusRequestEntityTooLarge)
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(body))
		}
		mock.handle(w, r)
	}))
	t.Cleanup(refusing.Close)
	return refusing.URL
}

// savedFiles are the files in the last commit, but for the index of Git.
func savedFiles(mock *mockRepoLineageServer) []string {
	var saved []string
	for _, entry := range mock.refs[DefaultRef].Entries {
		if entry.Path != ".git/index" && scanner.EntryType(entry.Mode) == scanner.ModeRegular {
			saved = append(saved, entry.Path)
		}
	}
	slices.Sort(saved)
	return saved
}

func TestCommitLeavesTrackedDependenciesOutWhenTheyDoNotFit(t *testing.T) {
	ctx := context.Background()
	for name, tc := range map[string]struct {
		limits  Config
		refuses bool
		want    []string
	}{
		"within the limits": {want: []string{"main.js", "node_modules/a.js", "node_modules/big.js", "node_modules/b/c.js"}},
		"a file over the file limit": {
			limits: Config{MaxBlobBytes: 200},
			want:   []string{"main.js", "node_modules/a.js", "node_modules/b/c.js"},
		},
		"a commit over the limit":         {limits: Config{MaxCommitBytes: 400}, want: []string{"main.js"}},
		"a tree that the storage refuses": {refuses: true, want: []string{"main.js"}},
	} {
		t.Run(name, func(t *testing.T) {
			mock := newMockRepoLineageServer(t)
			storage := mock.server.URL
			if tc.refuses {
				storage = refuseDependencies(t, mock)
			}
			ws := t.TempDir()
			write := func(rel, data string) {
				t.Helper()
				put(t, ws, rel, data)
			}
			write("main.js", "one")
			write("node_modules/a.js", "a")
			write("node_modules/b/c.js", "c")
			write("node_modules/big.js", strings.Repeat("x", 300))
			indexBytes := trackDependencies(t, ws)
			if tc.limits.MaxBlobBytes > 0 {
				tc.limits.MaxBlobBytes = int64(indexBytes)
				write("node_modules/big.js", strings.Repeat("x", indexBytes+1))
			}
			tc.limits.RepoEndpoint = storage
			tc.limits.StateDir = filepath.Join(t.TempDir(), "state")
			s := New(tc.limits)
			for _, data := range []string{"one", "two, which is longer"} {
				write("main.js", data)
				if _, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
					t.Fatalf("Commit with main.js = %q: %v", data, err)
				}
				slices.Sort(tc.want)
				if saved := savedFiles(mock); !slices.Equal(saved, tc.want) {
					t.Fatalf("saved %q, want %q", saved, tc.want)
				}
			}
		})
	}
}

func TestCommitTakesAllTrackedDependenciesUpToALimitOrNone(t *testing.T) {
	ctx := context.Background()
	dependency := func(i int) string { return fmt.Sprintf("node_modules/%04d.js", i) }
	for name, tc := range map[string]struct {
		files int
		limit int64
	}{
		"files": {files: maxTrackedFiles + 1},
		"bytes": {files: 3, limit: 800},
	} {
		t.Run(name, func(t *testing.T) {
			mock := newMockRepoLineageServer(t)
			ws := t.TempDir()
			put(t, ws, "main.js", "main")
			for i := range tc.files {
				put(t, ws, dependency(i), fmt.Sprintf("%300d", i))
			}
			trackDependencies(t, ws)
			s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL, MaxBlobBytes: tc.limit})
			response, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws})
			if err != nil {
				t.Fatal(err)
			}
			if saved := savedFiles(mock); !slices.Equal(saved, []string{"main.js"}) {
				t.Fatalf("saved %d files, want only main.js", len(saved))
			}
			if response.HashedFiles != 2 || len(mock.blobPuts) != 2 {
				t.Fatalf("hashed %d files and sent %d, want main.js and the index", response.HashedFiles, len(mock.blobPuts))
			}

			// One file less, and all that are left are saved.
			if err := os.Remove(filepath.Join(ws, dependency(0))); err != nil {
				t.Fatal(err)
			}
			if _, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
				t.Fatal(err)
			}
			if saved := savedFiles(mock); len(saved) != tc.files {
				t.Fatalf("saved %d files, want %d", len(saved), tc.files)
			}
		})
	}
}

func TestCommitTriesAgainOnceForAChangedFileAndOnceWithoutTrackedDependencies(t *testing.T) {
	ctx := context.Background()
	for name, tc := range map[string]struct {
		limits  Config
		refuses bool
		checks  int
	}{
		"too large first, then changed": {limits: Config{MaxCommitBytes: 400}, checks: 2},
		"changed first, then too large": {refuses: true, checks: 3},
	} {
		t.Run(name, func(t *testing.T) {
			mock := newMockRepoLineageServer(t)
			ws := t.TempDir()
			put(t, ws, "main.js", "one")
			for _, file := range []string{"a.js", "b.js", "c.js"} {
				put(t, ws, "node_modules/"+file, file)
			}
			trackDependencies(t, ws)
			mock.onBlobsCheck = func(check int) {
				if check == 1 {
					put(t, ws, "main.js", "two")
				}
			}
			tc.limits.RepoEndpoint = mock.server.URL
			if tc.refuses {
				tc.limits.RepoEndpoint = refuseDependencies(t, mock)
			}
			tc.limits.StateDir = filepath.Join(t.TempDir(), "state")
			if _, err := New(tc.limits).Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
				t.Fatal(err)
			}
			if saved := savedFiles(mock); !slices.Equal(saved, []string{"main.js"}) {
				t.Fatalf("saved %q, want main.js", saved)
			}
			for _, entry := range mock.refs[DefaultRef].Entries {
				if entry.Path == "main.js" && string(mock.blobs[entry.SHA256]) != "two" {
					t.Errorf("main.js was saved as %q, want what it was at the second scan", mock.blobs[entry.SHA256])
				}
			}
			if mock.blobChecks != tc.checks {
				t.Errorf("blob checks = %d, want %d", mock.blobChecks, tc.checks)
			}
		})
	}
}

func TestCommitChecksMoreBlobsThanOneRequestTakesInBatches(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)
	ws := t.TempDir()
	const files = 25_000
	for i := range files {
		if err := os.WriteFile(filepath.Join(ws, fmt.Sprintf("f%d.txt", i)), []byte(fmt.Sprintf("file%d\n", i)), 0o644); err != nil {
			t.Fatalf("write f%d: %v", i, err)
		}
	}

	syncer := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := syncer.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
		t.Fatalf("Commit of %d files failed: %v", files, err)
	}

	mock.mu.Lock()
	defer mock.mu.Unlock()
	if len(mock.blobPuts) != files || mock.blobChecks != 3 {
		t.Fatalf("expected %d blobs uploaded after 3 checks, got %d after %d", files, len(mock.blobPuts), mock.blobChecks)
	}
	if got := len(mock.refs[DefaultRef].Entries); got != files {
		t.Fatalf("expected the commit to hold %d files, got %d", files, got)
	}
}

func TestRootsSaveAndRestoreSeveralDirectoriesInOneTree(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)
	prevUmask := syscall.Umask(0o022)
	t.Cleanup(func() { syscall.Umask(prevUmask) })

	layout := func(base string) (string, string) {
		ws := filepath.Join(base, "workspace")
		outputs := filepath.Join(base, "mnt", "session", "outputs")
		for _, dir := range []string{ws, outputs} {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatalf("mkdir %s: %v", dir, err)
			}
		}
		return ws, outputs
	}
	srcBase := t.TempDir()
	ws, outputs := layout(srcBase)
	write := func(full, data string, perm os.FileMode) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(full, []byte(data), perm); err != nil {
			t.Fatalf("write %s: %v", full, err)
		}
	}
	write(filepath.Join(ws, "src/app.ts"), "export {}\n", 0o644)
	write(filepath.Join(ws, "node_modules/dep/index.js"), "dep\n", 0o644)
	write(filepath.Join(outputs, "report.md"), "# report\n", 0o644)
	write(filepath.Join(outputs, "node_modules/kept.js"), "outputs are saved whole\n", 0o644)
	write(filepath.Join(outputs, "bin/run.sh"), "#!/bin/sh\n", 0o755)
	if err := os.Symlink("report.md", filepath.Join(outputs, "latest")); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(outputs, "empty"), 0o755); err != nil {
		t.Fatalf("mkdir empty: %v", err)
	}
	roots := []string{ws, outputs}

	s1 := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := s1.Commit(ctx, CommitRequest{Ref: DefaultRef, Roots: roots}); err != nil {
		t.Fatalf("Commit failed: %v", err)
	}
	wsPrefix := strings.TrimPrefix(ws, "/")
	outPrefix := strings.TrimPrefix(outputs, "/")
	paths := make(map[string]uint32)
	for _, entry := range mock.lastCommitReq.Entries {
		paths[entry.Path] = entry.Mode
	}
	for rel, mode := range map[string]uint32{
		wsPrefix:                            scanner.ModeDir | 0o755,
		outPrefix:                           scanner.ModeDir | 0o755,
		wsPrefix + "/src/app.ts":            scanner.ModeRegular | 0o644,
		outPrefix + "/report.md":            scanner.ModeRegular | 0o644,
		outPrefix + "/node_modules/kept.js": scanner.ModeRegular | 0o644,
		outPrefix + "/latest":               scanner.ModeSymlink,
		outPrefix + "/empty":                scanner.ModeDir | 0o755,
	} {
		if paths[rel] != mode {
			t.Fatalf("committed %s mode = %o, want %o (entries %v)", rel, paths[rel], mode, paths)
		}
	}
	if _, ok := paths[wsPrefix+"/node_modules/dep/index.js"]; ok {
		t.Fatalf("the first root's dependency directories are left to the dependency cache")
	}

	again, err := s1.Commit(ctx, CommitRequest{Ref: DefaultRef, Roots: roots})
	if err != nil {
		t.Fatalf("clean Commit failed: %v", err)
	}
	if again.ChangedFiles != 0 || again.HashedFiles != 0 {
		t.Fatalf("expected a clean commit, got %+v", again)
	}

	// Restore into another layout: the roots are named by path, so use the same absolute paths
	// after moving the source away.
	wantWS := snapshotTree(t, ws)
	wantOut := snapshotTree(t, outputs)
	delete(wantWS, "node_modules/dep")
	delete(wantWS, "node_modules/dep/index.js")
	delete(wantWS, "node_modules")
	if err := os.RemoveAll(ws); err != nil {
		t.Fatalf("remove ws: %v", err)
	}
	if err := os.RemoveAll(outputs); err != nil {
		t.Fatalf("remove outputs: %v", err)
	}
	s2 := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	res, err := s2.Hydrate(ctx, HydrateRequest{Ref: DefaultRef, Roots: roots})
	if err != nil {
		t.Fatalf("Hydrate failed: %v", err)
	}
	if res.TargetDir != ws {
		t.Fatalf("TargetDir = %q, want %q", res.TargetDir, ws)
	}
	for _, check := range []struct {
		dir  string
		want map[string]treeNode
	}{{ws, wantWS}, {outputs, wantOut}} {
		got := snapshotTree(t, check.dir)
		if len(got) != len(check.want) {
			t.Fatalf("%s restored %v, want %v", check.dir, got, check.want)
		}
		for rel, node := range check.want {
			if got[rel] != node {
				t.Fatalf("%s/%s restored as %+v, want %+v", check.dir, rel, got[rel], node)
			}
		}
	}
	clean, err := s2.Commit(ctx, CommitRequest{Ref: DefaultRef, Roots: roots})
	if err != nil {
		t.Fatalf("Commit after hydrate failed: %v", err)
	}
	if clean.ChangedFiles != 0 || clean.HashedFiles != 0 {
		t.Fatalf("expected a clean commit after hydrate, got %+v", clean)
	}
}

func TestRootsHydrateATreeSavedWithoutThemIntoTheFirstRoot(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)
	mock.seedRef(DefaultRef, "c-legacy", map[string][]byte{
		"src/app.ts": []byte("export {}\n"),
		"README.md":  []byte("# hi\n"),
	}, nil)
	base := t.TempDir()
	ws := filepath.Join(base, "workspace")
	outputs := filepath.Join(base, "outputs")
	if err := os.MkdirAll(outputs, 0o755); err != nil {
		t.Fatalf("mkdir outputs: %v", err)
	}
	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := s.Hydrate(ctx, HydrateRequest{Ref: DefaultRef, Roots: []string{ws, outputs}}); err != nil {
		t.Fatalf("Hydrate failed: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(ws, "src/app.ts")); err != nil || string(got) != "export {}\n" {
		t.Fatalf("src/app.ts = %q (err=%v)", got, err)
	}
	committed, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, Roots: []string{ws, outputs}})
	if err != nil {
		t.Fatalf("Commit failed: %v", err)
	}
	if committed.HashedFiles != 0 {
		t.Fatalf("the hydrated files must not be hashed again, got %+v", committed)
	}
	var paths []string
	for _, entry := range mock.lastCommitReq.Entries {
		paths = append(paths, entry.Path)
	}
	wsPrefix := strings.TrimPrefix(ws, "/")
	outPrefix := strings.TrimPrefix(outputs, "/")
	want := []string{outPrefix, wsPrefix, wsPrefix + "/README.md", wsPrefix + "/src/app.ts"}
	sort.Strings(want)
	if strings.Join(paths, ",") != strings.Join(want, ",") {
		t.Fatalf("committed %v, want %v", paths, want)
	}
}

func TestRootsMustBeCleanAbsoluteAndApart(t *testing.T) {
	for _, roots := range [][]string{
		{"workspace"},
		{"/"},
		{"/workspace/../etc"},
		{"/workspace", "/workspace/outputs"},
		{"/a/b", "/a"},
		{"/a", "/a"},
	} {
		if _, _, err := resolveRoots("", roots); !errors.Is(err, ErrInvalidRequest) {
			t.Fatalf("roots %v: expected ErrInvalidRequest, got %v", roots, err)
		}
	}
	mock := newMockRepoLineageServer(t)
	content := []byte("x")
	mock.mu.Lock()
	mock.blobs[scanner.SHA256Hex(content)] = content
	mock.refs[DefaultRef] = TreeManifest{Ref: DefaultRef, CommitID: "c-stray", Entries: []TreeEntry{
		{Path: "a", SHA256: scanner.EmptySHA256, Mode: scanner.ModeDir | 0o755},
		{Path: "b", SHA256: scanner.EmptySHA256, Mode: scanner.ModeDir | 0o755},
		{Path: "elsewhere/x", SHA256: scanner.SHA256Hex(content), Size: 1, Mode: scanner.ModeRegular | 0o644},
	}}
	mock.mu.Unlock()
	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := s.Hydrate(context.Background(), HydrateRequest{Ref: DefaultRef, Roots: []string{"/a", "/b"}}); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("expected ErrInvalidRequest for an entry outside every root, got %v", err)
	}
}

func TestCommitSendsTheWholeTreeOnlyWhenItsIndexIsNotTheParentsTree(t *testing.T) {
	ctx := context.Background()
	mock := newMockRepoLineageServer(t)
	ws := t.TempDir()
	for _, name := range []string{"a.txt", "b.txt", "c.txt"} {
		if err := os.WriteFile(filepath.Join(ws, name), []byte(name), 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})

	first, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws})
	if err != nil {
		t.Fatalf("first Commit: %v", err)
	}
	if got := mock.lastCommitReq; !got.Replace || got.Parent != "" || len(got.Changes) != 3 {
		t.Fatalf("first commit replace=%v parent=%q changes=%d, want the whole tree with no parent", got.Replace, got.Parent, len(got.Changes))
	}

	if err := os.WriteFile(filepath.Join(ws, "b.txt"), []byte("changed"), 0o644); err != nil {
		t.Fatalf("edit b.txt: %v", err)
	}
	if err := os.Remove(filepath.Join(ws, "c.txt")); err != nil {
		t.Fatalf("remove c.txt: %v", err)
	}
	if _, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
		t.Fatalf("second Commit: %v", err)
	}
	got := mock.lastCommitReq
	if got.Replace || got.Parent != first.CommitID || len(got.Changes) != 2 ||
		got.Changes[0]["path"] != "b.txt" || got.Changes[1]["path"] != "c.txt" || got.Changes[1]["deleted"] != true {
		t.Fatalf("second commit replace=%v parent=%q changes=%v, want b.txt put and c.txt deleted on %s", got.Replace, got.Parent, got.Changes, first.CommitID)
	}
	if len(got.Entries) != 2 {
		t.Fatalf("second commit made %d entries, want 2", len(got.Entries))
	}

	// A parent other than the one the index lists sends the whole tree, checked against that parent.
	head := mock.refs[DefaultRef].CommitID
	if _, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws, ParentCommitID: first.CommitID}); err == nil {
		t.Fatalf("a commit on a parent that is no longer the head succeeded")
	}
	if got := mock.refs[DefaultRef].CommitID; got != head {
		t.Fatalf("a refused commit moved the ref to %s", got)
	}
}
