//go:build windows

package main

import (
	"fmt"
	"os/exec"
	"os/user"
	"strings"
	"syscall"
)

// restrictToUser removes inherited ACEs and grants full control to the current user only.
// Applied to the config dir before any secret is written, so new files inherit it.
func restrictToUser(path string, isDir bool) error {
	u, err := user.Current()
	if err != nil {
		return err
	}
	sid := u.Uid // the SID string on Windows
	if !strings.HasPrefix(sid, "S-1-") {
		return fmt.Errorf("unexpected user SID %q", sid)
	}
	grant := "*" + sid + ":F"
	if isDir {
		grant = "*" + sid + ":(OI)(CI)F"
	}
	// /reset drops every explicit ACE (other users, Administrators); /inheritance:r then drops the
	// inherited ones, leaving only the grant below.
	if err := icacls(path, "/reset"); err != nil {
		return err
	}
	return icacls(path, "/inheritance:r", "/grant:r", grant)
}

func icacls(path string, args ...string) error {
	cmd := exec.Command("icacls", append([]string{path}, args...)...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("icacls %s %s: %v: %s", path, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}
