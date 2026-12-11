package depcache

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type mockPresignedR2 struct {
	server *httptest.Server

	mu      sync.Mutex
	objects map[string][]byte
	gets    map[string]int
	puts    map[string]int
}

func newMockPresignedR2(t *testing.T) *mockPresignedR2 {
	t.Helper()
	m := &mockPresignedR2{
		objects: make(map[string][]byte),
		gets:    make(map[string]int),
		puts:    make(map[string]int),
	}
	m.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.URL.Path
		switch r.Method {
		case http.MethodGet:
			m.mu.Lock()
			m.gets[key]++
			data, ok := m.objects[key]
			m.mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/gzip")
			_, _ = w.Write(data)

		case http.MethodPut:
			body, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			m.mu.Lock()
			m.puts[key]++
			m.objects[key] = body
			m.mu.Unlock()
			w.WriteHeader(http.StatusOK)

		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	t.Cleanup(m.server.Close)
	return m
}

func TestPerSessionSaveAndRestorePreservesAdHocVenvAcrossWipe(t *testing.T) {
	ctx := context.Background()
	r2 := newMockPresignedR2(t)

	// Populate a shared Environment seed with an older baseline package.
	seedWorkspace := t.TempDir()
	mustWriteFile(t, filepath.Join(seedWorkspace, ".venv/lib/baseline.py"), "baseline = True\n", 0o644)
	var seedBuf bytes.Buffer
	if _, err := PackStream(ctx, seedWorkspace, nil, &seedBuf); err != nil {
		t.Fatalf("pack seed: %v", err)
	}
	r2.mu.Lock()
	r2.objects["/env-seeds/py312-lockhash.tar.gz"] = seedBuf.Bytes()
	r2.mu.Unlock()

	// Create session workspace with an ad-hoc installed package in .venv, a relative
	// internal symlink, node_modules, tracked source files, and a .git dir (must NOT be packed).
	ws := t.TempDir()
	mustWriteFile(t, filepath.Join(ws, "main.py"), "import adhoc_pkg\n", 0o644)
	mustWriteFile(t, filepath.Join(ws, ".git/HEAD"), "ref: refs/heads/main\n", 0o644)
	mustWriteFile(t, filepath.Join(ws, ".venv/lib/adhoc_pkg.py"), "VERSION = 'ad-hoc-9.9.9'\n", 0o644)
	mustWriteFile(t, filepath.Join(ws, ".venv/lib/tool.py"), "#!/usr/bin/env python3\n", 0o755)
	if err := os.MkdirAll(filepath.Join(ws, ".venv/bin"), 0o755); err != nil {
		t.Fatalf("mkdir .venv/bin: %v", err)
	}
	if err := os.Symlink("../lib/tool.py", filepath.Join(ws, ".venv/bin/tool")); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	mustWriteFile(t, filepath.Join(ws, "node_modules/pkg/index.js"), "export const ok = true;\n", 0o644)

	sessionURL := r2.server.URL + "/session-archives/tenant-1/sess-42/deps.tar.gz?X-Amz-Signature=sig1"
	seedURL := r2.server.URL + "/env-seeds/py312-lockhash.tar.gz?X-Amz-Signature=sig2"

	client := New(nil)
	saveRes, err := client.Save(ctx, SaveRequest{
		TargetDir:         ws,
		SessionArchiveURL: sessionURL,
	})
	if err != nil {
		t.Fatalf("Save failed: %v", err)
	}
	if !saveRes.Saved || saveRes.BytesUploaded == 0 || saveRes.FilesPacked == 0 {
		t.Fatalf("unexpected SaveResponse: %+v", saveRes)
	}

	// Wipe workspace dependency directories completely (simulating container replacement).
	if err := os.RemoveAll(filepath.Join(ws, ".venv")); err != nil {
		t.Fatalf("wipe .venv: %v", err)
	}
	if err := os.RemoveAll(filepath.Join(ws, "node_modules")); err != nil {
		t.Fatalf("wipe node_modules: %v", err)
	}
	if err := os.RemoveAll(filepath.Join(ws, ".git")); err != nil {
		t.Fatalf("wipe .git: %v", err)
	}

	// Restore with BOTH session archive URL and seed URL: session archive MUST win and seed MUST NOT be fetched.
	restoreRes, err := client.Restore(ctx, RestoreRequest{
		TargetDir:         ws,
		SessionArchiveURL: sessionURL,
		SeedURL:           seedURL,
	})
	if err != nil {
		t.Fatalf("Restore failed: %v", err)
	}
	if !restoreRes.Restored || restoreRes.Source != "session" {
		t.Fatalf("unexpected RestoreResponse: %+v (want source=session)", restoreRes)
	}

	r2.mu.Lock()
	seedGets := r2.gets["/env-seeds/py312-lockhash.tar.gz"]
	r2.mu.Unlock()
	if seedGets != 0 {
		t.Fatalf("seed URL was fetched %d times even though session archive existed", seedGets)
	}

	// Verify ad-hoc .venv package, internal symlink, and node_modules survived wipe, while .git was NOT packed.
	gotAdHoc, err := os.ReadFile(filepath.Join(ws, ".venv/lib/adhoc_pkg.py"))
	if err != nil || string(gotAdHoc) != "VERSION = 'ad-hoc-9.9.9'\n" {
		t.Fatalf("restored adhoc_pkg.py = %q (err=%v)", gotAdHoc, err)
	}
	linkTarget, err := os.Readlink(filepath.Join(ws, ".venv/bin/tool"))
	if err != nil || linkTarget != "../lib/tool.py" {
		t.Fatalf("restored symlink target = %q (err=%v)", linkTarget, err)
	}
	if _, err := os.ReadFile(filepath.Join(ws, "node_modules/pkg/index.js")); err != nil {
		t.Fatalf("restored node_modules missing: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(ws, ".git/HEAD")); !os.IsNotExist(err) {
		t.Fatalf(".git should never be included in dep-cache archive")
	}
}

func TestRestoreFallsBackToReadOnlySeedOn404(t *testing.T) {
	ctx := context.Background()
	r2 := newMockPresignedR2(t)

	seedSrc := t.TempDir()
	mustWriteFile(t, filepath.Join(seedSrc, "node_modules/seeded/pkg.json"), `{"name":"seeded"}`, 0o644)
	var seedBuf bytes.Buffer
	if _, err := PackStream(ctx, seedSrc, nil, &seedBuf); err != nil {
		t.Fatalf("pack seed: %v", err)
	}
	r2.mu.Lock()
	r2.objects["/env-seeds/node24-abc.tar.gz"] = seedBuf.Bytes()
	r2.mu.Unlock()

	ws := t.TempDir()
	client := New(nil)
	res, err := client.Restore(ctx, RestoreRequest{
		TargetDir:         ws,
		SessionArchiveURL: r2.server.URL + "/session-archives/new-session/deps.tar.gz?sig=1", // 404
		SeedURL:           r2.server.URL + "/env-seeds/node24-abc.tar.gz?sig=2",
	})
	if err != nil {
		t.Fatalf("Restore fallback failed: %v", err)
	}
	if !res.Restored || res.Source != "seed" {
		t.Fatalf("RestoreResponse = %+v, want restored=true source=seed", res)
	}
	got, err := os.ReadFile(filepath.Join(ws, "node_modules/seeded/pkg.json"))
	if err != nil || string(got) != `{"name":"seeded"}` {
		t.Fatalf("restored seed file = %q (err=%v)", got, err)
	}

	// Both missing (404) -> clean cold start with restored=false, source="none".
	coldRes, err := client.Restore(ctx, RestoreRequest{
		TargetDir:         t.TempDir(),
		SessionArchiveURL: r2.server.URL + "/session-archives/missing/deps.tar.gz",
		SeedURL:           r2.server.URL + "/env-seeds/missing.tar.gz",
	})
	if err != nil {
		t.Fatalf("cold Restore failed: %v", err)
	}
	if coldRes.Restored || coldRes.Source != "none" {
		t.Fatalf("cold RestoreResponse = %+v, want restored=false source=none", coldRes)
	}
}

func TestSaveStrictlyRefusesWritingToSeedURL(t *testing.T) {
	ctx := context.Background()
	r2 := newMockPresignedR2(t)

	ws := t.TempDir()
	mustWriteFile(t, filepath.Join(ws, "node_modules/a/index.js"), "module.exports = 1;\n", 0o644)

	client := New(nil)

	// 1. Explicit SeedURL field populated on SaveRequest -> rejected immediately.
	_, err := client.Save(ctx, SaveRequest{
		TargetDir:         ws,
		SessionArchiveURL: r2.server.URL + "/session-archives/s1/deps.tar.gz",
		SeedURL:           r2.server.URL + "/custom-baseline/v1.tar.gz",
	})
	if !errors.Is(err, ErrSeedWriteForbidden) {
		t.Fatalf("expected ErrSeedWriteForbidden when SeedURL set, got %v", err)
	}

	// 2. Reusing a URL previously observed as a read-only seed in Restore (even with a new query sig).
	opaqueSeedBase := r2.server.URL + "/r2/opaque-object-123"
	_, err = client.Restore(ctx, RestoreRequest{
		TargetDir: ws,
		SeedURL:   opaqueSeedBase + "?sig=read-only-1",
	})
	if err != nil {
		t.Fatalf("Restore for seed registration failed: %v", err)
	}
	_, err = client.Save(ctx, SaveRequest{
		TargetDir:         ws,
		SessionArchiveURL: opaqueSeedBase + "?sig=forged-write-2",
	})
	if !errors.Is(err, ErrSeedWriteForbidden) {
		t.Fatalf("expected ErrSeedWriteForbidden when targeting known seed URL, got %v", err)
	}

	// 3. Path-based shared seed URL without prior Restore -> also rejected.
	_, err = client.Save(ctx, SaveRequest{
		TargetDir:         ws,
		SessionArchiveURL: r2.server.URL + "/env-seeds/shared-lockfile.tar.gz?sig=write",
	})
	if !errors.Is(err, ErrSeedWriteForbidden) {
		t.Fatalf("expected ErrSeedWriteForbidden for /env-seeds/ path, got %v", err)
	}

	// Verify ZERO PUT requests ever reached the mock R2 server.
	r2.mu.Lock()
	totalPuts := len(r2.puts)
	r2.mu.Unlock()
	if totalPuts != 0 {
		t.Fatalf("expected 0 PUT requests on forbidden seed writes, got %d", totalPuts)
	}
}

func TestUnpackRejectsZipSlipAndSymlinkEscapes(t *testing.T) {
	ctx := context.Background()

	type tarEntry struct {
		hdr  tar.Header
		body string
	}

	makeArchive := func(t *testing.T, entries []tarEntry) []byte {
		t.Helper()
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		tw := tar.NewWriter(gz)
		for _, e := range entries {
			h := e.hdr
			if h.Typeflag == tar.TypeReg {
				h.Size = int64(len(e.body))
			}
			if h.Mode == 0 {
				if h.Typeflag == tar.TypeDir {
					h.Mode = 0o755
				} else {
					h.Mode = 0o644
				}
			}
			h.ModTime = time.Now().UTC()
			if err := tw.WriteHeader(&h); err != nil {
				t.Fatalf("WriteHeader %q: %v", h.Name, err)
			}
			if h.Typeflag == tar.TypeReg {
				if _, err := tw.Write([]byte(e.body)); err != nil {
					t.Fatalf("Write %q: %v", h.Name, err)
				}
			}
		}
		if err := tw.Close(); err != nil {
			t.Fatalf("close tar: %v", err)
		}
		if err := gz.Close(); err != nil {
			t.Fatalf("close gzip: %v", err)
		}
		return buf.Bytes()
	}

	tests := []struct {
		name    string
		entries []tarEntry
		wantErr error
	}{
		{
			name: "zipslip_parent_traversal",
			entries: []tarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "../escape.txt"}, body: "pwned"},
			},
			wantErr: ErrPathTraversal,
		},
		{
			name: "zipslip_nested_traversal",
			entries: []tarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/../../escape.txt"}, body: "pwned"},
			},
			wantErr: ErrPathTraversal,
		},
		{
			name: "zipslip_absolute_path",
			entries: []tarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "/etc/pwned"}, body: "pwned"},
			},
			wantErr: ErrPathTraversal,
		},
		{
			name: "zipslip_backslash_traversal",
			entries: []tarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeReg, Name: `node_modules\..\..\escape.txt`}, body: "pwned"},
			},
			wantErr: ErrPathTraversal,
		},
		{
			name: "symlink_absolute_target",
			entries: []tarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/evil", Linkname: "/etc/passwd"}},
			},
			wantErr: ErrSymlinkEscape,
		},
		{
			name: "symlink_relative_escape",
			entries: []tarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/evil", Linkname: "../../outside.txt"}},
			},
			wantErr: ErrSymlinkEscape,
		},
		{
			name: "symlink_two_step_pivot",
			entries: []tarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "node_modules/sub/"}},
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/sub/lnk", Linkname: ".."}},
				{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/sub/lnk/pwned.txt"}, body: "pivot"},
			},
			wantErr: ErrSymlinkEscape,
		},
		{
			name: "symlink_chained_escape",
			entries: []tarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "sub/"}},
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "sub/up", Linkname: ".."}},
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "sub/escape", Linkname: "up/.."}},
			},
			wantErr: ErrSymlinkEscape,
		},
		{
			name: "hardlink_escape",
			entries: []tarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeLink, Name: "node_modules/hl", Linkname: "../../etc/passwd"}},
			},
			wantErr: ErrSymlinkEscape,
		},
		{
			name: "unsupported_fifo",
			entries: []tarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeFifo, Name: "node_modules/hang-pipe"}},
			},
			wantErr: ErrUnsupportedEntry,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			parent := t.TempDir()
			ws := filepath.Join(parent, "workspace")
			archive := makeArchive(t, tc.entries)

			_, err := UnpackStream(ctx, bytes.NewReader(archive), ws)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("UnpackStream error = %v, want %v", err, tc.wantErr)
			}
			// Verify nothing escaped into parent dir.
			if _, statErr := os.Lstat(filepath.Join(parent, "escape.txt")); !os.IsNotExist(statErr) {
				t.Fatalf("escape.txt was created outside workspace!")
			}
		})
	}
}

func mustWriteFile(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}
