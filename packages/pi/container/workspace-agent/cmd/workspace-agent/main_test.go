package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCLIVersionAndPermissionRejection(t *testing.T) {
	if code := run([]string{"--version"}); code != 0 {
		t.Fatalf("--version exit code = %d, want 0", code)
	}
	if code := run([]string{"--unknown-flag"}); code != 2 {
		t.Fatalf("unknown flag exit code = %d, want 2", code)
	}

	insecureDir := filepath.Join(t.TempDir(), "ctrl")
	if err := os.Mkdir(insecureDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.Chmod(insecureDir, 0o755); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	if code := run([]string{"--control-dir", insecureDir}); code != 1 {
		t.Fatalf("insecure 0755 control dir exit code = %d, want 1", code)
	}
}
