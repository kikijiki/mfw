# Architecture overview

mfw is a local-first orchestrator for coding agents. One server process,
`mfw-server`, holds the engine, the API and the web UI. Agents run as separate sandboxed processes. The
board is a folder of markdown files, and SQLite keeps the run records.

For the security view of the same system, see the
[threat model](threat-model.md).

## Components

```
  browser / phone          MCP clients, scripts           terminal
        │ session + key           │ scoped token              │
        ▼                         ▼                           ▼
 ┌───────────────────────────────────────────────┐   ┌────────────────┐
 │ mfw-server (one process)                      │   │ mfw / mfw-board│
 │                                               │   └───────┬────────┘
 │  request guard ─ auth ─ typed API ─ web UI    │           │
 │                    │                          │           │
 │  ┌─────────────────▼───────────────────────┐  │           │
 │  │ engine                                  │  │           │
 │  │  scheduler ─ run engine ─ supervisor    │  │           │
 │  │  finalizer ─ verifier ─ merge queue     │  │           │
 │  │  brain runtime ─ triggers ─ resources   │  │           │
 │  └───┬───────────────┬──────────────┬──────┘  │           │
 └──────┼───────────────┼──────────────┼─────────┘           │
        │ launch        │ host git     │ read/write          │
        ▼               ▼              ▼                     ▼
 ┌─────────────┐  ┌───────────┐  ┌────────────┐      ┌──────────────┐
 │ host bridge │  │ primary   │  │ $MFW_HOME  │      │ board folder │
 │ egress proxy│  │ repository│  │ .mfw/mfw.db│      │ (markdown)   │
 └──────┬──────┘  └─────▲─────┘  └────────────┘      └──────────────┘
        │ pipes, socket │ validated bundle
 ┌──────▼───────────────┴──────────────────────────┐
 │ bwrap sandbox (one per run)                     │
 │  agent CLI · private clone · synthetic home     │
 │  no host network · seccomp · systemd scope      │
 └─────────────────────────────────────────────────┘
```

| Package | Role |
| --- | --- |
| `packages/board-core` | the board engine as a library: documents, locks, validation, workflow |
| `packages/board` | `mfw-board`, the board CLI, and the agent skill |
| `packages/core` | shared types and task-graph logic |
| `packages/db` | schema, migrations and the event log |
| `packages/daemon` | scheduling, runs, containment, verification, merging, the brain, auth, resources |
| `packages/api` | the typed API and the scope of every procedure |
| `packages/mcp` | the MCP server, run as `mfw mcp` |
| `packages/cli` | `mfw`, the dispatcher |
| `packages/plugin-api` | contracts for the built-in resources, targets and harnesses |
| `apps/start` | the server entry, request guards and web UI |

Inside `packages/daemon/src`:

| Directory | Holds |
| --- | --- |
| `packages/daemon/src/containment` | sandbox profiles, the `bwrap` compiler, probe, attestation, launch, egress, execution pins |
| `packages/daemon/src/host-git` | hardened host git: import, landing repository, push, config allowlist |
| `packages/daemon/src/run-workspace` | private clones, verifier clones, in-sandbox work-in-progress snapshots |
| `packages/daemon/src/finalize` | the crash-resumable state machine that closes a run |
| `packages/daemon/src/brain-runtime` | the brain: turns, decision rights, provenance, chat |
| `packages/daemon/src/resources` | resource pools, leases, holds and the machine ledger |
| `packages/daemon/src/triggers` | events, arming and trigger actions |
| `packages/daemon/src/auth` | owner sign-in, sessions and scoped tokens |

## Data flow

1. **Intent.** The owner gives a direction through the desk's one input (a request is offered back, and only the owner's button gives it), or a task is written to the
   board. The brain turns direction into tasks through validated tools.
2. **Dispatch.** The scheduler picks ready tasks in dependency order. Admission
   checks resources, budgets, holds and the sandbox preflight.
3. **Run.** The engine seeds a private clone and launches the agent through the
   launch chain below.
4. **Import.** After the agent's processes are dead, a helper in the sandbox bundles
   its commits. The host validates the bundle and stores it under a quarantine ref.
5. **Verify.** The task's checks run on that commit in a disposable sandbox.
6. **Merge.** The queue lands the verified commit from a host-owned repository, or
   holds it on an owner card if it touches a host-executed path. It then pushes,
   unless `pushOnMerge` is off.
7. **Report.** Host-written events feed the board, inbox and Lead. Only
   host-observed facts can render as "verified" or "merged".

## The launch chain

Every sandboxed run kind goes through one path, in
`packages/daemon/src/containment/agent-launch.ts`:

```
 preflight          refuse early, with the fix (config, tools, dev environment)
    │
 compile            SandboxProfile ──► bwrap options, seccomp, pinned binds
    │
 probe              runs inside that sandbox, checks 24 real outcomes
    │
 attestation        append-only record of the result
    │
 authorization      newest, passing, recent, same sandbox ──► single-use token
    │
 launch             launchSandbox spawns the agent, inside a systemd scope
```

A failure at any step refuses the launch. No step falls back to an unsandboxed
run. An interactive launch skips the attestation but cannot carry autonomy flags.

The host processes around it (driver, bridge, launcher, egress proxy) are, from
a checkout, scripts run by bun; from a production build, its hash-checked built
copies; and from a compiled install, `mfw __host <id>`, the install's own `mfw`
re-executing itself ([install.md](install.md)).

Each role gets its own profile
(`packages/daemon/src/containment/role-profiles.ts`):

| Role | Workspace | Network |
| --- | --- | --- |
| task, repair | private clone, writable | per-run proxy |
| verifier, merge-verify | disposable clone of one commit, writable tree, read-only gitdir | none |
| reviewer, plan, import, trigger agent | read-only | per-run proxy |
| brain | read-only | per-run proxy, plus its own socket |

## The run lifecycle

```
 ready ─► claimed ─► preflight ─► launch ─► running ─► agent exits
                        │            │         │            │
                     refused      refused   steer/stop      ▼
                                                        finalize
                                                            │
  classify ─► reap leftovers ─► ingest report ─► verify ─► critic (optional)
                                                            │
                         ┌──────────────────────────────────┤
                         ▼                                  ▼
                  enqueue merge                          settle
                         │                       (the brain decides what
              merge, or ask-first card            happens to a failed or
                         │                          questioned run)
                       push
```

- Agents run in detached tmux sessions, so a server restart does not stop them. The
  supervisor adopts them again at boot.
- Finalization is journaled (`packages/daemon/src/finalize/machine.ts`). A crash
  resumes at the step it reached.
- Failed runs are not retried by fixed policy. They settle and wake the brain,
  within its action caps and the act breaker.

## How a change is reviewed

The reviewer, whether the critic or an agent reviewer, is given the whole change
or none of it. The patch is read by the host from the project's own repository.

- **One call** takes a patch of up to 256 KiB. A larger one, **up to 2 MiB**, is
  reviewed **in parts** of at most 256 KiB, cut between files where it can be,
  else between hunks, else between lines, and only ever after a line feed. Every
  part is told of every file and of its own place.
- Every call is given three random markers around what it is shown and must
  repeat them in order. A reply without them is refused.
- The answers are combined: the strictest verdict, every finding, and any part's
  report of faked or out-of-scope work. A criterion any part finds broken is
  unmet. It is met only when every part answered for it and one found it met on
  evidence more than a claim.
- A criterion that parts show only pieces of is judged by **one more call, given
  files whole**. No call decides it from another call's notes. The call's own
  verdict and findings count like a part's, and if it answers a criterion twice,
  any answer but met wins.
- **Which files it is given.** Where every file of the parts that showed pieces
  fits in 256 KiB, all of those. Otherwise **the files the part reviewers
  named**, with all of a part's files where its names cannot be used. If those
  are over 256 KiB, a person judges the change. A file named from another part
  is given either way. A part whose reviewer reported no pieces adds none of its
  other files, even where they would fit. The whole change never fits this call,
  because parts are only used above its limit.
- **So which code it sees can rest on the part reviewers' word.** A reviewer that
  is misled or mistaken about where the pieces are can leave relevant code out of
  the combined call, and that call can then find the criterion met. The part
  that held the left-out code was still read by its own reviewer, whose verdict,
  findings and "unmet" answers all count. A reviewer misled this far could also
  have answered "met" for its own part, which needs no combined call.
- **A person judges it** (`change_not_whole`) when the patch is over 2 MiB, one
  line is over 256 KiB, parts are needed and the file list alone is over 64 KiB,
  or something in it is not shown by a patch: a binary file, content that is not
  text, a submodule move, or changed files with no patch.
- Spend is counted after each call, and the spending limit is asked before the
  next. When a review fails or has to wait part way, the parts already answered
  are kept for the next try of the same change. A finished review leaves nothing
  to build on.
- A review that takes more than a few seconds goes on beside the supervisor,
  which keeps watching runs, merging, firing triggers and checking budgets.
  Reviews still run one at a time in a project.
- A run's **verification checks still run inside the supervisor pass**. Until
  they finish, or reach their time limits, that project's pass does nothing else.

**What cannot be checked.** A model server can drop part of a prompt and answer
anyway. For an OpenAI-compatible endpoint, mfw refuses a reply only when the
endpoint reports fewer than one prompt token for every 10 bytes of a prompt over
8 KiB. That catches only gross cuts. A full 256 KiB part passes with about 26,300
reported tokens, while that much code is usually about three times as many, so **a
server with a 32,000-token window could drop much of a part and pass**. Without
reported usage there is no such check. The markers show only that the three
marker lines reached the model: a cut that keeps all three, or a server that
summarises the prompt and copies them into the summary, passes. Give a reviewing
model a context window that holds a whole 256 KiB part and the question around
it.

## Where state lives

| Path | Contents |
| --- | --- |
| `$MFW_HOME` (default `~/.local/share/mfw`) | never visible to a sandbox, except the parts of the agent config below |
| `$MFW_HOME/config.json` | machine and per-project settings |
| `$MFW_HOME/auth.db` | owner, sessions, token hashes and token audit |
| `$MFW_HOME/credentials.json` | provider API keys and trigger secrets (0600) |
| `$MFW_HOME/setup-token`, `mcp-token` | first-run token, optional MCP token (0600) |
| `$MFW_HOME/host/host.db` | machine-wide resources, leases and usage ledger |
| `$MFW_HOME/triggers/` | arming records, outside every repository |
| `$MFW_HOME/landing/` | host-owned repositories for merges and pushes |
| `$MFW_HOME/workspaces/` | per-run private clones |
| `$MFW_HOME/agents/<cli>/template/` | the agents' settings, skills and plugins: mounted into sandboxes entry by entry, read-only |
| `$MFW_HOME/agents/<cli>/login/` | the agents' login: all that passes from one run to the next. Codex's is lent to one run at a time ([agent-config.md](agent-config.md)) |
| `$MFW_HOME/agents-state/` | host-only: brain transcripts, and what the agent config audit found |
| `<project>/.mfw/mfw.db` | runs, events, decisions, attestations and evidence |
| `<project>/.mfw/runs/<id>/` | one run: host-only files, read-only `control/`, agent-writable `outbox/` |
| the board folder | tasks, specs and decisions as markdown; SQLite is a deletable index |
| `$XDG_RUNTIME_DIR/mfw` | per-run proxy and brain sockets (private, per user) |
