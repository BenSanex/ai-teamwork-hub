package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestPolicyEmptyAllowlistRunsNothing(t *testing.T) {
	if err := defaultPolicy().Check("hostname"); err == nil {
		t.Fatal("default policy allowed a command")
	}
}

func TestPolicyAllowlist(t *testing.T) {
	p := Policy{Mode: ModeAllowlist, Allowlist: []string{"hostname", "Get-Service"}}
	allowed := []string{"hostname", "  hostname  ", "Get-Service Spooler*", "Get-Service  -Name x"}
	if runtime.GOOS == "windows" {
		allowed = append(allowed, "get-service Spooler*")
	}
	for _, c := range allowed {
		if err := p.Check(c); err != nil {
			t.Errorf("%q refused: %v", c, err)
		}
	}
	refused := []string{
		"hostnamex", "whoami", "hostname; whoami", "hostname && whoami", "hostname | Out-File x",
		"hostname > x", "hostname `whoami`", "hostname $(whoami)", "hostname $env:PATH",
		"hostname\nwhoami", "hostname\rwhoami", "hostname\u2028whoami", "hostname\u0085whoami", "Get-Service @x", "Get-Service {x}", "hostname & whoami", "",
	}
	for _, c := range refused {
		if err := p.Check(c); err == nil {
			t.Errorf("%q allowed", c)
		}
	}
}

func TestPolicyFullAndUnknownMode(t *testing.T) {
	if err := (Policy{Mode: ModeFull}).Check("hostname; whoami"); err != nil {
		t.Errorf("full refused: %v", err)
	}
	if err := (Policy{Mode: "ask"}).Check("hostname"); err == nil {
		t.Error("unknown mode allowed a command")
	}
}

func TestLoadPolicyMissingIsDefault(t *testing.T) {
	p, err := loadPolicy(filepath.Join(t.TempDir(), "none.json"))
	if err != nil || p.Mode != ModeAllowlist || len(p.Allowlist) != 0 {
		t.Fatalf("got %+v, %v", p, err)
	}
}

func TestCapWriter(t *testing.T) {
	w := &capWriter{max: 10}
	w.Write([]byte("12345"))
	w.Write([]byte("67890abc"))
	if w.String() != "1234567890" || !w.Truncated() || w.dropped != 3 {
		t.Fatalf("got %q truncated=%v dropped=%d", w.String(), w.Truncated(), w.dropped)
	}
}

func TestCleanEnv(t *testing.T) {
	got := cleanEnv([]string{"PATH=x", "NODE_OPTIONS=--require evil", "node_options=y", "LD_PRELOAD=z", "DYLD_INSERT_LIBRARIES=q", "OCTOPUS_NODE_DIR=d", "HOME=h"})
	if strings.Join(got, ",") != "PATH=x,HOME=h" {
		t.Fatalf("got %v", got)
	}
}

func cmdFor(win, unix string) string {
	if runtime.GOOS == "windows" {
		return win
	}
	return unix
}

func TestRunOutputAndExitCode(t *testing.T) {
	r := Run(cmdFor("Write-Output hello; [Console]::Error.WriteLine('oops'); exit 3", "echo hello; echo oops >&2; exit 3"), "", 30*time.Second, 0)
	if r.Error != "" || r.ExitCode == nil || *r.ExitCode != 3 {
		t.Fatalf("exit %v err %q", r.ExitCode, r.Error)
	}
	if strings.TrimSpace(r.Stdout) != "hello" || !strings.Contains(r.Stderr, "oops") {
		t.Fatalf("stdout %q stderr %q", r.Stdout, r.Stderr)
	}
}

func TestRunNativeExitCode(t *testing.T) {
	r := Run(cmdFor("cmd /c exit 7", "sh -c 'exit 7'"), "", 30*time.Second, 0)
	if r.ExitCode == nil || *r.ExitCode != 7 {
		t.Fatalf("exit %v err %q stderr %q", r.ExitCode, r.Error, r.Stderr)
	}
}

func TestRunStripsEnv(t *testing.T) {
	t.Setenv("NODE_OPTIONS", "--require evil")
	r := Run(cmdFor("Write-Output \"[$env:NODE_OPTIONS]\"", "echo \"[$NODE_OPTIONS]\""), "", 30*time.Second, 0)
	if strings.TrimSpace(r.Stdout) != "[]" {
		t.Fatalf("NODE_OPTIONS leaked: %q %q", r.Stdout, r.Stderr)
	}
}

func TestRunOutputCap(t *testing.T) {
	r := Run(cmdFor("Write-Output ('x' * 200000)", "head -c 200000 /dev/zero | tr '\\0' x"), "", 60*time.Second, 64*1024)
	if !r.Truncated || len(r.Stdout) != 64*1024 {
		t.Fatalf("truncated=%v len=%d err=%q", r.Truncated, len(r.Stdout), r.Error)
	}
}

func TestRunBadCwd(t *testing.T) {
	r := Run("hostname", filepath.Join(t.TempDir(), "missing"), 10*time.Second, 0)
	if r.Error == "" || r.ExitCode != nil {
		t.Fatalf("got %+v", r)
	}
}

// The command starts a grandchild that would sleep for 60 s, then sleeps itself. On timeout
// both must die, and Run must return close to the timeout.
func TestRunTimeoutKillsTree(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	cmd := cmdFor(
		"$p = Start-Process -PassThru -WindowStyle Hidden -FilePath powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep 60'; "+
			"Set-Content -LiteralPath '"+pidFile+"' -Value $p.Id; Start-Sleep 60",
		"sleep 60 & echo $! > '"+pidFile+"'; sleep 60",
	)
	start := time.Now()
	r := Run(cmd, "", 4*time.Second, 0)
	elapsed := time.Since(start)
	if !r.TimedOut || r.ExitCode != nil {
		t.Fatalf("timedOut=%v exit=%v err=%q stderr=%q", r.TimedOut, r.ExitCode, r.Error, r.Stderr)
	}
	if elapsed > 12*time.Second {
		t.Fatalf("Run took %v after a 4 s timeout", elapsed)
	}
	data, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("grandchild pid not written: %v (stderr %q)", err, r.Stderr)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for processAlive(pid) {
		if time.Now().After(deadline) {
			t.Fatalf("grandchild %d still alive after timeout", pid)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// Nothing a command started outlives it, even without a timeout.
func TestRunKillsLeftoversOnExit(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	cmd := cmdFor(
		"$p = Start-Process -PassThru -WindowStyle Hidden -FilePath powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep 60'; Set-Content -LiteralPath '"+pidFile+"' -Value $p.Id",
		"sleep 60 >/dev/null 2>&1 & echo $! > '"+pidFile+"'",
	)
	r := Run(cmd, "", 30*time.Second, 0)
	if r.TimedOut {
		t.Fatalf("timed out: %+v", r)
	}
	data, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("pid not written: %v (stderr %q)", err, r.Stderr)
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(string(data)))
	deadline := time.Now().Add(3 * time.Second)
	for processAlive(pid) {
		if time.Now().After(deadline) {
			t.Fatalf("leftover %d still alive", pid)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// Redirected Windows PowerShell 5.1 writes errors as CLIXML unless the wrapper turns them into
// text; a parse error or trailing backtick must not swallow the wrapper's exit-code logic.
func TestRunPowerShellErrorsAreReadable(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("PowerShell wrapper only")
	}
	cases := []struct {
		cmd, stderr string
		exit        int
	}{
		{`Get-Item C:\octopus-no-such-path`, "Cannot find path", 1},
		{`throw 'boom'`, "boom", 1},
		{`if ($true) {`, "Missing closing", 1},
		{"Write-Output hi `", "Incomplete string token", 1},
		{`cmd /c "echo native-err 1>&2"`, "native-err", 0},
		{`Write-Warning careful`, "WARNING: careful", 0},
	}
	for _, c := range cases {
		r := Run(c.cmd, "", 30*time.Second, 0)
		if r.ExitCode == nil || *r.ExitCode != c.exit {
			t.Errorf("%q: exit %v, want %d (stderr %q)", c.cmd, r.ExitCode, c.exit, r.Stderr)
		}
		if strings.Contains(r.Stderr, "CLIXML") || !strings.Contains(r.Stderr, c.stderr) {
			t.Errorf("%q: stderr %q, want text containing %q", c.cmd, r.Stderr, c.stderr)
		}
	}
}
