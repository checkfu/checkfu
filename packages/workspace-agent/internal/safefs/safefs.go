// Package safefs provides root-confined, non-blocking regular-file and directory
// helpers designed to prevent TOCTOU symlink traversal and FIFO blocking deadlocks
// when operating on workspaces writable by an untrusted UID.
package safefs

import (
	"errors"
	"io/fs"
	"os"
	"sort"
	"syscall"
)

// ErrNotRegular indicates that the target path inside an os.Root is not a
// regular file (for example: a symlink, FIFO, Unix socket, device, or directory).
var ErrNotRegular = errors.New("safefs: not a regular file")

// OpenRegularNoBlock opens relPath inside root strictly as a regular file
// without ever blocking on a FIFO (named pipe) or following symlinks.
//
// Callers must close the returned *os.File when err == nil.
// If relPath does not exist, an error matching fs.ErrNotExist is returned.
// If relPath is (or is concurrently replaced by) a symlink, FIFO, socket,
// device, or directory, ErrNotRegular is returned.
func OpenRegularNoBlock(root *os.Root, relPath string) (*os.File, os.FileInfo, error) {
	linfo, err := root.Lstat(relPath)
	if err != nil {
		return nil, nil, err
	}
	if !linfo.Mode().IsRegular() {
		return nil, nil, ErrNotRegular
	}
	return openRegularNoBlockAfterLstat(root, relPath, linfo)
}

func openRegularNoBlockAfterLstat(root *os.Root, relPath string, linfo os.FileInfo) (*os.File, os.FileInfo, error) {
	// Pass O_NONBLOCK so that if relPath was swapped for a FIFO (named pipe)
	// between Lstat and OpenFile, openat(2) returns immediately instead of
	// blocking indefinitely waiting for a writer while holding server locks.
	f, err := root.OpenFile(relPath, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		// Opening a Unix socket, dangling symlink, or external symlink swapped in
		// after Lstat can fail with ENXIO / EOPNOTSUPP / ELOOP / ENOENT or an
		// os.Root path-escape error. Re-Lstat to classify confirmed non-regular
		// entries cleanly as ErrNotRegular.
		if cur, lerr := root.Lstat(relPath); lerr == nil && !cur.Mode().IsRegular() {
			return nil, nil, ErrNotRegular
		}
		return nil, nil, err
	}

	finfo, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	if !finfo.Mode().IsRegular() {
		_ = f.Close()
		return nil, nil, ErrNotRegular
	}

	// Verify the opened inode matches the Lstat'd regular file so an in-root
	// symlink swapped in between Lstat and OpenFile cannot redirect reads.
	if linfo == nil || !os.SameFile(linfo, finfo) {
		cur, lerr := root.Lstat(relPath)
		if lerr != nil {
			_ = f.Close()
			return nil, nil, lerr
		}
		if !cur.Mode().IsRegular() || !os.SameFile(cur, finfo) {
			_ = f.Close()
			return nil, nil, ErrNotRegular
		}
	}

	return f, finfo, nil
}

// ReadDirNoBlock opens relDir inside root with O_DIRECTORY|O_NONBLOCK so a
// directory swapped for a FIFO or symlink can never block open(2) or redirect
// directory traversal, and returns entries sorted lexicographically by name.
func ReadDirNoBlock(root *os.Root, relDir string) ([]fs.DirEntry, error) {
	linfo, err := root.Lstat(relDir)
	if err != nil {
		return nil, err
	}
	if !linfo.IsDir() {
		return nil, syscall.ENOTDIR
	}

	f, err := root.OpenFile(relDir, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !finfo.IsDir() {
		return nil, syscall.ENOTDIR
	}
	if !os.SameFile(linfo, finfo) {
		cur, lerr := root.Lstat(relDir)
		if lerr != nil {
			return nil, lerr
		}
		if !cur.IsDir() || !os.SameFile(cur, finfo) {
			return nil, syscall.ENOTDIR
		}
	}

	entries, err := f.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].Name() < entries[j].Name()
	})
	return entries, nil
}

// ChmodDir updates the permission bits of relDir inside root using an open
// O_DIRECTORY|O_NONBLOCK file descriptor (never following symlinks or blocking
// on FIFOs), bypassing process umask while preserving any inherited setgid bit.
func ChmodDir(root *os.Root, relDir string, perm fs.FileMode) error {
	linfo, err := root.Lstat(relDir)
	if err != nil {
		return err
	}
	if !linfo.IsDir() {
		return syscall.ENOTDIR
	}

	f, err := root.OpenFile(relDir, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil {
		return err
	}
	if !finfo.IsDir() || !os.SameFile(linfo, finfo) {
		return syscall.ENOTDIR
	}

	want := perm.Perm() | (finfo.Mode() & os.ModeSetgid)
	if finfo.Mode()&(fs.ModePerm|os.ModeSetgid) == want {
		return nil
	}
	return f.Chmod(want)
}

// WalkDir walks the directory tree rooted at startRel inside root using
// non-blocking, symlink-safe ReadDirNoBlock calls and slash-separated relative paths.
func WalkDir(root *os.Root, startRel string, fn fs.WalkDirFunc) error {
	info, err := root.Lstat(startRel)
	if err != nil {
		err = fn(startRel, nil, err)
	} else {
		err = walkDir(root, startRel, fs.FileInfoToDirEntry(info), fn)
	}
	if err == fs.SkipDir || err == fs.SkipAll {
		return nil
	}
	return err
}

func walkDir(root *os.Root, rel string, d fs.DirEntry, fn fs.WalkDirFunc) error {
	if err := fn(rel, d, nil); err != nil || !d.IsDir() {
		if err == fs.SkipDir && d.IsDir() {
			return nil
		}
		return err
	}

	entries, err := ReadDirNoBlock(root, rel)
	if err != nil {
		// If a directory was concurrently replaced with a non-directory (e.g. FIFO/symlink)
		// or deleted, skip descending rather than failing or blocking.
		if errors.Is(err, syscall.ENOTDIR) || errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		err = fn(rel, d, err)
		if err != nil {
			if err == fs.SkipDir && d.IsDir() {
				return nil
			}
			return err
		}
		return nil
	}

	for _, entry := range entries {
		childRel := entry.Name()
		if rel != "." && rel != "" {
			childRel = rel + "/" + entry.Name()
		}
		if err := walkDir(root, childRel, entry, fn); err != nil {
			if err == fs.SkipDir {
				break
			}
			return err
		}
	}
	return nil
}
