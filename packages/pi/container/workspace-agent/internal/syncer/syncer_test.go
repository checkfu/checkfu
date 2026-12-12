package syncer

import (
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
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/scanner"
)

type mockRepoLineageServer struct {
	server *httptest.Server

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
	if scriptInfo.Mode().Perm() != 0o775 {
		t.Fatalf("run.sh mode = %04o, want 0775", scriptInfo.Mode().Perm())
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
	for i := 0; i < 1000; i++ {
		name := fmt.Sprintf("dir-%02d/file-%03d.ts", i/50, i%50)
		files[name] = []byte(fmt.Sprintf("export const id = %d;\n", i))
	}
	mock.seedRef(DefaultRef, "commit-base", files, nil)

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
	if mock.lastCommitReq.ParentCommitID != "commit-base" {
		t.Fatalf("ParentCommitID = %q, want commit-base", mock.lastCommitReq.ParentCommitID)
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
	if mock.lastCommitReq.ParentCommitID != commitRes.CommitID {
		t.Fatalf("ParentCommitID = %q, want %q", mock.lastCommitReq.ParentCommitID, commitRes.CommitID)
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
	// Matched file mode must have been updated to group-writable 0775 without re-downloading.
	toolInfo, err := os.Lstat(filepath.Join(ws, "bin/tool.sh"))
	if err != nil || toolInfo.Mode().Perm() != 0o775 {
		t.Fatalf("bin/tool.sh mode = %04o (err=%v), want 0775", toolInfo.Mode().Perm(), err)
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

func TestHydrateGroupWritablePermissionsAndCanonicalCommitModes(t *testing.T) {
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
	}, map[string]uint32{
		"src/app.ts":      0o644,
		"src/git-reg.txt": 0o100644,
		"bin/run.sh":      0o755,
		"bin/git-exec.sh": 0o100755,
		"readonly.txt":    0o444,
	})

	ws := t.TempDir()
	s := New(Config{StateDir: filepath.Join(t.TempDir(), "state"), RepoEndpoint: mock.server.URL})
	if _, err := s.Hydrate(ctx, HydrateRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
		t.Fatalf("Hydrate failed: %v", err)
	}

	// Hydrated subdirectories must be group-writable (0775) despite process umask 0022.
	for _, dir := range []string{"src", "bin"} {
		info, err := os.Lstat(filepath.Join(ws, dir))
		if err != nil {
			t.Fatalf("lstat dir %s: %v", dir, err)
		}
		if info.Mode().Perm() != 0o775 {
			t.Fatalf("dir %s mode = %04o, want 0775", dir, info.Mode().Perm())
		}
	}

	// Hydrated regular files must be 0664, executables 0775, and explicitly read-only files 0444.
	wantFileModes := map[string]os.FileMode{
		"src/app.ts":      0o664,
		"src/git-reg.txt": 0o664,
		"bin/run.sh":      0o775,
		"bin/git-exec.sh": 0o775,
		"readonly.txt":    0o444,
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

	// Unchanged commit immediately after hydrate must report 0 hashed / 0 changed files.
	cleanCommit, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws})
	if err != nil {
		t.Fatalf("clean Commit failed: %v", err)
	}
	if cleanCommit.ChangedFiles != 0 || cleanCommit.HashedFiles != 0 {
		t.Fatalf("expected clean commit after hydrate, got %+v", cleanCommit)
	}

	// Edit a 0664 file and a 0775 executable; committed tree must record canonical 0644 / 0755 modes.
	if err := os.WriteFile(filepath.Join(ws, "src/app.ts"), []byte("export const a = 2;\n"), 0o664); err != nil {
		t.Fatalf("edit app.ts: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "bin/run.sh"), []byte("#!/bin/sh\necho v2\n"), 0o775); err != nil {
		t.Fatalf("edit run.sh: %v", err)
	}
	if _, err := s.Commit(ctx, CommitRequest{Ref: DefaultRef, TargetDir: ws}); err != nil {
		t.Fatalf("edit Commit failed: %v", err)
	}
	gotCommittedModes := make(map[string]uint32, len(mock.lastCommitReq.Entries))
	for _, entry := range mock.lastCommitReq.Entries {
		gotCommittedModes[entry.Path] = entry.Mode
	}
	if gotCommittedModes["src/app.ts"] != 0o644 {
		t.Fatalf("committed src/app.ts mode = %04o, want canonical 0644", gotCommittedModes["src/app.ts"])
	}
	if gotCommittedModes["bin/run.sh"] != 0o755 {
		t.Fatalf("committed bin/run.sh mode = %04o, want canonical 0755", gotCommittedModes["bin/run.sh"])
	}
}
