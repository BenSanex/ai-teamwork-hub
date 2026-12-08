//go:build !windows

package main

import (
	"os/exec"
	"syscall"
)

func shellPath() string { return "/bin/sh" }

func shellArgs(command string) []string { return []string{"-c", command} }

// procTree is the shell's process group: the shell leads a new group and everything it starts
// joins it, unless it calls setsid itself.
type procTree struct{ pgid int }

func prepareTree(cmd *exec.Cmd) *procTree {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return &procTree{}
}

func (t *procTree) attach(cmd *exec.Cmd) error {
	t.pgid = cmd.Process.Pid
	return nil
}

func (t *procTree) kill() {
	if t.pgid > 0 {
		_ = syscall.Kill(-t.pgid, syscall.SIGKILL)
	}
}

func (t *procTree) close() {}
