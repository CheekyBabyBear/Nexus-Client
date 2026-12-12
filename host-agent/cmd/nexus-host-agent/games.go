package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"strings"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
	"github.com/CheekyBabyBear/idk/host-agent/internal/steam"
)

const maxCustomGames = 200

// gamesCmd lists, adds and removes the games NEXUS can start by ID, for example:
//
//	nexus-host-agent games add undertale "E:\SteamGames\steamapps\common\Undertale\UNDERTALE.exe" Undertale
//
// Figure OS then opens NEXUS with #/?launch=game:undertale. The path never leaves this PC.
func gamesCmd(cfgPath string, args []string, out io.Writer) error {
	if len(args) == 0 {
		args = []string{"list"}
	}
	cfg, err := config.Load(cfgPath)
	if errors.Is(err, fs.ErrNotExist) {
		cfg = config.LoadOrDefault(cfgPath) // not set up yet: start a new config
	} else if errors.Is(err, fs.ErrPermission) {
		return fmt.Errorf("can't open %s: run this in a terminal opened as administrator", cfgPath)
	} else if err != nil {
		return err // never overwrite a config we couldn't read
	}
	switch args[0] {
	case "list":
		if len(cfg.Games) == 0 {
			fmt.Fprintln(out, "No games yet. Add one with: nexus-host-agent games add ID PATH [NAME]")
			return nil
		}
		for _, g := range cfg.Games {
			state := ""
			if _, err := steam.CheckCustomPath(g.Path); err != nil {
				state = "  (missing)"
			}
			fmt.Fprintf(out, "%-20s %-28s %s%s\n", g.ID, g.Name, g.Path, state)
		}
		return nil
	case "add":
		if len(args) < 3 {
			return errors.New(`usage: nexus-host-agent games add ID PATH [NAME]`)
		}
		id := strings.ToLower(strings.TrimSpace(args[1]))
		if !steam.ValidCustomID(id) {
			return errors.New("the ID can use lowercase letters, digits and dashes, up to 32 characters (like undertale or fnaf-sotm)")
		}
		p, err := steam.CheckCustomPath(args[2])
		if err != nil {
			return err
		}
		name := strings.TrimSpace(strings.Join(args[3:], " "))
		if len(name) > 120 {
			name = name[:120]
		}
		g := config.Game{ID: id, Name: name, Path: p}
		list := append([]config.Game(nil), cfg.Games...)
		replaced := false
		for i := range list {
			if list[i].ID == id {
				list[i], replaced = g, true
			}
		}
		if !replaced {
			if len(list) >= maxCustomGames {
				return fmt.Errorf("at most %d games", maxCustomGames)
			}
			list = append(list, g)
		}
		cfg.SetGames(list)
		if err := cfg.Save(); err != nil {
			return err
		}
		fmt.Fprintf(out, "Saved %s. Figure OS can open it with launch=game:%s\n", id, id)
		return nil
	case "remove":
		if len(args) < 2 {
			return errors.New("usage: nexus-host-agent games remove ID")
		}
		id := strings.ToLower(strings.TrimSpace(args[1]))
		var kept []config.Game
		for _, g := range cfg.Games {
			if g.ID != id {
				kept = append(kept, g)
			}
		}
		if len(kept) == len(cfg.Games) {
			return fmt.Errorf("no game with the ID %s", id)
		}
		cfg.SetGames(kept)
		if err := cfg.Save(); err != nil {
			return err
		}
		fmt.Fprintf(out, "Removed %s.\n", id)
		return nil
	}
	return errors.New("usage: nexus-host-agent games list|add ID PATH [NAME]|remove ID")
}
