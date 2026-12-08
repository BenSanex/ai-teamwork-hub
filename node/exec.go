package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

const (
	DefaultMaxOutput = 64 * 1024
	MaxTimeout       = 15 * time.Minute
)

// strippedEnv is never passed to commands: interpreter preload and startup hooks that would let
// whoever set the node's environment run code inside every command.
var strippedEnv = map[string]bool{
	"NODE_OPTIONS": true, "NODE_PATH": true, "NODE_REPL_EXTERNAL_MODULE": true,
	"PYTHONSTARTUP": true, "PYTHONPATH": true, "PYTHONHOME": true, "PYTHONINSPECT": true,
	"PERL5OPT": true, "PERL5LIB": true, "PERLLIB": true, "RUBYOPT": true, "RUBYLIB": true,
	"BASH_ENV": true, "ENV": true, "SHELLOPTS": true, "BASHOPTS": true, "PS4": true, "PROMPT_COMMAND": true,
	"LD_PRELOAD": true, "LD_LIBRARY_PATH": true, "LD_AUDIT": true,
	"JAVA_TOOL_OPTIONS": true, "_JAVA_OPTIONS": true, "DOTNET_STARTUP_HOOKS": true,
	"COR_ENABLE_PROFILING": true, "COR_PROFILER": true, "CORECLR_ENABLE_PROFILING": true, "CORECLR_PROFILER": true,
	// A pwsh 7 module path breaks Windows PowerShell 5.1; without it 5.1 builds its own default.
	"PSMODULEPATH": true,
}

func cleanEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		name, _, _ := strings.Cut(kv, "=")
		up := strings.ToUpper(name)
		// OCTOPUS_* is the node's own config, not the command's.
		if name == "" || strippedEnv[up] || strings.HasPrefix(up, "DYLD_") || strings.HasPrefix(up, "OCTOPUS_") {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// capWriter keeps the first max bytes and counts the rest.
type capWriter struct {
	mu      sync.Mutex
	buf     []byte
	max     int
	dropped int64
}

func (w *capWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	room := w.max - len(w.buf)
	if room > 0 {
		n := len(p)
		if n > room {
			n = room
		}
		w.buf = append(w.buf, p[:n]...)
		w.dropped += int64(len(p) - n)
	} else {
		w.dropped += int64(len(p))
	}
	return len(p), nil
}

func (w *capWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return strings.ToValidUTF8(string(w.buf), "\uFFFD")
}

func (w *capWriter) Truncated() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.dropped > 0
}

type RunResult struct {
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	ExitCode   *int   `json:"exitCode"`
	DurationMs int64  `json:"durationMs"`
	TimedOut   bool   `json:"timedOut"`
	Truncated  bool   `json:"truncated"`
	Error      string `json:"error,omitempty"`
}

// Run executes command in the platform shell. On timeout the whole process tree is killed, and
// whatever the command started is also killed when it exits.
func Run(command, cwd string, timeout time.Duration, maxOutput int) RunResult {
	if timeout <= 0 || timeout > MaxTimeout {
		timeout = MaxTimeout
	}
	if maxOutput <= 0 || maxOutput > 1024*1024 {
		maxOutput = DefaultMaxOutput
	}
	start := time.Now()
	res := RunResult{}
	if cwd != "" {
		if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
			res.Error = fmt.Sprintf("cwd %q is not a directory on this node", cwd)
			return res
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, shellPath(), shellArgs(command)...)
	cmd.Dir = cwd
	cmd.Env = cleanEnv(os.Environ())
	stdout := &capWriter{max: maxOutput}
	stderr := &capWriter{max: maxOutput}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	tree := prepareTree(cmd)
	cmd.Cancel = func() error {
		tree.kill()
		return cmd.Process.Kill()
	}
	// A grandchild that keeps the pipes open must not hold the job past the kill.
	cmd.WaitDelay = 3 * time.Second

	if err := cmd.Start(); err != nil {
		tree.close()
		res.Error = "start failed: " + err.Error()
		res.DurationMs = time.Since(start).Milliseconds()
		return res
	}
	if err := tree.attach(cmd); err != nil {
		res.Error = "process tree setup failed: " + err.Error()
		_ = cmd.Process.Kill()
	}
	waitErr := cmd.Wait()
	tree.kill()
	tree.close()

	res.DurationMs = time.Since(start).Milliseconds()
	res.TimedOut = errors.Is(ctx.Err(), context.DeadlineExceeded)
	res.Stdout = stdout.String()
	res.Stderr = stderr.String()
	res.Truncated = stdout.Truncated() || stderr.Truncated()
	if cmd.ProcessState != nil && !res.TimedOut && res.Error == "" {
		code := cmd.ProcessState.ExitCode()
		res.ExitCode = &code
	}
	if waitErr != nil && res.ExitCode == nil && !res.TimedOut && res.Error == "" {
		res.Error = waitErr.Error()
	}
	return res
}
