package scanner

import (
	"context"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestScan10kFilesIncrementalEditDeleteAndExcludedDirs(t *testing.T) {
	ctx := context.Background()
	ws := t.TempDir()

	// Create 10,000 regular files distributed across 100 directories (100 files each).
	const numDirs = 100
	const filesPerDir = 100
	const totalFiles = numDirs * filesPerDir

	for d := 0; d < numDirs; d++ {
		dirPath := filepath.Join(ws, fmt.Sprintf("pkg-%03d", d))
		if err := os.MkdirAll(dirPath, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dirPath, err)
		}
		for f := 0; f < filesPerDir; f++ {
			filePath := filepath.Join(dirPath, fmt.Sprintf("file-%03d.ts", f))
			content := fmt.Sprintf("export const v_%d_%d = %d;\n", d, f, d*filesPerDir+f)
			if err := os.WriteFile(filePath, []byte(content), 0o644); err != nil {
				t.Fatalf("write %s: %v", filePath, err)
			}
		}
	}

	// Create decoy files in every default excluded directory (top-level and nested).
	excludedFixtures := []string{
		"node_modules/left-pad/index.js",
		".venv/lib/python3.12/site-packages/pkg.py",
		".git/objects/pack/pack-123.idx",
		"target/debug/app",
		".next/cache/chunk.js",
		"pkg-000/__pycache__/mod.cpython-312.pyc",
	}
	for _, rel := range excludedFixtures {
		full := filepath.Join(ws, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir excluded %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte("ignored-content"), 0o644); err != nil {
			t.Fatalf("write excluded %s: %v", rel, err)
		}
	}

	// 1. Cold scan: hashes all 10,000 tracked files and skips all 6 excluded directories.
	coldRes, err := Scan(ctx, ws, nil, Options{})
	if err != nil {
		t.Fatalf("cold scan failed: %v", err)
	}
	if coldRes.TotalFiles != totalFiles {
		t.Fatalf("cold TotalFiles = %d, want %d", coldRes.TotalFiles, totalFiles)
	}
	if coldRes.HashedFiles != totalFiles {
		t.Fatalf("cold HashedFiles = %d, want %d", coldRes.HashedFiles, totalFiles)
	}
	if len(coldRes.Changed) != totalFiles {
		t.Fatalf("cold Changed = %d, want %d", len(coldRes.Changed), totalFiles)
	}
	if len(coldRes.Deleted) != 0 {
		t.Fatalf("cold Deleted = %d, want 0", len(coldRes.Deleted))
	}
	if coldRes.SkippedDirs != len(excludedFixtures) {
		t.Fatalf("cold SkippedDirs = %d, want %d", coldRes.SkippedDirs, len(excludedFixtures))
	}

	// Verify atomic index persistence round-trip with strict 0600 permissions.
	indexPath := filepath.Join(t.TempDir(), "state", "index.json")
	if err := SaveIndexAtomic(indexPath, coldRes.NextIndex); err != nil {
		t.Fatalf("SaveIndexAtomic failed: %v", err)
	}
	info, err := os.Lstat(indexPath)
	if err != nil {
		t.Fatalf("stat index: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("index mode = %04o, want 0600", info.Mode().Perm())
	}
	loadedIdx, err := LoadIndex(indexPath)
	if err != nil {
		t.Fatalf("LoadIndex failed: %v", err)
	}
	if len(loadedIdx.Entries) != totalFiles {
		t.Fatalf("loaded index entries = %d, want %d", len(loadedIdx.Entries), totalFiles)
	}

	// 2. Single-file dirty edit: only 1 of 10,000 files should be hashed and marked changed.
	editedRel := "pkg-042/file-007.ts"
	editedFull := filepath.Join(ws, filepath.FromSlash(editedRel))
	if err := os.WriteFile(editedFull, []byte("export const edited = 'changed-with-different-length';\n"), 0o644); err != nil {
		t.Fatalf("edit file: %v", err)
	}

	editRes, err := Scan(ctx, ws, loadedIdx, Options{})
	if err != nil {
		t.Fatalf("incremental edit scan failed: %v", err)
	}
	t.Logf("10,000-file incremental 1-edit scan completed in %v", editRes.Duration)
	if editRes.TotalFiles != totalFiles {
		t.Fatalf("edit TotalFiles = %d, want %d", editRes.TotalFiles, totalFiles)
	}
	if editRes.HashedFiles != 1 {
		t.Fatalf("edit HashedFiles = %d, want 1", editRes.HashedFiles)
	}
	if len(editRes.Changed) != 1 || editRes.Changed[0].Path != editedRel {
		t.Fatalf("edit Changed = %+v, want [%s]", editRes.Changed, editedRel)
	}
	if len(editRes.Deleted) != 0 {
		t.Fatalf("edit Deleted = %v, want empty", editRes.Deleted)
	}

	// 3. Touch-only (mtime changed, identical bytes): hashed once to verify, 0 changed files.
	touchedRel := "pkg-010/file-001.ts"
	touchedFull := filepath.Join(ws, filepath.FromSlash(touchedRel))
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(touchedFull, future, future); err != nil {
		t.Fatalf("chtimes: %v", err)
	}
	touchRes, err := Scan(ctx, ws, editRes.NextIndex, Options{})
	if err != nil {
		t.Fatalf("touch scan failed: %v", err)
	}
	if touchRes.HashedFiles != 1 {
		t.Fatalf("touch HashedFiles = %d, want 1", touchRes.HashedFiles)
	}
	if len(touchRes.Changed) != 0 {
		t.Fatalf("touch Changed = %+v, want empty", touchRes.Changed)
	}

	// 4. Deletion detection: remove 1 file, expect 0 hashed, 0 changed, 1 deleted.
	deletedRel := "pkg-099/file-099.ts"
	if err := os.Remove(filepath.Join(ws, filepath.FromSlash(deletedRel))); err != nil {
		t.Fatalf("remove file: %v", err)
	}
	delRes, err := Scan(ctx, ws, touchRes.NextIndex, Options{})
	if err != nil {
		t.Fatalf("delete scan failed: %v", err)
	}
	if delRes.TotalFiles != totalFiles-1 {
		t.Fatalf("delete TotalFiles = %d, want %d", delRes.TotalFiles, totalFiles-1)
	}
	if delRes.HashedFiles != 0 {
		t.Fatalf("delete HashedFiles = %d, want 0", delRes.HashedFiles)
	}
	if len(delRes.Changed) != 0 {
		t.Fatalf("delete Changed = %+v, want empty", delRes.Changed)
	}
	if len(delRes.Deleted) != 1 || delRes.Deleted[0] != deletedRel {
		t.Fatalf("delete Deleted = %v, want [%s]", delRes.Deleted, deletedRel)
	}
}

func TestScanIgnoresExternalSymlinks(t *testing.T) {
	ctx := context.Background()
	secretDir := t.TempDir()
	secretFile := filepath.Join(secretDir, "token.txt")
	if err := os.WriteFile(secretFile, []byte("top-secret-token"), 0o600); err != nil {
		t.Fatalf("write secret: %v", err)
	}

	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "legit.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatalf("write legit: %v", err)
	}
	if err := os.Symlink(secretFile, filepath.Join(ws, "stolen-link")); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	res, err := Scan(ctx, ws, nil, Options{})
	if err != nil {
		t.Fatalf("scan failed: %v", err)
	}
	if res.TotalFiles != 1 {
		t.Fatalf("TotalFiles = %d, want 1 (symlink must be ignored)", res.TotalFiles)
	}
	if _, ok := res.NextIndex.Entries["stolen-link"]; ok {
		t.Fatalf("scanner must never follow or index symlinks")
	}
}

func TestScanAndHashCandidateDoNotBlockOnFIFO(t *testing.T) {
	ctx := context.Background()
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "legit.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatalf("write legit: %v", err)
	}

	// 1. Static FIFO must be skipped immediately by Scan.
	staticFIFO := filepath.Join(ws, "hang.fifo")
	if err := syscall.Mkfifo(staticFIFO, 0o600); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}
	scanDone := make(chan error, 1)
	go func() {
		res, err := Scan(ctx, ws, nil, Options{})
		if err == nil && res.TotalFiles != 1 {
			err = fmt.Errorf("TotalFiles = %d, want 1 (FIFO must be skipped)", res.TotalFiles)
		}
		scanDone <- err
	}()
	select {
	case err := <-scanDone:
		if err != nil {
			t.Fatalf("Scan with static FIFO failed: %v", err)
		}
	case <-time.After(1 * time.Second):
		t.Fatalf("Scan blocked on static FIFO")
	}

	// 2. Concurrent regular-file <-> FIFO swap between Lstat and Open must never block hashCandidate.
	targetPath := filepath.Join(ws, "swapped.txt")
	if err := os.WriteFile(targetPath, []byte("payload"), 0o644); err != nil {
		t.Fatalf("write swapped: %v", err)
	}
	root, err := os.OpenRoot(ws)
	if err != nil {
		t.Fatalf("OpenRoot: %v", err)
	}
	defer root.Close()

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
			if err := os.WriteFile(regTmp, []byte("payload"), 0o644); err == nil {
				_ = os.Rename(regTmp, targetPath)
			}
		}
	}()

	raceDone := make(chan error, 1)
	go func() {
		buf := make([]byte, defaultHashBufferSize)
		cand := dirtyCandidate{relPath: "swapped.txt"}
		for i := 0; i < 400; i++ {
			outcome := hashCandidate(root, cand, buf)
			if outcome.err != nil {
				raceDone <- outcome.err
				return
			}
		}
		raceDone <- nil
	}()

	select {
	case err := <-raceDone:
		close(stopSwap)
		swapWG.Wait()
		if err != nil {
			t.Fatalf("hashCandidate during FIFO swap returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		close(stopSwap)
		swapWG.Wait()
		if w, err := os.OpenFile(targetPath, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			_ = w.Close()
		}
		t.Fatalf("hashCandidate deadlocked on FIFO swapped between Lstat and Open")
	}
}

func TestScannerUsesNoDirectBlockingRootOpen(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "scanner.go", nil, 0)
	if err != nil {
		t.Fatalf("parse scanner.go: %v", err)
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
		if ident.Name == "root" && sel.Sel.Name == "Open" {
			pos := fset.Position(call.Pos())
			violations = append(violations, pos.String()+": root.Open (must use safefs.OpenRegularNoBlock)")
		}
		return true
	})
	if len(violations) > 0 {
		t.Fatalf("found blocking root.Open calls in scanner.go:\n%v", violations)
	}
}

func TestScanNormalizesGroupWriteModesToCanonicalRepoModes(t *testing.T) {
	ctx := context.Background()
	ws := t.TempDir()

	regPath := filepath.Join(ws, "regular.txt")
	execPath := filepath.Join(ws, "run.sh")
	if err := os.WriteFile(regPath, []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write regular.txt: %v", err)
	}
	if err := os.Chmod(regPath, 0o664); err != nil {
		t.Fatalf("chmod regular.txt: %v", err)
	}
	if err := os.WriteFile(execPath, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatalf("write run.sh: %v", err)
	}
	if err := os.Chmod(execPath, 0o775); err != nil {
		t.Fatalf("chmod run.sh: %v", err)
	}

	res, err := Scan(ctx, ws, nil, Options{})
	if err != nil {
		t.Fatalf("Scan failed: %v", err)
	}
	if got := res.NextIndex.Entries["regular.txt"].Mode; got != 0o644 {
		t.Fatalf("regular.txt canonical mode = %04o, want 0644", got)
	}
	if got := res.NextIndex.Entries["run.sh"].Mode; got != 0o755 {
		t.Fatalf("run.sh canonical mode = %04o, want 0755", got)
	}

	// Changing 0664 -> 0644 must not trigger a mode change; changing 0644 -> 0755 must.
	if err := os.Chmod(regPath, 0o644); err != nil {
		t.Fatalf("chmod 0644: %v", err)
	}
	res2, err := Scan(ctx, ws, res.NextIndex, Options{})
	if err != nil {
		t.Fatalf("second Scan failed: %v", err)
	}
	if len(res2.Changed) != 0 {
		t.Fatalf("expected 0 changed files after 0664->0644, got %+v", res2.Changed)
	}
	if err := os.Chmod(regPath, 0o755); err != nil {
		t.Fatalf("chmod 0755: %v", err)
	}
	res3, err := Scan(ctx, ws, res2.NextIndex, Options{})
	if err != nil {
		t.Fatalf("third Scan failed: %v", err)
	}
	if len(res3.Changed) != 1 || res3.Changed[0].Mode != 0o755 {
		t.Fatalf("expected regular.txt changed to 0755, got %+v", res3.Changed)
	}
}

func BenchmarkScan10kIncremental(b *testing.B) {
	ctx := context.Background()
	ws := b.TempDir()
	for d := 0; d < 100; d++ {
		dirPath := filepath.Join(ws, fmt.Sprintf("d-%03d", d))
		if err := os.MkdirAll(dirPath, 0o755); err != nil {
			b.Fatal(err)
		}
		for f := 0; f < 100; f++ {
			if err := os.WriteFile(filepath.Join(dirPath, fmt.Sprintf("f-%03d.txt", f)), []byte("payload\n"), 0o644); err != nil {
				b.Fatal(err)
			}
		}
	}
	initRes, err := Scan(ctx, ws, nil, Options{})
	if err != nil {
		b.Fatal(err)
	}
	idx := initRes.NextIndex
	targetFile := filepath.Join(ws, "d-050", "f-050.txt")

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := os.WriteFile(targetFile, []byte(fmt.Sprintf("iteration-%d-%d\n", i, i*17)), 0o644); err != nil {
			b.Fatal(err)
		}
		res, err := Scan(ctx, ws, idx, Options{})
		if err != nil {
			b.Fatal(err)
		}
		if res.HashedFiles != 1 {
			b.Fatalf("expected HashedFiles=1, got %d", res.HashedFiles)
		}
		idx = res.NextIndex
	}
}
