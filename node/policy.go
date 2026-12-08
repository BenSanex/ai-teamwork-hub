package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"unicode"
)

const (
	ModeFull      = "full"
	ModeAllowlist = "allowlist"
)

// Policy is the node's own say over what the hub may run. It is read from policy.json before
// every job, so an edit takes effect without restarting the node.
type Policy struct {
	Mode      string   `json:"mode"`
	Allowlist []string `json:"allowlist"`
}

func defaultPolicy() Policy {
	return Policy{Mode: ModeAllowlist, Allowlist: []string{}}
}

// metachars are refused in allowlist mode so an allowed prefix cannot be chained, piped,
// redirected or expanded into something else (PowerShell and sh both covered).
const metachars = ";&|<>`$(){}@^%"

func (p Policy) Check(command string) error {
	cmd := strings.TrimSpace(command)
	if cmd == "" {
		return errors.New("empty command")
	}
	switch p.Mode {
	case ModeFull:
		return nil
	case ModeAllowlist:
	default:
		return fmt.Errorf("unknown policy mode %q", p.Mode)
	}
	for _, r := range cmd {
		if r != '\t' && unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			return errors.New("control characters are not allowed in allowlist mode")
		}
		if strings.ContainsRune(metachars, r) {
			return fmt.Errorf("character %q is not allowed in allowlist mode", r)
		}
	}
	if len(p.Allowlist) == 0 {
		return errors.New("allowlist is empty; nothing runs until it is configured (octopus-node policy --allow <prefix>)")
	}
	norm := normalize(cmd)
	for _, entry := range p.Allowlist {
		e := normalize(strings.TrimSpace(entry))
		if e == "" {
			continue
		}
		if norm == e || strings.HasPrefix(norm, e+" ") {
			return nil
		}
	}
	return errors.New("command does not match any allowlist entry")
}

// normalize collapses whitespace runs; on Windows it also lowercases, since PowerShell and
// Windows executables are case-insensitive.
func normalize(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if runtime.GOOS == "windows" {
		s = strings.ToLower(s)
	}
	return s
}

func loadPolicy(path string) (Policy, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return defaultPolicy(), nil
	}
	if err != nil {
		return Policy{}, err
	}
	var p Policy
	if err := json.Unmarshal(data, &p); err != nil {
		return Policy{}, fmt.Errorf("policy.json: %w", err)
	}
	if p.Mode == "" {
		p.Mode = ModeAllowlist
	}
	if p.Allowlist == nil {
		p.Allowlist = []string{}
	}
	return p, nil
}
