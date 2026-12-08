# workhub

A local web "chief of staff" workspace around the [pi coding agent](https://github.com/badlogic/pi-mono)
SDK. One pi agent runs in-process (`createAgentSessionRuntime`) and acts as a chief of staff:
it tracks the work in flight and dispatches leads and workers as subagents. Workhub gives it a
browser UI:

- **Board**: one card per ticket or workstream, to-dos, decisions with answer buttons, a feed,
  a lab panel, scratch sketches, images, and pages (agent-written HTML reports and forms). The
  agent drives it through `canvas_*` tools; your clicks, notes and page answers come back to it
  as `[canvas]` messages.
- **Chat**: a web chat with the chief-of-staff session (model and thinking pickers, `/new`,
  `/resume`, steer, follow-up, stop).
- **Agents panel**: the live tree of leads and workers, with status and stall detection.
- **Supervisor**: keeps the host running (single instance, crash backoff, idle-gated
  restarts), serves an admin page and fronts everything on one port. Optional HTTPS listener
  with sign-in for use from another machine.
- **Skill audit**: after work lands, a background review proposes edits to AGENTS.md, skills
  and agent definitions on an approval page; nothing is written until you tick it.

This is a personal project, shared as is. It is developed on Windows; the core runs on any
platform Node supports, but the logon-task scripts, the app-window launcher and opening local
paths from the board are Windows-only.

## Requirements

- Node.js 22.18 or later (the TypeScript sources run directly through Node's type stripping).
- Model access for pi. The template settings use [`pi-claude-bridge`](https://www.npmjs.com/package/pi-claude-bridge),
  which needs a working Claude Code login on the machine; any other pi provider works if you
  change `settings.json`.
- Chrome or Edge, for the app window (optional).

## Setup

```
git clone <this repo>
cd workhub
npm install
npm start
```

`npm start` runs `scripts/setup-agent-dir.ts` and then the host. On a fresh machine the setup
script builds the agent dir (`~/.workhub/agent`) from `templates/`:

- `settings.json` from `templates/settings.example.json` (pi-claude-bridge pinned to the
  installed version),
- `AGENTS.md` from `templates/AGENTS.example.md` (a generic chief-of-staff role),
- `agents/*.md` from `templates/agents/` (`project-lead`, `explorer`, `code-monkey`,
  `test-runner`, `devils-advocate`, `security-code-reviewer`, `comment-sicko`),
- `extensions/` from this repo's `extensions/`,
- `npm/node_modules` as a junction (symlink elsewhere) to the repo's `node_modules`.

Edit those files in the agent dir to make the setup yours; the repo templates are only the
starting point. Config files are written on the first run only; `node scripts/setup-agent-dir.ts --force`
rewrites them from the templates (or the import, below). `extensions/` is replaced on every run,
so add extensions to the repo or to an import source, not to the agent dir by hand.

Already use pi in a terminal? Set `WORKHUB_IMPORT_FROM` to its agent dir (for example
`~/.pi/agent`) and the first run copies its settings, auth, AGENTS.md, agents, themes and
extensions instead (read-only against the source). The repo's own extensions always win.

Then open the URL the host prints, or let it open an app window. For the supervised setup:

```
npm run supervisor             # or: node src/cli.ts start
node src/cli.ts status|stop|restart|upgrade|logs [-f]
```

`scripts/install-logon-task.ps1 [-Port 7788] [-Hidden] [-DryRun]` registers a Windows
Scheduled Task that starts the supervisor at logon; `scripts/uninstall-logon-task.ps1` removes it.

## Extensions

| Extension | What it adds |
|---|---|
| `canvas` | The board and its `canvas_*` tools. |
| `subagent` | The `subagent` tool (leads and workers as separate pi processes), `steer_subagent`, `expect_wait`, `report_up` and the run tree. |
| `usage-limits` | Reads the 5-hour and 7-day subscription usage for the board meters and `budget-guard`. |
| `budget-guard` | Refuses new dispatches once 5-hour usage crosses `PI_BUDGET_BLOCK` (default 92%), warns at `PI_BUDGET_WARN` (80%); `budget_status` tool. Unknown usage never blocks. |
| `watchdog` | Every 2 minutes, alerts the chief of staff once when a running lead or worker shows no progress for 15 minutes or its process has died. |
| `claude-web` | `web_search` and `web_fetch` through a short headless Claude Agent SDK query limited to Claude's web tools. Model and timeouts in `<agent dir>/claude-web.json`. |
| `btw` | `/btw <question>`: a side question answered from the conversation without entering it. |
| `exit-command` | `/exit` and `/q` as aliases for `/quit`. |
| `telegram` | Mirrors replies to a Telegram bot; loads only with `WORKHUB_TELEGRAM=1`. |
| `skill-audit` | Background review that proposes rule and skill edits on an approval page (below). |
| `octopus` | Node hosts: `octopus-node` (Go, `node/`) runs on another machine and runs the commands `node_exec` sends it, under its own local policy. See `extensions/octopus/README.md`. |

Any of them can be left out with `WORKHUB_EXCLUDE_EXTENSIONS` or `excluded-extensions.txt`.

## Where things live

| What | Where |
|---|---|
| Code, UI, generic templates | this repo |
| Your settings, AGENTS.md, agent definitions, auth | the agent dir (`~/.workhub/agent`) |
| Board state (`canvas/canvas.sqlite`), canvas token, sessions, run records | the agent dir |
| Supervisor logs and lock | `<agent dir>/workhub/` |
| Telegram bot config (`telegram.json`) | the agent dir, written by `/telegram-setup` |
| Pre-commit denylist | `.denylist` or `.git/info/denylist` (never committed) |

Nothing personal belongs in the repo: the agent dir is the place for rules, people, ticket
conventions and credentials.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PI_CODING_AGENT_DIR` | `~/.workhub/agent` | The agent dir: built by `setup-agent-dir`, used by the host and supervisor. `~/.pi/agent` is refused. `setup-agent-dir` also accepts `WORKHUB_AGENT_DIR` when this is unset. |
| `WORKHUB_IMPORT_FROM` | unset | Existing pi agent dir to import config and extensions from. |
| `WORKHUB_PORT` | `7788` | Supervisor's public port (`--port` overrides). |
| `PI_CANVAS_PORT` | `7789` | Board (canvas) port. |
| `WORKHUB_CHAT_PORT` | `7791` | Chat port. |
| `WORKHUB_CWD` | current dir | Working dir of the agent session (pi keys sessions by cwd). |
| `WORKHUB_NO_OPEN` | unset | `1` skips the app window (same as `--no-open`). |
| `WORKHUB_OPEN_ROOTS` | unset | Extra roots that "open local path" may open, separated by `;`. Absolute paths only; UNC shares work. The home folder is always allowed. |
| `WORKHUB_EXCLUDE_EXTENSIONS` | unset | Comma-separated extension names not to load. `<agent dir>/excluded-extensions.txt` (one per line, `#` comments) adds more. |
| `WORKHUB_TELEGRAM` | unset | `1` loads the bundled Telegram extension. |
| `PI_BUDGET_WARN` / `PI_BUDGET_BLOCK` | `80` / `92` | 5-hour usage percentages at which `budget-guard` warns and stops new dispatches. `PI_BUDGET_BLOCK=0` pauses all dispatches. |
| `WORKHUB_DENYLIST_FILE` | unset | Extra denylist file for the pre-commit hook. |
| `WORKHUB_BIND` | unset | This machine's IP: also serve HTTPS with sign-in on `<ip>:<port>` (remote access, below). Needs `WORKHUB_TLS_CERT` and `WORKHUB_TLS_KEY`. |
| `WORKHUB_TLS_CERT` / `WORKHUB_TLS_KEY` | unset | PEM file paths for the remote listener. |
| `WORKHUB_PUBLIC_HOSTNAMES` | unset | Comma-separated host names accepted in Host/Origin on the remote listener. |

The host and supervisor set the internal variables themselves (`PI_CANVAS_DIR`, `PI_CANVAS_SEED`,
`PI_CANVAS_WORKSTREAMS`, `PI_CANVAS_IMPORT_STATE`, `CANVAS_HOST_PORT_HINT`, `CANVAS_ORIGIN_PORT`,
`WORKHUB_PUBLIC_PORT`, `WORKHUB_RESUME_SESSION`, `PI_SUBAGENT_PI_CLI`, `PI_SUBAGENT_DEPTH`);
`WORKHUB_NO_BROWSER=1` stops the board from launching browser windows (the test harness uses it).

Ports 7788 and 7790 are refused for the board and chat, so a terminal pi with its own canvas
can run next to Workhub.

## Remote access (opt-in)

Set `WORKHUB_BIND=<this machine's IP>` plus `WORKHUB_TLS_CERT` and `WORKHUB_TLS_KEY` (PEM file
paths) and the supervisor also serves HTTPS on `<ip>:<port>` with sign-in. The access key is
generated into `<agent dir>/workhub/access-secret` on first start (never logged); sessions last
30 days and survive restarts. Deleting or replacing `access-secret` signs every session out; to
sign everything out without rotating, delete `<agent dir>/workhub/sessions.json` and restart. A
wildcard or non-IP bind, or a missing or unreadable cert or key, makes it refuse to start. The
loopback HTTP listener on `127.0.0.1:<port>` always stays, with no sign-in, for the CLI and the
local window. Admin POSTs (restart, stop, upgrade) need the page's own Origin, or on loopback the
per-start token the CLI reads from `<agent dir>/workhub/admin-token`.

## Skill audit

`extensions/skill-audit` keeps AGENTS.md, skills and agent definitions up to date from the
conversation, after Hermes Agent's background review, with you approving every change. Root
session only.

- **Trigger.** After the turn in which a Workhub card closes (done, landed or removed), at most
  once a day; on demand with the `skill_audit` tool, `/audit`, or a chat message that is just
  `audit`; and, if `skillAudit.nudgeInterval` is set in `<agent dir>/settings.json` (off by
  default), every that many tool-calling turns.
- **Fork.** The review replays the chief of staff's conversation to the same model with one more
  user message holding the review prompt. It uses its own session id, so the session file and
  transcript are untouched. It may call `read`, `grep`, `find`, `ls` and `skill_propose` only.
  Caps: 16 requests and an input budget of 75% of the context window (at most 600k,
  `skillAudit.maxInputTokens` overrides). A new live turn cancels it.
- **Proposals.** `skill_propose` targets only `<agent dir>/AGENTS.md`, `~/.claude/skills/<name>/...`
  and agent definitions; the file must have been read in this review; a replace must match
  exactly once; locked targets are refused. Edits that add network calls, credential handling,
  merge, approve or push steps, or remove approval-gate wording are flagged sensitive. At most 12.
- **Curator.** Skills and agent definitions unused for 30 days are listed as stale; after 90
  days they are offered for archive. `skill_audit_lock` protects a target from both.
- **Approval.** The result is a Workhub report page with a checkbox per item (none pre-ticked),
  before/after blocks, the reason and evidence quotes. After you submit, the chief of staff calls
  `skill_audit_apply(auditId, ids)`; only ids in your submitted answer are applied. Every write
  is journaled in `<agent dir>/skill-audit/journal/`; `skill_audit_undo` restores.
- **Limit.** The page answer is a local POST guarded only by the board's Host/Origin checks, so
  a local process that can forge it could stand in for your tick.

## Security notes

- By default every server binds to `127.0.0.1` only. The remote listener (`WORKHUB_BIND`) is
  opt-in, HTTPS only, and needs sign-in.
- Every page and API call except the supervisor's `/health` and the app icons needs a token: pages and the event stream take `?t=<token>`, API
  calls must send it in a header. The board token lives in `<agent dir>/canvas/token` and persists across restarts so an installed
  PWA keeps working; delete the file to rotate it.
- "Open local path" only opens files and folders under the home folder and
  `WORKHUB_OPEN_ROOTS`. It never executes: script and executable types are shown in the file
  manager instead of opened.
- Links open in the default browser only for `http` and `https`.
- The agent has whatever tool access pi gives it on your machine. Workhub adds no sandbox.

## Development

```
cd extensions/canvas && node test/harness.ts     # canvas store, server and agents tests
node extensions/watchdog/test/unit.ts            # watchdog stall and death rules
cd extensions/skill-audit && node test/harness.ts
cd extensions/octopus && node test/harness.ts
node --test src/supervisor/test/proxy.test.ts
```

`src/supervisor/test/remote.test.ts` needs a throwaway self-signed cert and key for
`127.0.0.2` in `src/supervisor/test/fixtures/` (`test-cert.pem`, `test-key.pem`); they are not
committed. For example:

```
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 -subj /CN=127.0.0.2 \
  -addext subjectAltName=IP:127.0.0.2 -keyout src/supervisor/test/fixtures/test-key.pem \
  -out src/supervisor/test/fixtures/test-cert.pem
```

`verify/*.py` and `extensions/canvas/test/browser/*.py` are headless-Chrome probes against a
running instance (Python with `websocket-client`). Their screenshots are gitignored.


### Pre-commit hook

```
npm run hooks     # git config core.hooksPath scripts/hooks
npm run check     # run the same check over every tracked file
```

The hook blocks staged images outside `extensions/canvas/ui/icons/` and `extensions/canvas/ui/zen/` and any staged line or
file name that matches the denylist: built-in patterns (private IPv4 ranges, absolute paths
under a user's home folder, private keys, bot tokens) plus one regex per line from
`$WORKHUB_DENYLIST_FILE`, `.denylist` (gitignored) and `.git/info/denylist`. Put names, hosts
and other strings that must never be published in one of those local files.

## Third-party code

`extensions/telegram` is vendored from [badlogic/pi-telegram](https://github.com/badlogic/pi-telegram)
(MIT); see `extensions/telegram/UPSTREAM`.
