# octopus

One brain, many arms. The agent stays in Workhub; `octopus-node` (Go, `node/`) runs on another
machine, dials out to the hub over HTTP long-poll, and runs the commands `node_exec` sends it,
under its own local policy. Modelled on OpenClaw node hosts.

Tools (root session only): `octopus_pair`, `octopus_revoke`, `node_list`, `node_exec`.

## Hub

The listener starts on the first octopus tool call (or at session start once a node is paired).

- Default `127.0.0.1:7795`. Set `<agentDir>/octopus/config.json`:
  `{ "host": "192.0.2.1", "port": 7795, "allowRemote": true }`, or `WORKHUB_OCTOPUS_HOST`,
  `WORKHUB_OCTOPUS_PORT`, `WORKHUB_OCTOPUS_ALLOW_REMOTE=1`. A non-loopback address needs
  `allowRemote`; `0.0.0.0` and `::` are always refused.
- Plain HTTP: bind non-loopback only on a host-only or otherwise trusted network. Requests must
  carry the bound address as Host (loopback also accepts `localhost`), against DNS rebinding.
- State: `<agentDir>/octopus/nodes.json` (sha256 of each node secret, never the secret),
  `exec.log` (every command sent and how it ended; no output; rotated at 5 MB). Commands are
  logged verbatim on both ends, so never put a secret in one.
- Pairing codes: 10 characters, single use, 10 minutes, in memory only; five wrong codes burn
  every outstanding code.
- `node_exec`: timeout 120 s default, 900 s max; output capped at 64 KB per stream (re-capped
  by the hub); commands over 8192 UTF-8 bytes are refused. A node that does not pick a job up
  within 30 s fails it, and a job the node's next poll does not list as running fails at once.

## Node

Build (CGO off, static): from `node/`,

```
go test ./...
$env:CGO_ENABLED=0; $env:GOOS="windows"; go build -trimpath -ldflags="-s -w" -o ..\dist\octopus-node-windows-amd64.exe .
$env:GOOS="linux"; go build -trimpath -ldflags="-s -w" -o ..\dist\octopus-node-linux-amd64 .
```

On the node machine:

```
octopus-node pair --hub http://127.0.0.1:7795 --code <code> --name <name>
octopus-node policy --allow hostname --allow Get-Service     # allowlist (default, empty = nothing runs)
octopus-node policy --mode full                              # lab machines only: anything runs
octopus-node run                                             # foreground, reconnects with backoff
```

- State dir: `--config-dir`, `OCTOPUS_NODE_DIR`, or `%LOCALAPPDATA%\octopus-node` (local, so a
  roaming profile never copies the secret) / `~/.config/octopus-node`. It is ACL'd to the current user (Windows: icacls, inheritance
  removed; Unix: 0700/0600) before the secret is written. `policy.json` is re-read for every job.
- Allowlist: the command must equal an entry or start with it plus a space (whitespace
  collapsed, case-insensitive on Windows), and may not contain `; & | < > \` $ ( ) { } @ ^ %`
  or control characters. `full` skips both checks. An entry allows every argument after it, so
  never allowlist a shell, an interpreter, or a tool with an exec option (`powershell`, `cmd`,
  `python`, `git`, `find`, `tar`, `Invoke-Command`, `Start-Process`).
- Shell: Windows PowerShell 5.1 on Windows, `/bin/sh -c` elsewhere. On Windows the command is
  compiled with `[ScriptBlock]::Create`, errors, warnings, verbose and debug come back as plain
  text on stderr, and the exit code is the native command's, else 1 if any PowerShell error was
  written, else 0. Known 5.1 limits: with `$ErrorActionPreference='Stop'` the first stderr line
  of a native tool (git, npm, dotnet) aborts the command; native output in an OEM code page
  (localized `ipconfig`, accented file names from `cmd /c dir`) is decoded as UTF-8.
- The command runs in a kill-on-close job object (Windows, started suspended, no breakaway) or
  its own process group (Unix). Timeout or exit kills every descendant. Processes started by a
  broker outside the tree (WMI, scheduled tasks, services, `setsid`) are not killed.
- At most 4 jobs run at once; a fifth is refused with "node busy" at once.
- Interpreter hooks are stripped from the child env (`NODE_OPTIONS`, `LD_PRELOAD`,
  `PYTHONSTARTUP`, `BASH_ENV`, `DOTNET_STARTUP_HOOKS`, `COR_PROFILER`, `OCTOPUS_*`, ...).
- Log: `octopus-node.log` in the state dir, one JSON line per job (command, cwd, verdict, exit
  code, duration; no output), rotated at 5 MB.
- `run` exits 3 when the hub refuses its secret (revoked).

## Tests

```
node extensions/octopus/test/harness.ts      # hub: pairing, auth, revoke, exec, caps, timeouts
node extensions/octopus/test/demo.ts local   # real extension + dist node binary on this machine
```
