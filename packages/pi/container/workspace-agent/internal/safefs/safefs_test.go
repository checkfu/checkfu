package safefs

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestOpenRegularNoBlockRegularFile(t *testing.T) {
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "hello.txt"), []byte("world"), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	root, err := os.OpenRoot(ws)
	if err != nil {
		t.Fatalf("OpenRoot: %v", err)
	}
	defer root.Close()

	f, info, err := OpenRegularNoBlock(root, "hello.txt")
	if err != nil {
		t.Fatalf("OpenRegularNoBlock: %v", err)
	}
	defer f.Close()

	if !info.Mode().IsRegular() || info.Size() != 5 {
		t.Fatalf("unexpected info: mode=%v size=%d", info.Mode(), info.Size())
	}
	data, err := io.ReadAll(f)
	if err != nil || string(data) != "world" {
		t.Fatalf("ReadAll = %q (err=%v), want world", data, err)
	}
}

func TestOpenRegularNoBlockRejectsFIFOWithoutBlocking(t *testing.T) {
	ws := t.TempDir()
	fifoPath := filepath.Join(ws, "pipe")
	if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}
	root, err := os.OpenRoot(ws)
	if err != nil {
		t.Fatalf("OpenRoot: %v", err)
	}
	defer root.Close()

	// 1. Public entry point rejects FIFO immediately.
	done := make(chan error, 1)
	go func() {
		f, _, err := OpenRegularNoBlock(root, "pipe")
		if f != nil {
			_ = f.Close()
		}
		done <- err
	}()
	select {
	case err := <-done:
		if !errors.Is(err, ErrNotRegular) {
			t.Fatalf("OpenRegularNoBlock(fifo) = %v, want ErrNotRegular", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatalf("OpenRegularNoBlock blocked on FIFO")
	}

	// 2. Post-Lstat path (simulating TOCTOU swap right before OpenFile) ALSO must never block.
	doneAfter := make(chan error, 1)
	go func() {
		f, _, err := openRegularNoBlockAfterLstat(root, "pipe", nil)
		if f != nil {
			_ = f.Close()
		}
		doneAfter <- err
	}()
	select {
	case err := <-doneAfter:
		if !errors.Is(err, ErrNotRegular) {
			t.Fatalf("openRegularNoBlockAfterLstat(fifo) = %v, want ErrNotRegular", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatalf("openRegularNoBlockAfterLstat blocked on FIFO")
	}
}

func TestOpenRegularNoBlockRejectsSymlinksDirsAndMissing(t *testing.T) {
	outside := t.TempDir()
	secretPath := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(secretPath, []byte("secret"), 0o600); err != nil {
		t.Fatalf("write secret: %v", err)
	}

	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "inside.txt"), []byte("inside"), 0o644); err != nil {
		t.Fatalf("write inside: %v", err)
	}
	if err := os.Symlink("inside.txt", filepath.Join(ws, "inroot-link")); err != nil {
		t.Fatalf("in-root symlink: %v", err)
	}
	if err := os.Symlink(secretPath, filepath.Join(ws, "escape-link")); err != nil {
		t.Fatalf("escape symlink: %v", err)
	}
	if err := os.Symlink("does-not-exist", filepath.Join(ws, "dangling-link")); err != nil {
		t.Fatalf("dangling symlink: %v", err)
	}
	if err := os.Mkdir(filepath.Join(ws, "subdir"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	root, err := os.OpenRoot(ws)
	if err != nil {
		t.Fatalf("OpenRoot: %v", err)
	}
	defer root.Close()

	// Both public OpenRegularNoBlock and post-Lstat helper must reject all non-regular entries.
	for _, name := range []string{"inroot-link", "escape-link", "dangling-link", "subdir"} {
		if f, _, err := OpenRegularNoBlock(root, name); !errors.Is(err, ErrNotRegular) {
			if f != nil {
				_ = f.Close()
			}
			t.Fatalf("OpenRegularNoBlock(%q) = %v, want ErrNotRegular", name, err)
		}
		if f, _, err := openRegularNoBlockAfterLstat(root, name, nil); !errors.Is(err, ErrNotRegular) {
			if f != nil {
				_ = f.Close()
			}
			t.Fatalf("openRegularNoBlockAfterLstat(%q) = %v, want ErrNotRegular", name, err)
		}
	}

	if f, _, err := OpenRegularNoBlock(root, "missing.txt"); !errors.Is(err, fs.ErrNotExist) {
		if f != nil {
			_ = f.Close()
		}
		t.Fatalf("OpenRegularNoBlock(missing) = %v, want fs.ErrNotExist", err)
	}
}

func TestReadDirNoBlockRejectsFIFOAndSymlinkDir(t *testing.T) {
	ws := t.TempDir()
	if err := os.Mkdir(filepath.Join(ws, "realdir"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.Symlink("realdir", filepath.Join(ws, "linkdir")); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if err := syscall.Mkfifo(filepath.Join(ws, "fifodir"), 0o600); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}
	root, err := os.OpenRoot(ws)
	if err != nil {
		t.Fatalf("OpenRoot: %v", err)
	}
	defer root.Close()

	done := make(chan error, 1)
	go func() {
		_, err := ReadDirNoBlock(root, "fifodir")
		done <- err
	}()
	select {
	case err := <-done:
		if !errors.Is(err, syscall.ENOTDIR) {
			t.Fatalf("ReadDirNoBlock(fifodir) = %v, want ENOTDIR", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatalf("ReadDirNoBlock blocked on FIFO")
	}

	if _, err := ReadDirNoBlock(root, "linkdir"); !errors.Is(err, syscall.ENOTDIR) {
		t.Fatalf("ReadDirNoBlock(linkdir) = %v, want ENOTDIR", err)
	}
}
