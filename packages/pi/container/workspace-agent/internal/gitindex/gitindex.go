// Package gitindex reads which files a Git repository tracks from its index file. It never runs git:
// the repository's configuration belongs to the workspace's user and can name commands to run.
package gitindex

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/safefs"
)

const (
	entryStatBytes  = 40
	entryModeOffset = 24
	flagExtended    = 0x4000
	flagNameLength  = 0x0fff
	typeMask        = 0o170000
	typeRegular     = 0o100000
	typeSymlink     = 0o120000
	maxGitFileBytes = 8 * 1024
	maxPathBytes    = 64 * 1024
)

var errMalformed = errors.New("gitindex: malformed index")

// Read returns the files and symbolic links that the repository in the directory repo of root tracks
// and that keep takes, as paths relative to repo. A repository that splits its index over several files
// (core.splitIndex) gives only those of the first. The paths come from the workspace's user and are
// not checked.
func Read(root *os.Root, repo string, keep func(name []byte) bool) ([]string, error) {
	gitDir, err := directory(root, repo)
	if err != nil {
		return nil, err
	}
	f, _, err := safefs.OpenRegularNoBlock(root, path.Join(gitDir, "index"))
	if err != nil {
		return nil, fmt.Errorf("gitindex: open index: %w", err)
	}
	defer f.Close()

	// The index does not say whether its object names are SHA-1 or SHA-256; only one of them fits.
	for _, hashBytes := range []int{20, 32} {
		if _, err = f.Seek(0, io.SeekStart); err != nil {
			return nil, fmt.Errorf("gitindex: read index: %w", err)
		}
		var names []string
		if names, err = parse(bufio.NewReaderSize(f, maxPathBytes), hashBytes, keep); err == nil {
			return names, nil
		}
	}
	return nil, err
}

// directory returns the repository's Git directory relative to root. In a linked worktree and in a
// submodule .git is a file that names it.
func directory(root *os.Root, repo string) (string, error) {
	dotGit := path.Join(repo, ".git")
	info, err := root.Lstat(dotGit)
	if err != nil {
		return "", fmt.Errorf("gitindex: %w", err)
	}
	if info.IsDir() {
		return dotGit, nil
	}
	f, _, err := safefs.OpenRegularNoBlock(root, dotGit)
	if err != nil {
		return "", fmt.Errorf("gitindex: open %q: %w", dotGit, err)
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxGitFileBytes))
	if err != nil {
		return "", fmt.Errorf("gitindex: read %q: %w", dotGit, err)
	}
	target, ok := strings.CutPrefix(strings.TrimRight(string(data), "\r\n"), "gitdir: ")
	if !ok {
		return "", fmt.Errorf("gitindex: %q names no directory", dotGit)
	}
	if !path.IsAbs(target) {
		return path.Join(repo, target), nil
	}
	real, err := filepath.EvalSymlinks(root.Name())
	if err != nil {
		return "", fmt.Errorf("gitindex: resolve root: %w", err)
	}
	for _, base := range []string{root.Name(), real} {
		if rel, err := filepath.Rel(base, target); err == nil && filepath.IsLocal(rel) {
			return filepath.ToSlash(rel), nil
		}
	}
	return "", fmt.Errorf("gitindex: %q names a directory outside the workspace", dotGit)
}

// parse reads the entries of an index of version 2, 3 or 4, as gitformat-index(5) describes them.
func parse(r *bufio.Reader, hashBytes int, keep func(name []byte) bool) ([]string, error) {
	var header [12]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	version := binary.BigEndian.Uint32(header[4:])
	if string(header[:4]) != "DIRC" || version < 2 || version > 4 {
		return nil, errMalformed
	}
	fixed := make([]byte, entryStatBytes+hashBytes+2)
	var name []byte
	var kept []string
	for left := binary.BigEndian.Uint32(header[8:]); left > 0; left-- {
		if _, err := io.ReadFull(r, fixed); err != nil {
			return nil, err
		}
		size := len(fixed)
		flags := binary.BigEndian.Uint16(fixed[size-2:])
		if flags&flagExtended != 0 {
			if _, err := r.Discard(2); err != nil {
				return nil, err
			}
			size += 2
		}
		shared := 0
		if version == 4 {
			cut, err := readOffset(r)
			if err != nil {
				return nil, err
			}
			if cut > len(name) {
				return nil, errMalformed
			}
			shared = len(name) - cut
		}
		rest, err := r.ReadSlice(0)
		if err != nil {
			return nil, err
		}
		name = append(name[:shared], rest[:len(rest)-1]...)
		if len(name) > maxPathBytes {
			return nil, errMalformed
		}
		if int(flags&flagNameLength) != min(len(name), flagNameLength) {
			return nil, errMalformed
		}
		if version < 4 {
			// One NUL ends the name and up to seven more fill the entry to a multiple of eight bytes.
			if _, err := r.Discard(7 - (size+len(name))%8); err != nil {
				return nil, err
			}
		}
		if kind := binary.BigEndian.Uint32(fixed[entryModeOffset:]) & typeMask; (kind == typeRegular || kind == typeSymlink) && keep(name) {
			kept = append(kept, string(name))
		}
	}
	return kept, nil
}

// readOffset reads the variable-width number that version 4 puts before each name.
func readOffset(r *bufio.Reader) (int, error) {
	value := 0
	for {
		c, err := r.ReadByte()
		if err != nil {
			return 0, err
		}
		value += int(c & 0x7f)
		if c&0x80 == 0 {
			return value, nil
		}
		if value > maxPathBytes {
			return 0, errMalformed
		}
		value = (value + 1) << 7
	}
}
