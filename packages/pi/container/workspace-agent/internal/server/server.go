// Package server exposes Checkfu's workspace-agent HTTP-over-Unix-Domain-Socket control API
// with explicit privilege-separation permission checks (0700 control dir, 0600 control socket,
// non-root UID enforcement).
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/depcache"
	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/syncer"
)

const (
	// DefaultControlDir is the default 0700 control directory owned by UID 1002.
	DefaultControlDir = "/run/checkfu-workspace-agent"
	// DefaultSocketName is the control socket filename inside DefaultControlDir.
	DefaultSocketName = "control.sock"
	// DefaultWorkspaceDir is the default workspace mount path inside the container.
	DefaultWorkspaceDir = "/workspace"
	// Version identifies this build of workspace-agent.
	Version = "0.1.0"

	maxControlBodyBytes = 16 << 20 // 16 MiB
)

var (
	// ErrRootForbidden is returned when workspace-agent is started as UID 0 without DevInsecure.
	ErrRootForbidden = errors.New("server: refusing to run as root (UID 0); use dedicated workspace-agent UID or --dev-insecure")
	// ErrInsecureControlDir is returned when the control directory has group/world permissions,
	// wrong ownership, or is a symlink.
	ErrInsecureControlDir = errors.New("server: insecure control directory permissions or ownership")
	// ErrInsecureSocket is returned when the control socket path is unsafe or cannot be locked to 0600.
	ErrInsecureSocket = errors.New("server: insecure control socket path or permissions")
)

// Config configures the workspace-agent control server.
type Config struct {
	ControlDir string
	SocketPath string
	// TokenFile holds the machine's per-boot storage token (default: <control-dir>/storage-token).
	TokenFile      string
	WorkspaceDir   string
	StorageBaseURL string
	Concurrency    int
	DevInsecure    bool
	Version        string

	// Optional decompression safety limits for dependency cache restore (zero uses defaults).
	MaxUnpackBytes   int64
	MaxUnpackEntries int

	// Optional HTTP clients for testing or custom transports.
	SyncHTTPClient     *http.Client
	DepCacheHTTPClient *http.Client
}

// HealthResponse is returned by GET /health.
type HealthResponse struct {
	OK          bool   `json:"ok"`
	UID         int    `json:"uid"`
	GID         int    `json:"gid"`
	Version     string `json:"version"`
	Workspace   string `json:"workspace"`
	Concurrency int    `json:"concurrency"`
}

// ErrorResponse is returned for non-2xx control API errors.
type ErrorResponse struct {
	OK    bool   `json:"ok"`
	Code  string `json:"code"`
	Error string `json:"error"`
}

// Server serves the workspace-agent control API over a Unix domain socket.
type Server struct {
	controlDir   string
	socketPath   string
	workspaceDir string
	concurrency  int
	version      string
	devInsecure  bool

	listener   net.Listener
	httpServer *http.Server
	syncer     *syncer.Syncer
	depcache   *depcache.Client

	locksMu   sync.Mutex
	dirLocks  map[string]*sync.Mutex
	closeOnce sync.Once
}

// New validates privilege-separation invariants, binds the Unix domain control socket with
// 0600 permissions inside a 0700 control directory, and returns a ready-to-serve Server.
func New(cfg Config) (*Server, error) {
	if os.Geteuid() == 0 && !cfg.DevInsecure {
		return nil, ErrRootForbidden
	}

	controlDir := cfg.ControlDir
	socketPath := cfg.SocketPath
	if controlDir == "" && socketPath != "" {
		controlDir = filepath.Dir(socketPath)
	}
	if controlDir == "" {
		controlDir = DefaultControlDir
	}
	absControlDir, err := filepath.Abs(controlDir)
	if err != nil {
		return nil, fmt.Errorf("server: resolve control dir: %w", err)
	}

	if socketPath == "" {
		socketPath = filepath.Join(absControlDir, DefaultSocketName)
	}
	absSocketPath, err := filepath.Abs(socketPath)
	if err != nil {
		return nil, fmt.Errorf("server: resolve socket path: %w", err)
	}

	workspaceDir := cfg.WorkspaceDir
	if workspaceDir == "" {
		workspaceDir = DefaultWorkspaceDir
	}
	absWorkspaceDir, err := filepath.Abs(workspaceDir)
	if err != nil {
		return nil, fmt.Errorf("server: resolve workspace dir: %w", err)
	}

	version := cfg.Version
	if version == "" {
		version = Version
	}

	concurrency := cfg.Concurrency
	if concurrency <= 0 {
		concurrency = syncer.DefaultConcurrency
	}
	if concurrency > syncer.MaxConcurrency {
		concurrency = syncer.MaxConcurrency
	}

	if err := ValidateOrCreateControlDir(absControlDir, cfg.DevInsecure); err != nil {
		return nil, err
	}

	// Ensure socket parent directory also satisfies 0700 privilege separation if different from controlDir.
	socketDir := filepath.Dir(absSocketPath)
	if filepath.Clean(socketDir) != filepath.Clean(absControlDir) {
		if err := ValidateOrCreateControlDir(socketDir, cfg.DevInsecure); err != nil {
			return nil, fmt.Errorf("server: socket parent dir: %w", err)
		}
	}

	stateDir := filepath.Join(absControlDir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("server: create state dir: %w", err)
	}
	if err := os.Chmod(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("server: chmod state dir: %w", err)
	}

	listener, err := listenSecureUnixSocket(absSocketPath, cfg.DevInsecure)
	if err != nil {
		return nil, err
	}

	storageBaseURL := strings.TrimRight(cfg.StorageBaseURL, "/")
	if storageBaseURL == "" {
		storageBaseURL = syncer.DefaultStorageOrigin
	}
	storageURL, err := url.Parse(storageBaseURL)
	if err != nil || storageURL.Host == "" {
		_ = listener.Close()
		return nil, fmt.Errorf("server: invalid storage URL %q", storageBaseURL)
	}
	tokenFile := cfg.TokenFile
	if tokenFile == "" {
		tokenFile = filepath.Join(absControlDir, DefaultTokenName)
	}
	syncClient := cfg.SyncHTTPClient
	if syncClient == nil {
		syncClient = syncer.NewHTTPClient()
	}
	depCacheClient := cfg.DepCacheHTTPClient
	if depCacheClient == nil {
		depCacheClient = depcache.NewHTTPClient()
	}

	s := &Server{
		controlDir:   absControlDir,
		socketPath:   absSocketPath,
		workspaceDir: absWorkspaceDir,
		concurrency:  concurrency,
		version:      version,
		devInsecure:  cfg.DevInsecure,
		listener:     listener,
		syncer: syncer.New(syncer.Config{
			StateDir:           stateDir,
			RepoEndpoint:       storageBaseURL + "/repo",
			HTTPClient:         withToken(syncClient, storageURL.Host, tokenFile),
			DefaultConcurrency: concurrency,
		}),
		depcache: depcache.NewWithConfig(depcache.Config{
			HTTPClient:       withToken(depCacheClient, storageURL.Host, tokenFile),
			StorageBaseURL:   storageBaseURL,
			MaxUnpackBytes:   cfg.MaxUnpackBytes,
			MaxUnpackEntries: cfg.MaxUnpackEntries,
		}),
		dirLocks: make(map[string]*sync.Mutex),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("POST /hydrate", s.handleHydrate)
	mux.HandleFunc("POST /commit", s.handleCommit)
	mux.HandleFunc("POST /dep-cache/restore", s.handleDepCacheRestore)
	mux.HandleFunc("POST /dep-cache/save", s.handleDepCacheSave)

	s.httpServer = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 15 * time.Second,
	}

	return s, nil
}

// ValidateOrCreateControlDir creates dir with 0700 permissions if absent, or verifies
// that an existing directory is not a symlink, is owned by the current effective UID,
// and has strict 0700 permissions (no group/world read, write, or execute bits) unless
// devInsecure is true.
func ValidateOrCreateControlDir(dir string, devInsecure bool) error {
	info, err := os.Lstat(dir)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("server: lstat control dir %q: %w", dir, err)
		}
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("server: create control dir %q: %w", dir, err)
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			return fmt.Errorf("server: chmod control dir %q: %w", dir, err)
		}
		info, err = os.Lstat(dir)
		if err != nil {
			return fmt.Errorf("server: lstat created control dir %q: %w", dir, err)
		}
	}

	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: control dir %q must not be a symlink", ErrInsecureControlDir, dir)
	}
	if !info.IsDir() {
		return fmt.Errorf("%w: control path %q is not a directory", ErrInsecureControlDir, dir)
	}

	if devInsecure {
		return nil
	}

	perm := info.Mode().Perm()
	if perm&0o077 != 0 || perm != 0o700 {
		return fmt.Errorf("%w: control dir %q has mode %04o, require 0700", ErrInsecureControlDir, dir, perm)
	}

	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		euid := uint32(os.Geteuid())
		if st.Uid != euid {
			return fmt.Errorf("%w: control dir %q is owned by UID %d, expected UID %d", ErrInsecureControlDir, dir, st.Uid, euid)
		}
	}

	return nil
}

func listenSecureUnixSocket(socketPath string, devInsecure bool) (net.Listener, error) {
	if info, err := os.Lstat(socketPath); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("%w: %q exists and is not a unix socket", ErrInsecureSocket, socketPath)
		}
		if err := os.Remove(socketPath); err != nil {
			return nil, fmt.Errorf("server: remove stale socket %q: %w", socketPath, err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("server: lstat socket %q: %w", socketPath, err)
	}

	listener, err := net.Listen("unix", socketPath)
	if err != nil {
		return nil, fmt.Errorf("server: listen unix %q: %w", socketPath, err)
	}

	if err := os.Chmod(socketPath, 0o600); err != nil {
		_ = listener.Close()
		_ = os.Remove(socketPath)
		return nil, fmt.Errorf("server: chmod socket 0600: %w", err)
	}

	if !devInsecure {
		info, err := os.Lstat(socketPath)
		if err != nil {
			_ = listener.Close()
			_ = os.Remove(socketPath)
			return nil, fmt.Errorf("server: verify socket permissions: %w", err)
		}
		if info.Mode().Perm() != 0o600 {
			_ = listener.Close()
			_ = os.Remove(socketPath)
			return nil, fmt.Errorf("%w: socket %q has mode %04o, require 0600", ErrInsecureSocket, socketPath, info.Mode().Perm())
		}
	}

	return listener, nil
}

// Serve accepts connections on the Unix socket until Shutdown is called or an unrecoverable error occurs.
// Returns nil after a graceful Shutdown.
func (s *Server) Serve() error {
	err := s.httpServer.Serve(s.listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// Shutdown gracefully drains active requests, closes the listener, and removes the Unix socket.
func (s *Server) Shutdown(ctx context.Context) error {
	var shutdownErr error
	s.closeOnce.Do(func() {
		shutdownErr = s.httpServer.Shutdown(ctx)
		_ = s.listener.Close()
		_ = os.Remove(s.socketPath)
	})
	return shutdownErr
}

// SocketPath returns the bound Unix domain socket path.
func (s *Server) SocketPath() string {
	return s.socketPath
}

// ControlDir returns the validated control directory path.
func (s *Server) ControlDir() string {
	return s.controlDir
}

// WorkspaceDir returns the default workspace directory path.
func (s *Server) WorkspaceDir() string {
	return s.workspaceDir
}

// Concurrency returns the bounded RepoLineageDO concurrency enforced by the server.
func (s *Server) Concurrency() int {
	return s.concurrency
}

// NewUnixHTTPClient returns an *http.Client that dials the given Unix domain socket path.
func NewUnixHTTPClient(socketPath string) *http.Client {
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, "unix", socketPath)
			},
		},
		Timeout: 10 * time.Minute,
	}
}

func (s *Server) lockTargetDir(dir string) func() {
	clean := filepath.Clean(dir)
	s.locksMu.Lock()
	mu, ok := s.dirLocks[clean]
	if !ok {
		mu = &sync.Mutex{}
		s.dirLocks[clean] = mu
	}
	s.locksMu.Unlock()

	mu.Lock()
	return mu.Unlock
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, HealthResponse{
		OK:          true,
		UID:         os.Geteuid(),
		GID:         os.Getegid(),
		Version:     s.version,
		Workspace:   s.workspaceDir,
		Concurrency: s.concurrency,
	})
}

func (s *Server) handleHydrate(w http.ResponseWriter, r *http.Request) {
	var req syncer.HydrateRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if req.TargetDir == "" {
		req.TargetDir = s.workspaceDir
	}

	unlock := s.lockTargetDir(req.TargetDir)
	defer unlock()

	resp, err := s.syncer.Hydrate(r.Context(), req)
	if err != nil {
		s.writeSyncerError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleCommit(w http.ResponseWriter, r *http.Request) {
	var req syncer.CommitRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if req.TargetDir == "" {
		req.TargetDir = s.workspaceDir
	}

	unlock := s.lockTargetDir(req.TargetDir)
	defer unlock()

	resp, err := s.syncer.Commit(r.Context(), req)
	if err != nil {
		s.writeSyncerError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleDepCacheRestore(w http.ResponseWriter, r *http.Request) {
	var req depcache.RestoreRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if req.TargetDir == "" {
		req.TargetDir = s.workspaceDir
	}

	unlock := s.lockTargetDir(req.TargetDir)
	defer unlock()

	resp, err := s.depcache.Restore(r.Context(), req)
	if err != nil {
		s.writeDepCacheError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleDepCacheSave(w http.ResponseWriter, r *http.Request) {
	var req depcache.SaveRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if req.TargetDir == "" {
		req.TargetDir = s.workspaceDir
	}

	unlock := s.lockTargetDir(req.TargetDir)
	defer unlock()

	resp, err := s.depcache.Save(r.Context(), req)
	if err != nil {
		s.writeDepCacheError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) writeSyncerError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, syncer.ErrInvalidRequest):
		writeError(w, http.StatusBadRequest, "invalid_request", err.Error())
	case errors.Is(err, syncer.ErrTooLarge):
		writeError(w, http.StatusRequestEntityTooLarge, "too_large", err.Error())
	case errors.Is(err, syncer.ErrDigestMismatch):
		writeError(w, http.StatusBadGateway, "digest_mismatch", err.Error())
	case errors.Is(err, syncer.ErrUpstream):
		writeError(w, http.StatusBadGateway, "upstream_error", err.Error())
	default:
		writeError(w, http.StatusInternalServerError, "internal_error", err.Error())
	}
}

func (s *Server) writeDepCacheError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, depcache.ErrWriteForbidden):
		writeError(w, http.StatusForbidden, "write_forbidden", err.Error())
	case errors.Is(err, depcache.ErrPathTraversal):
		writeError(w, http.StatusBadRequest, "path_traversal", err.Error())
	case errors.Is(err, depcache.ErrSymlinkEscape):
		writeError(w, http.StatusBadRequest, "symlink_escape", err.Error())
	case errors.Is(err, depcache.ErrUnsupportedEntry):
		writeError(w, http.StatusBadRequest, "unsupported_entry", err.Error())
	case errors.Is(err, depcache.ErrArchiveLimitExceeded):
		writeError(w, http.StatusRequestEntityTooLarge, "archive_limit_exceeded", err.Error())
	case errors.Is(err, depcache.ErrArchiveUnusable):
		writeError(w, http.StatusUnprocessableEntity, "archive_unusable", err.Error())
	case errors.Is(err, depcache.ErrInvalidRequest):
		writeError(w, http.StatusBadRequest, "invalid_request", err.Error())
	case errors.Is(err, depcache.ErrUpstream):
		writeError(w, http.StatusBadGateway, "upstream_error", err.Error())
	default:
		writeError(w, http.StatusInternalServerError, "internal_error", err.Error())
	}
}

func decodeJSONBody(w http.ResponseWriter, r *http.Request, dst any) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxControlBodyBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return fmt.Errorf("decode request body: %w", err)
	}
	// Reject trailing garbage after the first JSON value.
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return errors.New("request body must contain a single JSON object")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, ErrorResponse{
		OK:    false,
		Code:  code,
		Error: msg,
	})
}
