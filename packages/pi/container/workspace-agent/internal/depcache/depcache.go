// Package depcache implements safe streaming tar.gz packing/unpacking and the host-proxied
// restore and save of a session's dependency archive.
//
// Architectural trust boundary:
//   - Restore reads GET {storageBaseURL}/dep-cache/session, the archive of this session only.
//   - Save uploads via PUT ONLY to {storageBaseURL}/dep-cache/session; no URL or credential is
//     accepted in request payloads.
package depcache

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/safefs"
)

var (
	// ErrInvalidRequest indicates missing or malformed request parameters.
	ErrInvalidRequest = errors.New("depcache: invalid request")
	// ErrWriteForbidden is returned when the host proxy refuses a dependency cache write.
	ErrWriteForbidden = errors.New("depcache: the storage proxy refused the dependency archive write")
	// ErrPathTraversal is returned when a tar archive attempts ZipSlip or absolute path extraction.
	ErrPathTraversal = errors.New("depcache: archive path traversal rejected")
	// ErrSymlinkEscape is returned when a tar archive contains a symlink or hardlink that
	// escapes the workspace root or attempts to write through a symlinked directory.
	ErrSymlinkEscape = errors.New("depcache: archive symlink escape rejected")
	// ErrUnsupportedEntry is returned when an archive contains device nodes, FIFOs, or other unsafe entries.
	ErrUnsupportedEntry = errors.New("depcache: unsupported archive entry type")
	// ErrArchiveLimitExceeded is returned when an archive exceeds the decompressed byte or entry count cap.
	ErrArchiveLimitExceeded = errors.New("depcache: archive decompression limit exceeded")
	// ErrArchiveUnusable is returned when the archive arrived but its content cannot be unpacked, so asking
	// for it again gives the same result. A failure to write it to this machine's disk is not one.
	ErrArchiveUnusable = errors.New("depcache: the dependency archive cannot be unpacked")
	// ErrUpstream indicates that the host storage proxy refused a request or broke off its answer.
	ErrUpstream = errors.New("depcache: upstream storage error")
)

const (
	// DefaultStorageOrigin is the fixed internal storage proxy origin intercepted by the host.
	DefaultStorageOrigin = "http://checkfu-storage.internal"
	// DefaultMaxUnpackBytes bounds cumulative extracted regular-file bytes per archive (4 GiB).
	DefaultMaxUnpackBytes int64 = 4 << 30
	// DefaultMaxUnpackEntries bounds total tar entries processed per archive.
	DefaultMaxUnpackEntries = 500_000

	streamBufSize              = 32 * 1024
	maxSymlinkHops             = 16
	rawHeaderAllowancePerEntry = 4096
	rawStreamBaseOverhead      = 64 * 1024
)

// DefaultDepDirs returns a fresh copy of the dependency directory names packed and
// restored via the workspace storage proxy.
func DefaultDepDirs() []string {
	return []string{
		"node_modules",
		".venv",
		"target",
		".next",
		"__pycache__",
	}
}

// UpstreamError wraps an HTTP failure from the host storage proxy.
type UpstreamError struct {
	Method     string
	URLPath    string
	StatusCode int
}

func (e *UpstreamError) Error() string {
	return fmt.Sprintf("depcache: %s %s returned HTTP %d", e.Method, e.URLPath, e.StatusCode)
}

func (e *UpstreamError) Unwrap() error {
	return ErrUpstream
}

// RestoreRequest describes a POST /dep-cache/restore control call.
type RestoreRequest struct {
	TargetDir string `json:"target_dir,omitempty"`
}

// RestoreResponse summarizes a dependency cache restore operation.
type RestoreResponse struct {
	Restored       bool   `json:"restored"`
	Source         string `json:"source"` // "session" or "none"
	FilesExtracted int    `json:"files_extracted"`
	BytesExtracted int64  `json:"bytes_extracted"`
	DurationMS     int64  `json:"duration_ms"`
}

// SaveRequest describes a POST /dep-cache/save control call.
type SaveRequest struct {
	TargetDir string   `json:"target_dir,omitempty"`
	DepDirs   []string `json:"dep_dirs,omitempty"`
}

// SaveResponse summarizes a dependency cache save operation.
type SaveResponse struct {
	Saved         bool     `json:"saved"`
	Directories   []string `json:"directories"`
	FilesPacked   int      `json:"files_packed"`
	BytesUploaded int64    `json:"bytes_uploaded"`
	DurationMS    int64    `json:"duration_ms"`
}

// UnpackOptions configures safety limits for UnpackStreamWithOptions.
// Zero or negative values fall back to DefaultMaxUnpackBytes and DefaultMaxUnpackEntries.
type UnpackOptions struct {
	MaxBytes   int64
	MaxEntries int
}

// UnpackStats reports counts from streaming tar.gz extraction.
type UnpackStats struct {
	FilesExtracted int
	BytesExtracted int64
}

// PackStats reports counts from streaming tar.gz creation.
type PackStats struct {
	Directories []string
	FilesPacked int
	BytesPacked int64
}

// Config configures a dependency cache Client.
type Config struct {
	HTTPClient       *http.Client
	StorageBaseURL   string
	MaxUnpackBytes   int64
	MaxUnpackEntries int
}

// Client executes dependency cache restore and save operations against the host storage proxy.
type Client struct {
	httpClient     *http.Client
	storageBaseURL string
	unpackOpts     UnpackOptions
}

// New creates a new dependency cache Client targeting DefaultStorageOrigin.
func New(httpClient *http.Client) *Client {
	return NewWithConfig(Config{HTTPClient: httpClient})
}

// NewHTTPClient returns the client a Client uses when Config.HTTPClient is nil.
func NewHTTPClient() *http.Client {
	return &http.Client{
		Timeout: 10 * time.Minute,
	}
}

// NewWithConfig creates a new dependency cache Client with explicit configuration.
func NewWithConfig(cfg Config) *Client {
	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = NewHTTPClient()
	}
	baseURL := cfg.StorageBaseURL
	if baseURL == "" {
		baseURL = DefaultStorageOrigin
	}
	return &Client{
		httpClient:     httpClient,
		storageBaseURL: baseURL,
		unpackOpts: UnpackOptions{
			MaxBytes:   cfg.MaxUnpackBytes,
			MaxEntries: cfg.MaxUnpackEntries,
		},
	}
}

// Restore fetches and safely extracts dependency directories into req.TargetDir.
// It reads the session's archive from GET /dep-cache/session.
func (c *Client) Restore(ctx context.Context, req RestoreRequest) (*RestoreResponse, error) {
	start := time.Now()
	if req.TargetDir == "" {
		return nil, fmt.Errorf("%w: target_dir is required", ErrInvalidRequest)
	}

	baseURL, err := validateHTTPURL(c.storageBaseURL, "storage_base_url")
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}

	sessionURL := baseURL.JoinPath("dep-cache", "session")
	stats, found, err := c.fetchAndUnpack(ctx, sessionURL, req.TargetDir)
	if err != nil {
		return nil, err
	}
	if found {
		return &RestoreResponse{
			Restored:       true,
			Source:         "session",
			FilesExtracted: stats.FilesExtracted,
			BytesExtracted: stats.BytesExtracted,
			DurationMS:     time.Since(start).Milliseconds(),
		}, nil
	}

	return &RestoreResponse{
		Restored:   false,
		Source:     "none",
		DurationMS: time.Since(start).Milliseconds(),
	}, nil
}

// Save packs dependency directories inside req.TargetDir as streaming tar.gz and uploads
// via HTTP PUT ONLY to {storageBaseURL}/dep-cache/session. Without any such directory it stores an
// empty archive, so the next machine restores none that is gone.
func (c *Client) Save(ctx context.Context, req SaveRequest) (*SaveResponse, error) {
	start := time.Now()
	if req.TargetDir == "" {
		return nil, fmt.Errorf("%w: target_dir is required", ErrInvalidRequest)
	}

	baseURL, err := validateHTTPURL(c.storageBaseURL, "storage_base_url")
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	sessionURL := baseURL.JoinPath("dep-cache", "session")

	absTarget, err := filepath.Abs(req.TargetDir)
	if err != nil {
		return nil, fmt.Errorf("depcache: resolve target_dir: %w", err)
	}
	realTarget, err := filepath.EvalSymlinks(absTarget)
	if err != nil {
		return nil, fmt.Errorf("depcache: eval target_dir: %w", err)
	}

	depDirs := req.DepDirs
	if depDirs == nil {
		depDirs = DefaultDepDirs()
	}

	foundDirs, err := findDepDirs(ctx, realTarget, depDirs)
	if err != nil {
		return nil, err
	}

	pr, pw := io.Pipe()
	counter := &countingReader{r: pr}

	type packResult struct {
		stats PackStats
		err   error
	}
	packDone := make(chan packResult, 1)

	go func() {
		stats, packErr := packFoundDirs(ctx, realTarget, foundDirs, pw)
		_ = pw.CloseWithError(packErr)
		packDone <- packResult{stats: stats, err: packErr}
	}()

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPut, sessionURL.String(), counter)
	if err != nil {
		_ = pr.Close()
		<-packDone
		return nil, fmt.Errorf("depcache: build PUT request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/gzip")

	resp, doErr := c.httpClient.Do(httpReq)
	if doErr != nil {
		_ = pr.Close()
		res := <-packDone
		if res.err != nil && !errors.Is(res.err, io.ErrClosedPipe) {
			return nil, res.err
		}
		return nil, fmt.Errorf("depcache: upload session archive to %s failed: %w", sanitizeURL(sessionURL), sanitizeNetworkErr(doErr, sessionURL))
	}
	defer resp.Body.Close()

	// Close read end before waiting on packDone in case the server responded before draining the body.
	_ = pr.Close()
	res := <-packDone
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode == http.StatusForbidden {
		return nil, fmt.Errorf("%w: %s", ErrWriteForbidden, sanitizeURL(sessionURL))
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusNoContent {
		return nil, &UpstreamError{
			Method:     http.MethodPut,
			URLPath:    sanitizeURL(sessionURL),
			StatusCode: resp.StatusCode,
		}
	}
	if res.err != nil {
		return nil, res.err
	}

	return &SaveResponse{
		Saved:         true,
		Directories:   res.stats.Directories,
		FilesPacked:   res.stats.FilesPacked,
		BytesUploaded: counter.n,
		DurationMS:    time.Since(start).Milliseconds(),
	}, nil
}

// archiveSizeHeader carries the stored size of the archive. A proxy can end a broken-off download as if
// it were complete, so only an archive that arrived with this many bytes is judged by its content.
const archiveSizeHeader = "X-Checkfu-Archive-Size"

type downloadReader struct {
	r   io.Reader
	n   int64
	err error
}

func (d *downloadReader) Read(p []byte) (int, error) {
	n, err := d.r.Read(p)
	d.n += int64(n)
	if err != nil && err != io.EOF {
		d.err = err
	}
	return n, err
}

func (c *Client) fetchAndUnpack(ctx context.Context, targetURL *url.URL, targetDir string) (UnpackStats, bool, error) {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL.String(), nil)
	if err != nil {
		return UnpackStats{}, false, fmt.Errorf("depcache: build GET request: %w", err)
	}

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return UnpackStats{}, false, fmt.Errorf("%w: download from %s failed: %w", ErrUpstream, sanitizeURL(targetURL), sanitizeNetworkErr(err, targetURL))
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return UnpackStats{}, false, nil
	}
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return UnpackStats{}, false, &UpstreamError{
			Method:     http.MethodGet,
			URLPath:    sanitizeURL(targetURL),
			StatusCode: resp.StatusCode,
		}
	}

	body := &downloadReader{r: resp.Body}
	stats, err := UnpackStreamWithOptions(ctx, body, targetDir, c.unpackOpts)
	if err != nil {
		var pathErr *fs.PathError
		var linkErr *os.LinkError
		if body.err == nil && (ctx.Err() != nil || errors.As(err, &pathErr) || errors.As(err, &linkErr)) {
			return stats, false, err
		}
		_, _ = io.Copy(io.Discard, body)
		stored, sizeErr := strconv.ParseInt(resp.Header.Get(archiveSizeHeader), 10, 64)
		if body.err != nil || sizeErr != nil || body.n != stored {
			return stats, false, fmt.Errorf("%w: received %d bytes of an archive of %q: %v", ErrUpstream, body.n, resp.Header.Get(archiveSizeHeader), err)
		}
		return stats, false, fmt.Errorf("%w: %w", ErrArchiveUnusable, err)
	}
	return stats, true, nil
}

// PackStream writes a gzip-compressed tar archive of all dependency directories matching
// depDirs inside targetDir to w without buffering the archive in memory.
func PackStream(ctx context.Context, targetDir string, depDirs []string, w io.Writer) (PackStats, error) {
	if targetDir == "" {
		return PackStats{}, fmt.Errorf("%w: targetDir is required", ErrInvalidRequest)
	}
	absTarget, err := filepath.Abs(targetDir)
	if err != nil {
		return PackStats{}, fmt.Errorf("depcache: resolve targetDir: %w", err)
	}
	realTarget, err := filepath.EvalSymlinks(absTarget)
	if err != nil {
		return PackStats{}, fmt.Errorf("depcache: eval targetDir: %w", err)
	}
	if depDirs == nil {
		depDirs = DefaultDepDirs()
	}
	foundDirs, err := findDepDirs(ctx, realTarget, depDirs)
	if err != nil {
		return PackStats{}, err
	}
	return packFoundDirs(ctx, realTarget, foundDirs, w)
}

func findDepDirs(ctx context.Context, realTarget string, depDirs []string) ([]string, error) {
	wanted := make(map[string]struct{}, len(depDirs))
	for _, d := range depDirs {
		if d != "" && d != ".git" {
			wanted[d] = struct{}{}
		}
	}
	if len(wanted) == 0 {
		return nil, nil
	}

	root, err := os.OpenRoot(realTarget)
	if err != nil {
		return nil, fmt.Errorf("depcache: open target root: %w", err)
	}
	defer root.Close()

	var found []string
	err = safefs.WalkDir(root, ".", func(relSlash string, d fs.DirEntry, err error) error {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		if !d.IsDir() {
			return nil
		}
		if relSlash == "." {
			return nil
		}
		if d.Name() == ".git" {
			return fs.SkipDir
		}
		if _, match := wanted[d.Name()]; match {
			found = append(found, relSlash)
			return fs.SkipDir
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("depcache: locate dependency dirs: %w", err)
	}
	sort.Strings(found)
	return found, nil
}

func packFoundDirs(ctx context.Context, realTarget string, foundDirs []string, w io.Writer) (PackStats, error) {
	root, err := os.OpenRoot(realTarget)
	if err != nil {
		return PackStats{}, fmt.Errorf("depcache: open target root: %w", err)
	}
	defer root.Close()

	gz, err := gzip.NewWriterLevel(w, gzip.BestSpeed)
	if err != nil {
		return PackStats{}, fmt.Errorf("depcache: create gzip writer: %w", err)
	}
	tw := tar.NewWriter(gz)

	stats := PackStats{
		Directories: append([]string{}, foundDirs...),
	}
	buf := make([]byte, streamBufSize)

	for _, relDir := range foundDirs {
		walkErr := safefs.WalkDir(root, relDir, func(relSlash string, d fs.DirEntry, err error) error {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return ctxErr
			}
			if err != nil {
				if errors.Is(err, fs.ErrNotExist) {
					return nil
				}
				return err
			}

			info, err := root.Lstat(relSlash)
			if err != nil {
				if errors.Is(err, fs.ErrNotExist) {
					return nil
				}
				return err
			}

			mode := info.Mode()
			switch {
			case mode.IsDir():
				hdr := &tar.Header{
					Typeflag: tar.TypeDir,
					Name:     relSlash + "/",
					Mode:     int64(mode.Perm()),
					ModTime:  info.ModTime().UTC(),
				}
				return tw.WriteHeader(hdr)

			case mode.IsRegular():
				f, finfo, err := safefs.OpenRegularNoBlock(root, relSlash)
				if err != nil {
					if errors.Is(err, fs.ErrNotExist) || errors.Is(err, safefs.ErrNotRegular) {
						return nil
					}
					return err
				}
				hdr := &tar.Header{
					Typeflag: tar.TypeReg,
					Name:     relSlash,
					Size:     finfo.Size(),
					Mode:     int64(finfo.Mode().Perm()),
					ModTime:  finfo.ModTime().UTC(),
				}
				if err := tw.WriteHeader(hdr); err != nil {
					_ = f.Close()
					return err
				}
				n, err := io.CopyBuffer(tw, io.LimitReader(f, finfo.Size()), buf)
				closeErr := f.Close()
				if err != nil {
					return err
				}
				if closeErr != nil {
					return closeErr
				}
				if n != finfo.Size() {
					return fmt.Errorf("depcache: short read packing %q (%d != %d)", relSlash, n, finfo.Size())
				}
				stats.FilesPacked++
				stats.BytesPacked += n
				return nil

			case mode&os.ModeSymlink != 0:
				linkTarget, err := root.Readlink(relSlash)
				if err != nil {
					if errors.Is(err, fs.ErrNotExist) {
						return nil
					}
					return err
				}
				// Never pack symlinks that escape the workspace root.
				if err := validateSymlinkInRoot(root, nil, relSlash, linkTarget); err != nil {
					return nil
				}
				hdr := &tar.Header{
					Typeflag: tar.TypeSymlink,
					Name:     relSlash,
					Linkname: linkTarget,
					Mode:     0o777,
					ModTime:  info.ModTime().UTC(),
				}
				if err := tw.WriteHeader(hdr); err != nil {
					return err
				}
				stats.FilesPacked++
				return nil

			default:
				// Skip FIFOs, sockets, and device nodes.
				return nil
			}
		})
		if walkErr != nil {
			_ = tw.Close()
			_ = gz.Close()
			return stats, fmt.Errorf("depcache: pack %q: %w", relDir, walkErr)
		}
	}

	if err := tw.Close(); err != nil {
		_ = gz.Close()
		return stats, fmt.Errorf("depcache: finalize tar: %w", err)
	}
	if err := gz.Close(); err != nil {
		return stats, fmt.Errorf("depcache: finalize gzip: %w", err)
	}
	return stats, nil
}

// UnpackStream safely streams a gzip-compressed tar archive into targetDir using
// default decompression safety caps, strictly rejecting ZipSlip path traversal,
// symlink escapes (including reverse-order chains), hardlink escapes, and special
// device/FIFO entries.
func UnpackStream(ctx context.Context, r io.Reader, targetDir string) (UnpackStats, error) {
	return UnpackStreamWithOptions(ctx, r, targetDir, UnpackOptions{})
}

// UnpackStreamWithOptions safely streams a gzip-compressed tar archive into targetDir
// with explicit decompression byte and entry-count limits.
func UnpackStreamWithOptions(ctx context.Context, r io.Reader, targetDir string, opts UnpackOptions) (stats UnpackStats, err error) {
	if targetDir == "" {
		return UnpackStats{}, fmt.Errorf("%w: targetDir is required", ErrInvalidRequest)
	}
	maxBytes := opts.MaxBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxUnpackBytes
	}
	maxEntries := opts.MaxEntries
	if maxEntries <= 0 {
		maxEntries = DefaultMaxUnpackEntries
	}

	absTarget, err := filepath.Abs(targetDir)
	if err != nil {
		return UnpackStats{}, fmt.Errorf("depcache: resolve targetDir: %w", err)
	}
	if err := os.MkdirAll(absTarget, 0o775); err != nil {
		return UnpackStats{}, fmt.Errorf("depcache: create targetDir: %w", err)
	}
	realTarget, err := filepath.EvalSymlinks(absTarget)
	if err != nil {
		return UnpackStats{}, fmt.Errorf("depcache: eval targetDir: %w", err)
	}

	root, err := os.OpenRoot(realTarget)
	if err != nil {
		return UnpackStats{}, fmt.Errorf("depcache: open target root: %w", err)
	}
	defer root.Close()

	// The topmost paths this archive put here. When it fails they go again: a package manager can take
	// a half-restored folder for a whole one.
	created := make(map[string]struct{})
	defer func() {
		if err != nil {
			for rel := range created {
				_ = root.RemoveAll(rel)
			}
		}
	}()
	isCreated := func(rel string) bool {
		for ; rel != "."; rel = path.Dir(rel) {
			if _, ok := created[rel]; ok {
				return true
			}
		}
		return false
	}
	// What was here before is from a commit, which can be newer than the archive, so it stays. An entry
	// at its path, or below one that is not a folder, is left out.
	inTheWay := func(rel string) bool {
		cur := ""
		for part := range strings.SplitSeq(rel, "/") {
			cur = path.Join(cur, part)
			if _, ok := created[cur]; ok {
				return false
			}
			info, err := root.Lstat(cur)
			if err != nil {
				return false
			}
			if !info.IsDir() {
				return true
			}
		}
		return true
	}
	ensureDirs := func(relDir string, pendingSymlinks map[string]string) error {
		first, err := ensureSafeDirsInRoot(root, relDir, pendingSymlinks)
		if first != "" {
			created[first] = struct{}{}
		}
		return err
	}

	gz, err := gzip.NewReader(r)
	if err != nil {
		return UnpackStats{}, fmt.Errorf("depcache: open gzip stream: %w", err)
	}
	defer gz.Close()

	limited := &cappedDecompressReader{
		r:         gz,
		remaining: computeRawStreamLimit(maxBytes, maxEntries),
	}
	tr := tar.NewReader(limited)
	buf := make([]byte, streamBufSize)
	tmpPrefix := randomHexPrefix()
	var tmpSeq uint64
	entriesProcessed := 0

	// Defer symlink materialization until all archive entries are processed so
	// reverse-order and multi-hop symlink chains are validated atomically against
	// the complete tree before any symlink is created on disk.
	pendingSymlinks := make(map[string]string)
	seenPendingOrder := make(map[string]struct{})
	var pendingSymlinkOrder []string

	for {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return stats, ctxErr
		}

		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			if limited.exceeded || errors.Is(err, ErrArchiveLimitExceeded) {
				return stats, fmt.Errorf("%w: decompressed stream exceeded safety limit", ErrArchiveLimitExceeded)
			}
			return stats, fmt.Errorf("depcache: read tar header: %w", err)
		}

		entriesProcessed++
		if entriesProcessed > maxEntries {
			return stats, fmt.Errorf("%w: archive exceeds maximum of %d entries", ErrArchiveLimitExceeded, maxEntries)
		}

		// Skip PAX metadata records that tar.NewReader may surface.
		if hdr.Typeflag == tar.TypeXHeader || hdr.Typeflag == tar.TypeXGlobalHeader {
			continue
		}

		relPath, isRootDir, err := sanitizeTarPath(hdr.Name)
		if err != nil {
			return stats, err
		}
		if isRootDir || inTheWay(relPath) {
			continue
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := ensureDirs(relPath, pendingSymlinks); err != nil {
				return stats, err
			}
			mode := fs.FileMode(hdr.Mode & 0o777)
			if mode == 0 {
				mode = 0o775
			}
			// Always keep owner and group rwx so subsequent entries and UID 1001 (agent) can write inside.
			mode |= 0o770
			_ = safefs.ChmodDir(root, relPath, mode)

		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size < 0 {
				return stats, fmt.Errorf("%w: negative size for %q", ErrInvalidRequest, relPath)
			}
			if hdr.Size > maxBytes-stats.BytesExtracted {
				return stats, fmt.Errorf("%w: extracted size exceeds limit of %d bytes", ErrArchiveLimitExceeded, maxBytes)
			}

			parent := path.Dir(relPath)
			if parent != "." && parent != "" {
				if err := ensureDirs(parent, pendingSymlinks); err != nil {
					return stats, err
				}
			}

			// A later regular file replaces any earlier deferred symlink at the exact same path.
			delete(pendingSymlinks, relPath)

			if existing, err := root.Lstat(relPath); err == nil && existing.IsDir() {
				return stats, fmt.Errorf("depcache: cannot overwrite directory %q with regular file", relPath)
			}

			mode := fs.FileMode(hdr.Mode & 0o777)
			if mode == 0 {
				mode = 0o664
			} else {
				// Mirror owner rwx bits to group so UID 1001 (agent) can write unpacked dep files
				// while preserving explicitly read-only modes (e.g. 0444).
				mode |= (mode & 0o700) >> 3
			}

			// Stage into a fresh temp file inside root and atomically rename into place
			// so an earlier read-only (0444) entry for the same path is safely replaced without
			// EACCES or symlink following.
			tmpSeq++
			tmpName := fmt.Sprintf(".checkfu-unpack-%s-%d.tmp", tmpPrefix, tmpSeq)
			tmpRel := tmpName
			if parent != "." && parent != "" {
				tmpRel = parent + "/" + tmpName
			}

			out, err := root.OpenFile(tmpRel, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
			if err != nil {
				return stats, fmt.Errorf("depcache: create temp file for %q: %w", relPath, err)
			}

			written, copyErr := io.CopyBuffer(out, io.LimitReader(tr, hdr.Size), buf)
			chmodErr := out.Chmod(mode)
			closeErr := out.Close()
			if copyErr != nil {
				_ = root.Remove(tmpRel)
				if limited.exceeded || errors.Is(copyErr, ErrArchiveLimitExceeded) {
					return stats, fmt.Errorf("%w: decompressed stream exceeded safety limit", ErrArchiveLimitExceeded)
				}
				return stats, fmt.Errorf("depcache: extract %q: %w", relPath, copyErr)
			}
			if chmodErr != nil {
				_ = root.Remove(tmpRel)
				return stats, fmt.Errorf("depcache: chmod %q: %w", relPath, chmodErr)
			}
			if closeErr != nil {
				_ = root.Remove(tmpRel)
				return stats, fmt.Errorf("depcache: close %q: %w", relPath, closeErr)
			}
			if written != hdr.Size {
				_ = root.Remove(tmpRel)
				return stats, fmt.Errorf("depcache: truncated file %q (%d != %d)", relPath, written, hdr.Size)
			}
			if !hdr.ModTime.IsZero() {
				_ = root.Chtimes(tmpRel, hdr.ModTime, hdr.ModTime)
			}
			if err := root.Rename(tmpRel, relPath); err != nil {
				_ = root.Remove(tmpRel)
				return stats, fmt.Errorf("depcache: install %q: %w", relPath, err)
			}
			if !isCreated(relPath) {
				created[relPath] = struct{}{}
			}
			stats.FilesExtracted++
			stats.BytesExtracted += written

		case tar.TypeSymlink:
			parent := path.Dir(relPath)
			if parent != "." && parent != "" {
				if err := ensureDirs(parent, pendingSymlinks); err != nil {
					return stats, err
				}
			}
			// Fail fast on absolute, lexical, or forward-order chained escapes before reading further.
			if err := validateSymlinkInRoot(root, pendingSymlinks, relPath, hdr.Linkname); err != nil {
				return stats, err
			}
			if _, seen := seenPendingOrder[relPath]; !seen {
				seenPendingOrder[relPath] = struct{}{}
				pendingSymlinkOrder = append(pendingSymlinkOrder, relPath)
			}
			pendingSymlinks[relPath] = hdr.Linkname

		case tar.TypeLink:
			parent := path.Dir(relPath)
			if parent != "." && parent != "" {
				if err := ensureDirs(parent, pendingSymlinks); err != nil {
					return stats, err
				}
			}
			linkRel, isRoot, err := sanitizeTarPath(hdr.Linkname)
			if err != nil || isRoot {
				return stats, fmt.Errorf("%w: hardlink target %q", ErrSymlinkEscape, hdr.Linkname)
			}
			if _, isPending := pendingSymlinks[linkRel]; isPending {
				return stats, fmt.Errorf("%w: hardlink target %q is a symlink", ErrSymlinkEscape, linkRel)
			}
			if err := verifyNoSymlinkAncestors(root, linkRel, pendingSymlinks); err != nil {
				return stats, err
			}
			linkInfo, err := root.Lstat(linkRel)
			if err != nil {
				return stats, fmt.Errorf("%w: hardlink target %q does not exist safely: %v", ErrSymlinkEscape, linkRel, err)
			}
			if !linkInfo.Mode().IsRegular() {
				return stats, fmt.Errorf("%w: hardlink target %q is not a regular file", ErrSymlinkEscape, linkRel)
			}
			delete(pendingSymlinks, relPath)
			if existing, err := root.Lstat(relPath); err == nil {
				if existing.IsDir() {
					return stats, fmt.Errorf("depcache: cannot overwrite directory %q with hardlink", relPath)
				}
				if err := root.Remove(relPath); err != nil {
					return stats, fmt.Errorf("depcache: replace existing path for hardlink %q: %w", relPath, err)
				}
			}
			if err := root.Link(linkRel, relPath); err != nil {
				return stats, fmt.Errorf("depcache: create hardlink %q: %w", relPath, err)
			}
			if !isCreated(relPath) {
				created[relPath] = struct{}{}
			}
			stats.FilesExtracted++

		default:
			return stats, fmt.Errorf("%w: entry %q has unsupported type %q", ErrUnsupportedEntry, relPath, hdr.Typeflag)
		}
	}

	// Mandatory post-extraction validation pass over every deferred symlink against
	// the complete extracted tree (on-disk entries + all pending symlinks) BEFORE
	// creating any symlink on disk. This defeats reverse-order and arbitrary-depth
	// chained symlink escapes atomically without leaving offending links behind.
	for _, relPath := range pendingSymlinkOrder {
		linkTarget, active := pendingSymlinks[relPath]
		if !active {
			continue
		}
		if err := validateSymlinkInRoot(root, pendingSymlinks, relPath, linkTarget); err != nil {
			return stats, err
		}
	}

	createdSymlinks := make([]string, 0, len(pendingSymlinks))
	rollbackSymlinks := func() {
		for _, created := range createdSymlinks {
			if info, err := root.Lstat(created); err == nil && info.Mode()&os.ModeSymlink != 0 {
				_ = root.Remove(created)
			}
		}
	}

	for _, relPath := range pendingSymlinkOrder {
		linkTarget, active := pendingSymlinks[relPath]
		if !active {
			continue
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			rollbackSymlinks()
			return stats, ctxErr
		}
		parent := path.Dir(relPath)
		if parent != "." && parent != "" {
			if err := ensureDirs(parent, nil); err != nil {
				rollbackSymlinks()
				return stats, err
			}
		}
		if _, err := root.Lstat(relPath); err == nil {
			if err := root.Remove(relPath); err != nil {
				rollbackSymlinks()
				return stats, fmt.Errorf("depcache: replace existing path for symlink %q: %w", relPath, err)
			}
		}
		if err := root.Symlink(linkTarget, relPath); err != nil {
			rollbackSymlinks()
			return stats, fmt.Errorf("depcache: create symlink %q: %w", relPath, err)
		}
		createdSymlinks = append(createdSymlinks, relPath)
		stats.FilesExtracted++
	}

	return stats, nil
}

// sanitizeTarPath validates a raw tar header path against ZipSlip, absolute paths,
// backslashes, NUL bytes, Windows drive letters, and ".." traversal segments.
func sanitizeTarPath(raw string) (rel string, isRoot bool, err error) {
	if raw == "" {
		return "", false, fmt.Errorf("%w: empty entry name", ErrPathTraversal)
	}
	if strings.ContainsRune(raw, 0) {
		return "", false, fmt.Errorf("%w: NUL byte in %q", ErrPathTraversal, raw)
	}
	if strings.ContainsRune(raw, '\\') {
		return "", false, fmt.Errorf("%w: backslash in %q", ErrPathTraversal, raw)
	}
	if strings.HasPrefix(raw, "/") || filepath.IsAbs(raw) {
		return "", false, fmt.Errorf("%w: absolute path %q", ErrPathTraversal, raw)
	}
	// Reject Windows drive-letter style paths (e.g. "C:foo").
	if len(raw) >= 2 && raw[1] == ':' && ((raw[0] >= 'a' && raw[0] <= 'z') || (raw[0] >= 'A' && raw[0] <= 'Z')) {
		return "", false, fmt.Errorf("%w: drive-prefixed path %q", ErrPathTraversal, raw)
	}

	// Check raw segments BEFORE cleaning so crafted paths like "a/../../etc/passwd" or "./../x" fail immediately.
	trimmed := strings.TrimSuffix(raw, "/")
	if trimmed == "" || trimmed == "." {
		return "", true, nil
	}
	segments := strings.Split(trimmed, "/")
	cleaned := make([]string, 0, len(segments))
	for _, seg := range segments {
		switch seg {
		case "", ".":
			continue
		case "..":
			return "", false, fmt.Errorf("%w: parent directory traversal in %q", ErrPathTraversal, raw)
		default:
			cleaned = append(cleaned, seg)
		}
	}
	if len(cleaned) == 0 {
		return "", true, nil
	}
	return strings.Join(cleaned, "/"), false, nil
}

// ensureSafeDirsInRoot creates every directory component of relDir inside root,
// refusing to traverse through any existing or pending symlink component. It returns the topmost
// directory it created, or "" when all of them existed.
func ensureSafeDirsInRoot(root *os.Root, relDir string, pendingSymlinks map[string]string) (created string, err error) {
	parts := strings.Split(relDir, "/")
	cur := ""
	for _, part := range parts {
		if cur == "" {
			cur = part
		} else {
			cur = cur + "/" + part
		}
		if _, isPending := pendingSymlinks[cur]; isPending {
			return created, fmt.Errorf("%w: parent component %q is a symlink", ErrSymlinkEscape, cur)
		}
		info, err := root.Lstat(cur)
		if err == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return created, fmt.Errorf("%w: parent component %q is a symlink", ErrSymlinkEscape, cur)
			}
			if !info.IsDir() {
				return created, fmt.Errorf("depcache: parent component %q is not a directory", cur)
			}
			continue
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return created, fmt.Errorf("depcache: lstat %q: %w", cur, err)
		}
		if err := root.Mkdir(cur, 0o775); err != nil {
			if !errors.Is(err, fs.ErrExist) {
				return created, fmt.Errorf("depcache: mkdir %q: %w", cur, err)
			}
			continue
		}
		if created == "" {
			created = cur
		}
		if err := safefs.ChmodDir(root, cur, 0o775); err != nil {
			return created, fmt.Errorf("depcache: chmod dir %q: %w", cur, err)
		}
	}
	return created, nil
}

func verifyNoSymlinkAncestors(root *os.Root, relPath string, pendingSymlinks map[string]string) error {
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
		if _, isPending := pendingSymlinks[cur]; isPending {
			return fmt.Errorf("%w: ancestor %q is a symlink", ErrSymlinkEscape, cur)
		}
		info, err := root.Lstat(cur)
		if err != nil {
			return fmt.Errorf("%w: verify ancestor %q: %v", ErrSymlinkEscape, cur, err)
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("%w: ancestor %q is a symlink or non-directory", ErrSymlinkEscape, cur)
		}
	}
	return nil
}

func validateRawSymlinkTarget(linkTarget string) error {
	if linkTarget == "" {
		return fmt.Errorf("%w: empty symlink target", ErrSymlinkEscape)
	}
	if strings.ContainsRune(linkTarget, 0) {
		return fmt.Errorf("%w: NUL byte in symlink target", ErrSymlinkEscape)
	}
	if strings.ContainsRune(linkTarget, '\\') {
		return fmt.Errorf("%w: backslash in symlink target %q", ErrSymlinkEscape, linkTarget)
	}
	if strings.HasPrefix(linkTarget, "/") || filepath.IsAbs(linkTarget) {
		return fmt.Errorf("%w: absolute symlink target %q", ErrSymlinkEscape, linkTarget)
	}
	if len(linkTarget) >= 2 && linkTarget[1] == ':' && ((linkTarget[0] >= 'a' && linkTarget[0] <= 'z') || (linkTarget[0] >= 'A' && linkTarget[0] <= 'Z')) {
		return fmt.Errorf("%w: drive-prefixed symlink target %q", ErrSymlinkEscape, linkTarget)
	}
	return nil
}

// validateSymlinkInRoot verifies that creating a symlink at relSymlink pointing to linkTarget
// cannot resolve outside root, neither lexically nor by chaining through pending or on-disk symlinks.
func validateSymlinkInRoot(root *os.Root, pending map[string]string, relSymlink, linkTarget string) error {
	if err := validateRawSymlinkTarget(linkTarget); err != nil {
		return err
	}

	parentDir := path.Dir(relSymlink)
	if parentDir == "." {
		parentDir = ""
	}

	// Step 1: lexical containment check relative to symlink parent.
	lexicalDest := path.Clean(path.Join(parentDir, linkTarget))
	if lexicalDest == ".." || strings.HasPrefix(lexicalDest, "../") {
		return fmt.Errorf("%w: symlink target %q escapes workspace root", ErrSymlinkEscape, linkTarget)
	}

	// Step 2: walk segments step-by-step resolving both pending and on-disk symlinks
	// strictly via os.Root to defeat forward-order, reverse-order, and multi-hop chains.
	_, err := resolveContainedRelPath(root, pending, parentDir, linkTarget, 0)
	return err
}

func resolveContainedRelPath(root *os.Root, pending map[string]string, currentDir, relTarget string, depth int) (string, error) {
	if depth > maxSymlinkHops {
		return "", fmt.Errorf("%w: symlink chain depth exceeded", ErrSymlinkEscape)
	}
	cur := currentDir
	for _, seg := range strings.Split(relTarget, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if cur == "" {
				return "", fmt.Errorf("%w: symlink traversal escapes workspace root", ErrSymlinkEscape)
			}
			idx := strings.LastIndexByte(cur, '/')
			if idx < 0 {
				cur = ""
			} else {
				cur = cur[:idx]
			}
			continue
		}

		next := seg
		if cur != "" {
			next = cur + "/" + seg
		}

		if nextTarget, ok := pending[next]; ok {
			if err := validateRawSymlinkTarget(nextTarget); err != nil {
				return "", err
			}
			resolvedNext, err := resolveContainedRelPath(root, pending, cur, nextTarget, depth+1)
			if err != nil {
				return "", err
			}
			cur = resolvedNext
			continue
		}

		info, err := root.Lstat(next)
		if err == nil && info.Mode()&os.ModeSymlink != 0 {
			nextTarget, rerr := root.Readlink(next)
			if rerr != nil {
				return "", fmt.Errorf("%w: unreadable symlink %q", ErrSymlinkEscape, next)
			}
			if err := validateRawSymlinkTarget(nextTarget); err != nil {
				return "", err
			}
			resolvedNext, err := resolveContainedRelPath(root, pending, cur, nextTarget, depth+1)
			if err != nil {
				return "", err
			}
			cur = resolvedNext
			continue
		}

		cur = next
	}
	return cur, nil
}

func computeRawStreamLimit(maxBytes int64, maxEntries int) int64 {
	limit := maxBytes
	headerAllowance := int64(maxEntries) * rawHeaderAllowancePerEntry
	if headerAllowance > 0 {
		if limit <= math.MaxInt64-headerAllowance {
			limit += headerAllowance
		} else {
			return math.MaxInt64
		}
	}
	if limit <= math.MaxInt64-rawStreamBaseOverhead {
		limit += rawStreamBaseOverhead
	} else {
		return math.MaxInt64
	}
	return limit
}

type cappedDecompressReader struct {
	r         io.Reader
	remaining int64
	exceeded  bool
}

func (c *cappedDecompressReader) Read(p []byte) (int, error) {
	if c.exceeded {
		return 0, fmt.Errorf("%w: decompressed stream exceeded safety limit", ErrArchiveLimitExceeded)
	}
	if c.remaining <= 0 {
		var probe [1]byte
		n, err := c.r.Read(probe[:])
		if n > 0 {
			c.exceeded = true
			return 0, fmt.Errorf("%w: decompressed stream exceeded safety limit", ErrArchiveLimitExceeded)
		}
		return 0, err
	}
	if int64(len(p)) > c.remaining {
		p = p[:c.remaining]
	}
	n, err := c.r.Read(p)
	c.remaining -= int64(n)
	return n, err
}

func randomHexPrefix() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func validateHTTPURL(raw, field string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("invalid %s", field)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("%s must use http or https scheme", field)
	}
	if u.Host == "" {
		return nil, fmt.Errorf("%s host is required", field)
	}
	return u, nil
}

// sanitizeURL strips query parameters and userinfo before formatting URLs in errors or logs.
func sanitizeURL(u *url.URL) string {
	if u == nil {
		return ""
	}
	return u.Scheme + "://" + u.Host + u.Path
}

func sanitizeNetworkErr(err error, u *url.URL) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		return fmt.Errorf("%s %s: %w", ue.Op, sanitizeURL(u), ue.Err)
	}
	return err
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}
