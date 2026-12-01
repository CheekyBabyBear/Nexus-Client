// Package apps finds the programs a person can start on this PC: the shortcuts in the Start Menu
// and on the desktops. Each one gets an opaque key, and NEXUS only ever refers to apps by that key,
// so no path or command line travels from a browser to the PC.
package apps

import (
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

type App struct {
	Key    string `json:"key"`
	Name   string `json:"name"`
	Folder string `json:"folder,omitempty"`
	Path   string `json:"-"`
}

const (
	maxApps  = 500
	maxDepth = 4
)

var (
	exts = map[string]bool{".lnk": true, ".url": true, ".appref-ms": true}
	// Start Menu folders are full of uninstallers and help links nobody wants in a launcher.
	junk = regexp.MustCompile(`(?i)\b(uninstall|uninst|readme|read me|help|manual|documentation|website|release notes|license|changelog|support|what's new)\b`)
)

// KeyFor is stable for a given shortcut file and reveals nothing about its path.
func KeyFor(path string) string {
	sum := sha256.Sum256([]byte(strings.ToLower(filepath.Clean(path))))
	return hex.EncodeToString(sum[:8])
}

// Scan walks the given folders and returns the shortcuts in them, one per name, sorted by name.
func Scan(roots []string) []App {
	seen := map[string]bool{}
	var out []App
	for _, root := range roots {
		root = filepath.Clean(root)
		if st, err := os.Stat(root); err != nil || !st.IsDir() {
			continue
		}
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			rel, _ := filepath.Rel(root, p)
			if d.IsDir() {
				if rel != "." && strings.Count(rel, string(filepath.Separator)) >= maxDepth {
					return filepath.SkipDir
				}
				return nil
			}
			if len(out) >= maxApps || !exts[strings.ToLower(filepath.Ext(p))] {
				return nil
			}
			name := strings.TrimSpace(strings.TrimSuffix(d.Name(), filepath.Ext(d.Name())))
			if name == "" || junk.MatchString(name) || seen[strings.ToLower(name)] {
				return nil
			}
			seen[strings.ToLower(name)] = true
			folder := ""
			if dir := filepath.Dir(rel); dir != "." {
				folder = filepath.Base(dir)
			}
			out = append(out, App{Key: KeyFor(p), Name: name, Folder: folder, Path: p})
			return nil
		})
	}
	sort.Slice(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out
}

// EnvRoots adds folders from NEXUS_APPS_DIRS (used for testing and simulation).
func EnvRoots() []string {
	v := os.Getenv("NEXUS_APPS_DIRS")
	if v == "" {
		return nil
	}
	return filepath.SplitList(v)
}

// Catalog keeps the latest scan so a key can be turned back into the shortcut it names.
type Catalog struct {
	mu    sync.Mutex
	roots []string
	byKey map[string]App
}

func NewCatalog(roots []string) *Catalog { return &Catalog{roots: roots, byKey: map[string]App{}} }

func (c *Catalog) Refresh() []App {
	list := Scan(c.roots)
	m := make(map[string]App, len(list))
	for _, a := range list {
		m[a.Key] = a
	}
	c.mu.Lock()
	c.byKey = m
	c.mu.Unlock()
	return list
}

// Resolve returns the shortcut path for a key from the latest scan. The file must still exist.
func (c *Catalog) Resolve(key string) (string, bool) {
	c.mu.Lock()
	a, ok := c.byKey[key]
	c.mu.Unlock()
	if !ok {
		return "", false
	}
	if _, err := os.Stat(a.Path); err != nil {
		return "", false
	}
	return a.Path, true
}
