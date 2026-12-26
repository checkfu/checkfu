package scanner

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=a", "-c", "user.email=a@b", "-c", "protocol.file.allow=always"}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func put(t *testing.T, root string, files ...string) {
	t.Helper()
	for _, rel := range files {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(rel), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// savedBelow scans root and returns what it records below folders named like dependency directories.
func savedBelow(t *testing.T, root string) []string {
	t.Helper()
	result, err := Scan(context.Background(), root, nil, Options{})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	var saved []string
	for _, entry := range result.NextIndex.SortedEntries() {
		for _, name := range DefaultExcludedDirs() {
			if !strings.Contains(entry.Path, ".git/") && strings.Contains("/"+entry.Path, "/"+name) {
				saved = append(saved, entry.Path)
				break
			}
		}
	}
	return saved
}

func TestScanSavesTrackedFilesInDependencyDirectories(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	tracked := []string{"src/target/deep/build.rs", "src/target/linux.rs", "target/a", "target/ab"}
	// Fills the work tree of a repository and tracks everything but what a build made.
	fill := func(t *testing.T, repo string, options ...string) {
		t.Helper()
		put(t, repo, append([]string{"main.rs"}, tracked...)...)
		if err := os.Symlink("a", filepath.Join(repo, "target/link")); err != nil {
			t.Fatal(err)
		}
		git(t, repo, append(options, "add", ".")...)
		git(t, repo, "commit", "-q", "-m", "one")
		put(t, repo, "target/debug/app", "target/untracked", "src/target/deep/made", "node_modules/pkg/index.js")
		git(t, filepath.Join(repo, "node_modules/pkg"), "init", "-q")
		git(t, filepath.Join(repo, "node_modules/pkg"), "add", ".")
	}
	want := append([]string{"target/link"}, tracked...)
	in := func(folder string, paths []string) []string {
		var out []string
		for _, rel := range paths {
			out = append(out, folder+rel)
		}
		slices.Sort(out)
		return out
	}

	for name, tc := range map[string]struct {
		make func(t *testing.T, root string)
		want []string
	}{
		"a repository at the root": {func(t *testing.T, root string) {
			git(t, root, "init", "-q")
			fill(t, root)
		}, in("", want)},
		"index version 3": {func(t *testing.T, root string) {
			git(t, root, "init", "-q")
			fill(t, root)
			git(t, root, "add", "-N", "target/untracked")
		}, in("", append([]string{"target/untracked"}, want...))},
		"index version 4": {func(t *testing.T, root string) {
			git(t, root, "init", "-q")
			fill(t, root, "-c", "index.version=4")
			git(t, root, "update-index", "--index-version", "4")
		}, in("", want)},
		"SHA-256 object names": {func(t *testing.T, root string) {
			git(t, root, "init", "-q", "--object-format=sha256")
			fill(t, root)
		}, in("", want)},
		"a linked worktree": {func(t *testing.T, root string) {
			put(t, root, "main/README.md")
			git(t, filepath.Join(root, "main"), "init", "-q")
			git(t, filepath.Join(root, "main"), "add", ".")
			git(t, filepath.Join(root, "main"), "commit", "-q", "-m", "one")
			git(t, filepath.Join(root, "main"), "worktree", "add", "-q", "../tree")
			fill(t, filepath.Join(root, "tree"))
		}, in("tree/", want)},
		"a submodule": {func(t *testing.T, root string) {
			origin := t.TempDir()
			put(t, origin, "README.md")
			git(t, origin, "init", "-q")
			git(t, origin, "add", ".")
			git(t, origin, "commit", "-q", "-m", "one")
			git(t, root, "init", "-q")
			git(t, root, "submodule", "--quiet", "add", origin, "lib/sub")
			fill(t, filepath.Join(root, "lib/sub"))
		}, in("lib/sub/", want)},
		"no repository": {func(t *testing.T, root string) {
			put(t, root, tracked...)
		}, nil},
		"a repository without an index": {func(t *testing.T, root string) {
			git(t, root, "init", "-q")
			put(t, root, tracked...)
		}, nil},
		"an index cut short": {func(t *testing.T, root string) {
			git(t, root, "init", "-q")
			fill(t, root)
			if err := os.Truncate(filepath.Join(root, ".git/index"), 300); err != nil {
				t.Fatal(err)
			}
		}, nil},
		"an index of a later version": {func(t *testing.T, root string) {
			git(t, root, "init", "-q")
			fill(t, root)
			if err := os.WriteFile(filepath.Join(root, ".git/index"), []byte("DIRC\x00\x00\x00\x05\x00\x00\x00\x01"), 0o644); err != nil {
				t.Fatal(err)
			}
		}, nil},
		"a .git file that names a directory outside": {func(t *testing.T, root string) {
			outside := t.TempDir()
			git(t, outside, "init", "-q")
			fill(t, outside)
			put(t, root, tracked...)
			if err := os.WriteFile(filepath.Join(root, ".git"), []byte("gitdir: "+outside+"/.git\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			tc.make(t, root)
			if got := savedBelow(t, root); !slices.Equal(got, tc.want) {
				t.Fatalf("saved %q, want %q", got, tc.want)
			}
		})
	}
}
