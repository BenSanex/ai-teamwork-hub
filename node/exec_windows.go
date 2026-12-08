//go:build windows

package main

import (
	"encoding/base64"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

var (
	kernel32                     = syscall.NewLazyDLL("kernel32.dll")
	ntdll                        = syscall.NewLazyDLL("ntdll.dll")
	procCreateJobObjectW         = kernel32.NewProc("CreateJobObjectW")
	procSetInformationJobObject  = kernel32.NewProc("SetInformationJobObject")
	procAssignProcessToJobObject = kernel32.NewProc("AssignProcessToJobObject")
	procTerminateJobObject       = kernel32.NewProc("TerminateJobObject")
	procNtResumeProcess          = ntdll.NewProc("NtResumeProcess")
)

const (
	createSuspended                   = 0x00000004
	createNoWindow                    = 0x08000000
	jobObjectExtendedLimitInformation = 9
	jobObjectLimitKillOnJobClose      = 0x00002000
	processSetQuota                   = 0x0100
	processTerminate                  = 0x0001
	processSuspendResume              = 0x0800
)

type ioCounters struct {
	ReadOperationCount, WriteOperationCount, OtherOperationCount uint64
	ReadTransferCount, WriteTransferCount, OtherTransferCount    uint64
}

type jobBasicLimit struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type jobExtendedLimit struct {
	BasicLimitInformation jobBasicLimit
	IoInfo                ioCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

func shellPath() string {
	root := os.Getenv("SystemRoot")
	if root == "" {
		root = `C:\Windows`
	}
	return filepath.Join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
}

// shellArgs wraps the command for Windows PowerShell 5.1. The command travels as base64 data and
// is compiled with [ScriptBlock]::Create inside try/catch, so a parse error, a trailing backtick
// or an unbalanced quote cannot swallow the wrapper. Every stream is merged and written back as
// plain text, errors, warnings, verbose and debug to stderr (redirected 5.1 otherwise emits
// CLIXML). Exit code: the native command's, else 1 when any
// PowerShell error was written, else 0. Native stderr lines are passed through without failing.
func shellArgs(command string) []string {
	src := base64.StdEncoding.EncodeToString([]byte(command))
	script := strings.Replace(psWrapper, "{{SRC}}", src, 1)
	u := utf16.Encode([]rune(script))
	b := make([]byte, len(u)*2)
	for i, c := range u {
		b[i*2] = byte(c)
		b[i*2+1] = byte(c >> 8)
	}
	return []string{"-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", base64.StdEncoding.EncodeToString(b)}
}

const psWrapper = `$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$global:LASTEXITCODE=0
$script:octopusFailed=$false
try {
  $octopusSb=[ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{{SRC}}')))
  & $octopusSb *>&1 | ForEach-Object {
    if ($_ -is [Management.Automation.ErrorRecord]) {
      if ($_.FullyQualifiedErrorId -like 'NativeCommandError*') { [Console]::Error.WriteLine($_.Exception.Message) }
      else { $script:octopusFailed=$true; [Console]::Error.WriteLine(($_ | Out-String).TrimEnd()) }
    }
    elseif ($_ -is [Management.Automation.WarningRecord]) { [Console]::Error.WriteLine('WARNING: ' + $_.Message) }
    elseif ($_ -is [Management.Automation.VerboseRecord]) { [Console]::Error.WriteLine('VERBOSE: ' + $_.Message) }
    elseif ($_ -is [Management.Automation.DebugRecord]) { [Console]::Error.WriteLine('DEBUG: ' + $_.Message) }
    elseif ($_ -is [Management.Automation.InformationRecord]) { [Console]::Out.WriteLine([string]$_.MessageData) }
    else { $_ }
  }
} catch { [Console]::Error.WriteLine(($_ | Out-String).TrimEnd()); exit 1 }
if ($LASTEXITCODE) { exit $LASTEXITCODE } elseif ($script:octopusFailed) { exit 1 }
`

// procTree is a kill-on-close job object. The shell starts suspended and is resumed only after
// it is in the job, and breakaway is not allowed, so every descendant is in the job. Processes
// started by brokers outside it (WMI, scheduled tasks, services) are not.
type procTree struct {
	job syscall.Handle
}

func prepareTree(cmd *exec.Cmd) *procTree {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createSuspended | createNoWindow, HideWindow: true}
	t := &procTree{}
	h, _, _ := procCreateJobObjectW.Call(0, 0)
	if h == 0 {
		return t
	}
	info := jobExtendedLimit{}
	info.BasicLimitInformation.LimitFlags = jobObjectLimitKillOnJobClose
	r, _, _ := procSetInformationJobObject.Call(h, jobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info))
	if r == 0 {
		syscall.CloseHandle(syscall.Handle(h))
		return t
	}
	t.job = syscall.Handle(h)
	return t
}

func (t *procTree) attach(cmd *exec.Cmd) error {
	ph, err := syscall.OpenProcess(processSetQuota|processTerminate|processSuspendResume, false, uint32(cmd.Process.Pid))
	if err != nil {
		return fmt.Errorf("open process: %w", err)
	}
	defer syscall.CloseHandle(ph)
	var attachErr error
	if t.job != 0 {
		if r, _, e := procAssignProcessToJobObject.Call(uintptr(t.job), uintptr(ph)); r == 0 {
			attachErr = fmt.Errorf("assign to job: %v", e)
		}
	} else {
		attachErr = fmt.Errorf("no job object")
	}
	if attachErr != nil {
		return attachErr // caller kills the suspended process
	}
	// os/exec closes the main thread handle, so ResumeThread is not an option; NtResumeProcess
	// resumes by process handle.
	if st, _, _ := procNtResumeProcess.Call(uintptr(ph)); st != 0 {
		return fmt.Errorf("resume failed: NTSTATUS 0x%x", st)
	}
	return nil
}

// kill ends every process in the job. attach fails when there is no job, and the caller then
// kills the suspended shell before it runs anything.
func (t *procTree) kill() {
	if t.job != 0 {
		procTerminateJobObject.Call(uintptr(t.job), 1)
	}
}

func (t *procTree) close() {
	if t.job != 0 {
		syscall.CloseHandle(t.job)
		t.job = 0
	}
}
