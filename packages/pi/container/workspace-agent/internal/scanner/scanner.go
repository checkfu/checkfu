// Package scanner implements a fast, incremental mtime+size workspace file scanner
// with streaming SHA-256 hashing and atomic index persistence.
package scanner

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/safefs"
)

// IndexSchemaVersion is bumped whenever the on-disk index JSON layout changes incompatibly.
const IndexSchemaVersion = 2

// Tree entry modes follow git's: the type bits say whether an entry is a regular file, a symbolic
// link or a directory, and the low bits hold its permissions.
const (
	// ModeTypeMask selects the type bits of a tree entry mode.
	ModeTypeMask uint32 = 0o170000
	// ModeRegular marks a regular file. A mode without type bits is also a regular file.
	ModeRegular uint32 = 0o100000
	// ModeSymlink marks a symbolic link; its blob is the link's target.
	ModeSymlink uint32 = 0o120000
	// ModeDir marks a directory saved on its own: an empty one, or one whose permissions differ
	// from DefaultDirPerm. Its blob is empty.
	ModeDir uint32 = 0o040000
	// DefaultDirPerm is the permission of a directory the tree does not name.
	DefaultDirPerm fs.FileMode = 0o755
	// MaxSymlinkTarget bounds the length of a saved symbolic link's target.
	MaxSymlinkTarget = 4096
	// EmptySHA256 is the SHA-256 of no bytes, the blob of every directory entry.
	EmptySHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
)

const defaultHashBufferSize = 32 * 1024

// DefaultExcludedDirs returns a fresh copy of the directory names excluded from
// repository scanning and syncing: dependency directories, which the dependency cache saves. A file in
// one that its Git repository tracks is saved like any other.
// A .git directory is saved like any other, as ordinary files, links and directories.
func DefaultExcludedDirs() []string {
	return []string{
		"node_modules",
		".venv",
		"target",
		".next",
		"__pycache__",
	}
}

// FileMode is the tree mode of a regular file with the given on-disk mode: its exact permissions.
func FileMode(mode fs.FileMode) uint32 {
	return ModeRegular | uint32(mode.Perm())
}

// EntryType returns the type bits of a tree entry mode, reading a mode without them as a regular file.
func EntryType(mode uint32) uint32 {
	if kind := mode & ModeTypeMask; kind != 0 {
		return kind
	}
	return ModeRegular
}

// SHA256Hex returns the lowercase hex SHA-256 of data.
func SHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// IndexEntry records stat metadata and content hash for a single tracked file, symbolic link or
// directory. A symbolic link's content is its target; a directory's is empty.
type IndexEntry struct {
	Path        string `json:"path"`
	Size        int64  `json:"size"`
	MtimeUnixNs int64  `json:"mtime_ns"`
	Mode        uint32 `json:"mode"`
	SHA256      string `json:"sha256"`
	LinkTarget  string `json:"link_target,omitempty"`
}

// Content returns the bytes a symbolic link or directory entry stores, and false for a regular file,
// whose bytes are on disk.
func (e IndexEntry) Content() ([]byte, bool) {
	switch EntryType(e.Mode) {
	case ModeSymlink:
		return []byte(e.LinkTarget), true
	case ModeDir:
		return nil, true
	default:
		return nil, false
	}
}

// Index stores the cached metadata of tracked workspace files keyed by slash-separated relative path.
type Index struct {
	Version int                   `json:"version"`
	Entries map[string]IndexEntry `json:"entries"`
}

// NewIndex returns an empty initialized Index.
func NewIndex() *Index {
	return &Index{
		Version: IndexSchemaVersion,
		Entries: make(map[string]IndexEntry),
	}
}

// Clone returns a shallow copy of the index and its entries map.
func (idx *Index) Clone() *Index {
	out := NewIndex()
	if idx == nil {
		return out
	}
	for k, v := range idx.Entries {
		out.Entries[k] = v
	}
	return out
}

// SortedEntries returns all entries sorted lexicographically by Path.
func (idx *Index) SortedEntries() []IndexEntry {
	if idx == nil || len(idx.Entries) == 0 {
		return nil
	}
	entries := make([]IndexEntry, 0, len(idx.Entries))
	for _, entry := range idx.Entries {
		entries = append(entries, entry)
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].Path < entries[j].Path
	})
	return entries
}

// errTooManyTracked ends a walk that found more tracked files in ExcludedDirs than the options allow.
var errTooManyTracked = errors.New("scanner: too many tracked files in excluded directories")

// Options configures a workspace scan.
type Options struct {
	// ExcludedDirs lists directory base names to skip, but for the files in them that Git tracks.
	// When nil, DefaultExcludedDirs() is used. Pass an explicit empty slice
	// ([]string{}) to disable all exclusions.
	ExcludedDirs []string
	// SkipTracked leaves out the files in ExcludedDirs that Git tracks too.
	SkipTracked bool
	// MaxTrackedFiles, unless it is 0, leaves out all files in ExcludedDirs when Git tracks more there.
	MaxTrackedFiles int
	// MaxTrackedBytes, unless it is 0, leaves out a larger file in ExcludedDirs that Git tracks, and
	// all files there when the others are larger together.
	MaxTrackedBytes int64
	// HashWorkers controls how many dirty files are hashed concurrently.
	// Defaults to min(runtime.NumCPU(), 6), at least 1.
	HashWorkers int
}

// ScanResult describes the outcome of scanning a workspace root against a prior index.
type ScanResult struct {
	NextIndex   *Index
	Changed     []IndexEntry
	Deleted     []string
	TotalFiles  int
	HashedFiles int
	SkippedDirs int
	// TrackedFiles counts the recorded files in ExcludedDirs.
	TrackedFiles int
	Duration     time.Duration
}

type dirtyCandidate struct {
	relPath string
	size    int64
	mtimeNs int64
	mode    uint32
	hadPrev bool
	prev    IndexEntry
}

type hashOutcome struct {
	entry   IndexEntry
	changed bool
	missing bool
	err     error
}

// Scan walks rootDir, compares regular files against prev using mtime+size+mode,
// streams SHA-256 ONLY for dirty candidates, and reports additions, modifications, and deletions.
// Symbolic links are recorded with their targets and never followed. Directories are recorded
// when they hold nothing else that is recorded or when their permissions are not DefaultDirPerm.
// FIFOs, Unix sockets and device nodes are skipped, so an unprivileged workspace process cannot
// trick the workspace agent into reading files outside rootDir or hanging on a named pipe.
func Scan(ctx context.Context, rootDir string, prev *Index, opts Options) (*ScanResult, error) {
	start := time.Now()
	if rootDir == "" {
		return nil, errors.New("scanner: rootDir is required")
	}

	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, fmt.Errorf("scanner: resolve rootDir: %w", err)
	}

	root, err := os.OpenRoot(absRoot)
	if err != nil {
		return nil, fmt.Errorf("scanner: open root %q: %w", absRoot, err)
	}
	defer root.Close()

	excludedList := opts.ExcludedDirs
	if excludedList == nil {
		excludedList = DefaultExcludedDirs()
	}
	excluded := newExclusion(root, excludedList)
	excluded.skipTracked = opts.SkipTracked
	trackedFiles := 0
	var trackedBytes int64
	countTracked := func(size int64) error {
		trackedFiles++
		trackedBytes += size
		if opts.MaxTrackedFiles > 0 && trackedFiles > opts.MaxTrackedFiles ||
			opts.MaxTrackedBytes > 0 && trackedBytes > opts.MaxTrackedBytes {
			return errTooManyTracked
		}
		return nil
	}

	var prevEntries map[string]IndexEntry
	if prev != nil {
		prevEntries = prev.Entries
	}

	nextIndex := NewIndex()
	if len(prevEntries) > 0 {
		nextIndex.Entries = make(map[string]IndexEntry, len(prevEntries))
	}

	var dirty []dirtyCandidate
	skippedDirs := 0
	var linkChanged []IndexEntry
	// Directories, and those holding something that is recorded and so recreates them.
	dirs := make(map[string]fs.FileMode)
	held := make(map[string]struct{})
	markHeld := func(rel string) {
		for parent := path.Dir(rel); parent != "." && parent != "/"; parent = path.Dir(parent) {
			if _, done := held[parent]; done {
				return
			}
			held[parent] = struct{}{}
		}
	}
	keep := func(entry IndexEntry) {
		nextIndex.Entries[entry.Path] = entry
		prevEntry, hadPrev := prevEntries[entry.Path]
		if !hadPrev || prevEntry.SHA256 != entry.SHA256 || prevEntry.Mode != entry.Mode {
			linkChanged = append(linkChanged, entry)
		}
	}

	walkErr := safefs.WalkDir(root, ".", func(relSlash string, d fs.DirEntry, err error) error {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		if relSlash == "." {
			return nil
		}

		if excluded.leavesOut(relSlash, d) {
			if d.IsDir() {
				skippedDirs++
				return fs.SkipDir
			}
			return nil
		}

		if d.IsDir() {
			info, err := d.Info()
			if err != nil {
				if errors.Is(err, fs.ErrNotExist) {
					return nil
				}
				return err
			}
			dirs[relSlash] = info.Mode().Perm()
			markHeld(relSlash)
			return nil
		}

		// A symbolic link is saved as its target and never followed.
		if d.Type()&fs.ModeSymlink != 0 {
			target, err := root.Readlink(relSlash)
			if err != nil {
				if errors.Is(err, fs.ErrNotExist) {
					return nil
				}
				return err
			}
			if len(target) > MaxSymlinkTarget {
				return fmt.Errorf("scanner: symlink %q target is over %d bytes", relSlash, MaxSymlinkTarget)
			}
			if excluded.isInside(relSlash) {
				if err := countTracked(int64(len(target))); err != nil {
					return err
				}
			}
			keep(IndexEntry{
				Path:       relSlash,
				Size:       int64(len(target)),
				Mode:       ModeSymlink,
				SHA256:     SHA256Hex([]byte(target)),
				LinkTarget: target,
			})
			markHeld(relSlash)
			return nil
		}

		// Never open FIFOs, sockets or devices.
		if !d.Type().IsRegular() {
			return nil
		}

		info, err := d.Info()
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		if !info.Mode().IsRegular() {
			return nil
		}

		size := info.Size()
		if excluded.isInside(relSlash) {
			if opts.MaxTrackedBytes > 0 && size > opts.MaxTrackedBytes {
				return nil
			}
			if err := countTracked(size); err != nil {
				return err
			}
		}
		markHeld(relSlash)
		mtimeNs := info.ModTime().UnixNano()
		mode := FileMode(info.Mode())

		prevEntry, hadPrev := prevEntries[relSlash]
		if hadPrev &&
			prevEntry.Size == size &&
			prevEntry.MtimeUnixNs == mtimeNs &&
			prevEntry.Mode == mode &&
			prevEntry.SHA256 != "" {
			nextIndex.Entries[relSlash] = prevEntry
			return nil
		}

		dirty = append(dirty, dirtyCandidate{
			relPath: relSlash,
			size:    size,
			mtimeNs: mtimeNs,
			mode:    mode,
			hadPrev: hadPrev,
			prev:    prevEntry,
		})
		return nil
	})
	if errors.Is(walkErr, errTooManyTracked) {
		opts.SkipTracked = true
		return Scan(ctx, rootDir, prev, opts)
	}
	if walkErr != nil {
		return nil, fmt.Errorf("scanner: walk %q: %w", absRoot, walkErr)
	}

	var changed []IndexEntry
	hashedFiles := 0

	if len(dirty) > 0 {
		workers := opts.HashWorkers
		if workers <= 0 {
			workers = min(runtime.NumCPU(), 6)
			if workers < 1 {
				workers = 1
			}
		}
		if workers > len(dirty) {
			workers = len(dirty)
		}

		outcomes := make([]hashOutcome, len(dirty))
		jobs := make(chan int, len(dirty))
		for i := range dirty {
			jobs <- i
		}
		close(jobs)

		hashCtx, cancel := context.WithCancel(ctx)
		defer cancel()

		var wg sync.WaitGroup
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				buf := make([]byte, defaultHashBufferSize)
				for idx := range jobs {
					if hashCtx.Err() != nil {
						outcomes[idx] = hashOutcome{err: hashCtx.Err()}
						continue
					}
					cand := dirty[idx]
					outcome := hashCandidate(root, cand, buf)
					outcomes[idx] = outcome
					if outcome.err != nil {
						cancel()
					}
				}
			}()
		}
		wg.Wait()

		for _, outcome := range outcomes {
			if outcome.err != nil {
				return nil, outcome.err
			}
			if outcome.missing {
				continue
			}
			hashedFiles++
			nextIndex.Entries[outcome.entry.Path] = outcome.entry
			if outcome.changed {
				changed = append(changed, outcome.entry)
			}
		}
	}

	for rel, perm := range dirs {
		if _, holds := held[rel]; holds && perm == DefaultDirPerm {
			continue
		}
		keep(IndexEntry{Path: rel, Mode: ModeDir | uint32(perm), SHA256: EmptySHA256})
	}
	changed = append(changed, linkChanged...)

	var deleted []string
	for prevPath := range prevEntries {
		if _, exists := nextIndex.Entries[prevPath]; !exists {
			deleted = append(deleted, prevPath)
		}
	}

	sort.Slice(changed, func(i, j int) bool {
		return changed[i].Path < changed[j].Path
	})
	sort.Strings(deleted)

	return &ScanResult{
		NextIndex:    nextIndex,
		Changed:      changed,
		Deleted:      deleted,
		TotalFiles:   len(nextIndex.Entries),
		HashedFiles:  hashedFiles,
		SkippedDirs:  skippedDirs,
		TrackedFiles: trackedFiles,
		Duration:     time.Since(start),
	}, nil
}

func hashCandidate(root *os.Root, cand dirtyCandidate, buf []byte) hashOutcome {
	// Open via safefs.OpenRegularNoBlock so a FIFO or symlink swapped in after WalkDir
	// can never block open(2) or redirect reads outside root.
	f, finfo, err := safefs.OpenRegularNoBlock(root, cand.relPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, safefs.ErrNotRegular) {
			return hashOutcome{missing: true}
		}
		return hashOutcome{err: fmt.Errorf("scanner: open %q: %w", cand.relPath, err)}
	}
	defer f.Close()

	h := sha256.New()
	n, err := io.CopyBuffer(h, f, buf)
	if err != nil {
		return hashOutcome{err: fmt.Errorf("scanner: hash %q: %w", cand.relPath, err)}
	}

	digest := hex.EncodeToString(h.Sum(nil))
	mode := FileMode(finfo.Mode())
	entry := IndexEntry{
		Path:        cand.relPath,
		Size:        n,
		MtimeUnixNs: finfo.ModTime().UnixNano(),
		Mode:        mode,
		SHA256:      digest,
	}

	isChanged := !cand.hadPrev || cand.prev.SHA256 != digest || cand.prev.Mode != mode
	return hashOutcome{
		entry:   entry,
		changed: isChanged,
	}
}

// HashReader computes the streaming SHA-256 hex digest and byte length of r.
func HashReader(r io.Reader) (string, int64, error) {
	h := sha256.New()
	buf := make([]byte, defaultHashBufferSize)
	n, err := io.CopyBuffer(h, r, buf)
	if err != nil {
		return "", n, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// HashFileInRoot computes the streaming SHA-256 hex digest and byte length of relPath
// inside root, verifying without blocking that the target is a regular file.
func HashFileInRoot(root *os.Root, relPath string) (string, int64, error) {
	f, _, err := safefs.OpenRegularNoBlock(root, relPath)
	if err != nil {
		if errors.Is(err, safefs.ErrNotRegular) {
			return "", 0, fmt.Errorf("scanner: %q is not a regular file: %w", relPath, err)
		}
		return "", 0, err
	}
	defer f.Close()

	return HashReader(f)
}

// LoadIndex reads a persisted JSON index from path.
// If the file does not exist, an empty initialized Index is returned with a nil error.
func LoadIndex(path string) (*Index, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return NewIndex(), nil
		}
		return nil, fmt.Errorf("scanner: read index %q: %w", path, err)
	}
	var idx Index
	if err := json.Unmarshal(data, &idx); err != nil {
		return nil, fmt.Errorf("scanner: decode index %q: %w", path, err)
	}
	if idx.Version != IndexSchemaVersion {
		return NewIndex(), nil
	}
	if idx.Entries == nil {
		idx.Entries = make(map[string]IndexEntry)
	}
	return &idx, nil
}

// SaveIndexAtomic writes idx as JSON to a temporary file in path's parent directory
// with 0600 permissions, fsyncs it, and atomically renames it into place.
func SaveIndexAtomic(path string, idx *Index) error {
	if idx == nil {
		idx = NewIndex()
	}
	if idx.Version == 0 {
		idx.Version = IndexSchemaVersion
	}
	if idx.Entries == nil {
		idx.Entries = make(map[string]IndexEntry)
	}

	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("scanner: create index dir %q: %w", dir, err)
	}

	tmp, err := os.CreateTemp(dir, ".index-*.tmp")
	if err != nil {
		return fmt.Errorf("scanner: create temp index in %q: %w", dir, err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("scanner: chmod temp index: %w", err)
	}

	enc := json.NewEncoder(tmp)
	if err := enc.Encode(idx); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("scanner: encode index: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("scanner: sync temp index: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("scanner: close temp index: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("scanner: rename index into place: %w", err)
	}
	cleanup = false
	return nil
}

// ValidateRelativePath verifies that p is a clean, non-empty, slash-separated relative path
// without NUL bytes, leading slashes, Windows volume prefixes, or ".." traversal segments.
func ValidateRelativePath(p string) (string, error) {
	if p == "" {
		return "", errors.New("empty path")
	}
	if strings.ContainsRune(p, 0) {
		return "", fmt.Errorf("invalid NUL byte in path %q", p)
	}
	if strings.ContainsRune(p, '\\') {
		return "", fmt.Errorf("backslash not allowed in repo path %q", p)
	}
	if strings.HasPrefix(p, "/") {
		return "", fmt.Errorf("absolute path not allowed: %q", p)
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("invalid path segment %q in %q", seg, p)
		}
	}
	return p, nil
}
