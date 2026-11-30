// Package steam reads the local Steam installation: the library folders, installed games
// (appmanifest_*.acf), and non-Steam shortcuts (binary shortcuts.vdf). It never hardcodes games.
package steam

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"strings"
)

// KV is a parsed Valve KeyValues node: either a string value or children.
type KV struct {
	Value    string
	Children map[string]*KV // keys lowercased
	Order    []string
}

func (k *KV) Get(path ...string) *KV {
	cur := k
	for _, p := range path {
		if cur == nil || cur.Children == nil {
			return nil
		}
		cur = cur.Children[strings.ToLower(p)]
	}
	return cur
}

func (k *KV) Str(path ...string) string {
	if n := k.Get(path...); n != nil {
		return n.Value
	}
	return ""
}

// ParseText parses the text KeyValues format used by libraryfolders.vdf and appmanifest files.
func ParseText(data []byte) (*KV, error) {
	p := &textParser{s: data}
	root := &KV{Children: map[string]*KV{}}
	if err := p.parseBody(root, 0); err != nil {
		return nil, err
	}
	return root, nil
}

type textParser struct {
	s   []byte
	pos int
}

const maxDepth = 32

func (p *textParser) skip() {
	for p.pos < len(p.s) {
		c := p.s[p.pos]
		switch {
		case c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == 0xEF || c == 0xBB || c == 0xBF:
			p.pos++
		case c == '/' && p.pos+1 < len(p.s) && p.s[p.pos+1] == '/':
			for p.pos < len(p.s) && p.s[p.pos] != '\n' {
				p.pos++
			}
		case c == '[': // conditional like [$WIN32]
			for p.pos < len(p.s) && p.s[p.pos] != ']' {
				p.pos++
			}
			p.pos++
		default:
			return
		}
	}
}

func (p *textParser) token() (string, bool, error) {
	p.skip()
	if p.pos >= len(p.s) {
		return "", false, nil
	}
	c := p.s[p.pos]
	if c == '{' || c == '}' {
		p.pos++
		return string(c), true, nil
	}
	var b strings.Builder
	if c == '"' {
		p.pos++
		for p.pos < len(p.s) {
			c = p.s[p.pos]
			if c == '\\' && p.pos+1 < len(p.s) {
				p.pos++
				switch p.s[p.pos] {
				case 'n':
					b.WriteByte('\n')
				case 't':
					b.WriteByte('\t')
				default:
					b.WriteByte(p.s[p.pos])
				}
				p.pos++
				continue
			}
			if c == '"' {
				p.pos++
				return b.String(), false, nil
			}
			b.WriteByte(c)
			p.pos++
		}
		return "", false, errors.New("vdf: unterminated string")
	}
	for p.pos < len(p.s) {
		c = p.s[p.pos]
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '{' || c == '}' || c == '"' {
			break
		}
		b.WriteByte(c)
		p.pos++
	}
	return b.String(), false, nil
}

func (p *textParser) parseBody(into *KV, depth int) error {
	if depth > maxDepth {
		return errors.New("vdf: nested too deeply")
	}
	for {
		key, brace, err := p.token()
		if err != nil {
			return err
		}
		if key == "" && !brace {
			if depth == 0 {
				return nil
			}
			return errors.New("vdf: unexpected end of file")
		}
		if brace {
			if key == "}" && depth > 0 {
				return nil
			}
			return fmt.Errorf("vdf: unexpected %q", key)
		}
		val, vbrace, err := p.token()
		if err != nil {
			return err
		}
		node := &KV{}
		if vbrace && val == "{" {
			node.Children = map[string]*KV{}
			if err := p.parseBody(node, depth+1); err != nil {
				return err
			}
		} else if vbrace {
			return fmt.Errorf("vdf: unexpected %q", val)
		} else {
			node.Value = val
		}
		lk := strings.ToLower(key)
		if _, dup := into.Children[lk]; !dup {
			into.Order = append(into.Order, lk)
		}
		into.Children[lk] = node
	}
}

// Shortcut is a non-Steam game added to the Steam library.
type Shortcut struct {
	AppID         uint32
	Name          string
	Exe           string
	StartDir      string
	LaunchOptions string
	Hidden        bool
}

// ParseShortcuts reads the binary KeyValues format of userdata/<id>/config/shortcuts.vdf.
func ParseShortcuts(data []byte) ([]Shortcut, error) {
	r := &binReader{b: data}
	root, err := r.object(0)
	if err != nil {
		return nil, err
	}
	list := root["shortcuts"]
	m, ok := list.(map[string]any)
	if !ok {
		return nil, nil
	}
	var out []Shortcut
	for _, v := range m {
		e, ok := v.(map[string]any)
		if !ok {
			continue
		}
		s := Shortcut{}
		for k, val := range e {
			switch strings.ToLower(k) {
			case "appid":
				if n, ok := val.(uint32); ok {
					s.AppID = n
				}
			case "appname":
				s.Name, _ = val.(string)
			case "exe":
				s.Exe, _ = val.(string)
			case "startdir":
				s.StartDir, _ = val.(string)
			case "launchoptions":
				s.LaunchOptions, _ = val.(string)
			case "ishidden":
				n, _ := val.(uint32)
				s.Hidden = n != 0
			}
		}
		if s.Name != "" && s.AppID != 0 {
			out = append(out, s)
		}
	}
	return out, nil
}

type binReader struct {
	b   []byte
	pos int
}

func (r *binReader) cstr() (string, error) {
	i := bytes.IndexByte(r.b[r.pos:], 0)
	if i < 0 {
		return "", errors.New("vdf: unterminated string")
	}
	s := string(r.b[r.pos : r.pos+i])
	r.pos += i + 1
	return s, nil
}

func (r *binReader) object(depth int) (map[string]any, error) {
	if depth > maxDepth {
		return nil, errors.New("vdf: nested too deeply")
	}
	out := map[string]any{}
	for {
		if r.pos >= len(r.b) {
			if depth == 0 {
				return out, nil
			}
			return nil, errors.New("vdf: unexpected end")
		}
		t := r.b[r.pos]
		r.pos++
		if t == 0x08 {
			return out, nil
		}
		key, err := r.cstr()
		if err != nil {
			return nil, err
		}
		switch t {
		case 0x00:
			v, err := r.object(depth + 1)
			if err != nil {
				return nil, err
			}
			out[key] = v
		case 0x01:
			v, err := r.cstr()
			if err != nil {
				return nil, err
			}
			out[key] = v
		case 0x02:
			if r.pos+4 > len(r.b) {
				return nil, errors.New("vdf: short int")
			}
			out[key] = binary.LittleEndian.Uint32(r.b[r.pos:])
			r.pos += 4
		case 0x03:
			if r.pos+4 > len(r.b) {
				return nil, errors.New("vdf: short float")
			}
			out[key] = math.Float32frombits(binary.LittleEndian.Uint32(r.b[r.pos:]))
			r.pos += 4
		case 0x07:
			if r.pos+8 > len(r.b) {
				return nil, errors.New("vdf: short uint64")
			}
			out[key] = binary.LittleEndian.Uint64(r.b[r.pos:])
			r.pos += 8
		default:
			return nil, fmt.Errorf("vdf: unknown type 0x%02x", t)
		}
	}
}
