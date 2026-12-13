# mfw

**mfw lets AI coding agents work through your project's to-do list while you stay
in control.** You describe the work as tasks. mfw decides what can start, hands
each task to an agent, checks the result, and merges it only if it passes.

> **Pre-release.** mfw runs coding agents on your machine and can merge and push
> their work. Read the [safety summary](#safety-summary) first. Some features are
> [experimental](docs/experimental.md).

mfw is three things that fit together. You can use the first on its own.

| Part | What it is | Use it to |
| --- | --- | --- |
| [**Board tool**](#1-the-board-tool-mfw-board) (`mfw-board`) | A command-line tool for a folder of task files | Keep and query a project's tasks and decisions, see what is ready to work on, plan work that can run in parallel |
| [**Server**](#2-the-server-mfw-server) (`mfw-server`) | A background engine | Run agents on ready tasks automatically, verify their work and merge it |
| [**Web UI**](#3-the-web-ui) | A website served from your machine | Work from each project's desk: the lead's status, the plan, running agents, reviews and spending |

```
  you ──► Web UI ──► mfw-server ──► coding agents working in git
              │         │
              └─────────┴──► Board: plain task files in a folder  ◄── mfw-board (CLI)
```

![A project desk: the lead's status with verified claim marks, a prominent note waiting on you, and the plan on the screen](docs/screenshots/desk-light-1440x900.png)

More screenshots [below, in the web UI section](#3-the-web-ui).

## 1. The board tool (`mfw-board`)

A **board** is a folder of plain text files (markdown): one file per task, plus
files for specs and design decisions. There is no database to keep in sync, and
the files live in git like the rest of your project. `mfw-board` (also run as `mfw board`) is the tool for
working with them from the terminal. It needs no server and works on its own.

What you can do with it:

- **Create and update tasks**, with typed fields, checklists and notes. Edits are
  safe when several people or agents change the same file at once.
- **See what is ready:** tasks whose dependencies are all finished.
- **Plan parallel work:** `mfw board plan` picks a batch of ready tasks that will not
  step on each other's files. `mfw board graph` draws the dependency graph.
- **Move tasks along** with the steps your board defines (`start`, `done`, ...),
  optionally committing just that task's file.
- **Validate** the whole board: broken links, duplicate ids, dependency cycles.

```sh
mfw board list status=planned           # find tasks
mfw board ready                         # what can start now
mfw board plan --max 4                  # a batch that will not collide
mfw board start ABC-12                  # begin a task
mfw board done ABC-12 "landed"          # finish it
```

How a board looks (which fields exist, how ids are numbered, which steps are
allowed) is defined in one `board.yaml` file, so the same tool fits very
different projects. Every command is explained in
[packages/board/README.md](packages/board/README.md). `mfw board skill install` also
teaches your coding agents (Claude Code, Codex, opencode, pi) how to use it.

## 2. The server (mfw-server)

`mfw-server` is the engine that does the work. For each project you attach, it:

- **Picks ready tasks** in dependency order, and runs several at once.
- **Gives each task its own private clone of the repository**, so agents never
  overwrite each other or touch your checkout.
- **Runs a coding agent** on the task, in a sandbox: Claude Code or OpenAI Codex
  CLI. Agents that speak the [Agent Client Protocol](https://agentclientprotocol.com)
  (ACP), such as Cursor, Gemini CLI, opencode and pi, have no sandbox profile yet,
  so they cannot run locally ([experimental](docs/experimental.md#acp-agents)).
  Every run is sandboxed; there is no setting to turn that off. Each agent runs in its own
  session that survives restarts of the server, and you can steer or stop it while
  it works.
- **Works in a private clone per run** under `$MFW_HOME/workspaces`, never inside
  your checkout. The host never runs git in it: the run's commits come back as a
  verified bundle into a quarantine ref.
- **Checks the result** against the task's goal, then runs the task's `run`
  checks without trusting the agent's word. Every run's checks run on its
  committed tip inside the no-network verifier sandbox. A check that cannot run
  there is reported as an infrastructure result, never run on the host (see
  [docs/verifier-sandbox.md](docs/verifier-sandbox.md)).
- **Merges automatically** when everything passes, into a branch you choose, and
  pushes it unless you set `pushOnMerge: false`. A change to files the host later
  executes (agent config, CI, git behaviour, build entry points) waits for your
  approval. If the main branch turns red, it stops merging and can repair it.
- **Asks a model for help only when needed:** to diagnose an ambiguous failure,
  resolve a stubborn conflict, or review a change. Scheduling, checking and
  merging are always mechanical.
- **Handles recurring work and reactions:** tasks that repeat on a schedule or
  event, and triggers such as "deploy after a merge lands".
- **Can use a rented GPU machine (RunPod)** for tasks that need one. This is
  [experimental](docs/experimental.md#remote-targets-ssh-and-runpod) and off by
  default.

### Safety summary

The scheduler is **off** until you turn it on, so starting mfw never starts
spending. Every run is sandboxed:

- **An agent runs in a sandbox.** It sees its private clone, a read-only system
  and a synthetic home. It cannot see your home directory, mfw's state or your
  checkout.
- **An autonomous launch needs proof.** A probe inside the sandbox must pass for
  that exact launch. If it cannot, the run is refused; there is no unsandboxed run.
- **Network access is an allowlist.** Each run has its own network namespace and
  reaches only its vendor's hosts, through a per-run proxy
  ([docs/egress.md](docs/egress.md)).
- **The host does not trust results.** It imports work as a validated git bundle,
  runs checks in a no-network sandbox, and asks you before merging changes to
  files it later executes.
- **A project's dev environment runs only where you allowed it.** `.envrc`,
  mise, flake and devenv setups are evaluated in their own sandbox, only at a
  commit you approved with `mfw env allow`. Their own commands reach only the
  hosts they need; for nix-based sources the nix daemon fetches and builds with
  the host's network, outside the proxy
  ([docs/environments.md](docs/environments.md)).

What this does **not** stop:

- A run can read its agent CLI's login and send it, or the code it can see, to an
  allowed vendor host, up to an upload budget.
- Code that passes its checks merges and pushes, and runs with your rights when
  you build or run it.
- Armed host triggers and remote targets do not have this protection.
- An approved environment's evaluation and dependency install run project code
  with network to their allowed hosts, and the nix daemon builds what the
  evaluation asks for, with its own network.
- The systemd limits and real agent CLIs have not yet been verified end to end
  under the full sandbox.

[SECURITY.md](SECURITY.md) is the one-page version and explains how to report a
vulnerability. The [threat model](docs/threat-model.md) has every boundary, the
code that enforces it and the known risks.

## 3. The web UI

The web UI runs on your machine and shows:

- **the desk**, each project's landing page: its lead says where things stand with
  host-verified claim marks, shows the one note that needs you (folding the rest
  into the notes pile), and has one input. Ask it a question and it answers
  (nothing changes); ask it for work and it offers your own words back, and only
  your press of "Take it on" gives the project's brain that direction;
- the **plan** on the lead's screen: dependency paths for what matters now and an
  epics view, with search, active runs and the shared spending meter;
- **tasks and reviews**: each card's checklist, dependencies and host-observed
  facts (`seen`, `told`, `my read`), the diff view to approve & merge or reject
  work waiting on a person, and side-by-side comparison of competing attempts;
- **running agents**, live: a searchable transcript with filters, plus controls to
  pause, reroute, steer or stop an agent mid-task;
- **since you left** and **spending**: timestamped moments since your last visit
  with verified claim marks, and daily spending bars against the shared cap;
- **capacity** (hosts, subscriptions, harnesses, providers and budgets),
  **triggers** and per-project **desk settings** such as dispatch limits, change
  review and the default model;
- a layout that works on a phone as well as a desktop (the lead on top, the screen
  opening as a sheet from the strip).

Other desk tabs (Board, Timeline, Docs, Repo and The lead's notebook) are being
rebuilt onto the desk.

| | |
| --- | --- |
| <a href="docs/screenshots/home-light-1440x900.png"><img src="docs/screenshots/home-light-1440x900.png" alt="Home: all your leads and waiting notes across desks"></a><br>Home: all your leads and waiting notes across desks | <a href="docs/screenshots/note-one-light-1440x900.png"><img src="docs/screenshots/note-one-light-1440x900.png" alt="A calm desk with a review note waiting beside the plan"></a><br>A calm desk: a review note waiting beside the plan |
| <a href="docs/screenshots/desk-run-light-1440x900.png"><img src="docs/screenshots/desk-run-light-1440x900.png" alt="An agent's run live on the desk screen with transcript and steer input"></a><br>An agent's run live on the desk screen, with transcript and steer input | <a href="docs/screenshots/task-review-light-1440x900.png"><img src="docs/screenshots/task-review-light-1440x900.png" alt="Review: the diff of a task waiting on a person with approve and merge"></a><br>Review: the diff of a task waiting on a person, with approve & merge |
| <a href="docs/screenshots/task-definition-light-1440x900.png"><img src="docs/screenshots/task-definition-light-1440x900.png" alt="A task on the desk showing checklist, dependencies and host-verified facts"></a><br>Task: checklist, dependencies and host-verified claim marks | <a href="docs/screenshots/since-light-1440x900.png"><img src="docs/screenshots/since-light-1440x900.png" alt="Since you left: timestamped moments with host-verified claim marks"></a><br>Since you left: timestamped moments with host-verified claim marks |
| <a href="docs/screenshots/spend-light-1440x900.png"><img src="docs/screenshots/spend-light-1440x900.png" alt="Spending: daily bars, shared weekly cap and breakdown by tool"></a><br>Spending: daily bars, shared weekly cap and breakdown by tool | <a href="docs/screenshots/attempt-compare-light-1440x900.png"><img src="docs/screenshots/attempt-compare-light-1440x900.png" alt="Competing attempts on a task compared side by side"></a><br>Competing attempts on a task, compared side by side |
| <a href="docs/screenshots/fleet-light-1440x900.png"><img src="docs/screenshots/fleet-light-1440x900.png" alt="Capacity: hosts, subscriptions, harnesses, providers and budgets"></a><br>Capacity: hosts, subscriptions, harnesses, providers and budgets | <a href="docs/screenshots/settings-light-1440x900.png"><img src="docs/screenshots/settings-light-1440x900.png" alt="Desk settings: dispatch, parallel agents, change review and default model"></a><br>Desk settings: dispatch, parallel agents, change review and default model |

### For agents: the MCP server

`@mfw/mcp` lets a coding agent read and edit your tasks through the running app,
so there is still only one source of truth. Create a token first
([API tokens](#api-tokens)), then add it to any MCP-capable agent:

```json
{ "mcpServers": { "mfw": { "command": "bun", "args": ["--config=/dev/null", "--no-env-file", "/path/to/mfw/packages/cli/src/main.ts", "mcp"] } } }
```

Keep the two flags: an agent starts this in its own project folder, and without
them bun reads that folder's `.env` and `bunfig.toml` into the process that holds
your token. (A compiled install needs neither: `"command": "mfw", "args": ["mcp"]`.)
Set this up, or ran mfw from a checkout, before the flags were needed? Do the
[one-time steps](packages/board/README.md#if-you-ran-mfw-from-a-checkout-before-once).

It offers tools to list and read tasks, see the dependency graph, create, edit
and move tasks, check the inbox and health, and look at runs.

## Getting started

### Requirements

| Need | Why |
| --- | --- |
| Linux on x86_64 | the sandbox's seccomp filter is x86_64 only; other platforms cannot run autonomously |
| [Bun](https://bun.sh) | runs mfw |
| [git](https://git-scm.com) and [tmux](https://github.com/tmux/tmux) | repositories and agent sessions |
| [bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`) 0.10 or newer, with unprivileged user namespaces | the agent sandbox |
| a systemd user manager with delegated controllers | per-run memory and task limits; autonomous runs are refused without it |
| Claude Code or Codex CLI | the agents. ACP agents are [experimental](docs/experimental.md#acp-agents) |
| `openssl` (optional) | only for the `smoke:serve-check` rehearsal |

### Install

A compiled install (`mfw`, `mfw-board`, the server bundle and its pinned bun) is
the way to run mfw outside development: nothing in it is read from a checkout.
Build it with the flake (`nix build .#mfw`) or assemble a tarball; see
[docs/install.md](docs/install.md) for both, installing a new version (a fresh start: there is no migration path
between development versions), and what each part checks.
The quick start below runs from a checkout instead, which is the development
setup.

### Quick start

**1. Build and start the server.**

```sh
bun install
bun run build
bun run start
alias mfw="$PWD/packages/cli/src/main.ts"   # in another shell, from the checkout
```

**2. Create the owner account.** Open **http://localhost:7777/mfw/**. On first start
the server writes a one-time setup token to a private file and logs only its path:

```sh
cat "${MFW_HOME:-$HOME/.local/share/mfw}/setup-token"
```

Enter it and choose a password of at least 12 characters. See
[Signing in](#signing-in) for recovery.

**3. Sign mfw's agents in.** Agents never use your own `~/.claude` or
`~/.codex`. They have a login of their own under `$MFW_HOME/agents/`, which you
make once. mfw checks that it exists and never opens it.

```sh
mfw agents login claude     # opens claude: type /login, then /exit
mfw agents login codex      # runs codex login
mfw agents status
```

Claude agents are pinned to the organisation you signed in with: Claude is told
to start on no other login. For Codex on a ChatGPT login,
`mfw agents pin codex <workspace id>` asks the same of Codex. Neither pin has
been seen to work with a real CLI, and what they leave open is in
[docs/agent-config.md](docs/agent-config.md#a-swapped-login). One Codex agent on
a ChatGPT login runs at a time; with an API key there is no such limit, and no
login a run could swap.

If an earlier mfw already holds a login, move it instead of signing in again:

```sh
mfw agents migrate
```

What a run can read, write and leave behind is in
[docs/agent-config.md](docs/agent-config.md).

**4. Add a project.** Add it in the UI. The defaults run each task in a private
clone inside the sandbox; there is nothing to switch on. A project with a dev
environment (`.envrc`, `mise.toml`, a flake devShell, devenv) needs one more
step: read what `mfw env allow my-project` prints, then approve that commit with
`mfw env allow my-project --rev <commit>`. It is then evaluated inside a sandbox,
only at the commit you approved, and given to every run. See
[docs/environments.md](docs/environments.md).

**5. Direct the work.** The project opens on its desk. Tell the lead what you want (a request is offered back; press "Take it on") or create
a few tasks on the board, then switch the scheduler on. Nothing runs until you do,
and the choice is remembered across restarts.

To use only the board tool, you do not need any of that:

```sh
packages/board/src/cli.ts --help
packages/board/src/cli.ts shim install   # puts `mfw-board` on PATH
```

Used it from a checkout before? Some old launchers, aliases, agent configs and
service files need a
[change once](packages/board/README.md#if-you-ran-mfw-from-a-checkout-before-once).

Run mfw's own files like this, never as `bun <file>`. Bun reads `.env` and
`bunfig.toml` from the folder you are in before the first line of any script, so
a repository you are standing in could run code as you or point the command at
other files. The first line of these files tells bun to read neither
(`--config=/dev/null --no-env-file`); pass both flags if you must call `bun`
yourself. Started without them, the command warns, and refuses to run in a folder
that holds one of those files.

### Reach it from your phone

**[Experimental](docs/experimental.md#tailscale-and-proxy-exposure).** Keep the server on loopback and let Tailscale publish it with a real certificate,
through a private socket and on an HTTPS port of its own. Start the server with:

```sh
HOST=127.0.0.1 MFW_LISTEN_SOCKET="$HOME/.local/share/mfw/serve/mfw.sock" \
  MFW_ALLOWED_HOSTS=<machine>.<tailnet>.ts.net:8443 mfw server
```

Then publish it (a socket target needs root):

```sh
sudo tailscale serve --bg --https=8443 unix:$HOME/.local/share/mfw/serve/mfw.sock
```

Open `https://<machine>.<tailnet>.ts.net:8443/mfw/` from any device on your tailnet.
This has not yet been tested against a real `tailscale serve`.

The server refuses to start on a non-loopback address without TLS or a trusted
proxy, and never listens on `0.0.0.0`. [docs/exposure.md](docs/exposure.md) covers
other proxies, why mfw needs its own origin, the threat notes and a manual check.

### Run it as a service

- **systemd (user):** copy [`packaging/mfw-server.service`](./packaging/mfw-server.service) to
  `~/.config/systemd/user/`, then `systemctl --user enable --now mfw-server`.
- **NixOS / home-manager:** import the flake's `homeManagerModules.default`, which
  runs the compiled install. Importing
  [`packaging/mfw.home-manager.nix`](./packaging/mfw.home-manager.nix) by path
  runs a checkout (development).

Both keep the scheduler off until you enable it in the UI.

### While it starts

The server listens at once, then checks the projects one at a time, which takes
as long as their large-file stores are large. Until every one has been looked
at it starts nothing new, merges nothing and shows no project.

A page asked for after the first second of such a start shows where each
project's check stands, and why one did not open. A desk already open stays as
it is: one line in a row across its top says what is being checked, and opens to
the same list and the same way out. mfw moves no focus and lays nothing over the
desk; what you send meanwhile is refused and stays where you typed it. When the
start is over the line goes and the desk dials the server again at once. If the
server stops answering during a start, the page or that line says it cannot
reach mfw.

An API call is held until the start ends or five seconds after it began,
whichever is first, so a start shorter than that refuses nobody. A call that was
held is checked again before it is answered, and is not carried out if its
caller has gone, signed out or lost its token. After the five seconds each API
and file call is answered `SERVICE_UNAVAILABLE` (HTTP 503; a stream carries it
as its error) without being carried out, and a token is told what is under way
without any project's name. Signing in and out goes on as ever, as does listing
tokens and making one that names no project. The log repeats a check still under way every 15 seconds. A
start with no project is simply waited for.

If a check never ends, stop mfw, take that project out of `config.json` (keep a
copy of its entry) and start again. While it is out, anything of it still
running is neither watched nor stopped. What was already counted of its
spending stays in machine-wide budgets until their window ends, and what it
spends meanwhile is not counted. A RunPod Pod it still has is not deleted, even
past its limits, and while one is running no new Pod is rented for any project.

### Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `MFW_HOME` | `~/.local/share/mfw` | where mfw keeps its settings, database and run records |
| `PORT` / `HOST` | `7777` / `127.0.0.1` with `mfw server` or `bun run start` | the address the server listens on; the built server refuses an unset `HOST` |
| `MFW_BASE_PATH` | `/mfw/` | the URL prefix, fixed when you run `bun run build` (`/` for the root) |
| `MFW_URL` | `http://localhost:7777/mfw/api/trpc` | where the MCP server finds the app |
| `MFW_ALLOWED_HOSTS` | none | exact `host` or `host:port` names the UI may be reached on (comma separated, no wildcards); loopback is always allowed |
| `MFW_LISTEN_SOCKET` | none | a private unix socket under `$MFW_HOME` for a TLS proxy; the recommended way to run behind Tailscale Serve |
| `MFW_TRUSTED_PROXIES` | none | proxy peer addresses or CIDRs whose forwarded headers are honoured; loopback is not trusted by default |
| `MFW_EXPERIMENTAL_REMOTE` | off | `1` enables the [experimental](docs/experimental.md#remote-targets-ssh-and-runpod) SSH and RunPod targets, never for autonomous runs |

The main per-project keys in `$MFW_HOME/config.json`:

| Key | Default | What it does |
| --- | --- | --- |
| `approvalMode` | `autonomous` | `interactive` asks a person for agent actions |
| `pushOnMerge` | `true` | push the integration branch after each merge |

Agent network access, its per-project settings and its limits are described
in [docs/egress.md](docs/egress.md).

### Signing in

Auth is always on, including on loopback. On first start the server writes a
one-time **setup token** to `$MFW_HOME/setup-token` (readable only by you) and
logs only that path; the token itself never goes to a log. Open the UI, enter
the token and choose the owner password. `mfw auth setup-token` prints a new
one, and a token expires after an hour.

Run these on the host, outside any agent sandbox:

| Command | What it does |
| --- | --- |
| `mfw auth unlock` | clear failed sign-in attempts, if you are locked out |
| `mfw auth sign-out-everywhere` | revoke every session and API token, including stolen ones, and delete every passkey (`--keep-passkeys` keeps them) |
| `mfw auth setup-token` | issue a new first-run token (before an owner exists) |
| `mfw auth token ...` | create, list and revoke API tokens (see below) |
| `mfw auth passkey list` | show registered passkeys: name, created, last used, and the address that added it |
| `mfw auth passkey revoke <id>` | remove a passkey, sign out the sessions it opened and revoke the API tokens they created |
| `mfw auth reset --yes` | forget the password and all sessions, then repeat setup |

Failed sign-ins are limited per address (behind a trusted proxy, per forwarded
client), and all of loopback counts as one address. A sandboxed agent has its own
network namespace and cannot reach the server on loopback, so it cannot use up
your limit. Another local process sharing loopback with you can slow your
sign-in; `mfw auth unlock` clears it.

To change the password, use Settings > Session. It asks for the current password
and signs out every other session. It also deletes every passkey unless you
untick **Revoke all passkeys** and keep the ones you choose.

#### Passkeys

**[Experimental](docs/experimental.md#passkeys)** until reviewed. A passkey is an
extra way for the owner to sign in; the password stays, and `mfw auth reset` is
still the recovery. Add one under Settings > Passkeys: it asks for the password
again first, and nothing else will do, so a stolen session cannot add one. The
login page then offers **Sign in with a passkey**, which opens the same kind of
session as the password.

- Passkeys work on `http://localhost:<port>` and on an HTTPS name listed in
  `MFW_ALLOWED_HOSTS` (directly or through a trusted proxy). They are refused on a
  bare IP address such as `127.0.0.1`, and on plain HTTP anywhere else. A passkey
  belongs to the name it was added on, so one added on `localhost` does not work
  on your tailnet name, and the other way round.
- The device must verify you (PIN, fingerprint or face); a key that only checks
  presence is refused. Attestation is not requested, so any authenticator that
  stores the passkey on the device works. A security key that cannot store one
  (a non-discoverable credential) is refused, and so is a browser that does not
  say whether it stored one (see [experimental.md](docs/experimental.md#passkeys)). Only ES256 and EdDSA keys are
  accepted, not RSA.
- Each passkey records the session and address that added it. Adding or
  revoking one is logged, and every other signed-in session shows a banner
  until you dismiss it there.
- A passkey whose signature counter goes backwards is refused as a possible copy,
  the login page says so, and the server log names it. Revoke it if that was not
  you.
- Signing out everywhere deletes every passkey, and so does a password change
  unless you keep some. Revoking a passkey ends the sessions it signed in and
  revokes the API tokens those sessions created.
- Failed passkey sign-ins count against the same per-address limit as passwords.
- The WebAuthn checks themselves are done by
  [`@simplewebauthn/server`](https://github.com/MasterKale/SimpleWebAuthn); mfw
  sets what it requires and adds the checks listed in
  [the threat model](docs/threat-model.md#9-network-clients-to-the-control-plane).

`mfw auth reset` refuses while the server or any agent session is running (it finds
tmux sockets itself, whatever your shell's environment says, and refuses if unsure), because
a surviving agent could otherwise claim the owner account during setup. Do not
delete `auth.db` by hand: that skips this check.

### API tokens

**[Experimental](docs/experimental.md#scoped-api-tokens)** until reviewed by a
second party. MCP clients and scripts use scoped API tokens instead of a session. Create them
under Settings > API tokens, or on the host:

```sh
mfw auth token create --name editor --scope board:read --write-file
mfw auth token list
mfw auth token revoke <id>
mfw auth token audit
```

A token is shown once and stored only as a hash. It expires after 24 hours unless
you pass `--ttl` (for example `30m`, `7d`, at most `90d`), and `--project` limits it
to one project, which must exist when you create the token in Settings. The CLI
warns instead, and both lists mark a token whose project is not attached. Send a
token only as `Authorization: Bearer <token>`.

| Scope | Allows |
| --- | --- |
| `status:read` | health, inbox, what is running |
| `board:read` | tasks, ADRs, clarifications, audit events |
| `board:write` | file tasks in backlog; edit the text of tasks parked by hand; change priority and size |
| `runs:act` | start and stop task runs, read their transcripts, edit dispatchable tasks, move a task to ready |

No scope reaches settings, hosts, triggers, merges, approvals, passwords or token
management, or the brain's and other internal runs. A token cannot set verification
commands, routing or review labels. Changing the password or signing out
everywhere revokes every token.

`board:write` cannot cause work to start. Without `runs:act`, a token can change a
task's title, body or criteria only while the task is in backlog, parked by hand,
with no reopen condition. It cannot reword a checked criterion, and it cannot move
a finished task or one with a reopen condition back to backlog.

**Text written by a token is untrusted.** A task a token has created or edited stays
marked for good, even if you edit it afterwards. The brain treats it like
agent-written text, so consequential actions after reading it need your approval.

`mfw auth token audit` and Settings > API tokens show what each token changed and
which streams it opened. Refused calls are a per-token count, so they cannot push
real actions out of the log. Successful reads are not recorded.

`mfw mcp` takes its token from `--token-file <path>`, then `MFW_TOKEN`, then
`$MFW_HOME/mcp-token`, which must be a 0600 file. That stored file is used only for
the default `http://localhost:7777` URL. For any other `MFW_URL`, name the token
explicitly, and create the file with `--write-file --origin <url>`: a file that
records an origin is never sent anywhere else. `mfw mcp` also refuses to send a token over
plain HTTP except to loopback. The tools need these scopes: `list_tasks`,
`get_task`, `graph` and `task_trace` need `board:read`; `create_task`, `edit_task`,
`criteria` and `move_task` need `board:write`; `inbox` and `health` need
`status:read`; `list_runs` and `run_entries` need `runs:act`.

The project brain does not use tokens: it talks over its own unix socket.

## How it is built

The [architecture overview](docs/architecture-overview.md) explains the components,
the launch chain, the run lifecycle and where state lives. The short version: one app (a [TanStack Start](https://tanstack.com/start) server) runs the
engine in-process, serves the web UI and a typed API, and keeps run bookkeeping in
a local SQLite database. The board itself is always just files.

| Document | Covers |
| --- | --- |
| [SECURITY.md](SECURITY.md) | reporting a vulnerability, what is and is not protected |
| [docs/threat-model.md](docs/threat-model.md) | assets, boundaries, attackers, residual risks |
| [docs/experimental.md](docs/experimental.md) | features not yet at the default safety bar |
| [docs/architecture-overview.md](docs/architecture-overview.md) | how the parts fit together |
| [docs/agent-config.md](docs/agent-config.md) | agent logins, templates, Codex lane and audit rules |
| [docs/environments.md](docs/environments.md) | project dev environments (direnv, mise, flake, devenv) and approval |
| [docs/egress.md](docs/egress.md) | agent network access |
| [docs/verifier-sandbox.md](docs/verifier-sandbox.md) | where checks run |
| [docs/doctor.md](docs/doctor.md) | host and install checks (`mfw doctor`, `mfw init`) |
| [docs/harness-matrix.md](docs/harness-matrix.md) | agent CLI capabilities, sandbox layouts and egress hosts |
| [docs/exposure.md](docs/exposure.md) | reaching mfw from another device |
| [docs/install.md](docs/install.md) | compiled installs, new versions (no migration path), `mfw version` |
| [docs/naming.md](docs/naming.md) | the canonical name of every executable, process, variable and file |

```
packages/
  board-core/  the board engine (library): documents, locks, validation, workflow
  board/       mfw-board, the board CLI, and the agent skill
  core/        shared types and task-graph logic
  db/          database schema and event log
  daemon/      the engine: scheduler, agent runs, verification, merging
  api/         the typed API between the UI and the engine
  mcp/         the MCP server for agents (run as `mfw mcp`)
  cli/         `mfw`, the dispatcher: `mfw board`, `mfw mcp`, `mfw server`, `mfw version`;
               compiled, also every host process (`mfw __host`)
apps/
  start/       the app: web UI + API, runs the engine (mfw-server)
packaging/     systemd and NixOS service files, the Nix package, the pinned bun
tools/         small operator scripts
```

## Develop

Use [Nix](https://nixos.org) (flakes) with [direnv](https://direnv.net), or Bun and
tmux directly.

```sh
direnv allow           # enters the dev shell (bun, node, sqlite, git, tmux, bwrap, direnv, mise, devenv)
bun install
bun run lint           # private-material check, biome, typecheck
bun run test           # all test suites
bun run check:header   # the desk's header and tab row in real Chrome (build first, below)
bun run dev            # the app with hot reload
```

### The gate

`bun run lint` and `bun run test`, then `bun run build` and the smokes
(`smoke:auth`, `smoke:agent`, `smoke:serve-check`, `smoke:compiled`,
`smoke:one-stream`, `smoke:navigation`; `bun run smokes` runs all six). A change to the desk's screens also runs the real-browser
checks, which `bun run test` does not: `check:header` (and
`tools/long-word-check.ts` for how long titles wrap, `tools/desk-motion-check.ts`
for motion). Both of the first two read a build made for the root path:
`MFW_BASE_PATH=/ bun run build`, with Chrome on PATH or `--chrome PATH`.

`bun run check:header` runs every header check in one go, which can take longer
than a tool or CI step allows. A gate runs these six instead, each under eight
minutes; they are the same checks, and each prints what it is doing as it goes:

```sh
bun run check:header:layout        # the row at each width, and the first paint
bun run check:header:resize-plan   # one page resized again and again: the plan
bun run check:header:resize-last   # the same on the last tab
bun run check:header:input         # keys and menu, and the phone
bun run check:header:old-pages     # the pages production still shows old
bun run check:header:pictures      # the pictures, and the breadcrumb
```

### What the gate needs on PATH

`bun run test` runs the live suites (real bwrap, a real nix daemon, real direnv
and mise) when their tools are present and **skips** them, with the reason
printed, when they are not. A skip is a green run with those tests unrun, so a
gate that must prove everything sets the `MFW_REQUIRE_*` flags below, which turn
a missing prerequisite into a failure that names it.

| Prerequisite | Needed by | Required-mode flag |
| --- | --- | --- |
| `bwrap` (bubblewrap) that can create a user namespace | the sandbox, launch, check, egress and probe suites | `MFW_REQUIRE_LIVE_SANDBOX=1` |
| `nix` with a running daemon that does not trust your user | the dev-env live suites (`dev-env-*-live`) | `MFW_REQUIRE_LIVE_NIX=1` |
| `direnv` | the `.envrc` cases of the dev-env live suites, and `mfw` on `mfw` | `MFW_REQUIRE_LIVE_NIX=1` |
| `mise` | the `mise.toml` cases (needs registry network to install `jq`) | `MFW_REQUIRE_LIVE_NIX=1` |
| `devenv` | the `devenv.nix` case | `MFW_REQUIRE_LIVE_NIX=1` |
| `openssl` | `bun run smoke:serve-check`, and an optional doctor check | none |
| Chrome (`google-chrome`, `google-chrome-stable` or `chromium`) | the browser case of `bun run smoke:auth` | `MFW_SMOKE_CHROME=1` |
| `tmux`, `git`, `bun` | everything | none |

The repository's dev shell (`direnv allow`, or `nix develop`) provides bwrap,
tmux, direnv, mise, devenv and openssl. Nix itself and its daemon come from the
host, and Chrome is not packaged in the shell. Outside the dev shell, one-off:
`nix shell nixpkgs#direnv nixpkgs#mise nixpkgs#devenv -c bun run test`.

`bun run test` runs the suite as several processes in turn. Where one call has a
time limit, `bun run test --shard N` runs the Nth of them alone.

The full local gate (CI runs a subset, see `.github/workflows/ci-check.yml`):

```sh
MFW_REQUIRE_LIVE_SANDBOX=1 MFW_REQUIRE_LIVE_NIX=1 MFW_REQUIRE_COMPILED=1 bun run test
MFW_SMOKE_CHROME=1 bun run smoke:auth
```

Changes to the desk's shell are also checked in headless Chrome with real input,
against the built app (`cd apps/start && MFW_BASE_PATH=/ bun run build`):

| Command | Checks |
| --- | --- |
| `bun run check:splitter` | the divider between the conversation and the screen: dragging, keys, reload, leaning in, window resizes (also under a held drag), the reading position, motion, touch |
| `bun run check:shell` | the desk strip with 3, 7 and 20 desks, the task sheet across the phone's width, an address with no desk, the first paint with a saved layout, the spending block |

Each takes `--chrome PATH` and `--only name,...`. The drag's performance budgets
are in the desk screenshot suite (`tools/screenshots/README.md`).

Without `MFW_REQUIRE_LIVE_NIX=1`, a missing direnv, mise or devenv skips only the
cases that need it (`[dev-env-apply-live mise] skipped: mise is not on PATH: ...`).

Each agent runs in a detached tmux session with its output on disk under
`<project>/.mfw/runs/<id>/`, so runs survive server restarts and are picked up
again on boot. For a sandboxed task or repair run the agent itself runs in the
sandbox behind a host bridge, so the tmux pane does not carry the agent's output:
read the run in the UI or its `events.jsonl`, not by attaching to tmux.

## License

[MIT](./LICENSE). A build writes the licences of everything it bundles, fonts included,
to `apps/start/.output/THIRD_PARTY_NOTICES.txt` (`tools/third-party-notices.ts`).
