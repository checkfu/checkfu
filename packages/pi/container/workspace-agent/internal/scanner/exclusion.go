package scanner

import (
	"bytes"
	"io/fs"
	"os"
	"path"
	"strings"
	"unicode/utf8"

	"github.com/checkfu/checkfu/packages/pi/container/workspace-agent/internal/gitindex"
)

// exclusion decides, during one walk, what a save leaves out: the directories with an excluded name,
// but not the files in them that the repository around them tracks.
type exclusion struct {
	root  *os.Root
	names map[string]struct{}
	// repos has what the nearest repository tracks, for each directory asked about.
	repos map[string]*trackedFiles
	// inside is the excluded directory the walk is in, for the tracked files below it.
	inside  string
	tracked *trackedFiles
	// skipTracked leaves the tracked files out too.
	skipTracked bool
}

// trackedFiles are the tracked files below excluded directories, and the directories above them.
type trackedFiles struct {
	files map[string]struct{}
	dirs  map[string]struct{}
}

func newExclusion(root *os.Root, names []string) *exclusion {
	e := &exclusion{root: root, names: make(map[string]struct{}, len(names)), repos: make(map[string]*trackedFiles)}
	for _, name := range names {
		if name != "" {
			e.names[name] = struct{}{}
		}
	}
	return e
}

// leavesOut reports whether the save leaves out the entry d at rel, slash-separated below the root.
func (e *exclusion) leavesOut(rel string, d fs.DirEntry) bool {
	if e.isInside(rel) {
		paths := e.tracked.files
		if d.IsDir() {
			paths = e.tracked.dirs
		}
		_, tracked := paths[rel]
		return !tracked
	}
	if !d.IsDir() || !e.excludes(rel) {
		return false
	}
	if e.skipTracked {
		return true
	}
	tracked := e.trackedAround(path.Dir(rel))
	if _, holds := tracked.dirs[rel]; !holds {
		return true
	}
	e.inside, e.tracked = rel, tracked
	return false
}

// isInside reports whether rel lies in the excluded directory the walk is in.
func (e *exclusion) isInside(rel string) bool {
	return e.inside != "" && strings.HasPrefix(rel, e.inside+"/")
}

// excludes reports whether the directory rel has an excluded name. Below a .git directory none has: a
// branch "target/x" is the file .git/refs/heads/target/x.
func (e *exclusion) excludes(rel string) bool {
	if strings.HasPrefix(rel, ".git/") || strings.Contains(rel, "/.git/") {
		return false
	}
	_, named := e.names[path.Base(rel)]
	return named
}

// trackedAround returns what the nearest repository at or above dir tracks below excluded directories.
// It is nothing when there is no repository or its index cannot be read.
func (e *exclusion) trackedAround(dir string) *trackedFiles {
	if known, ok := e.repos[dir]; ok {
		return known
	}
	found := &trackedFiles{files: make(map[string]struct{}), dirs: make(map[string]struct{})}
	if _, err := e.root.Lstat(path.Join(dir, ".git")); err == nil {
		names, _ := gitindex.Read(e.root, dir, e.isBelow)
		for _, name := range names {
			file := path.Join(dir, name)
			// A name that no restore accepts stays left out, so that it cannot make a save useless.
			if _, err := ValidateRelativePath(name); err != nil || !utf8.ValidString(name) {
				continue
			}
			found.files[file] = struct{}{}
			for above := path.Dir(file); above != "."; above = path.Dir(above) {
				found.dirs[above] = struct{}{}
			}
		}
	} else if dir != "." {
		found = e.trackedAround(path.Dir(dir))
	}
	e.repos[dir] = found
	return found
}

// isBelow reports whether the file name lies below a directory with an excluded name.
func (e *exclusion) isBelow(name []byte) bool {
	for {
		dir, rest, more := bytes.Cut(name, []byte("/"))
		if !more {
			return false
		}
		if _, named := e.names[string(dir)]; named {
			return true
		}
		name = rest
	}
}
