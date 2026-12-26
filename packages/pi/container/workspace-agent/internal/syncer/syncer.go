// Package syncer implements the bounded-concurrency HTTP client that hydrates
// workspaces from and commits incremental changes to Checkfu's RepoLineageDO.
package syncer

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/safefs"
	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/scanner"
)

const (
	// DefaultStorageOrigin is the fixed internal storage proxy origin intercepted by the host.
	DefaultStorageOrigin = "http://checkfu-storage.internal"
	// DefaultRepoEndpoint is the default proxied repo endpoint inside the container.
	DefaultRepoEndpoint = DefaultStorageOrigin + "/repo"
	// DefaultRef is used when a hydrate or commit request omits ref.
	DefaultRef = "refs/heads/main"
	// DefaultConcurrency is the default number of parallel RepoLineageDO HTTP workers.
	DefaultConcurrency = 6
	// MaxConcurrency enforces Checkfu's architecture invariant bounding DO R2 concurrency
	// to at most 6 in-flight requests per invocation.
	MaxConcurrency = 6

	// MaxBlobBytes is the largest blob the storage proxy accepts; a larger file cannot be committed.
	MaxBlobBytes = 512 << 20
	// MaxCommitBytes is the largest commit body, the changes a commit makes, the storage proxy accepts.
	MaxCommitBytes = 64 << 20
	// maxTrackedFiles bounds the tracked files in dependency directories that a commit takes, since a
	// save sends one request for each new file and a restore one for each file.
	maxTrackedFiles = 2_000

	stateSchemaVersion = 3
	streamBufSize      = 32 * 1024
)

var (
	// ErrInvalidRequest indicates a malformed or incomplete hydrate/commit request.
	ErrInvalidRequest = errors.New("syncer: invalid request")
	// ErrUpstream indicates a non-success HTTP status from RepoLineageDO.
	ErrUpstream = errors.New("syncer: upstream RepoLineageDO error")
	// ErrDigestMismatch indicates downloaded blob bytes did not match their content SHA-256.
	ErrDigestMismatch = errors.New("syncer: blob sha256 mismatch")
	// ErrTooLarge indicates a workspace the storage proxy would refuse: a file over the blob limit,
	// or a tree over the commit or tree limit. Nothing is uploaded; the host saves the workspace another way.
	ErrTooLarge = errors.New("syncer: workspace exceeds storage limits")

	errTooLargeWithTracked = errors.New("syncer: too large with the tracked files in dependency directories")
	// errFileChanged indicates that a file no longer holds the bytes its scan hashed.
	errFileChanged = errors.New("syncer: file changed while it was saved")
)

// UpstreamError wraps an HTTP status failure from the workspace storage proxy.
type UpstreamError struct {
	Method     string
	Path       string
	StatusCode int
	Body       string
}

func (e *UpstreamError) Error() string {
	if e.Body != "" {
		return fmt.Sprintf("syncer: %s %s returned HTTP %d: %s", e.Method, e.Path, e.StatusCode, e.Body)
	}
	return fmt.Sprintf("syncer: %s %s returned HTTP %d", e.Method, e.Path, e.StatusCode)
}

func (e *UpstreamError) Unwrap() error {
	return ErrUpstream
}

// TreeEntry describes one entry in a RepoLineageDO tree manifest: a regular file, a symbolic link
// whose blob is its target, or a directory whose blob is empty. Mode follows scanner.ModeRegular,
// scanner.ModeSymlink and scanner.ModeDir.
type TreeEntry struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
	Mode   uint32 `json:"mode,omitempty"`
}

// TreeManifest is returned by GET /tree on the workspace storage proxy.
type TreeManifest struct {
	Ref      string      `json:"ref"`
	CommitID string      `json:"commit_id"`
	TreeID   string      `json:"tree_id,omitempty"`
	Entries  []TreeEntry `json:"entries"`
}

// HydrateRequest describes a POST /hydrate control call.
type HydrateRequest struct {
	Ref             string   `json:"ref,omitempty"`
	CommitID        string   `json:"commit_id,omitempty"`
	TargetDir       string   `json:"target_dir,omitempty"`
	ExcludedDirs    []string `json:"excluded_dirs,omitempty"`
	Concurrency     int      `json:"concurrency,omitempty"`
	AllowMissingRef bool     `json:"allow_missing_ref,omitempty"`
	// Roots, when set, replaces TargetDir; see CommitRequest.Roots. A tree saved without roots is
	// hydrated into the first root.
	Roots []string `json:"roots,omitempty"`
}

// HydrateResponse summarizes the outcome of a hydrate operation.
type HydrateResponse struct {
	Ref             string `json:"ref"`
	CommitID        string `json:"commit_id"`
	TreeID          string `json:"tree_id,omitempty"`
	TargetDir       string `json:"target_dir"`
	TotalFiles      int    `json:"total_files"`
	DownloadedFiles int    `json:"downloaded_files"`
	SkippedFiles    int    `json:"skipped_files"`
	RemovedFiles    int    `json:"removed_files"`
	BytesDownloaded int64  `json:"bytes_downloaded"`
	DurationMS      int64  `json:"duration_ms"`
}

// CommitRequest describes a POST /commit control call.
type CommitRequest struct {
	Ref            string   `json:"ref,omitempty"`
	ParentCommitID string   `json:"parent_commit_id,omitempty"`
	Message        string   `json:"message,omitempty"`
	TargetDir      string   `json:"target_dir,omitempty"`
	ExcludedDirs   []string `json:"excluded_dirs,omitempty"`
	Concurrency    int      `json:"concurrency,omitempty"`
	// Roots, when set, replaces TargetDir: absolute directories saved in one tree, each under its
	// path without the leading slash ("/workspace/a.txt" is "workspace/a.txt"), each marked by a
	// directory entry at that path. ExcludedDirs applies to the first root only, whose dependency
	// directories the dependency cache saves; the other roots are saved whole.
	Roots []string `json:"roots,omitempty"`
}

// CommitResponse summarizes the outcome of an incremental commit operation.
type CommitResponse struct {
	CommitID      string `json:"commit_id"`
	TreeID        string `json:"tree_id,omitempty"`
	Ref           string `json:"ref"`
	ChangedFiles  int    `json:"changed_files"`
	DeletedFiles  int    `json:"deleted_files"`
	UploadedBlobs int    `json:"uploaded_blobs"`
	HashedFiles   int    `json:"hashed_files"`
	TotalFiles    int    `json:"total_files"`
	ScanMS        int64  `json:"scan_ms"`
	CommitMS      int64  `json:"commit_ms"`
}

// Config configures a Syncer instance.
type Config struct {
	// StateDir stores per-(targetDir, ref) index and head commit files with 0600 perms.
	// If empty, state is kept in memory for the lifetime of the Syncer.
	StateDir string
	// RepoEndpoint overrides the fixed internal storage proxy repo endpoint (for tests).
	// If empty, DefaultRepoEndpoint is used.
	RepoEndpoint string
	// HTTPClient is used for storage proxy requests. If nil, a bounded default client is created.
	HTTPClient *http.Client
	// DefaultConcurrency bounds parallel RepoLineageDO requests (clamped to [1, 6]).
	DefaultConcurrency int
	// MaxBlobBytes and MaxCommitBytes override the storage proxy's limits (for tests).
	MaxBlobBytes   int64
	MaxCommitBytes int
}

type refState struct {
	Version      int            `json:"version"`
	TargetDir    string         `json:"target_dir"`
	Ref          string         `json:"ref"`
	HeadCommitID string         `json:"head_commit_id"`
	Index        *scanner.Index `json:"index"`
	// IndexIsTree is set when Index lists exactly the tree of HeadCommitID, so that a commit can
	// send only how the workspace differs from it.
	IndexIsTree bool `json:"index_is_tree"`
	// SkipTracked is set once a commit was over a limit with the tracked files in dependency
	// directories. It stays for this machine, so that they are not hashed again for each commit.
	SkipTracked bool `json:"skip_tracked,omitempty"`
}

// Syncer performs bounded-concurrency hydrate and incremental commit operations
// against the host storage proxy while maintaining a local mtime+size index per (targetDir, ref).
type Syncer struct {
	stateDir           string
	repoEndpoint       string
	client             *http.Client
	defaultConcurrency int
	maxBlobBytes       int64
	maxCommitBytes     int

	memMu    sync.Mutex
	memState map[string]*refState
}

// NewHTTPClient returns the bounded client a Syncer uses when Config.HTTPClient is nil.
func NewHTTPClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConns = MaxConcurrency * 2
	transport.MaxIdleConnsPerHost = MaxConcurrency
	transport.MaxConnsPerHost = MaxConcurrency
	// A blob of MaxBlobBytes moves in one request, so the whole exchange gets the time that takes;
	// a host that stops answering is caught by the header wait, which starts once the body is sent.
	transport.ResponseHeaderTimeout = 2 * time.Minute
	return &http.Client{
		Transport: transport,
		Timeout:   15 * time.Minute,
	}
}

// New creates a new Syncer.
func New(cfg Config) *Syncer {
	client := cfg.HTTPClient
	if client == nil {
		client = NewHTTPClient()
	}
	repoEndpoint := cfg.RepoEndpoint
	if repoEndpoint == "" {
		repoEndpoint = DefaultRepoEndpoint
	}
	maxBlob := cfg.MaxBlobBytes
	if maxBlob <= 0 {
		maxBlob = MaxBlobBytes
	}
	maxCommit := cfg.MaxCommitBytes
	if maxCommit <= 0 {
		maxCommit = MaxCommitBytes
	}
	return &Syncer{
		stateDir:           cfg.StateDir,
		repoEndpoint:       repoEndpoint,
		client:             client,
		defaultConcurrency: clampConcurrency(cfg.DefaultConcurrency, DefaultConcurrency),
		maxBlobBytes:       maxBlob,
		maxCommitBytes:     maxCommit,
		memState:           make(map[string]*refState),
	}
}

// Hydrate materializes a RepoLineageDO tree into req.TargetDir, skipping local files whose
// size and SHA-256 already match, downloading only missing/changed blobs with bounded concurrency
// (<=6), and removing stale files while preserving excluded dependency directories.
func (s *Syncer) Hydrate(ctx context.Context, req HydrateRequest) (*HydrateResponse, error) {
	start := time.Now()

	baseURL, err := validateEndpoint(s.repoEndpoint)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	roots, stateTarget, err := resolveRoots(req.TargetDir, req.Roots)
	if err != nil {
		return nil, err
	}

	ref := req.Ref
	if ref == "" {
		ref = DefaultRef
	}
	concurrency := clampConcurrency(req.Concurrency, s.defaultConcurrency)

	manifest, err := s.fetchTree(ctx, baseURL, ref, req.CommitID, req.AllowMissingRef)
	if err != nil {
		return nil, err
	}

	// Validate all manifest entries before mutating anything on disk.
	wanted := make(map[string]TreeEntry, len(manifest.Entries))
	validatedEntries := make([]TreeEntry, 0, len(manifest.Entries))
	for _, entry := range manifest.Entries {
		cleanPath, err := scanner.ValidateRelativePath(entry.Path)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid manifest path %q: %v", ErrInvalidRequest, entry.Path, err)
		}
		sha, err := validateSHA256(entry.SHA256)
		if err != nil {
			return nil, fmt.Errorf("%w: entry %q: %v", ErrInvalidRequest, cleanPath, err)
		}
		if entry.Size < 0 {
			return nil, fmt.Errorf("%w: entry %q has negative size %d", ErrInvalidRequest, cleanPath, entry.Size)
		}
		if _, dup := wanted[cleanPath]; dup {
			return nil, fmt.Errorf("%w: duplicate manifest path %q", ErrInvalidRequest, cleanPath)
		}
		switch scanner.EntryType(entry.Mode) {
		case scanner.ModeRegular:
		case scanner.ModeSymlink:
			if entry.Size < 1 || entry.Size > scanner.MaxSymlinkTarget {
				return nil, fmt.Errorf("%w: symlink %q has target size %d", ErrInvalidRequest, cleanPath, entry.Size)
			}
		case scanner.ModeDir:
			if entry.Size != 0 {
				return nil, fmt.Errorf("%w: directory %q has size %d", ErrInvalidRequest, cleanPath, entry.Size)
			}
		default:
			return nil, fmt.Errorf("%w: entry %q has unsupported mode %o", ErrInvalidRequest, cleanPath, entry.Mode)
		}
		norm := TreeEntry{
			Path:   cleanPath,
			SHA256: sha,
			Size:   entry.Size,
			Mode:   entry.Mode,
		}
		wanted[cleanPath] = norm
		validatedEntries = append(validatedEntries, norm)
	}
	// Nothing may sit beneath a file or a symbolic link: writing it would follow the link.
	for _, entry := range validatedEntries {
		for parent := path.Dir(entry.Path); parent != "."; parent = path.Dir(parent) {
			if above, ok := wanted[parent]; ok && scanner.EntryType(above.Mode) != scanner.ModeDir {
				return nil, fmt.Errorf("%w: entry %q is beneath non-directory %q", ErrInvalidRequest, entry.Path, parent)
			}
		}
	}
	parts, rooted, err := partitionEntries(roots, wanted, validatedEntries)
	if err != nil {
		return nil, err
	}

	nextIndex := scanner.NewIndex()
	if rooted {
		for _, root := range roots {
			nextIndex.Entries[root.prefix] = root.marker()
		}
	}
	var totals hydrateStats
	for i, root := range roots {
		excluded := []string{}
		if i == 0 {
			excluded = req.ExcludedDirs
			if excluded == nil {
				excluded = scanner.DefaultExcludedDirs()
			}
		}
		index, stats, err := s.hydrateDir(ctx, baseURL, root.abs, parts[i], excluded, concurrency)
		if err != nil {
			return nil, err
		}
		for _, entry := range index.Entries {
			entry.Path = root.join(entry.Path)
			nextIndex.Entries[entry.Path] = entry
		}
		totals.downloaded += stats.downloaded
		totals.skipped += stats.skipped
		totals.removed += stats.removed
		totals.bytes += stats.bytes
	}

	resolvedRef := manifest.Ref
	if resolvedRef == "" {
		resolvedRef = ref
	}

	state := &refState{
		Version:      stateSchemaVersion,
		TargetDir:    stateTarget,
		Ref:          resolvedRef,
		HeadCommitID: manifest.CommitID,
		Index:        nextIndex,
		IndexIsTree:  indexListsTree(nextIndex, validatedEntries),
	}
	if err := s.saveState(stateTarget, resolvedRef, state); err != nil {
		return nil, err
	}

	return &HydrateResponse{
		Ref:             resolvedRef,
		CommitID:        manifest.CommitID,
		TreeID:          manifest.TreeID,
		TargetDir:       roots[0].abs,
		TotalFiles:      len(validatedEntries),
		DownloadedFiles: totals.downloaded,
		SkippedFiles:    totals.skipped,
		RemovedFiles:    totals.removed,
		BytesDownloaded: totals.bytes,
		DurationMS:      time.Since(start).Milliseconds(),
	}, nil
}

type hydrateStats struct {
	downloaded int
	skipped    int
	removed    int
	bytes      int64
}

// hydrateDir materializes entries, with paths relative to absTarget, into absTarget.
func (s *Syncer) hydrateDir(
	ctx context.Context,
	baseURL *url.URL,
	absTarget string,
	entries []TreeEntry,
	excludedList []string,
	concurrency int,
) (*scanner.Index, hydrateStats, error) {
	wanted := make(map[string]TreeEntry, len(entries))
	for _, entry := range entries {
		wanted[entry.Path] = entry
	}
	validatedEntries := entries

	if err := os.MkdirAll(absTarget, 0o775); err != nil {
		return nil, hydrateStats{}, fmt.Errorf("syncer: create target_dir %q: %w", absTarget, err)
	}
	realTarget, err := filepath.EvalSymlinks(absTarget)
	if err != nil {
		return nil, hydrateStats{}, fmt.Errorf("syncer: eval target_dir symlinks: %w", err)
	}

	root, err := os.OpenRoot(realTarget)
	if err != nil {
		return nil, hydrateStats{}, fmt.Errorf("syncer: open target root %q: %w", realTarget, err)
	}
	defer root.Close()

	nextIndex := scanner.NewIndex()
	var indexMu sync.Mutex

	var toDownload []TreeEntry
	var dirEntries []TreeEntry
	var linkEntries []TreeEntry
	linkTargets := make(map[string]string)
	skippedFiles := 0

	// Check local disk first: skip files whose local size + sha256 already match target tree.
	for _, entry := range validatedEntries {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, hydrateStats{}, ctxErr
		}
		switch scanner.EntryType(entry.Mode) {
		case scanner.ModeDir:
			dirEntries = append(dirEntries, entry)
			continue
		case scanner.ModeSymlink:
			linkEntries = append(linkEntries, entry)
			if target, err := root.Readlink(entry.Path); err == nil && scanner.SHA256Hex([]byte(target)) == entry.SHA256 {
				skippedFiles++
				linkTargets[entry.Path] = target
				continue
			}
			toDownload = append(toDownload, entry)
			continue
		}
		matched, idxEntry, err := matchLocalFile(root, entry)
		if err != nil {
			return nil, hydrateStats{}, err
		}
		if matched {
			skippedFiles++
			nextIndex.Entries[entry.Path] = idxEntry
			continue
		}
		toDownload = append(toDownload, entry)
	}

	// Ensure every directory the tree names, and every parent, exists safely before parallel downloads begin.
	for _, entry := range dirEntries {
		if err := ensureDirInRoot(root, entry.Path); err != nil {
			return nil, hydrateStats{}, err
		}
	}
	for _, entry := range toDownload {
		parent := path.Dir(entry.Path)
		if parent != "." && parent != "" {
			if err := ensureDirInRoot(root, parent); err != nil {
				return nil, hydrateStats{}, err
			}
		}
	}

	var bytesDownloaded atomic.Int64
	var downloadedFiles atomic.Int32

	if len(toDownload) > 0 {
		workers := concurrency
		if workers > len(toDownload) {
			workers = len(toDownload)
		}

		dlCtx, cancel := context.WithCancel(ctx)
		defer cancel()

		jobs := make(chan TreeEntry, len(toDownload))
		for _, entry := range toDownload {
			jobs <- entry
		}
		close(jobs)

		var firstErr error
		var errOnce sync.Once
		var wg sync.WaitGroup

		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				buf := make([]byte, streamBufSize)
				for entry := range jobs {
					if dlCtx.Err() != nil {
						return
					}
					if scanner.EntryType(entry.Mode) == scanner.ModeSymlink {
						target, err := s.downloadLinkTarget(dlCtx, baseURL, entry)
						if err != nil {
							errOnce.Do(func() {
								firstErr = err
								cancel()
							})
							return
						}
						bytesDownloaded.Add(entry.Size)
						downloadedFiles.Add(1)
						indexMu.Lock()
						linkTargets[entry.Path] = target
						indexMu.Unlock()
						continue
					}
					idxEntry, written, err := s.downloadAndWriteBlob(dlCtx, baseURL, root, entry, buf)
					if err != nil {
						errOnce.Do(func() {
							firstErr = err
							cancel()
						})
						return
					}
					bytesDownloaded.Add(written)
					downloadedFiles.Add(1)
					indexMu.Lock()
					nextIndex.Entries[entry.Path] = idxEntry
					indexMu.Unlock()
				}
			}()
		}
		wg.Wait()
		if firstErr != nil {
			return nil, hydrateStats{}, firstErr
		}
	}

	// Remove stale files not in target tree while preserving excluded dependency directories.
	removedFiles, err := removeStaleFiles(ctx, root, wanted, excludedList)
	if err != nil {
		return nil, hydrateStats{}, err
	}

	// Links are made once every file is in place, so no write can pass through one.
	for _, entry := range linkEntries {
		target := linkTargets[entry.Path]
		if err := placeSymlink(root, entry.Path, target); err != nil {
			return nil, hydrateStats{}, err
		}
		nextIndex.Entries[entry.Path] = scanner.IndexEntry{
			Path:       entry.Path,
			Size:       entry.Size,
			Mode:       scanner.ModeSymlink,
			SHA256:     entry.SHA256,
			LinkTarget: target,
		}
	}
	// Directory permissions are set last, deepest first, so a read-only directory is filled before it closes.
	sort.Slice(dirEntries, func(i, j int) bool { return dirEntries[i].Path > dirEntries[j].Path })
	for _, entry := range dirEntries {
		perm := fs.FileMode(entry.Mode & 0o777)
		if err := safefs.ChmodDir(root, entry.Path, perm); err != nil {
			return nil, hydrateStats{}, fmt.Errorf("syncer: chmod dir %q: %w", entry.Path, err)
		}
		nextIndex.Entries[entry.Path] = scanner.IndexEntry{
			Path:   entry.Path,
			Mode:   scanner.ModeDir | uint32(perm),
			SHA256: entry.SHA256,
		}
	}

	return nextIndex, hydrateStats{
		downloaded: int(downloadedFiles.Load()),
		skipped:    skippedFiles,
		removed:    removedFiles,
		bytes:      bytesDownloaded.Load(),
	}, nil
}

// Commit performs an incremental mtime+size scan of req.TargetDir, hashes only dirty files,
// uploads missing blobs in bounded batches (<=6 concurrent uploads), and records a new commit
// against RepoLineageDO. Processes write while it runs: a file that grows is saved as it was hashed,
// and one rewritten or removed before its upload has the workspace scanned once more. When the
// commit is over a limit with the tracked files in dependency directories, it is made without them.
func (s *Syncer) Commit(ctx context.Context, req CommitRequest) (*CommitResponse, error) {
	skipTracked, rescanned := false, false
	for {
		response, err := s.commitOnce(ctx, req, skipTracked)
		switch {
		case errors.Is(err, errTooLargeWithTracked) && !skipTracked:
			skipTracked = true
		case errors.Is(err, errFileChanged) && !rescanned:
			rescanned = true
		default:
			return response, err
		}
	}
}

func (s *Syncer) commitOnce(ctx context.Context, req CommitRequest, skipTracked bool) (*CommitResponse, error) {
	baseURL, err := validateEndpoint(s.repoEndpoint)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	roots, stateTarget, err := resolveRoots(req.TargetDir, req.Roots)
	if err != nil {
		return nil, err
	}

	ref := req.Ref
	if ref == "" {
		ref = DefaultRef
	}
	concurrency := clampConcurrency(req.Concurrency, s.defaultConcurrency)

	prevState, err := s.loadState(stateTarget, ref)
	if err != nil {
		return nil, err
	}
	skipTracked = skipTracked || prevState.SkipTracked

	scanStart := time.Now()
	nextIndex := scanner.NewIndex()
	var changed []blobSource
	var deleted []string
	hashedFiles := 0
	trackedFiles := 0
	for i, root := range roots {
		prev := scanner.NewIndex()
		for p, entry := range prevState.Index.Entries {
			if rel, ok := root.rel(p); ok {
				entry.Path = rel
				prev.Entries[rel] = entry
			}
		}
		excluded := req.ExcludedDirs
		if i > 0 {
			excluded = []string{}
		}
		scanRes, err := scanner.Scan(ctx, root.abs, prev, scanner.Options{
			ExcludedDirs:    excluded,
			SkipTracked:     skipTracked,
			MaxTrackedFiles: maxTrackedFiles,
			MaxTrackedBytes: s.maxBlobBytes,
			HashWorkers:     concurrency,
		})
		if err != nil {
			return nil, fmt.Errorf("syncer: scan workspace: %w", err)
		}
		hashedFiles += scanRes.HashedFiles
		trackedFiles += scanRes.TrackedFiles
		for _, entry := range scanRes.NextIndex.Entries {
			entry.Path = root.join(entry.Path)
			nextIndex.Entries[entry.Path] = entry
		}
		for _, entry := range scanRes.Changed {
			changed = append(changed, blobSource{root: i, entry: entry})
		}
		for _, p := range scanRes.Deleted {
			deleted = append(deleted, root.join(p))
		}
		if root.prefix != "" {
			marker := root.marker()
			nextIndex.Entries[marker.Path] = marker
			if before, ok := prevState.Index.Entries[marker.Path]; !ok || before.Mode != marker.Mode {
				changed = append(changed, blobSource{root: i, entry: marker})
			}
		}
	}
	scanMS := time.Since(scanStart).Milliseconds()

	commitStart := time.Now()

	// Refuse, before uploading anything, a workspace the storage proxy would refuse.
	for _, source := range changed {
		if source.entry.Size > s.maxBlobBytes {
			return nil, fmt.Errorf("%w: %q is %d bytes, over the %d-byte file limit", ErrTooLarge, roots[source.root].join(source.entry.Path), source.entry.Size, s.maxBlobBytes)
		}
	}
	parentCommit := req.ParentCommitID
	if parentCommit == "" {
		parentCommit = prevState.HeadCommitID
	}
	// Only how the workspace differs from the parent's tree is sent, when the index lists that tree.
	replace := parentCommit == "" || parentCommit != prevState.HeadCommitID || !prevState.IndexIsTree
	base := prevState.Index
	if replace {
		base = scanner.NewIndex()
	}
	payload, changeCount, err := commitChanges(base, nextIndex)
	if err != nil {
		return nil, err
	}
	if len(payload) > s.maxCommitBytes {
		if trackedFiles > 0 {
			return nil, errTooLargeWithTracked
		}
		return nil, fmt.Errorf("%w: %d changes make a %d-byte commit, over the %d-byte limit", ErrTooLarge, changeCount, len(payload), s.maxCommitBytes)
	}

	// Deduplicate changed files by content SHA-256 so identical files upload once.
	uniqueBlobs := make(map[string]blobSource, len(changed))
	uniqueSHAs := make([]string, 0, len(changed))
	for _, source := range changed {
		if _, seen := uniqueBlobs[source.entry.SHA256]; !seen {
			uniqueBlobs[source.entry.SHA256] = source
			uniqueSHAs = append(uniqueSHAs, source.entry.SHA256)
		}
	}
	sort.Strings(uniqueSHAs)

	// Ask RepoLineageDO which blobs are missing if supported; fall back to uploading all changed blobs.
	missingSHAs := uniqueSHAs
	if len(uniqueSHAs) > 0 {
		checked, ok, err := s.checkMissingBlobs(ctx, baseURL, uniqueSHAs)
		if err != nil {
			return nil, err
		}
		if ok {
			missingSHAs = checked
		}
	}

	uploadedBlobs := 0
	if len(missingSHAs) > 0 {
		opened := make([]*os.Root, len(roots))
		for i, root := range roots {
			realTarget, err := filepath.EvalSymlinks(root.abs)
			if err != nil {
				return nil, fmt.Errorf("syncer: eval target_dir symlinks: %w", err)
			}
			handle, err := os.OpenRoot(realTarget)
			if err != nil {
				return nil, fmt.Errorf("syncer: open target root %q: %w", realTarget, err)
			}
			defer handle.Close()
			opened[i] = handle
		}

		uploaded, err := s.uploadBlobsBounded(ctx, baseURL, opened, uniqueBlobs, missingSHAs, concurrency)
		if err != nil {
			return nil, err
		}
		uploadedBlobs = uploaded
	}

	commitResult, err := s.createCommit(ctx, baseURL, commitQuery{
		ref:     ref,
		parent:  parentCommit,
		message: req.Message,
		replace: replace,
	}, payload)
	var refused *UpstreamError
	if trackedFiles > 0 && errors.As(err, &refused) && refused.StatusCode == http.StatusRequestEntityTooLarge {
		return nil, errTooLargeWithTracked
	}
	if err != nil {
		return nil, err
	}

	nextState := &refState{
		Version:      stateSchemaVersion,
		TargetDir:    stateTarget,
		Ref:          ref,
		HeadCommitID: commitResult.CommitID,
		Index:        nextIndex,
		IndexIsTree:  true,
		SkipTracked:  skipTracked,
	}
	if err := s.saveState(stateTarget, ref, nextState); err != nil {
		return nil, err
	}

	commitMS := time.Since(commitStart).Milliseconds()

	return &CommitResponse{
		CommitID:      commitResult.CommitID,
		TreeID:        commitResult.TreeID,
		Ref:           ref,
		ChangedFiles:  len(changed),
		DeletedFiles:  len(deleted),
		UploadedBlobs: uploadedBlobs,
		HashedFiles:   hashedFiles,
		TotalFiles:    len(nextIndex.Entries),
		ScanMS:        scanMS,
		CommitMS:      commitMS,
	}, nil
}

func (s *Syncer) fetchTree(
	ctx context.Context,
	baseURL *url.URL,
	ref string,
	commitID string,
	allowMissingRef bool,
) (*TreeManifest, error) {
	u := baseURL.JoinPath("tree")
	q := u.Query()
	if commitID != "" {
		q.Set("commit", commitID)
	}
	if ref != "" {
		q.Set("ref", ref)
	}
	u.RawQuery = q.Encode()

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("syncer: build tree request: %w", err)
	}
	httpReq.Header.Set("Accept", "application/json")

	resp, err := s.client.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("syncer: fetch tree: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound && allowMissingRef {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return &TreeManifest{
			Ref:     ref,
			Entries: nil,
		}, nil
	}
	if resp.StatusCode != http.StatusOK {
		return nil, readUpstreamError(http.MethodGet, "/tree", resp)
	}

	var manifest TreeManifest
	if err := json.NewDecoder(resp.Body).Decode(&manifest); err != nil {
		return nil, fmt.Errorf("syncer: decode tree manifest: %w", err)
	}
	return &manifest, nil
}

func (s *Syncer) downloadAndWriteBlob(
	ctx context.Context,
	baseURL *url.URL,
	root *os.Root,
	entry TreeEntry,
	buf []byte,
) (scanner.IndexEntry, int64, error) {
	u := baseURL.JoinPath("blobs", entry.SHA256)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return scanner.IndexEntry{}, 0, fmt.Errorf("syncer: build blob GET for %q: %w", entry.Path, err)
	}

	resp, err := s.client.Do(httpReq)
	if err != nil {
		return scanner.IndexEntry{}, 0, fmt.Errorf("syncer: download blob %q: %w", entry.Path, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return scanner.IndexEntry{}, 0, readUpstreamError(http.MethodGet, "/blobs/"+entry.SHA256, resp)
	}

	fileMode := normalizeFileMode(entry.Mode)

	parentRel := path.Dir(entry.Path)
	tmpName := randomTempName()
	tmpRel := tmpName
	if parentRel != "." && parentRel != "" {
		tmpRel = parentRel + "/" + tmpName
	}

	// Open temp file via os.Root so kernel/stdlib enforces strict containment inside the workspace root.
	tmpFile, err := root.OpenFile(tmpRel, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return scanner.IndexEntry{}, 0, fmt.Errorf("syncer: create temp file for %q: %w", entry.Path, err)
	}
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = root.Remove(tmpRel)
		}
	}()

	hasher := sha256.New()
	writer := io.MultiWriter(tmpFile, hasher)
	written, err := io.CopyBuffer(writer, resp.Body, buf)
	if err != nil {
		_ = tmpFile.Close()
		return scanner.IndexEntry{}, 0, fmt.Errorf("syncer: stream blob %q: %w", entry.Path, err)
	}
	// Apply desired mode directly on the open file descriptor (fchmod, ignoring process umask)
	// before closing so no path-based TOCTOU symlink race is possible.
	if err := tmpFile.Chmod(fileMode); err != nil {
		_ = tmpFile.Close()
		return scanner.IndexEntry{}, 0, fmt.Errorf("syncer: chmod %q: %w", entry.Path, err)
	}
	if err := tmpFile.Close(); err != nil {
		return scanner.IndexEntry{}, 0, fmt.Errorf("syncer: close temp file %q: %w", entry.Path, err)
	}

	gotSHA := hex.EncodeToString(hasher.Sum(nil))
	if gotSHA != entry.SHA256 {
		return scanner.IndexEntry{}, 0, fmt.Errorf("%w: %q expected %s got %s", ErrDigestMismatch, entry.Path, entry.SHA256, gotSHA)
	}
	if written != entry.Size {
		return scanner.IndexEntry{}, 0, fmt.Errorf("%w: %q expected size %d got %d", ErrDigestMismatch, entry.Path, entry.Size, written)
	}

	// Remove any existing conflicting directory or symlink at the destination path.
	if existing, err := root.Lstat(entry.Path); err == nil {
		if existing.IsDir() {
			if err := removeSubtreeInRoot(root, entry.Path); err != nil {
				return scanner.IndexEntry{}, 0, err
			}
		} else if existing.Mode()&os.ModeSymlink != 0 {
			if err := root.Remove(entry.Path); err != nil {
				return scanner.IndexEntry{}, 0, fmt.Errorf("syncer: remove symlink at %q: %w", entry.Path, err)
			}
		}
	}

	// Verify parent chain has no symlinks before atomic root-contained rename.
	if err := verifyNoSymlinkParents(root, entry.Path); err != nil {
		return scanner.IndexEntry{}, 0, err
	}

	if err := root.Rename(tmpRel, entry.Path); err != nil {
		return scanner.IndexEntry{}, 0, fmt.Errorf("syncer: rename %q into place: %w", entry.Path, err)
	}
	cleanupTmp = false

	info, err := root.Lstat(entry.Path)
	if err != nil {
		return scanner.IndexEntry{}, 0, fmt.Errorf("syncer: stat hydrated %q: %w", entry.Path, err)
	}

	return scanner.IndexEntry{
		Path:        entry.Path,
		Size:        written,
		MtimeUnixNs: info.ModTime().UnixNano(),
		Mode:        scanner.FileMode(info.Mode()),
		SHA256:      entry.SHA256,
	}, written, nil
}

// downloadLinkTarget fetches and verifies a symbolic link's target.
func (s *Syncer) downloadLinkTarget(ctx context.Context, baseURL *url.URL, entry TreeEntry) (string, error) {
	u := baseURL.JoinPath("blobs", entry.SHA256)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "", fmt.Errorf("syncer: build blob GET for %q: %w", entry.Path, err)
	}
	resp, err := s.client.Do(httpReq)
	if err != nil {
		return "", fmt.Errorf("syncer: download link %q: %w", entry.Path, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", readUpstreamError(http.MethodGet, "/blobs/"+entry.SHA256, resp)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, scanner.MaxSymlinkTarget+1))
	if err != nil {
		return "", fmt.Errorf("syncer: read link %q: %w", entry.Path, err)
	}
	if got := scanner.SHA256Hex(data); got != entry.SHA256 || int64(len(data)) != entry.Size {
		return "", fmt.Errorf("%w: link %q expected %s got %s", ErrDigestMismatch, entry.Path, entry.SHA256, got)
	}
	target := string(data)
	if strings.ContainsRune(target, 0) {
		return "", fmt.Errorf("%w: link %q target holds a NUL byte", ErrInvalidRequest, entry.Path)
	}
	return target, nil
}

// placeSymlink makes relPath a symbolic link to target, replacing whatever is there.
func placeSymlink(root *os.Root, relPath, target string) error {
	if existing, err := root.Lstat(relPath); err == nil {
		switch {
		case existing.Mode()&os.ModeSymlink != 0:
			if current, err := root.Readlink(relPath); err == nil && current == target {
				return nil
			}
			if err := root.Remove(relPath); err != nil {
				return fmt.Errorf("syncer: remove link %q: %w", relPath, err)
			}
		case existing.IsDir():
			if err := removeSubtreeInRoot(root, relPath); err != nil {
				return err
			}
		default:
			if err := root.Remove(relPath); err != nil {
				return fmt.Errorf("syncer: remove %q for link: %w", relPath, err)
			}
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("syncer: lstat %q: %w", relPath, err)
	}
	// A directory that holds only links was empty, and so removed, until now.
	if parent := path.Dir(relPath); parent != "." {
		if err := ensureDirInRoot(root, parent); err != nil {
			return err
		}
	}
	if err := verifyNoSymlinkParents(root, relPath); err != nil {
		return err
	}
	if err := root.Symlink(target, relPath); err != nil {
		return fmt.Errorf("syncer: symlink %q: %w", relPath, err)
	}
	return nil
}

type checkBlobsRequest struct {
	SHA256s []string `json:"sha256s"`
}

type checkBlobsResponse struct {
	Missing []string `json:"missing"`
}

// MaxBlobsCheck is how many digests one POST /blobs/check carries: the storage proxy's
// MAX_BLOBS_CHECK_COUNT. That many digests fit its 1 MiB body limit.
const MaxBlobsCheck = 10_000

// checkMissingBlobs asks which of shas the lineage lacks, MaxBlobsCheck digests a request.
func (s *Syncer) checkMissingBlobs(
	ctx context.Context,
	baseURL *url.URL,
	shas []string,
) ([]string, bool, error) {
	missing := make([]string, 0, len(shas))
	for start := 0; start < len(shas); start += MaxBlobsCheck {
		checked, ok, err := s.checkMissingBatch(ctx, baseURL, shas[start:min(start+MaxBlobsCheck, len(shas))])
		if err != nil || !ok {
			return nil, ok, err
		}
		missing = append(missing, checked...)
	}
	return missing, true, nil
}

func (s *Syncer) checkMissingBatch(
	ctx context.Context,
	baseURL *url.URL,
	shas []string,
) ([]string, bool, error) {
	body, err := json.Marshal(checkBlobsRequest{SHA256s: shas})
	if err != nil {
		return nil, false, err
	}
	u := baseURL.JoinPath("blobs", "check")
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(body))
	if err != nil {
		return nil, false, fmt.Errorf("syncer: build blobs/check request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")

	resp, err := s.client.Do(httpReq)
	if err != nil {
		return nil, false, fmt.Errorf("syncer: check missing blobs: %w", err)
	}
	defer resp.Body.Close()

	// Gracefully fall back if a RepoLineageDO implementation does not expose POST /blobs/check.
	if resp.StatusCode == http.StatusNotFound ||
		resp.StatusCode == http.StatusMethodNotAllowed ||
		resp.StatusCode == http.StatusNotImplemented {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, false, nil
	}
	if resp.StatusCode != http.StatusOK {
		return nil, false, readUpstreamError(http.MethodPost, "/blobs/check", resp)
	}

	var parsed checkBlobsResponse
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return nil, false, fmt.Errorf("syncer: decode blobs/check response: %w", err)
	}
	return parsed.Missing, true, nil
}

// blobSource is a changed entry, its path relative to the root it was found in.
type blobSource struct {
	root  int
	entry scanner.IndexEntry
}

func (s *Syncer) uploadBlobsBounded(
	ctx context.Context,
	baseURL *url.URL,
	roots []*os.Root,
	uniqueBlobs map[string]blobSource,
	missingSHAs []string,
	concurrency int,
) (int, error) {
	workers := concurrency
	if workers > len(missingSHAs) {
		workers = len(missingSHAs)
	}

	uploadCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	jobs := make(chan blobSource, len(missingSHAs))
	for _, sha := range missingSHAs {
		source, ok := uniqueBlobs[sha]
		if !ok {
			continue
		}
		jobs <- source
	}
	close(jobs)

	var uploaded atomic.Int32
	var firstErr error
	var errOnce sync.Once
	var wg sync.WaitGroup

	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for source := range jobs {
				if uploadCtx.Err() != nil {
					return
				}
				didUpload, err := s.uploadSingleBlob(uploadCtx, baseURL, roots[source.root], source.entry)
				if err != nil {
					errOnce.Do(func() {
						firstErr = err
						cancel()
					})
					return
				}
				if didUpload {
					uploaded.Add(1)
				}
			}
		}()
	}
	wg.Wait()

	if firstErr != nil {
		return 0, firstErr
	}
	return int(uploaded.Load()), nil
}

func (s *Syncer) uploadSingleBlob(
	ctx context.Context,
	baseURL *url.URL,
	root *os.Root,
	entry scanner.IndexEntry,
) (bool, error) {
	if content, ok := entry.Content(); ok {
		return s.putBlob(ctx, baseURL, entry, bytes.NewReader(content), int64(len(content)))
	}
	// Open via safefs.OpenRegularNoBlock so symlinks cannot be read and FIFOs
	// swapped in between Lstat and Open never block while holding server locks.
	f, finfo, err := safefs.OpenRegularNoBlock(root, entry.Path)
	if err != nil {
		if errors.Is(err, safefs.ErrNotRegular) || errors.Is(err, fs.ErrNotExist) {
			return false, fmt.Errorf("%w: open %q for upload: %w", errFileChanged, entry.Path, err)
		}
		return false, fmt.Errorf("syncer: open %q for upload: %w", entry.Path, err)
	}
	defer f.Close()
	if finfo.Size() < entry.Size {
		return false, fmt.Errorf("%w: %q has %d bytes of %d", errFileChanged, entry.Path, finfo.Size(), entry.Size)
	}
	// Only the bytes that were hashed: a log can have grown since.
	uploaded, err := s.putBlob(ctx, baseURL, entry, io.LimitReader(f, entry.Size), entry.Size)
	if err != nil && ctx.Err() == nil && !holdsHashedBytes(root, entry) {
		return false, fmt.Errorf("%w: %q: %w", errFileChanged, entry.Path, err)
	}
	return uploaded, err
}

// holdsHashedBytes reports whether a file still starts with the bytes its scan hashed.
func holdsHashedBytes(root *os.Root, entry scanner.IndexEntry) bool {
	f, _, err := safefs.OpenRegularNoBlock(root, entry.Path)
	if err != nil {
		return false
	}
	defer f.Close()
	digest, _, err := scanner.HashReader(io.LimitReader(f, entry.Size))
	return err == nil && digest == entry.SHA256
}

func (s *Syncer) putBlob(
	ctx context.Context,
	baseURL *url.URL,
	entry scanner.IndexEntry,
	body io.Reader,
	size int64,
) (bool, error) {
	u := baseURL.JoinPath("blobs", entry.SHA256)
	if size == 0 {
		body = http.NoBody
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPut, u.String(), body)
	if err != nil {
		return false, fmt.Errorf("syncer: build blob PUT for %q: %w", entry.Path, err)
	}
	httpReq.ContentLength = size
	httpReq.Header.Set("Content-Type", "application/octet-stream")
	httpReq.Header.Set("X-Checkfu-Blob-SHA256", entry.SHA256)

	resp, err := s.client.Do(httpReq)
	if err != nil {
		return false, fmt.Errorf("syncer: upload blob %q: %w", entry.Path, err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated, http.StatusNoContent:
		return true, nil
	case http.StatusConflict:
		// Content-addressed blob already exists on server.
		return false, nil
	default:
		return false, readUpstreamError(http.MethodPut, "/blobs/"+entry.SHA256, resp)
	}
}

// deletedPath is a line of a commit's body that deletes a path; a TreeEntry line puts one.
type deletedPath struct {
	Path    string `json:"path"`
	Deleted bool   `json:"deleted"`
}

// commitChanges writes how next differs from base, one JSON object per line in path order.
func commitChanges(base, next *scanner.Index) ([]byte, int, error) {
	paths := make([]string, 0, len(next.Entries))
	for p, entry := range next.Entries {
		before, ok := base.Entries[p]
		if !ok || before.SHA256 != entry.SHA256 || before.Size != entry.Size || before.Mode != entry.Mode {
			paths = append(paths, p)
		}
	}
	for p := range base.Entries {
		if _, ok := next.Entries[p]; !ok {
			paths = append(paths, p)
		}
	}
	sort.Strings(paths)
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	for _, p := range paths {
		var line any = deletedPath{Path: p, Deleted: true}
		if entry, ok := next.Entries[p]; ok {
			line = TreeEntry{Path: p, SHA256: entry.SHA256, Size: entry.Size, Mode: entry.Mode}
		}
		if err := encoder.Encode(line); err != nil {
			return nil, 0, fmt.Errorf("syncer: encode commit change: %w", err)
		}
	}
	return body.Bytes(), len(paths), nil
}

// indexListsTree reports whether index lists exactly entries. A tree that names a mode without
// type bits differs, so the next commit lists the whole tree with them.
func indexListsTree(index *scanner.Index, entries []TreeEntry) bool {
	if len(index.Entries) != len(entries) {
		return false
	}
	for _, entry := range entries {
		got, ok := index.Entries[entry.Path]
		if !ok || got.SHA256 != entry.SHA256 || got.Size != entry.Size || got.Mode != entry.Mode {
			return false
		}
	}
	return true
}

// commitQuery names the ref a commit moves, the commit its changes apply to, and whether they
// list the whole tree instead.
type commitQuery struct {
	ref     string
	parent  string
	message string
	replace bool
}

type createCommitResponse struct {
	CommitID string `json:"commit_id"`
	TreeID   string `json:"tree_id,omitempty"`
	Ref      string `json:"ref,omitempty"`
}

func (s *Syncer) createCommit(
	ctx context.Context,
	baseURL *url.URL,
	query commitQuery,
	body []byte,
) (*createCommitResponse, error) {
	u := baseURL.JoinPath("commits")
	q := u.Query()
	q.Set("ref", query.ref)
	if query.parent != "" {
		q.Set("parent_commit_id", query.parent)
	}
	if query.message != "" {
		q.Set("message", query.message)
	}
	q.Set("replace", strconv.FormatBool(query.replace))
	u.RawQuery = q.Encode()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("syncer: build commit request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/x-ndjson")
	httpReq.Header.Set("Accept", "application/json")

	resp, err := s.client.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("syncer: post commit: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		return nil, readUpstreamError(http.MethodPost, "/commits", resp)
	}

	var out createCommitResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("syncer: decode commit response: %w", err)
	}
	if out.CommitID == "" {
		return nil, fmt.Errorf("%w: commit response missing commit_id", ErrUpstream)
	}
	return &out, nil
}

func matchLocalFile(root *os.Root, entry TreeEntry) (bool, scanner.IndexEntry, error) {
	linfo, err := root.Lstat(entry.Path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false, scanner.IndexEntry{}, nil
		}
		return false, scanner.IndexEntry{}, nil
	}
	if !linfo.Mode().IsRegular() || linfo.Size() != entry.Size {
		return false, scanner.IndexEntry{}, nil
	}

	f, finfo, err := safefs.OpenRegularNoBlock(root, entry.Path)
	if err != nil {
		return false, scanner.IndexEntry{}, nil
	}
	defer f.Close()

	if finfo.Size() != entry.Size {
		return false, scanner.IndexEntry{}, nil
	}
	localSHA, localSize, err := scanner.HashReader(f)
	if err != nil || localSize != entry.Size || localSHA != entry.SHA256 {
		return false, scanner.IndexEntry{}, nil
	}

	// Ensure mode matches manifest if explicitly specified, using fchmod on the
	// already-open regular-file descriptor without any path-based TOCTOU race.
	if entry.Mode != 0 {
		wantMode := normalizeFileMode(entry.Mode)
		if finfo.Mode().Perm() != wantMode {
			if err := verifyNoSymlinkParents(root, entry.Path); err != nil {
				return false, scanner.IndexEntry{}, err
			}
			if err := f.Chmod(wantMode); err != nil {
				if errors.Is(err, fs.ErrPermission) || errors.Is(err, syscall.EPERM) {
					// Owned by another UID (e.g. agent UID 1001); re-materialize via atomic
					// rename so the manifest mode takes effect.
					return false, scanner.IndexEntry{}, nil
				} else {
					return false, scanner.IndexEntry{}, fmt.Errorf("syncer: chmod matched file %q: %w", entry.Path, err)
				}
			} else if updated, err := f.Stat(); err == nil {
				finfo = updated
			}
		}
	}

	return true, scanner.IndexEntry{
		Path:        entry.Path,
		Size:        entry.Size,
		MtimeUnixNs: finfo.ModTime().UnixNano(),
		Mode:        scanner.FileMode(finfo.Mode()),
		SHA256:      entry.SHA256,
	}, nil
}

func removeStaleFiles(
	ctx context.Context,
	root *os.Root,
	wanted map[string]TreeEntry,
	excludedList []string,
) (int, error) {
	excluded := make(map[string]struct{}, len(excludedList))
	for _, name := range excludedList {
		if name != "" {
			excluded[name] = struct{}{}
		}
	}

	var dirs []string
	removed := 0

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

		if d.IsDir() {
			// Also below .git: a save by an older image left such folders out, so they may hold a branch
			// that is nowhere but here.
			if _, skip := excluded[d.Name()]; skip {
				return fs.SkipDir
			}
			if _, keep := wanted[relSlash]; !keep {
				dirs = append(dirs, relSlash)
			}
			return nil
		}

		if _, keep := wanted[relSlash]; keep {
			return nil
		}

		if err := root.Remove(relSlash); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("syncer: remove stale file %q: %w", relSlash, err)
		}
		removed++
		return nil
	})
	if walkErr != nil {
		return removed, fmt.Errorf("syncer: walk stale files: %w", walkErr)
	}

	// Best-effort cleanup of empty directories left behind (deepest first).
	sort.Slice(dirs, func(i, j int) bool {
		return len(dirs[i]) > len(dirs[j])
	})
	for _, relDir := range dirs {
		_ = root.Remove(relDir)
	}

	return removed, nil
}

func ensureDirInRoot(root *os.Root, relDir string) error {
	parts := strings.Split(relDir, "/")
	cur := ""
	for _, part := range parts {
		if cur == "" {
			cur = part
		} else {
			cur = cur + "/" + part
		}
		info, err := root.Lstat(cur)
		if err == nil {
			if info.IsDir() {
				continue
			}
			// Replace a conflicting regular file or symlink with the required directory.
			if err := root.Remove(cur); err != nil {
				return fmt.Errorf("syncer: remove conflicting non-dir %q: %w", cur, err)
			}
		} else if !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("syncer: lstat dir %q: %w", cur, err)
		}
		if err := root.Mkdir(cur, scanner.DefaultDirPerm); err != nil {
			if !errors.Is(err, fs.ErrExist) {
				return fmt.Errorf("syncer: mkdir %q: %w", cur, err)
			}
		} else if err := safefs.ChmodDir(root, cur, scanner.DefaultDirPerm); err != nil {
			return fmt.Errorf("syncer: chmod dir %q: %w", cur, err)
		}
	}
	return nil
}

func verifyNoSymlinkParents(root *os.Root, relPath string) error {
	parent := path.Dir(relPath)
	if parent == "." || parent == "" {
		return nil
	}
	parts := strings.Split(parent, "/")
	cur := ""
	for _, part := range parts {
		if cur == "" {
			cur = part
		} else {
			cur = cur + "/" + part
		}
		info, err := root.Lstat(cur)
		if err != nil {
			return fmt.Errorf("syncer: verify parent %q: %w", cur, err)
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("syncer: unsafe non-directory parent %q", cur)
		}
	}
	return nil
}

func removeSubtreeInRoot(root *os.Root, relDir string) error {
	if err := verifyNoSymlinkParents(root, relDir); err != nil {
		return err
	}
	info, err := root.Lstat(relDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return root.Remove(relDir)
	}
	return root.RemoveAll(relDir)
}

func (s *Syncer) stateKey(absTarget, ref string) string {
	h := sha256.Sum256([]byte(filepath.Clean(absTarget) + "\x00" + ref))
	return hex.EncodeToString(h[:])
}

func (s *Syncer) loadState(absTarget, ref string) (*refState, error) {
	key := s.stateKey(absTarget, ref)
	if s.stateDir == "" {
		s.memMu.Lock()
		defer s.memMu.Unlock()
		if st, ok := s.memState[key]; ok {
			return &refState{
				Version:      st.Version,
				TargetDir:    st.TargetDir,
				Ref:          st.Ref,
				HeadCommitID: st.HeadCommitID,
				Index:        st.Index.Clone(),
				IndexIsTree:  st.IndexIsTree,
				SkipTracked:  st.SkipTracked,
			}, nil
		}
		return &refState{
			Version:   stateSchemaVersion,
			TargetDir: absTarget,
			Ref:       ref,
			Index:     scanner.NewIndex(),
		}, nil
	}

	statePath := filepath.Join(s.stateDir, key+".json")
	data, err := os.ReadFile(statePath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return &refState{
				Version:   stateSchemaVersion,
				TargetDir: absTarget,
				Ref:       ref,
				Index:     scanner.NewIndex(),
			}, nil
		}
		return nil, fmt.Errorf("syncer: read state: %w", err)
	}

	var st refState
	if err := json.Unmarshal(data, &st); err != nil {
		return &refState{
			Version:   stateSchemaVersion,
			TargetDir: absTarget,
			Ref:       ref,
			Index:     scanner.NewIndex(),
		}, nil
	}
	if st.Version != stateSchemaVersion || st.Index == nil {
		st.Version = stateSchemaVersion
		st.Index = scanner.NewIndex()
		st.IndexIsTree = false
	}
	if st.Index.Entries == nil {
		st.Index.Entries = make(map[string]scanner.IndexEntry)
	}
	return &st, nil
}

func (s *Syncer) saveState(absTarget, ref string, st *refState) error {
	key := s.stateKey(absTarget, ref)
	if s.stateDir == "" {
		s.memMu.Lock()
		defer s.memMu.Unlock()
		s.memState[key] = &refState{
			Version:      st.Version,
			TargetDir:    st.TargetDir,
			Ref:          st.Ref,
			HeadCommitID: st.HeadCommitID,
			Index:        st.Index.Clone(),
			IndexIsTree:  st.IndexIsTree,
			SkipTracked:  st.SkipTracked,
		}
		return nil
	}

	if err := os.MkdirAll(s.stateDir, 0o700); err != nil {
		return fmt.Errorf("syncer: create state dir: %w", err)
	}
	statePath := filepath.Join(s.stateDir, key+".json")

	tmp, err := os.CreateTemp(s.stateDir, ".state-*.tmp")
	if err != nil {
		return fmt.Errorf("syncer: create temp state file: %w", err)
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
		return fmt.Errorf("syncer: chmod temp state: %w", err)
	}
	if err := json.NewEncoder(tmp).Encode(st); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("syncer: encode state: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("syncer: sync temp state: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("syncer: close temp state: %w", err)
	}
	if err := os.Rename(tmpPath, statePath); err != nil {
		return fmt.Errorf("syncer: commit state file: %w", err)
	}
	cleanup = false
	return nil
}

func clampConcurrency(requested, fallback int) int {
	n := requested
	if n <= 0 {
		n = fallback
	}
	if n <= 0 {
		n = DefaultConcurrency
	}
	if n > MaxConcurrency {
		n = MaxConcurrency
	}
	return n
}

func validateEndpoint(raw string) (*url.URL, error) {
	if raw == "" {
		return nil, errors.New("repo_endpoint is required")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("invalid repo_endpoint: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("repo_endpoint must use http or https scheme, got %q", u.Scheme)
	}
	if u.Host == "" {
		return nil, errors.New("repo_endpoint host is required")
	}
	return u, nil
}

func validateSHA256(raw string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(raw))
	if len(s) != 64 {
		return "", fmt.Errorf("invalid sha256 length %d", len(s))
	}
	if _, err := hex.DecodeString(s); err != nil {
		return "", fmt.Errorf("invalid sha256 hex: %w", err)
	}
	return s, nil
}

// normalizeFileMode returns a regular file's exact permissions, without setuid, setgid or sticky
// bits. The host hands restored files to the agent's UID, so they need no group write.
func normalizeFileMode(raw uint32) fs.FileMode {
	if raw&0o777 == 0 {
		return 0o644
	}
	return fs.FileMode(raw & 0o777)
}

func readUpstreamError(method, endpointPath string, resp *http.Response) error {
	snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
	return &UpstreamError{
		Method:     method,
		Path:       endpointPath,
		StatusCode: resp.StatusCode,
		Body:       strings.TrimSpace(string(snippet)),
	}
}

func randomTempName() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return ".checkfu-tmp-" + hex.EncodeToString(b[:])
}

// workspaceRoot is a directory saved in a tree under prefix ("" for a tree of one directory).
type workspaceRoot struct {
	abs    string
	prefix string
}

func (r workspaceRoot) join(rel string) string {
	if r.prefix == "" {
		return rel
	}
	return r.prefix + "/" + rel
}

// marker is the directory entry that names the root in a tree. Its mode is fixed: the host sets
// the permissions of the roots themselves.
func (r workspaceRoot) marker() scanner.IndexEntry {
	return scanner.IndexEntry{Path: r.prefix, Mode: scanner.ModeDir | uint32(scanner.DefaultDirPerm), SHA256: scanner.EmptySHA256}
}

// rel returns the path of a tree entry relative to the root, and false for the root's own marker
// or an entry outside it.
func (r workspaceRoot) rel(treePath string) (string, bool) {
	if r.prefix == "" {
		return treePath, true
	}
	return strings.CutPrefix(treePath, r.prefix+"/")
}

// resolveRoots returns the directories a request saves or restores and the key of their state.
func resolveRoots(targetDir string, roots []string) ([]workspaceRoot, string, error) {
	if len(roots) == 0 {
		if targetDir == "" {
			return nil, "", fmt.Errorf("%w: target_dir is required", ErrInvalidRequest)
		}
		abs, err := filepath.Abs(targetDir)
		if err != nil {
			return nil, "", fmt.Errorf("syncer: resolve target_dir: %w", err)
		}
		return []workspaceRoot{{abs: abs}}, abs, nil
	}
	out := make([]workspaceRoot, 0, len(roots))
	for _, root := range roots {
		if !filepath.IsAbs(root) || filepath.Clean(root) != root || root == "/" {
			return nil, "", fmt.Errorf("%w: root %q must be a clean absolute directory", ErrInvalidRequest, root)
		}
		prefix, err := scanner.ValidateRelativePath(filepath.ToSlash(strings.TrimPrefix(root, "/")))
		if err != nil {
			return nil, "", fmt.Errorf("%w: root %q: %v", ErrInvalidRequest, root, err)
		}
		for _, other := range out {
			if other.prefix == prefix || strings.HasPrefix(prefix, other.prefix+"/") || strings.HasPrefix(other.prefix, prefix+"/") {
				return nil, "", fmt.Errorf("%w: roots %q and %q overlap", ErrInvalidRequest, other.abs, root)
			}
		}
		out = append(out, workspaceRoot{abs: root, prefix: prefix})
	}
	return out, strings.Join(roots, "\x00"), nil
}

// partitionEntries splits a tree's entries by root, with paths relative to each. A tree saved
// without roots has no root markers, and all of it belongs to the first root.
func partitionEntries(roots []workspaceRoot, wanted map[string]TreeEntry, entries []TreeEntry) ([][]TreeEntry, bool, error) {
	parts := make([][]TreeEntry, len(roots))
	rooted := roots[0].prefix != ""
	for _, root := range roots {
		if marker, ok := wanted[root.prefix]; !ok || scanner.EntryType(marker.Mode) != scanner.ModeDir {
			rooted = false
		}
	}
	if !rooted {
		parts[0] = entries
		return parts, false, nil
	}
	for _, entry := range entries {
		placed := false
		for i, root := range roots {
			if entry.Path == root.prefix {
				placed = true
				break
			}
			if rel, ok := root.rel(entry.Path); ok {
				entry.Path = rel
				parts[i] = append(parts[i], entry)
				placed = true
				break
			}
		}
		if !placed {
			return nil, false, fmt.Errorf("%w: entry %q is outside every root", ErrInvalidRequest, entry.Path)
		}
	}
	return parts, true, nil
}
