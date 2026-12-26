package server

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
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

	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/depcache"
	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/syncer"
)

// shortTempDir returns a short temporary directory path under /tmp so Unix domain
// socket paths never exceed macOS's 104-byte sockaddr_un.sun_path limit.
func shortTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "cfwa-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() {
		_ = os.RemoveAll(dir)
	})
	return dir
}

func TestControlDirAndSocketPermissions(t *testing.T) {
	base := shortTempDir(t)
	ctrlDir := filepath.Join(base, "ctrl")
	wsDir := filepath.Join(base, "ws")

	srv, err := New(Config{
		ControlDir:   ctrlDir,
		WorkspaceDir: wsDir,
	})
	if err != nil {
		t.Fatalf("New server failed: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()

	ctrlInfo, err := os.Lstat(ctrlDir)
	if err != nil {
		t.Fatalf("lstat control dir: %v", err)
	}
	if ctrlInfo.Mode().Perm() != 0o700 {
		t.Fatalf("control dir mode = %04o, want 0700", ctrlInfo.Mode().Perm())
	}

	sockInfo, err := os.Lstat(srv.SocketPath())
	if err != nil {
		t.Fatalf("lstat socket: %v", err)
	}
	if sockInfo.Mode()&os.ModeSocket == 0 {
		t.Fatalf("expected unix socket at %s", srv.SocketPath())
	}
	if sockInfo.Mode().Perm() != 0o600 {
		t.Fatalf("socket mode = %04o, want 0600", sockInfo.Mode().Perm())
	}

	stateInfo, err := os.Lstat(filepath.Join(ctrlDir, "state"))
	if err != nil {
		t.Fatalf("lstat state dir: %v", err)
	}
	if stateInfo.Mode().Perm() != 0o700 {
		t.Fatalf("state dir mode = %04o, want 0700", stateInfo.Mode().Perm())
	}

	// Verify Shutdown unlinks socket cleanly.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown failed: %v", err)
	}
	if _, err := os.Lstat(srv.SocketPath()); !os.IsNotExist(err) {
		t.Fatalf("expected socket to be removed after Shutdown, err=%v", err)
	}
}

func TestRejectsInsecureControlDirectory(t *testing.T) {
	modes := []os.FileMode{0o755, 0o750, 0o770, 0o777}
	for _, perm := range modes {
		t.Run(perm.String(), func(t *testing.T) {
			base := shortTempDir(t)
			ctrlDir := filepath.Join(base, "ctrl")
			if err := os.Mkdir(ctrlDir, 0o700); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			if err := os.Chmod(ctrlDir, perm); err != nil {
				t.Fatalf("chmod %04o: %v", perm, err)
			}

			_, err := New(Config{
				ControlDir:   ctrlDir,
				WorkspaceDir: filepath.Join(base, "ws"),
			})
			if !errors.Is(err, ErrInsecureControlDir) {
				t.Fatalf("mode %04o: expected ErrInsecureControlDir, got %v", perm, err)
			}
		})
	}

	// Symlink control directory must also be rejected.
	t.Run("symlink_control_dir", func(t *testing.T) {
		base := shortTempDir(t)
		realDir := filepath.Join(base, "real")
		if err := os.Mkdir(realDir, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		linkDir := filepath.Join(base, "link")
		if err := os.Symlink(realDir, linkDir); err != nil {
			t.Fatalf("symlink: %v", err)
		}

		_, err := New(Config{
			ControlDir:   linkDir,
			WorkspaceDir: filepath.Join(base, "ws"),
		})
		if !errors.Is(err, ErrInsecureControlDir) {
			t.Fatalf("expected ErrInsecureControlDir for symlink control dir, got %v", err)
		}
	})

	// --dev-insecure explicitly permits relaxed 0755 control dir for local testing.
	t.Run("dev_insecure_allows_0755", func(t *testing.T) {
		base := shortTempDir(t)
		ctrlDir := filepath.Join(base, "ctrl")
		if err := os.Mkdir(ctrlDir, 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.Chmod(ctrlDir, 0o755); err != nil {
			t.Fatalf("chmod: %v", err)
		}

		srv, err := New(Config{
			ControlDir:   ctrlDir,
			WorkspaceDir: filepath.Join(base, "ws"),
			DevInsecure:  true,
		})
		if err != nil {
			t.Fatalf("DevInsecure should permit 0755 control dir, got %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	})
}

func TestEndToEndUnixSocketControlAPI(t *testing.T) {
	// 1. Stand up mock host storage proxy serving /repo/* and /dep-cache/*.
	var repoMu sync.Mutex
	repoBlobs := make(map[string][]byte)
	initialContent := []byte("export const hello = 'world';\n")
	initialSum := sha256.Sum256(initialContent)
	initialSHA := hex.EncodeToString(initialSum[:])
	repoBlobs[initialSHA] = initialContent

	repoRefs := map[string]syncer.TreeManifest{
		syncer.DefaultRef: {
			Ref:      syncer.DefaultRef,
			CommitID: "c_initial",
			TreeID:   "t_initial",
			Entries: []syncer.TreeEntry{
				{Path: "src/index.ts", SHA256: initialSHA, Size: int64(len(initialContent)), Mode: 0o644},
			},
		},
	}

	var r2Mu sync.Mutex
	r2Objects := make(map[string][]byte)

	storageServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			http.Error(w, "unexpected authorization header", http.StatusBadRequest)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/repo/tree":
			ref := r.URL.Query().Get("ref")
			repoMu.Lock()
			m, ok := repoRefs[ref]
			repoMu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(m)

		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/repo/blobs/"):
			sha := strings.TrimPrefix(r.URL.Path, "/repo/blobs/")
			repoMu.Lock()
			data, ok := repoBlobs[sha]
			repoMu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("X-Checkfu-Archive-Size", strconv.Itoa(len(data)))
			_, _ = w.Write(data)

		case r.Method == http.MethodPost && r.URL.Path == "/repo/blobs/check":
			var req struct {
				SHA256s []string `json:"sha256s"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			repoMu.Lock()
			var missing []string
			for _, sha := range req.SHA256s {
				if _, ok := repoBlobs[sha]; !ok {
					missing = append(missing, sha)
				}
			}
			repoMu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"missing": missing})

		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/repo/blobs/"):
			sha := strings.TrimPrefix(r.URL.Path, "/repo/blobs/")
			body, _ := io.ReadAll(r.Body)
			repoMu.Lock()
			repoBlobs[sha] = body
			repoMu.Unlock()
			w.WriteHeader(http.StatusCreated)

		case r.Method == http.MethodPost && r.URL.Path == "/repo/commits":
			ref := r.URL.Query().Get("ref")
			repoMu.Lock()
			tree := map[string]syncer.TreeEntry{}
			if r.URL.Query().Get("replace") != "true" {
				for _, entry := range repoRefs[ref].Entries {
					tree[entry.Path] = entry
				}
			}
			for decoder := json.NewDecoder(r.Body); decoder.More(); {
				var change struct {
					syncer.TreeEntry
					Deleted bool `json:"deleted"`
				}
				_ = decoder.Decode(&change)
				if change.Deleted {
					delete(tree, change.Path)
				} else {
					tree[change.Path] = change.TreeEntry
				}
			}
			entries := make([]syncer.TreeEntry, 0, len(tree))
			for _, entry := range tree {
				entries = append(entries, entry)
			}
			repoRefs[ref] = syncer.TreeManifest{
				Ref:      ref,
				CommitID: "c_second",
				TreeID:   "t_second",
				Entries:  entries,
			}
			repoMu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"commit_id": "c_second",
				"tree_id":   "t_second",
				"ref":       ref,
			})

		case r.Method == http.MethodGet && r.URL.Path == "/dep-cache/session":
			r2Mu.Lock()
			data, ok := r2Objects[r.URL.Path]
			r2Mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("X-Checkfu-Archive-Size", strconv.Itoa(len(data)))
			_, _ = w.Write(data)

		case r.Method == http.MethodPut && r.URL.Path == "/dep-cache/session":
			body, _ := io.ReadAll(r.Body)
			r2Mu.Lock()
			r2Objects[r.URL.Path] = body
			r2Mu.Unlock()
			w.WriteHeader(http.StatusOK)

		default:
			http.NotFound(w, r)
		}
	}))
	defer storageServer.Close()

	// 2. Start workspace-agent server on Unix domain socket inside 0700 control dir.
	base := shortTempDir(t)
	ctrlDir := filepath.Join(base, "ctrl")
	wsDir := filepath.Join(base, "ws")

	srv, err := New(Config{
		ControlDir:     ctrlDir,
		WorkspaceDir:   wsDir,
		StorageBaseURL: storageServer.URL,
	})
	if err != nil {
		t.Fatalf("New server: %v", err)
	}
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- srv.Serve()
	}()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		if err := <-serveDone; err != nil {
			t.Errorf("Serve exited with error: %v", err)
		}
	})

	client := NewUnixHTTPClient(srv.SocketPath())

	// 3. GET /health
	healthResp, err := client.Get("http://unix/health")
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	defer healthResp.Body.Close()
	if healthResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /health status = %d", healthResp.StatusCode)
	}
	var health HealthResponse
	if err := json.NewDecoder(healthResp.Body).Decode(&health); err != nil {
		t.Fatalf("decode health: %v", err)
	}
	if !health.OK || health.UID != os.Geteuid() || health.Version != Version {
		t.Fatalf("unexpected health response: %+v", health)
	}

	// 4. POST /hydrate
	var hydrateRes syncer.HydrateResponse
	status := postJSON(t, client, "http://unix/hydrate", syncer.HydrateRequest{
		Ref: syncer.DefaultRef,
	}, &hydrateRes)
	if status != http.StatusOK {
		t.Fatalf("POST /hydrate status = %d", status)
	}
	if hydrateRes.CommitID != "c_initial" || hydrateRes.DownloadedFiles != 1 {
		t.Fatalf("unexpected hydrate response: %+v", hydrateRes)
	}

	// Reject legacy credential/endpoint fields strictly via DisallowUnknownFields.
	var unknownFieldErr ErrorResponse
	status = postJSON(t, client, "http://unix/hydrate", map[string]any{
		"ref":           syncer.DefaultRef,
		"auth_token":    "forged",
		"repo_endpoint": storageServer.URL,
	}, &unknownFieldErr)
	if status != http.StatusBadRequest || unknownFieldErr.Code != "invalid_json" {
		t.Fatalf("expected 400 invalid_json for credential field, got status=%d res=%+v", status, unknownFieldErr)
	}

	// 5. Modify source file AND install an ad-hoc .venv dependency, then POST /commit
	if err := os.WriteFile(filepath.Join(wsDir, "src/index.ts"), []byte("export const hello = 'updated-v2';\n"), 0o644); err != nil {
		t.Fatalf("edit src/index.ts: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(wsDir, ".venv/lib"), 0o755); err != nil {
		t.Fatalf("mkdir .venv/lib: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, ".venv/lib/adhoc.py"), []byte("OK = True\n"), 0o644); err != nil {
		t.Fatalf("write .venv file: %v", err)
	}

	var commitRes syncer.CommitResponse
	status = postJSON(t, client, "http://unix/commit", syncer.CommitRequest{
		Ref: syncer.DefaultRef,
	}, &commitRes)
	if status != http.StatusOK {
		t.Fatalf("POST /commit status = %d", status)
	}
	if commitRes.CommitID != "c_second" || commitRes.ChangedFiles != 1 || commitRes.UploadedBlobs != 1 || commitRes.DeletedFiles != 0 {
		t.Fatalf("unexpected commit response: %+v", commitRes)
	}

	// 6. POST /dep-cache/save (per-session archive through host storage proxy)
	var saveRes depcache.SaveResponse
	status = postJSON(t, client, "http://unix/dep-cache/save", depcache.SaveRequest{}, &saveRes)
	if status != http.StatusOK || !saveRes.Saved || saveRes.BytesUploaded == 0 {
		t.Fatalf("POST /dep-cache/save status=%d res=%+v", status, saveRes)
	}

	// 7. POST /dep-cache/save rejects legacy signed URL fields via DisallowUnknownFields.
	var errRes ErrorResponse
	status = postJSON(t, client, "http://unix/dep-cache/save", map[string]any{
		"session_archive_url": storageServer.URL + "/dep-cache/other",
	}, &errRes)
	if status != http.StatusBadRequest || errRes.Code != "invalid_json" {
		t.Fatalf("expected 400 invalid_json for signed URL field, got status=%d res=%+v", status, errRes)
	}

	// 8. Wipe .venv and POST /dep-cache/restore -> restores from per-session archive
	if err := os.RemoveAll(filepath.Join(wsDir, ".venv")); err != nil {
		t.Fatalf("wipe .venv: %v", err)
	}
	var restoreRes depcache.RestoreResponse
	status = postJSON(t, client, "http://unix/dep-cache/restore", depcache.RestoreRequest{}, &restoreRes)
	if status != http.StatusOK || !restoreRes.Restored || restoreRes.Source != "session" {
		t.Fatalf("POST /dep-cache/restore status=%d res=%+v", status, restoreRes)
	}
	gotDep, err := os.ReadFile(filepath.Join(wsDir, ".venv/lib/adhoc.py"))
	if err != nil || string(gotDep) != "OK = True\n" {
		t.Fatalf("restored .venv/lib/adhoc.py = %q (err=%v)", gotDep, err)
	}

	// 9. Malicious ZipSlip archive via POST /dep-cache/restore -> 400 Bad Request
	var evilBuf bytes.Buffer
	gz := gzip.NewWriter(&evilBuf)
	tw := tar.NewWriter(gz)
	_ = tw.WriteHeader(&tar.Header{
		Typeflag: tar.TypeReg,
		Name:     "../escape.txt",
		Size:     4,
		Mode:     0o644,
	})
	_, _ = tw.Write([]byte("evil"))
	_ = tw.Close()
	_ = gz.Close()

	r2Mu.Lock()
	r2Objects["/dep-cache/session"] = evilBuf.Bytes()
	r2Mu.Unlock()

	var zipErrRes ErrorResponse
	status = postJSON(t, client, "http://unix/dep-cache/restore", depcache.RestoreRequest{}, &zipErrRes)
	if status != http.StatusBadRequest || zipErrRes.Code != "path_traversal" {
		t.Fatalf("expected 400 path_traversal, got status=%d res=%+v", status, zipErrRes)
	}
}

func TestServerRejectsReverseSymlinkEscapeAndArchiveLimitsAndSkipsFIFO(t *testing.T) {
	var mu sync.Mutex
	var depArchive []byte

	storageServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/dep-cache/session":
			mu.Lock()
			data := depArchive
			mu.Unlock()
			if len(data) == 0 {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("X-Checkfu-Archive-Size", strconv.Itoa(len(data)))
			_, _ = w.Write(data)
		case r.Method == http.MethodPut && r.URL.Path == "/dep-cache/session":
			_, _ = io.ReadAll(r.Body)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/repo/blobs/check":
			_ = json.NewEncoder(w).Encode(map[string]any{"missing": []string{}})
		case r.Method == http.MethodPost && r.URL.Path == "/repo/commits":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]string{"commit_id": "c1", "tree_id": "t1", "ref": syncer.DefaultRef})
		default:
			http.NotFound(w, r)
		}
	}))
	defer storageServer.Close()

	base := shortTempDir(t)
	ctrlDir := filepath.Join(base, "ctrl")
	wsDir := filepath.Join(base, "ws")
	if err := os.MkdirAll(filepath.Join(wsDir, "node_modules/pkg"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "ok.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatalf("write ok.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "node_modules/pkg/index.js"), []byte("1"), 0o644); err != nil {
		t.Fatalf("write index.js: %v", err)
	}
	if err := syscall.Mkfifo(filepath.Join(wsDir, "hang.fifo"), 0o600); err != nil {
		t.Fatalf("mkfifo root: %v", err)
	}
	if err := syscall.Mkfifo(filepath.Join(wsDir, "node_modules/pkg/hang.fifo"), 0o600); err != nil {
		t.Fatalf("mkfifo dep: %v", err)
	}

	srv, err := New(Config{
		ControlDir:       ctrlDir,
		WorkspaceDir:     wsDir,
		StorageBaseURL:   storageServer.URL,
		MaxUnpackBytes:   512,
		MaxUnpackEntries: 10,
	})
	if err != nil {
		t.Fatalf("New server: %v", err)
	}
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- srv.Serve()
	}()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := srv.Shutdown(ctx); err != nil {
			t.Errorf("Shutdown failed (possible FIFO deadlock): %v", err)
		}
		if err := <-serveDone; err != nil {
			t.Errorf("Serve exited with error: %v", err)
		}
	})

	client := NewUnixHTTPClient(srv.SocketPath())

	// 1. Reverse-order chained symlink escape returns 400 symlink_escape.
	var symBuf bytes.Buffer
	gz := gzip.NewWriter(&symBuf)
	tw := tar.NewWriter(gz)
	_ = tw.WriteHeader(&tar.Header{Typeflag: tar.TypeDir, Name: "node_modules/sub/", Mode: 0o755})
	_ = tw.WriteHeader(&tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/sub/escape", Linkname: "up/../../etc/passwd", Mode: 0o777})
	_ = tw.WriteHeader(&tar.Header{Typeflag: tar.TypeSymlink, Name: "node_modules/sub/up", Linkname: "../..", Mode: 0o777})
	_ = tw.Close()
	_ = gz.Close()

	mu.Lock()
	depArchive = symBuf.Bytes()
	mu.Unlock()

	var symErr ErrorResponse
	status := postJSON(t, client, "http://unix/dep-cache/restore", depcache.RestoreRequest{}, &symErr)
	if status != http.StatusBadRequest || symErr.Code != "symlink_escape" {
		t.Fatalf("expected 400 symlink_escape, got status=%d res=%+v", status, symErr)
	}

	// 2. Archive exceeding configured MaxUnpackBytes returns 413 archive_limit_exceeded.
	var bigBuf bytes.Buffer
	gz2 := gzip.NewWriter(&bigBuf)
	tw2 := tar.NewWriter(gz2)
	body := bytes.Repeat([]byte("X"), 1024)
	_ = tw2.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: "node_modules/big.bin", Size: int64(len(body)), Mode: 0o644})
	_, _ = tw2.Write(body)
	_ = tw2.Close()
	_ = gz2.Close()

	mu.Lock()
	depArchive = bigBuf.Bytes()
	mu.Unlock()

	var limitErr ErrorResponse
	status = postJSON(t, client, "http://unix/dep-cache/restore", depcache.RestoreRequest{}, &limitErr)
	if status != http.StatusRequestEntityTooLarge || limitErr.Code != "archive_limit_exceeded" {
		t.Fatalf("expected 413 archive_limit_exceeded, got status=%d res=%+v", status, limitErr)
	}

	// Any other archive that cannot be unpacked returns 422 archive_unusable, which starts the machine without it.
	mu.Lock()
	depArchive = []byte("not an archive")
	mu.Unlock()
	var unusableErr ErrorResponse
	status = postJSON(t, client, "http://unix/dep-cache/restore", depcache.RestoreRequest{}, &unusableErr)
	if status != http.StatusUnprocessableEntity || unusableErr.Code != "archive_unusable" {
		t.Fatalf("expected 422 archive_unusable, got status=%d res=%+v", status, unusableErr)
	}

	// 3. Commit and dep-cache save with FIFOs present complete promptly without deadlocking dirLocks.
	var commitRes syncer.CommitResponse
	status = postJSON(t, client, "http://unix/commit", syncer.CommitRequest{Ref: syncer.DefaultRef}, &commitRes)
	if status != http.StatusOK || commitRes.TotalFiles != 1 {
		t.Fatalf("POST /commit with FIFO failed: status=%d res=%+v", status, commitRes)
	}
	var saveRes depcache.SaveResponse
	status = postJSON(t, client, "http://unix/dep-cache/save", depcache.SaveRequest{}, &saveRes)
	if status != http.StatusOK || !saveRes.Saved {
		t.Fatalf("POST /dep-cache/save with FIFO failed: status=%d res=%+v", status, saveRes)
	}
}

func postJSON(t *testing.T, client *http.Client, endpoint string, body any, out any) int {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}
	resp, err := client.Post(endpoint, "application/json", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("POST %s: %v", endpoint, err)
	}
	defer resp.Body.Close()
	if out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			t.Fatalf("decode response from %s (status=%d): %v", endpoint, resp.StatusCode, err)
		}
	}
	return resp.StatusCode
}
