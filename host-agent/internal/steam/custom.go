package steam

import (
	"errors"
	"hash/fnv"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Custom games are programs the PC's owner lists by hand in the agent config, each with a short ID
// such as "undertale". A browser only ever names the ID; the path never leaves the PC.

var customIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)

// ValidCustomID reports whether id can name a custom game (lowercase letters, digits and dashes).
func ValidCustomID(id string) bool { return customIDPattern.MatchString(id) }

// CustomGameID turns a custom game's ID into the numeric id the rest of NEXUS uses. Its low 32 bits
// are 0x03000000, so it can never equal a Steam app id (< 2^32) or a non-Steam shortcut's id
// (low bits 0x02000000). The web app computes the same number (apps/web/src/app/figure.js).
func CustomGameID(id string) uint64 {
	h := fnv.New64a()
	h.Write([]byte("nexus-game:" + id))
	hi := h.Sum64() &^ 0xFFFFFFFF
	if hi == 0 {
		hi = 1 << 63
	}
	return hi | 0x03000000
}

// shortcutExts are Windows shortcuts the owner picked from the apps NEXUS found on this PC (Start Menu
// and desktop). They open the way a double-click would.
var shortcutExts = map[string]bool{".lnk": true, ".url": true, ".appref-ms": true}

// IsShortcut reports whether p is a Windows shortcut rather than a program.
func IsShortcut(p string) bool { return shortcutExts[strings.ToLower(filepath.Ext(p))] }

// CheckCustomPath accepts only an absolute path to an existing .exe file or Windows shortcut.
func CheckCustomPath(p string) (string, error) {
	p = strings.Trim(strings.TrimSpace(p), `"`)
	if !filepath.IsAbs(p) {
		return "", errors.New("the path must be a full path, like E:\\Games\\Game\\Game.exe")
	}
	p = filepath.Clean(p)
	if !strings.EqualFold(filepath.Ext(p), ".exe") && !IsShortcut(p) {
		return "", errors.New("the path must end in .exe (or be a shortcut, .lnk)")
	}
	st, err := os.Stat(p)
	if err != nil || st.IsDir() {
		return "", errors.New("no program was found at " + p)
	}
	return p, nil
}

// CustomSpec is one entry from the agent config.
type CustomSpec struct{ ID, Name, Path string }

// CustomGames turns the config entries into launchable games, skipping any that are invalid or missing.
func CustomGames(specs []CustomSpec) []Game {
	var out []Game
	seen := map[string]bool{}
	for _, s := range specs {
		if !ValidCustomID(s.ID) || seen[s.ID] {
			continue
		}
		p, err := CheckCustomPath(s.Path)
		if err != nil {
			continue
		}
		seen[s.ID] = true
		name := strings.TrimSpace(s.Name)
		if name == "" {
			name = strings.TrimSuffix(filepath.Base(p), filepath.Ext(p))
		}
		dir := filepath.Dir(p)
		if IsShortcut(p) {
			dir = "" // a shortcut's folder is not the game's: never close processes by folder
		}
		out = append(out, Game{AppID: CustomGameID(s.ID), Kind: "custom", Name: name, InstallDir: dir, Exe: p})
	}
	return out
}

// broadFolders are never treated as a game's own folder when closing it at the end of a session.
var broadFolders = map[string]bool{
	"common": true, "steamapps": true, "program files": true, "program files (x86)": true, "windows": true,
	"users": true, "desktop": true, "downloads": true, "documents": true, "games": true, "steamgames": true,
}

// customMatcher closes processes inside the game's own folder, but only when that folder is clearly
// the game's (at least two folders below the drive, and not a shared folder such as "common").
func customMatcher(dir string) func(string) bool {
	dir = filepath.Clean(dir)
	rest := strings.TrimPrefix(dir, filepath.VolumeName(dir))
	parts := strings.FieldsFunc(rest, func(r rune) bool { return r == '/' || r == '\\' })
	if len(parts) < 2 || broadFolders[strings.ToLower(parts[len(parts)-1])] {
		return nil
	}
	prefix := strings.ToLower(dir) + string(filepath.Separator)
	return func(p string) bool { return strings.HasPrefix(strings.ToLower(filepath.Clean(p)), prefix) }
}
