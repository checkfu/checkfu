// Package depcache implements safe streaming tar.gz packing/unpacking and two-tier
// presigned R2 URL dependency cache restore and session-only save.
//
// Architectural trust boundary:
//   - Restore tries the per-session archive URL first (authoritative for this session),
//     falling back to the read-only Environment-setup lockfile seed URL ONLY on HTTP 404.
//   - Save uploads via PUT ONLY to the per-session presigned R2 URL and strictly refuses
//     any attempt to write to a shared Environment seed URL.
package depcache

import (
	"archive/tar"
	"compress/gzip"
	"context"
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
	"strings"
	"sync"
	"time"
)

var (
	// ErrInvalidRequest indicates missing or malformed request parameters.
	ErrInvalidRequest = errors.New("depcache: invalid request")
	// ErrSeedWriteForbidden is returned when a Save call attempts to write to a shared
	// Environment seed URL instead of a per-session archive URL.
	ErrSeedWriteForbidden = errors.New("depcache: writing to a shared environment seed URL is forbidden")
	// ErrPathTraversal is returned when a tar archive attempts ZipSlip or absolute path extraction.
	ErrPathTraversal = errors.New("depcache: archive path traversal rejected")
	// ErrSymlinkEscape is returned when a tar archive contains a symlink or hardlink that
	// escapes the workspace root or attempts to write through a symlinked directory.
	ErrSymlinkEscape = errors.New("depcache: archive symlink escape rejected")
	// ErrUnsupportedEntry is returned when an archive contains device nodes, FIFOs, or other unsafe entries.
	ErrUnsupportedEntry = errors.New("depcache: unsupported archive entry type")
	// ErrUpstream indicates a non-success HTTP response from presigned R2 storage.
	ErrUpstream = errors.New("depcache: upstream storage error")
)

const (
	streamBufSize  = 32 * 1024
	maxSymlinkHops = 16
)

// DefaultDepDirs returns a fresh copy of the dependency directory names packed and
// restored via presigned R2 archives.
func DefaultDepDirs() []string {
	return []string{
		"node_modules",
		".venv",
		"target",
		".next",
		"__pycache__",
	}
}

// UpstreamError wraps an HTTP failure from presigned R2 storage with query strings stripped
// so presigned signatures are never exposed in errors or logs.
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
	TargetDir         string `json:"target_dir,omitempty"`
	SessionArchiveURL string `json:"session_archive_url,omitempty"`
	SeedURL           string `json:"seed_url,omitempty"`
}

// RestoreResponse summarizes a dependency cache restore operation.
type RestoreResponse struct {
	Restored       bool   `json:"restored"`
	Source         string `json:"source"` // "session", "seed", or "none"
	FilesExtracted int    `json:"files_extracted"`
	BytesExtracted int64  `json:"bytes_extracted"`
	DurationMS     int64  `json:"duration_ms"`
}

// SaveRequest describes a POST /dep-cache/save control call.
type SaveRequest struct {
	TargetDir         string `json:"target_dir,omitempty"`
	SessionArchiveURL string `json:"session_archive_url"`
	// SeedURL is strictly forbidden on Save; if populated, Save refuses with ErrSeedWriteForbidden.
	SeedURL string   `json:"seed_url,omitempty"`
	DepDirs []string `json:"dep_dirs,omitempty"`
}

// SaveResponse summarizes a dependency cache save operation.
type SaveResponse struct {
	Saved         bool     `json:"saved"`
	Directories   []string `json:"directories"`
	FilesPacked   int      `json:"files_packed"`
	BytesUploaded int64    `json:"bytes_uploaded"`
	DurationMS    int64    `json:"duration_ms"`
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

// Client executes dependency cache restore and save operations over direct presigned R2 URLs.
type Client struct {
	httpClient *http.Client

	seedMu           sync.RWMutex
	readOnlySeedKeys map[string]struct{}
}

// New creates a new dependency cache Client.
func New(httpClient *http.Client) *Client {
	if httpClient == nil {
		httpClient = &http.Client{
			Timeout: 10 * time.Minute,
		}
	}
	return &Client{
		httpClient:       httpClient,
		readOnlySeedKeys: make(map[string]struct{}),
	}
}

// Restore fetches and safely extracts dependency directories into req.TargetDir.
// It tries req.SessionArchiveURL first and falls back to req.SeedURL ONLY if the
// session archive returns HTTP 404 (or was omitted).
func (c *Client) Restore(ctx context.Context, req RestoreRequest) (*RestoreResponse, error) {
	start := time.Now()
	if req.TargetDir == "" {
		return nil, fmt.Errorf("%w: target_dir is required", ErrInvalidRequest)
	}

	var sessionURL, seedURL *url.URL
	var err error
	if req.SessionArchiveURL != "" {
		sessionURL, err = validateHTTPURL(req.SessionArchiveURL, "session_archive_url")
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
		}
	}
	if req.SeedURL != "" {
		seedURL, err = validateHTTPURL(req.SeedURL, "seed_url")
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
		}
		// Record every seed URL seen as strictly read-only so Save can never write to it.
		c.rememberReadOnlySeed(seedURL)
	}

	if sessionURL != nil {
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
	}

	if seedURL != nil {
		stats, found, err := c.fetchAndUnpack(ctx, seedURL, req.TargetDir)
		if err != nil {
			return nil, err
		}
		if found {
			return &RestoreResponse{
				Restored:       true,
				Source:         "seed",
				FilesExtracted: stats.FilesExtracted,
				BytesExtracted: stats.BytesExtracted,
				DurationMS:     time.Since(start).Milliseconds(),
			}, nil
		}
	}

	return &RestoreResponse{
		Restored:   false,
		Source:     "none",
		DurationMS: time.Since(start).Milliseconds(),
	}, nil
}

// Save packs dependency directories inside req.TargetDir as streaming tar.gz and uploads
// via HTTP PUT ONLY to req.SessionArchiveURL. Any attempt to write to a shared seed URL
// is refused with ErrSeedWriteForbidden before any network request is made.
func (c *Client) Save(ctx context.Context, req SaveRequest) (*SaveResponse, error) {
	start := time.Now()
	if req.SeedURL != "" {
		return nil, fmt.Errorf("%w: seed_url parameter is not permitted on save", ErrSeedWriteForbidden)
	}
	if req.TargetDir == "" {
		return nil, fmt.Errorf("%w: target_dir is required", ErrInvalidRequest)
	}
	if req.SessionArchiveURL == "" {
		return nil, fmt.Errorf("%w: session_archive_url is required", ErrInvalidRequest)
	}

	sessionURL, err := validateHTTPURL(req.SessionArchiveURL, "session_archive_url")
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	if c.isForbiddenSeedTarget(sessionURL) {
		return nil, fmt.Errorf("%w: target URL %s is a read-only environment seed", ErrSeedWriteForbidden, sanitizeURL(sessionURL))
	}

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
	if len(foundDirs) == 0 {
		return &SaveResponse{
			Saved:       false,
			Directories: []string{},
			DurationMS:  time.Since(start).Milliseconds(),
		}, nil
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

func (c *Client) fetchAndUnpack(ctx context.Context, targetURL *url.URL, targetDir string) (UnpackStats, bool, error) {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL.String(), nil)
	if err != nil {
		return UnpackStats{}, false, fmt.Errorf("depcache: build GET request: %w", err)
	}

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return UnpackStats{}, false, fmt.Errorf("depcache: download from %s failed: %w", sanitizeURL(targetURL), sanitizeNetworkErr(err, targetURL))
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

	stats, err := UnpackStream(ctx, resp.Body, targetDir)
	if err != nil {
		return stats, false, err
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

	var found []string
	err := filepath.WalkDir(realTarget, func(fullPath string, d fs.DirEntry, err error) error {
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
		rel, err := filepath.Rel(realTarget, fullPath)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		if d.Name() == ".git" {
			return filepath.SkipDir
		}
		if _, match := wanted[d.Name()]; match {
			found = append(found, filepath.ToSlash(rel))
			return filepath.SkipDir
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
		Directories: append([]string(nil), foundDirs...),
	}
	buf := make([]byte, streamBufSize)

	for _, relDir := range foundDirs {
		fullDir := filepath.Join(realTarget, filepath.FromSlash(relDir))
		walkErr := filepath.WalkDir(fullDir, func(fullPath string, d fs.DirEntry, err error) error {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return ctxErr
			}
			if err != nil {
				if errors.Is(err, fs.ErrNotExist) {
					return nil
				}
				return err
			}
			rel, err := filepath.Rel(realTarget, fullPath)
			if err != nil {
				return err
			}
			relSlash := filepath.ToSlash(rel)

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
				f, err := root.Open(relSlash)
				if err != nil {
					if errors.Is(err, fs.ErrNotExist) {
						return nil
					}
					return err
				}
				finfo, err := f.Stat()
				if err != nil {
					_ = f.Close()
					return err
				}
				if !finfo.Mode().IsRegular() {
					_ = f.Close()
					return nil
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
				linkTarget, err := os.Readlink(fullPath)
				if err != nil {
					return err
				}
				// Never pack symlinks that escape the workspace root.
				if err := validateSymlinkTarget(realTarget, fullPath, linkTarget); err != nil {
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

// UnpackStream safely streams a gzip-compressed tar archive into targetDir,
// strictly rejecting ZipSlip path traversal, symlink escapes, hardlink escapes,
// and special device/FIFO entries.
func UnpackStream(ctx context.Context, r io.Reader, targetDir string) (UnpackStats, error) {
	if targetDir == "" {
		return UnpackStats{}, fmt.Errorf("%w: targetDir is required", ErrInvalidRequest)
	}
	absTarget, err := filepath.Abs(targetDir)
	if err != nil {
		return UnpackStats{}, fmt.Errorf("depcache: resolve targetDir: %w", err)
	}
	if err := os.MkdirAll(absTarget, 0o755); err != nil {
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

	gz, err := gzip.NewReader(r)
	if err != nil {
		return UnpackStats{}, fmt.Errorf("depcache: open gzip stream: %w", err)
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	buf := make([]byte, streamBufSize)
	var stats UnpackStats

	for {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return stats, ctxErr
		}

		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return stats, fmt.Errorf("depcache: read tar header: %w", err)
		}

		// Skip PAX metadata records that tar.NewReader may surface.
		if hdr.Typeflag == tar.TypeXHeader || hdr.Typeflag == tar.TypeXGlobalHeader {
			continue
		}

		relPath, isRootDir, err := sanitizeTarPath(hdr.Name)
		if err != nil {
			return stats, err
		}
		if isRootDir {
			continue
		}

		destFull := filepath.Join(realTarget, filepath.FromSlash(relPath))
		if !isWithinRoot(realTarget, destFull) {
			return stats, fmt.Errorf("%w: %q escapes target root", ErrPathTraversal, hdr.Name)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := ensureSafeDirsInRoot(root, relPath); err != nil {
				return stats, err
			}
			mode := fs.FileMode(hdr.Mode & 0o777)
			if mode == 0 {
				mode = 0o755
			}
			// Always keep owner rwx so subsequent entries inside the directory can be extracted.
			mode |= 0o700
			_ = os.Chmod(destFull, mode)

		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size < 0 {
				return stats, fmt.Errorf("%w: negative size for %q", ErrInvalidRequest, relPath)
			}
			parent := path.Dir(relPath)
			if parent != "." && parent != "" {
				if err := ensureSafeDirsInRoot(root, parent); err != nil {
					return stats, err
				}
			}

			// Never write through an existing symlink at the destination path.
			if existing, err := root.Lstat(relPath); err == nil {
				if existing.Mode()&os.ModeSymlink != 0 {
					if err := root.Remove(relPath); err != nil {
						return stats, fmt.Errorf("depcache: remove existing symlink %q: %w", relPath, err)
					}
				} else if existing.IsDir() {
					return stats, fmt.Errorf("depcache: cannot overwrite directory %q with regular file", relPath)
				}
			}

			mode := fs.FileMode(hdr.Mode & 0o777)
			if mode == 0 {
				mode = 0o644
			}

			out, err := root.OpenFile(relPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return stats, fmt.Errorf("depcache: create %q: %w", relPath, err)
			}
			written, copyErr := io.CopyBuffer(out, io.LimitReader(tr, hdr.Size), buf)
			closeErr := out.Close()
			if copyErr != nil {
				return stats, fmt.Errorf("depcache: extract %q: %w", relPath, copyErr)
			}
			if closeErr != nil {
				return stats, fmt.Errorf("depcache: close %q: %w", relPath, closeErr)
			}
			if written != hdr.Size {
				return stats, fmt.Errorf("depcache: truncated file %q (%d != %d)", relPath, written, hdr.Size)
			}
			_ = os.Chmod(destFull, mode)
			if !hdr.ModTime.IsZero() {
				_ = os.Chtimes(destFull, hdr.ModTime, hdr.ModTime)
			}
			stats.FilesExtracted++
			stats.BytesExtracted += written

		case tar.TypeSymlink:
			parent := path.Dir(relPath)
			if parent != "." && parent != "" {
				if err := ensureSafeDirsInRoot(root, parent); err != nil {
					return stats, err
				}
			}
			if err := validateSymlinkTarget(realTarget, destFull, hdr.Linkname); err != nil {
				return stats, err
			}
			if _, err := root.Lstat(relPath); err == nil {
				if err := root.Remove(relPath); err != nil {
					return stats, fmt.Errorf("depcache: replace existing path for symlink %q: %w", relPath, err)
				}
			}
			if err := os.Symlink(hdr.Linkname, destFull); err != nil {
				return stats, fmt.Errorf("depcache: create symlink %q: %w", relPath, err)
			}
			stats.FilesExtracted++

		case tar.TypeLink:
			parent := path.Dir(relPath)
			if parent != "." && parent != "" {
				if err := ensureSafeDirsInRoot(root, parent); err != nil {
					return stats, err
				}
			}
			linkRel, isRoot, err := sanitizeTarPath(hdr.Linkname)
			if err != nil || isRoot {
				return stats, fmt.Errorf("%w: hardlink target %q", ErrSymlinkEscape, hdr.Linkname)
			}
			linkInfo, err := root.Lstat(linkRel)
			if err != nil {
				return stats, fmt.Errorf("%w: hardlink target %q does not exist safely: %v", ErrSymlinkEscape, linkRel, err)
			}
			if !linkInfo.Mode().IsRegular() {
				return stats, fmt.Errorf("%w: hardlink target %q is not a regular file", ErrSymlinkEscape, linkRel)
			}
			if err := verifyNoSymlinkAncestors(root, linkRel); err != nil {
				return stats, err
			}
			if _, err := root.Lstat(relPath); err == nil {
				if err := root.Remove(relPath); err != nil {
					return stats, fmt.Errorf("depcache: replace existing path for hardlink %q: %w", relPath, err)
				}
			}
			linkTargetFull := filepath.Join(realTarget, filepath.FromSlash(linkRel))
			if !isWithinRoot(realTarget, linkTargetFull) {
				return stats, fmt.Errorf("%w: hardlink target %q escapes root", ErrSymlinkEscape, hdr.Linkname)
			}
			if err := os.Link(linkTargetFull, destFull); err != nil {
				return stats, fmt.Errorf("depcache: create hardlink %q: %w", relPath, err)
			}
			stats.FilesExtracted++

		default:
			return stats, fmt.Errorf("%w: entry %q has unsupported type %q", ErrUnsupportedEntry, relPath, hdr.Typeflag)
		}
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
// refusing to traverse through any existing symlink component.
func ensureSafeDirsInRoot(root *os.Root, relDir string) error {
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
			if info.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: parent component %q is a symlink", ErrSymlinkEscape, cur)
			}
			if !info.IsDir() {
				return fmt.Errorf("depcache: parent component %q is not a directory", cur)
			}
			continue
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("depcache: lstat %q: %w", cur, err)
		}
		if err := root.Mkdir(cur, 0o755); err != nil && !errors.Is(err, fs.ErrExist) {
			return fmt.Errorf("depcache: mkdir %q: %w", cur, err)
		}
	}
	return nil
}

func verifyNoSymlinkAncestors(root *os.Root, relPath string) error {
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
			return fmt.Errorf("%w: verify ancestor %q: %v", ErrSymlinkEscape, cur, err)
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("%w: ancestor %q is a symlink or non-directory", ErrSymlinkEscape, cur)
		}
	}
	return nil
}

// validateSymlinkTarget verifies that creating a symlink at symlinkFull pointing to linkTarget
// cannot resolve outside realRoot, neither lexically nor by chaining through existing symlinks.
func validateSymlinkTarget(realRoot, symlinkFull, linkTarget string) error {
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

	// Step 1: lexical containment check relative to symlink parent.
	parentDir := filepath.Dir(symlinkFull)
	lexicalDest := filepath.Clean(filepath.Join(parentDir, filepath.FromSlash(linkTarget)))
	if !isWithinRoot(realRoot, lexicalDest) {
		return fmt.Errorf("%w: symlink target %q escapes workspace root", ErrSymlinkEscape, linkTarget)
	}

	// Step 2: walk segments step-by-step resolving any existing symlinks on disk to defeat
	// chained symlink-escape attacks (e.g. a/up -> .. followed by a/escape -> up/..).
	_, err := resolveContainedPath(realRoot, parentDir, linkTarget, 0)
	return err
}

func resolveContainedPath(realRoot, currentDir, relTarget string, depth int) (string, error) {
	if depth > maxSymlinkHops {
		return "", fmt.Errorf("%w: symlink chain depth exceeded", ErrSymlinkEscape)
	}
	cur := currentDir
	for _, seg := range strings.Split(relTarget, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			next := filepath.Dir(cur)
			if !isWithinRoot(realRoot, next) {
				return "", fmt.Errorf("%w: symlink traversal escapes workspace root", ErrSymlinkEscape)
			}
			cur = next
			continue
		}
		next := filepath.Join(cur, seg)
		if !isWithinRoot(realRoot, next) {
			return "", fmt.Errorf("%w: symlink path escapes workspace root", ErrSymlinkEscape)
		}
		info, err := os.Lstat(next)
		if err == nil && info.Mode()&os.ModeSymlink != 0 {
			nextTarget, rerr := os.Readlink(next)
			if rerr != nil {
				return "", fmt.Errorf("%w: unreadable symlink %q", ErrSymlinkEscape, next)
			}
			if strings.HasPrefix(nextTarget, "/") || filepath.IsAbs(nextTarget) {
				return "", fmt.Errorf("%w: chained absolute symlink %q", ErrSymlinkEscape, nextTarget)
			}
			resolvedNext, err := resolveContainedPath(realRoot, cur, nextTarget, depth+1)
			if err != nil {
				return "", err
			}
			if !isWithinRoot(realRoot, resolvedNext) {
				return "", fmt.Errorf("%w: chained symlink target escapes root", ErrSymlinkEscape)
			}
			cur = resolvedNext
			continue
		}
		cur = next
	}
	return cur, nil
}

func isWithinRoot(realRoot, candidate string) bool {
	cleanRoot := filepath.Clean(realRoot)
	cleanCand := filepath.Clean(candidate)
	if cleanCand == cleanRoot {
		return true
	}
	prefix := cleanRoot
	if !strings.HasSuffix(prefix, string(os.PathSeparator)) {
		prefix += string(os.PathSeparator)
	}
	return strings.HasPrefix(cleanCand, prefix)
}

func (c *Client) rememberReadOnlySeed(u *url.URL) {
	key := canonicalURLKey(u)
	c.seedMu.Lock()
	c.readOnlySeedKeys[key] = struct{}{}
	c.seedMu.Unlock()
}

func (c *Client) isForbiddenSeedTarget(u *url.URL) bool {
	key := canonicalURLKey(u)
	c.seedMu.RLock()
	_, knownSeed := c.readOnlySeedKeys[key]
	c.seedMu.RUnlock()
	if knownSeed {
		return true
	}
	// Also reject paths whose segments explicitly designate shared environment seed storage.
	for _, seg := range strings.Split(strings.ToLower(u.Path), "/") {
		switch seg {
		case "seeds", "env-seeds", "shared-seeds", "lockfile-seeds":
			return true
		}
	}
	return false
}

func canonicalURLKey(u *url.URL) string {
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host) + path.Clean("/"+u.Path)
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

// sanitizeURL strips query parameters and userinfo so presigned R2 credentials are never logged.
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
