package depcache

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type mockStorageProxy struct {
	server *httptest.Server

	mu         sync.Mutex
	objects    map[string][]byte
	gets       map[string]int
	puts       map[string]int
	forbidPuts bool
}

func newMockStorageProxy(t *testing.T) *mockStorageProxy {
	t.Helper()
	m := &mockStorageProxy{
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
			w.Header().Set(archiveSizeHeader, strconv.Itoa(len(data)))
			_, _ = w.Write(data)

		case http.MethodPut:
			m.mu.Lock()
			forbid := m.forbidPuts
			m.mu.Unlock()
			if forbid || key != "/dep-cache/session" {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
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
	proxy := newMockStorageProxy(t)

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

	client := NewWithConfig(Config{StorageBaseURL: proxy.server.URL})
	saveRes, err := client.Save(ctx, SaveRequest{
		TargetDir: ws,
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

	// Restore reads the per-session archive.
	restoreRes, err := client.Restore(ctx, RestoreRequest{
		TargetDir: ws,
	})
	if err != nil {
		t.Fatalf("Restore failed: %v", err)
	}
	if !restoreRes.Restored || restoreRes.Source != "session" {
		t.Fatalf("unexpected RestoreResponse: %+v (want source=session)", restoreRes)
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

func TestRestoreStartsColdWithoutASessionArchive(t *testing.T) {
	ctx := context.Background()
	// No session archive (404) -> clean cold start with restored=false, source="none".
	emptyProxy := newMockStorageProxy(t)
	emptyClient := NewWithConfig(Config{StorageBaseURL: emptyProxy.server.URL})
	coldRes, err := emptyClient.Restore(ctx, RestoreRequest{
		TargetDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("cold Restore failed: %v", err)
	}
	if coldRes.Restored || coldRes.Source != "none" {
		t.Fatalf("cold RestoreResponse = %+v, want restored=false source=none", coldRes)
	}
	emptyProxy.mu.Lock()
	defer emptyProxy.mu.Unlock()
	if len(emptyProxy.gets) != 1 || emptyProxy.gets["/dep-cache/session"] != 1 {
		t.Fatalf("restore read %v, want only the session archive", emptyProxy.gets)
	}
}

func TestSaveStoresAnEmptyArchiveOnceNoDependencyDirIsLeft(t *testing.T) {
	ctx := context.Background()
	proxy := newMockStorageProxy(t)
	client := NewWithConfig(Config{StorageBaseURL: proxy.server.URL})
	ws := t.TempDir()
	mustWriteFile(t, filepath.Join(ws, "node_modules/a/index.js"), "module.exports = 1;\n", 0o644)
	if _, err := client.Save(ctx, SaveRequest{TargetDir: ws}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	// The folder is now a file of the workspace, which the workspace's own save holds.
	if err := os.RemoveAll(filepath.Join(ws, "node_modules")); err != nil {
		t.Fatal(err)
	}
	mustWriteFile(t, filepath.Join(ws, "node_modules"), "a file\n", 0o644)
	saved, err := client.Save(ctx, SaveRequest{TargetDir: ws})
	if err != nil || !saved.Saved || saved.Directories == nil || len(saved.Directories) != 0 {
		t.Fatalf("Save without dependency dirs = %+v, %v; want an empty archive stored", saved, err)
	}

	next := t.TempDir()
	mustWriteFile(t, filepath.Join(next, "node_modules"), "a file\n", 0o644)
	restored, err := client.Restore(ctx, RestoreRequest{TargetDir: next})
	if err != nil || restored.FilesExtracted != 0 {
		t.Fatalf("Restore = %+v, %v; want nothing extracted", restored, err)
	}
	if got, err := os.ReadFile(filepath.Join(next, "node_modules")); err != nil || string(got) != "a file\n" {
		t.Fatalf("node_modules = %q, %v; want the workspace's file", got, err)
	}
}

func TestRestoreOfAnUnusableArchiveSaysSoAndLeavesNothingBehind(t *testing.T) {
	ctx := context.Background()
	big := strings.Repeat("x", 4096)
	whole := makeTestArchive(t, []testTarEntry{
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "app/node_modules/a/index.js"}, body: "1"},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "app/node_modules/b/index.js"}, body: big},
	})
	for name, tc := range map[string]struct {
		archive []byte
	}{
		"over the unpack limit": {archive: whole},
		"cut short in storage":  {archive: whole[:len(whole)/2]},
		"not an archive":        {archive: []byte("not gzip")},
	} {
		t.Run(name, func(t *testing.T) {
			proxy := newMockStorageProxy(t)
			proxy.objects["/dep-cache/session"] = tc.archive
			limit := int64(1 << 20)
			if name == "over the unpack limit" {
				limit = 100
			}
			client := NewWithConfig(Config{StorageBaseURL: proxy.server.URL, MaxUnpackBytes: limit})
			ws := t.TempDir()
			mustWriteFile(t, filepath.Join(ws, "app/kept.txt"), "kept", 0o644)
			_, err := client.Restore(ctx, RestoreRequest{TargetDir: ws})
			if !errors.Is(err, ErrArchiveUnusable) {
				t.Fatalf("Restore error = %v, want ErrArchiveUnusable", err)
			}
			if _, err := os.Stat(filepath.Join(ws, "app/kept.txt")); err != nil {
				t.Fatalf("a file of the workspace is gone: %v", err)
			}
			if _, err := os.Stat(filepath.Join(ws, "app/node_modules/a")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("a half-restored package is left behind: %v", err)
			}
		})
	}
}

func TestRestoreTellsAFailedWriteFromAnUnusableArchive(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes into a read-only directory")
	}
	proxy := newMockStorageProxy(t)
	proxy.objects["/dep-cache/session"] = makeTestArchive(t, []testTarEntry{
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "app/node_modules/a/index.js"}, body: "1"},
	})
	ws := t.TempDir()
	app := filepath.Join(ws, "app")
	if err := os.Mkdir(app, 0o555); err != nil {
		t.Fatal(err)
	}
	_, err := NewWithConfig(Config{StorageBaseURL: proxy.server.URL}).Restore(context.Background(), RestoreRequest{TargetDir: ws})
	if err == nil || errors.Is(err, ErrArchiveUnusable) || errors.Is(err, ErrUpstream) {
		t.Fatalf("Restore error = %v, want a failed write", err)
	}
}

func TestRestoreTellsAFailedDownloadFromAnUnusableArchive(t *testing.T) {
	ctx := context.Background()
	archive := makeTestArchive(t, []testTarEntry{
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/a/index.js"}, body: "1"},
	})
	for name, handler := range map[string]http.HandlerFunc{
		"storage answers 503": func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
		},
		"the connection breaks off": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Length", strconv.Itoa(len(archive)))
			_, _ = w.Write(archive[:len(archive)/2])
		},
		"the connection breaks off without a length": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write(archive[:len(archive)/2])
			w.(http.Flusher).Flush()
			panic(http.ErrAbortHandler)
		},
		"a proxy ends a broken-off download as if it were complete": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set(archiveSizeHeader, strconv.Itoa(len(archive)))
			_, _ = w.Write(archive[:len(archive)/2])
		},
		"a proxy ends a broken-off download with its error": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set(archiveSizeHeader, strconv.Itoa(len(archive)))
			_, _ = w.Write(archive[:len(archive)/2])
			_, _ = io.WriteString(w, "socket hang up")
		},
		"the storage does not say how large the archive is": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write(archive[:len(archive)/2])
		},
	} {
		t.Run(name, func(t *testing.T) {
			server := httptest.NewServer(handler)
			t.Cleanup(server.Close)
			client := NewWithConfig(Config{StorageBaseURL: server.URL})
			_, err := client.Restore(ctx, RestoreRequest{TargetDir: t.TempDir()})
			if !errors.Is(err, ErrUpstream) || errors.Is(err, ErrArchiveUnusable) {
				t.Fatalf("Restore error = %v, want ErrUpstream", err)
			}
		})
	}
}

func TestSaveSurfacesForbiddenFromStorageProxy(t *testing.T) {
	ctx := context.Background()
	proxy := newMockStorageProxy(t)
	proxy.forbidPuts = true

	ws := t.TempDir()
	mustWriteFile(t, filepath.Join(ws, "node_modules/a/index.js"), "module.exports = 1;\n", 0o644)

	client := NewWithConfig(Config{StorageBaseURL: proxy.server.URL})
	_, err := client.Save(ctx, SaveRequest{
		TargetDir: ws,
	})
	if !errors.Is(err, ErrWriteForbidden) {
		t.Fatalf("expected ErrWriteForbidden on HTTP 403, got %v", err)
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

type testTarEntry struct {
	hdr  tar.Header
	body string
}

func makeTestArchive(t *testing.T, entries []testTarEntry) []byte {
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
		if h.ModTime.IsZero() {
			h.ModTime = time.Now().UTC()
		}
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

func TestUnpackRejectsReverseOrderChainedSymlinkEscape(t *testing.T) {
	ctx := context.Background()

	tests := []struct {
		name              string
		entries           []testTarEntry
		mustNotExistLinks []string
	}{
		{
			name: "reverse_order_two_step_escape",
			entries: []testTarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "node_modules/sub/"}},
				// Placed BEFORE node_modules/sub/up -> ../.. so Lstat("up") returns ENOENT on entry 1.
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/sub/escape", Linkname: "up/../../etc/passwd"}},
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/sub/up", Linkname: "../.."}},
			},
			mustNotExistLinks: []string{"node_modules/sub/escape", "node_modules/sub/up"},
		},
		{
			name: "reverse_order_three_hop_escape",
			entries: []testTarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "node_modules/a/b/"}},
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/a/b/escape", Linkname: "hop1/../../../etc/passwd"}},
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/a/b/hop1", Linkname: "hop2"}},
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/a/b/hop2", Linkname: "../../.."}},
			},
			mustNotExistLinks: []string{"node_modules/a/b/escape", "node_modules/a/b/hop1", "node_modules/a/b/hop2"},
		},
		{
			name: "reverse_order_symlink_cycle",
			entries: []testTarEntry{
				{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "node_modules/loop/"}},
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/loop/a", Linkname: "b"}},
				{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/loop/b", Linkname: "a"}},
			},
			mustNotExistLinks: []string{"node_modules/loop/a", "node_modules/loop/b"},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			parent := t.TempDir()
			ws := filepath.Join(parent, "workspace")
			archive := makeTestArchive(t, tc.entries)

			_, err := UnpackStream(ctx, bytes.NewReader(archive), ws)
			if !errors.Is(err, ErrSymlinkEscape) {
				t.Fatalf("UnpackStream error = %v, want ErrSymlinkEscape", err)
			}
			for _, rel := range tc.mustNotExistLinks {
				if _, statErr := os.Lstat(filepath.Join(ws, filepath.FromSlash(rel))); !os.IsNotExist(statErr) {
					t.Fatalf("escaping/cyclic symlink %q was left behind on disk (err=%v)", rel, statErr)
				}
			}
		})
	}
}

func TestUnpackReplacesAReadOnlyFileOfItsOwn(t *testing.T) {
	ws := t.TempDir()
	archive := makeTestArchive(t, []testTarEntry{
		{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "node_modules/pkg/", Mode: 0o755}},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/pkg/readonly.js", Mode: 0o444}, body: "first"},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/pkg/readonly.js", Mode: 0o644}, body: "second"},
	})
	if _, err := UnpackStream(context.Background(), bytes.NewReader(archive), ws); err != nil {
		t.Fatalf("UnpackStream over its own 0444 file failed: %v", err)
	}
	target := filepath.Join(ws, "node_modules/pkg/readonly.js")
	if got, err := os.ReadFile(target); err != nil || string(got) != "second" {
		t.Fatalf("readonly.js = %q (err=%v), want second", got, err)
	}
	if info, err := os.Lstat(target); err != nil || info.Mode().Perm() != 0o664 {
		t.Fatalf("readonly.js mode = %04o (err=%v), want 0664", info.Mode().Perm(), err)
	}
}

func TestUnpackKeepsWhatIsThere(t *testing.T) {
	entries := []testTarEntry{
		{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "target/", Mode: 0o700}},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "target/linux.rs", Mode: 0o444}, body: "old"},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "target/debug/app", Mode: 0o755}, body: "built"},
		{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "target/link", Linkname: "debug/app"}},
		{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "target/made", Linkname: "debug/app"}},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "target/.lock", Mode: 0o644}, body: ""},
	}
	workspace := func(t *testing.T) string {
		ws := t.TempDir()
		mustWriteFile(t, filepath.Join(ws, "target/linux.rs"), "newer", 0o600)
		mustWriteFile(t, filepath.Join(ws, "target/link"), "a file now", 0o644)
		return ws
	}
	check := func(t *testing.T, ws string, want map[string]string) {
		t.Helper()
		got := make(map[string]string)
		for _, rel := range []string{"linux.rs", "link", "debug/app", "made", ".lock"} {
			if data, err := os.ReadFile(filepath.Join(ws, "target", rel)); err == nil {
				got[rel] = string(data)
			}
		}
		if !maps.Equal(got, want) {
			t.Fatalf("target holds %q, want %q", got, want)
		}
		for rel, mode := range map[string]os.FileMode{"target": 0o755, "target/linux.rs": 0o600} {
			if info, err := os.Lstat(filepath.Join(ws, rel)); err != nil || info.Mode().Perm() != mode {
				t.Fatalf("%s mode = %v (err=%v), want %v", rel, info.Mode().Perm(), err, mode)
			}
		}
	}

	ws := workspace(t)
	if _, err := UnpackStream(context.Background(), bytes.NewReader(makeTestArchive(t, entries)), ws); err != nil {
		t.Fatalf("UnpackStream: %v", err)
	}
	check(t, ws, map[string]string{"linux.rs": "newer", "link": "a file now", "debug/app": "built", "made": "built", ".lock": ""})

	failing := append(entries, testTarEntry{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "../out"}, body: "x"})
	ws = workspace(t)
	if _, err := UnpackStream(context.Background(), bytes.NewReader(makeTestArchive(t, failing)), ws); err == nil {
		t.Fatal("UnpackStream took an entry outside the workspace")
	}
	check(t, ws, map[string]string{"linux.rs": "newer", "link": "a file now"})
}

func TestUnpackLeavesOutWhatLiesBelowAFileOrLinkOfTheWorkspace(t *testing.T) {
	archive := makeTestArchive(t, []testTarEntry{
		{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "target/x/", Mode: 0o755}},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "target/x/a", Mode: 0o644}, body: "old"},
		{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "target/x/b/link", Linkname: "../a"}},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "target/new.rs", Mode: 0o644}, body: "new"},
	})
	unpack := func(t *testing.T, ws string) {
		t.Helper()
		if _, err := UnpackStream(context.Background(), bytes.NewReader(archive), ws); err != nil {
			t.Fatalf("UnpackStream: %v", err)
		}
		if got, err := os.ReadFile(filepath.Join(ws, "target/new.rs")); err != nil || string(got) != "new" {
			t.Fatalf("new.rs = %q, %v; want it restored", got, err)
		}
	}
	t.Run("a file", func(t *testing.T) {
		ws := t.TempDir()
		mustWriteFile(t, filepath.Join(ws, "target/x"), "a file now", 0o644)
		unpack(t, ws)
		if got, err := os.ReadFile(filepath.Join(ws, "target/x")); err != nil || string(got) != "a file now" {
			t.Fatalf("x = %q, %v; want the workspace's file", got, err)
		}
	})
	t.Run("a link", func(t *testing.T) {
		ws, outside := t.TempDir(), t.TempDir()
		mustWriteFile(t, filepath.Join(ws, "target/kept"), "", 0o644)
		if err := os.Symlink(outside, filepath.Join(ws, "target/x")); err != nil {
			t.Fatal(err)
		}
		unpack(t, ws)
		if got, err := os.Readlink(filepath.Join(ws, "target/x")); err != nil || got != outside {
			t.Fatalf("x links to %q, %v; want the workspace's link", got, err)
		}
		if made, err := os.ReadDir(outside); err != nil || len(made) != 0 {
			t.Fatalf("the archive wrote through the link: %v, %v", made, err)
		}
	})
}

func TestPackStreamSkipsFIFOAndDoesNotBlockOnSwap(t *testing.T) {
	ctx := context.Background()
	ws := t.TempDir()
	pkgDir := filepath.Join(ws, "node_modules/pkg")
	if err := os.MkdirAll(pkgDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	mustWriteFile(t, filepath.Join(pkgDir, "index.js"), "export const ok = 1;\n", 0o644)

	// 1. Static FIFO in dependency directory must be skipped immediately.
	staticFIFO := filepath.Join(pkgDir, "hang.fifo")
	if err := syscall.Mkfifo(staticFIFO, 0o600); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}
	done := make(chan error, 1)
	go func() {
		var buf bytes.Buffer
		_, err := PackStream(ctx, ws, nil, &buf)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("PackStream with static FIFO failed: %v", err)
		}
	case <-time.After(1 * time.Second):
		t.Fatalf("PackStream blocked on static FIFO")
	}

	// 2. Active TOCTOU swap between regular file and FIFO must never block PackStream.
	targetPath := filepath.Join(pkgDir, "swapped.js")
	mustWriteFile(t, targetPath, "regular-data", 0o644)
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
			if err := os.WriteFile(regTmp, []byte("regular-data"), 0o644); err == nil {
				_ = os.Rename(regTmp, targetPath)
			}
		}
	}()

	for i := 0; i < 25; i++ {
		callDone := make(chan error, 1)
		go func() {
			var buf bytes.Buffer
			_, err := PackStream(ctx, ws, nil, &buf)
			callDone <- err
		}()
		select {
		case err := <-callDone:
			if err != nil {
				close(stopSwap)
				swapWG.Wait()
				t.Fatalf("PackStream iteration %d during FIFO swap returned unexpected error: %v", i, err)
			}
		case <-time.After(1 * time.Second):
			// Unblock any hung reader before failing so test cleanup can exit cleanly.
			close(stopSwap)
			swapWG.Wait()
			if w, err := os.OpenFile(targetPath, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
				_ = w.Close()
			}
			t.Fatalf("PackStream deadlocked on FIFO swapped between Lstat and Open (iteration %d)", i)
		}
	}
	close(stopSwap)
	swapWG.Wait()
}

func TestDepcacheUsesNoHostPathOSCallsInsideWorkspace(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "depcache.go", nil, 0)
	if err != nil {
		t.Fatalf("parse depcache.go: %v", err)
	}
	forbidden := map[string]bool{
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
	ast.Inspect(file, func(n ast.Node) bool {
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
		if ident.Name == "os" && forbidden[sel.Sel.Name] {
			pos := fset.Position(call.Pos())
			violations = append(violations, pos.String()+": os."+sel.Sel.Name)
		}
		if ident.Name == "root" && sel.Sel.Name == "Open" {
			pos := fset.Position(call.Pos())
			violations = append(violations, pos.String()+": root.Open (must use safefs.OpenRegularNoBlock)")
		}
		return true
	})
	if len(violations) > 0 {
		t.Fatalf("found forbidden host-path os.* calls in depcache.go:\n%v", violations)
	}
}

func TestUnpackEnforcesDecompressionAndEntryLimits(t *testing.T) {
	ctx := context.Background()

	// 1. Cumulative extracted byte cap: 3 files of 500 bytes = 1500 bytes exceeds MaxBytes=1024.
	t.Run("cumulative_byte_cap_exceeded", func(t *testing.T) {
		ws := t.TempDir()
		chunk := strings.Repeat("A", 500)
		archive := makeTestArchive(t, []testTarEntry{
			{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/a.bin"}, body: chunk},
			{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/b.bin"}, body: chunk},
			{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/c.bin"}, body: chunk},
		})

		_, err := UnpackStreamWithOptions(ctx, bytes.NewReader(archive), ws, UnpackOptions{
			MaxBytes:   1024,
			MaxEntries: 100,
		})
		if !errors.Is(err, ErrArchiveLimitExceeded) {
			t.Fatalf("UnpackStreamWithOptions error = %v, want ErrArchiveLimitExceeded", err)
		}
		// Third file must not have been installed.
		if _, statErr := os.Lstat(filepath.Join(ws, "node_modules/c.bin")); !os.IsNotExist(statErr) {
			t.Fatalf("c.bin should not have been created after exceeding byte cap")
		}
	})

	// 2. Single gzip bomb file: tiny compressed stream representing 2 MiB of zeroes rejected before writing.
	t.Run("single_gzip_bomb_file_rejected", func(t *testing.T) {
		ws := t.TempDir()
		var bombBuf bytes.Buffer
		gz, err := gzip.NewWriterLevel(&bombBuf, gzip.BestSpeed)
		if err != nil {
			t.Fatalf("gzip writer: %v", err)
		}
		tw := tar.NewWriter(gz)
		const bombSize = 2 << 20 // 2 MiB of zeros compresses to ~2 KiB
		if err := tw.WriteHeader(&tar.Header{
			Typeflag: tar.TypeReg,
			Name:     "node_modules/bomb.bin",
			Size:     bombSize,
			Mode:     0o644,
			ModTime:  time.Now().UTC(),
		}); err != nil {
			t.Fatalf("write bomb header: %v", err)
		}
		zeroBlock := make([]byte, 32*1024)
		for rem := bombSize; rem > 0; {
			n := len(zeroBlock)
			if rem < n {
				n = rem
			}
			if _, err := tw.Write(zeroBlock[:n]); err != nil {
				t.Fatalf("write bomb body: %v", err)
			}
			rem -= n
		}
		if err := tw.Close(); err != nil {
			t.Fatalf("close tar: %v", err)
		}
		if err := gz.Close(); err != nil {
			t.Fatalf("close gzip: %v", err)
		}

		_, err = UnpackStreamWithOptions(ctx, bytes.NewReader(bombBuf.Bytes()), ws, UnpackOptions{
			MaxBytes:   64 * 1024,
			MaxEntries: 100,
		})
		if !errors.Is(err, ErrArchiveLimitExceeded) {
			t.Fatalf("gzip bomb error = %v, want ErrArchiveLimitExceeded", err)
		}
	})

	// 3. Oversized PAX metadata bomb exceeding raw decompressed stream cap.
	t.Run("raw_decompressed_stream_cap_exceeded", func(t *testing.T) {
		ws := t.TempDir()
		var bombBuf bytes.Buffer
		gz := gzip.NewWriter(&bombBuf)
		tw := tar.NewWriter(gz)
		if err := tw.WriteHeader(&tar.Header{
			Typeflag: tar.TypeReg,
			Name:     "node_modules/pax.txt",
			Size:     4,
			Mode:     0o644,
			Format:   tar.FormatPAX,
			PAXRecords: map[string]string{
				"CHECKFU.padding": strings.Repeat("Z", 256*1024),
			},
		}); err != nil {
			t.Fatalf("write pax header: %v", err)
		}
		if _, err := tw.Write([]byte("test")); err != nil {
			t.Fatalf("write pax body: %v", err)
		}
		if err := tw.Close(); err != nil {
			t.Fatalf("close tar: %v", err)
		}
		if err := gz.Close(); err != nil {
			t.Fatalf("close gzip: %v", err)
		}

		_, err := UnpackStreamWithOptions(ctx, bytes.NewReader(bombBuf.Bytes()), ws, UnpackOptions{
			MaxBytes:   1024,
			MaxEntries: 5,
		})
		if !errors.Is(err, ErrArchiveLimitExceeded) {
			t.Fatalf("raw PAX bomb error = %v, want ErrArchiveLimitExceeded", err)
		}
	})

	// 4. Entry count cap: 6 entries exceeds MaxEntries=5.
	t.Run("entry_count_cap_exceeded", func(t *testing.T) {
		ws := t.TempDir()
		entries := make([]testTarEntry, 0, 6)
		for i := 0; i < 6; i++ {
			entries = append(entries, testTarEntry{
				hdr:  tar.Header{Typeflag: tar.TypeReg, Name: fmt.Sprintf("node_modules/f-%d.txt", i)},
				body: "x",
			})
		}
		archive := makeTestArchive(t, entries)

		_, err := UnpackStreamWithOptions(ctx, bytes.NewReader(archive), ws, UnpackOptions{
			MaxBytes:   1 << 20,
			MaxEntries: 5,
		})
		if !errors.Is(err, ErrArchiveLimitExceeded) {
			t.Fatalf("entry cap error = %v, want ErrArchiveLimitExceeded", err)
		}
		if _, statErr := os.Lstat(filepath.Join(ws, "node_modules/f-5.txt")); !os.IsNotExist(statErr) {
			t.Fatalf("f-5.txt should not have been created after exceeding entry cap")
		}
	})

	// 5. Within caps succeeds cleanly.
	t.Run("within_caps_succeeds", func(t *testing.T) {
		ws := t.TempDir()
		archive := makeTestArchive(t, []testTarEntry{
			{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/ok.txt"}, body: strings.Repeat("B", 512)},
		})
		stats, err := UnpackStreamWithOptions(ctx, bytes.NewReader(archive), ws, UnpackOptions{
			MaxBytes:   1024,
			MaxEntries: 5,
		})
		if err != nil {
			t.Fatalf("expected unpack within caps to succeed, got %v", err)
		}
		if stats.FilesExtracted != 1 || stats.BytesExtracted != 512 {
			t.Fatalf("unexpected stats: %+v", stats)
		}
	})
}

func TestUnpackHardlinkAndSymlinkReplacementThroughRoot(t *testing.T) {
	ctx := context.Background()
	ws := t.TempDir()
	modTime := time.Date(2025, 6, 15, 12, 30, 0, 0, time.UTC)

	archive := makeTestArchive(t, []testTarEntry{
		{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "node_modules/pkg/", Mode: 0o755}},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/pkg/orig.txt", Mode: 0o444, ModTime: modTime}, body: "hello-hardlink"},
		{hdr: tar.Header{Typeflag: tar.TypeLink, Name: "node_modules/pkg/hard.txt", Linkname: "node_modules/pkg/orig.txt"}},
		{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/pkg/sym.txt", Linkname: "orig.txt"}},
	})

	if _, err := UnpackStream(ctx, bytes.NewReader(archive), ws); err != nil {
		t.Fatalf("UnpackStream failed: %v", err)
	}
	origInfo, err := os.Lstat(filepath.Join(ws, "node_modules/pkg/orig.txt"))
	if err != nil {
		t.Fatalf("lstat orig: %v", err)
	}
	if origInfo.Mode().Perm() != 0o444 {
		t.Fatalf("orig mode = %04o, want 0444", origInfo.Mode().Perm())
	}
	if !origInfo.ModTime().UTC().Equal(modTime) {
		t.Fatalf("orig modtime = %v, want %v", origInfo.ModTime().UTC(), modTime)
	}
	hardInfo, err := os.Lstat(filepath.Join(ws, "node_modules/pkg/hard.txt"))
	if err != nil || !os.SameFile(origInfo, hardInfo) {
		t.Fatalf("hard.txt is not hardlinked to orig.txt (err=%v)", err)
	}
	linkTarget, err := os.Readlink(filepath.Join(ws, "node_modules/pkg/sym.txt"))
	if err != nil || linkTarget != "orig.txt" {
		t.Fatalf("sym.txt target = %q (err=%v), want orig.txt", linkTarget, err)
	}
}

func TestUnpackCreatesGroupWritableDirsAndFiles(t *testing.T) {
	ctx := context.Background()
	prevUmask := syscall.Umask(0o022)
	t.Cleanup(func() { syscall.Umask(prevUmask) })

	ws := t.TempDir()
	archive := makeTestArchive(t, []testTarEntry{
		{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "node_modules/explicit/", Mode: 0o755}},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/explicit/index.js", Mode: 0o644}, body: "export {}\n"},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/implicit/bin/cli.sh", Mode: 0o755}, body: "#!/bin/sh\n"},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/explicit/ro.txt", Mode: 0o444}, body: "ro"},
	})
	if _, err := UnpackStream(ctx, bytes.NewReader(archive), ws); err != nil {
		t.Fatalf("UnpackStream failed: %v", err)
	}

	for _, dir := range []string{"node_modules", "node_modules/explicit", "node_modules/implicit", "node_modules/implicit/bin"} {
		info, err := os.Lstat(filepath.Join(ws, filepath.FromSlash(dir)))
		if err != nil {
			t.Fatalf("lstat dir %s: %v", dir, err)
		}
		if info.Mode().Perm() != 0o775 {
			t.Fatalf("dir %s mode = %04o, want 0775", dir, info.Mode().Perm())
		}
	}
	wantFiles := map[string]os.FileMode{
		"node_modules/explicit/index.js":   0o664,
		"node_modules/implicit/bin/cli.sh": 0o775,
		"node_modules/explicit/ro.txt":     0o444,
	}
	for rel, want := range wantFiles {
		info, err := os.Lstat(filepath.Join(ws, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("lstat %s: %v", rel, err)
		}
		if info.Mode().Perm() != want {
			t.Fatalf("%s mode = %04o, want %04o", rel, info.Mode().Perm(), want)
		}
	}
}
