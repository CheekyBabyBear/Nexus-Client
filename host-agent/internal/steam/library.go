package steam

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

type Game struct {
	AppID      uint64 `json:"appId,string"` // Steam app id, or the 64-bit game id of a non-Steam shortcut
	Kind       string `json:"kind"`  // "steam" | "shortcut" | "custom"
	Name       string `json:"name"`
	InstallDir string `json:"-"` // absolute path, never sent to the server
	Exe        string `json:"-"` // custom games only: the program to start, never sent to the server
	SizeBytes  int64  `json:"sizeBytes,omitempty"`
	LastUpdate int64  `json:"lastUpdated,omitempty"`
}

// Not games: runtimes and tools that appear as installed apps.
var nonGames = map[uint64]bool{
	228980: true, // Steamworks Common Redistributables
	1070560: true, 1391110: true, 1628350: true, // Steam Linux Runtime variants
	250820: true, // SteamVR
	1007:   true, // Steam client
}

func isTool(name string) bool {
	n := strings.ToLower(name)
	return strings.HasPrefix(n, "proton ") || strings.Contains(n, "redistributable") || strings.HasPrefix(n, "steam linux runtime") || strings.Contains(n, "dedicated server")
}

// LibraryFolders returns every Steam library folder (including the main install).
func LibraryFolders(steamRoot string) []string {
	seen := map[string]bool{}
	var out []string
	add := func(p string) {
		p = filepath.Clean(p)
		k := strings.ToLower(p)
		if p != "" && !seen[k] {
			seen[k] = true
			out = append(out, p)
		}
	}
	add(steamRoot)
	b, err := os.ReadFile(filepath.Join(steamRoot, "steamapps", "libraryfolders.vdf"))
	if err != nil {
		return out
	}
	kv, err := ParseText(b)
	if err != nil {
		return out
	}
	lf := kv.Get("libraryfolders")
	if lf == nil {
		return out
	}
	for _, k := range lf.Order {
		n := lf.Children[k]
		if n.Children != nil {
			add(n.Str("path"))
		} else if _, err := strconv.Atoi(k); err == nil {
			add(n.Value) // old format: "1" "D:\\Games"
		}
	}
	return out
}

// InstalledGames scans every library folder for fully installed apps.
func InstalledGames(steamRoot string) []Game {
	var out []Game
	seen := map[uint64]bool{}
	for _, lib := range LibraryFolders(steamRoot) {
		matches, _ := filepath.Glob(filepath.Join(lib, "steamapps", "appmanifest_*.acf"))
		for _, m := range matches {
			b, err := os.ReadFile(m)
			if err != nil || len(b) > 1<<20 {
				continue
			}
			kv, err := ParseText(b)
			if err != nil {
				continue
			}
			st := kv.Get("AppState")
			if st == nil {
				continue
			}
			id, err := strconv.ParseUint(st.Str("appid"), 10, 32)
			if err != nil || id == 0 || seen[id] || nonGames[id] {
				continue
			}
			flags, _ := strconv.Atoi(st.Str("StateFlags"))
			name := st.Str("name")
			if flags&4 == 0 || name == "" || isTool(name) { // 4 = fully installed
				continue
			}
			seen[id] = true
			size, _ := strconv.ParseInt(st.Str("SizeOnDisk"), 10, 64)
			upd, _ := strconv.ParseInt(st.Str("LastUpdated"), 10, 64)
			out = append(out, Game{AppID: id, Kind: "steam", Name: name, InstallDir: filepath.Join(lib, "steamapps", "common", st.Str("installdir")), SizeBytes: size, LastUpdate: upd})
		}
	}
	sort.Slice(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out
}

// ShortcutGameID converts a shortcut's 32-bit app id to the 64-bit id used by steam://rungameid.
func ShortcutGameID(appID uint32) uint64 { return uint64(appID)<<32 | 0x02000000 }

// Shortcuts reads non-Steam games for every local Steam user.
func Shortcuts(steamRoot string) []Game {
	var out []Game
	seen := map[uint64]bool{}
	files, _ := filepath.Glob(filepath.Join(steamRoot, "userdata", "*", "config", "shortcuts.vdf"))
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil || len(b) > 4<<20 {
			continue
		}
		list, err := ParseShortcuts(b)
		if err != nil {
			continue
		}
		for _, s := range list {
			id := ShortcutGameID(s.AppID)
			if s.Hidden || seen[id] {
				continue
			}
			seen[id] = true
			dir := strings.Trim(s.StartDir, `"`)
			out = append(out, Game{AppID: id, Kind: "shortcut", Name: s.Name, InstallDir: dir})
		}
	}
	sort.Slice(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out
}

// Library is everything launchable on this PC.
func Library(steamRoot string) []Game {
	if steamRoot == "" {
		return nil
	}
	return append(InstalledGames(steamRoot), Shortcuts(steamRoot)...)
}
