// Command workspace-agent runs Checkfu's dedicated-UID static Go container workspace agent.
//
// It binds an HTTP control API on a 0600 Unix domain socket inside a 0700 control directory
// owned by the dedicated workspace-agent UID (e.g., UID 1002), talking only to the fixed
// host-intercepted internal storage proxy without carrying any credentials or signed URLs.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/server"
	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/syncer"
)

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	fs := flag.NewFlagSet("workspace-agent", flag.ContinueOnError)

	var (
		socketPath     string
		controlDir     string
		tokenFile      string
		workspaceDir   string
		storageBaseURL string
		devInsecure    bool
		concurrency    int
		showVersion    bool
	)

	fs.StringVar(&socketPath, "socket", "", "Path to Unix domain control socket (default: <control-dir>/control.sock)")
	fs.StringVar(&controlDir, "control-dir", "", "Path to 0700 control directory (default: "+server.DefaultControlDir+")")
	fs.StringVar(&tokenFile, "token-file", "", "Path to the per-boot storage token (default: <control-dir>/"+server.DefaultTokenName+")")
	fs.StringVar(&workspaceDir, "workspace", server.DefaultWorkspaceDir, "Default workspace directory to hydrate/commit")
	fs.StringVar(&storageBaseURL, "storage-url", syncer.DefaultStorageOrigin, "Host storage proxy base URL")
	fs.BoolVar(&devInsecure, "dev-insecure", false, "Allow relaxed control directory permissions for local development/testing")
	fs.IntVar(&concurrency, "concurrency", syncer.DefaultConcurrency, "Max concurrent RepoLineageDO HTTP requests (1..6)")
	fs.BoolVar(&showVersion, "version", false, "Print version and exit")

	if err := fs.Parse(args); err != nil {
		return 2
	}
	if showVersion {
		fmt.Printf("checkfu-workspace-agent %s\n", server.Version)
		return 0
	}

	logger := log.New(os.Stderr, "workspace-agent: ", log.LstdFlags|log.LUTC)

	srv, err := server.New(server.Config{
		ControlDir:     controlDir,
		SocketPath:     socketPath,
		TokenFile:      tokenFile,
		WorkspaceDir:   workspaceDir,
		StorageBaseURL: storageBaseURL,
		Concurrency:    concurrency,
		DevInsecure:    devInsecure,
	})
	if err != nil {
		logger.Printf("startup failed: %v", err)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	serveErrCh := make(chan error, 1)
	go func() {
		serveErrCh <- srv.Serve()
	}()

	logger.Printf(
		"listening uid=%d gid=%d socket=%q control_dir=%q workspace=%q concurrency=%d dev_insecure=%t",
		os.Geteuid(),
		os.Getegid(),
		srv.SocketPath(),
		srv.ControlDir(),
		srv.WorkspaceDir(),
		srv.Concurrency(),
		devInsecure,
	)

	select {
	case <-ctx.Done():
		logger.Printf("shutdown signal received")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			logger.Printf("graceful shutdown error: %v", err)
			return 1
		}
		if err := <-serveErrCh; err != nil {
			logger.Printf("server exited with error: %v", err)
			return 1
		}
		return 0
	case err := <-serveErrCh:
		if err != nil {
			logger.Printf("server error: %v", err)
			return 1
		}
		return 0
	}
}
