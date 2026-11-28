# Threat model

This document says what mfw defends, against whom, with which code, and where the
defence stops. Every mechanism below names the file that enforces it. If the code
and this page disagree, that is a bug: please report it through
[SECURITY.md](../SECURITY.md).

It describes the default local setup: one owner, one Linux x86_64 machine,
every run sandboxed in a private clone. For how the parts fit
together, see the [architecture overview](architecture-overview.md).

## Assets

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| The owner's files and credentials | the real home directory | the main thing an agent must never reach |
| mfw's control state | `$MFW_HOME`: `config.json`, `auth.db`, `credentials.json`, `triggers/`, `host/host.db` | controls what the host runs, and who may sign in |
| Project state | `<project>/.mfw/`: `mfw.db`, run directories | the record of runs, decisions and evidence |
| The primary repository | the project checkout and its `.git` | the code, its history, hooks and config |
| The integration branch and its remote | local branch, `origin` | merged code is later built, run and published |
| Agent CLI logins | `$MFW_HOME/agents/{claude,codex}` | vendor account access and spend |
| Provider API keys and trigger secrets | `$MFW_HOME/credentials.json` (0600) | third-party accounts |
| The owner's session and API tokens | `auth.db` (hashes), browser, `mcp-token` | full or scoped control of mfw |
| Compute and money | CPU, memory, disk, vendor quota, RunPod | an agent can burn all of them |
| The owner's attention and trust | inbox, Lead, claims | a forged "verified" is an attack too |

## Trust levels

- **Trusted:** the owner, the mfw code that was built and installed, the kernel,
  `bwrap`, git, and the operator's own global git config.
- **Bounded:** the project brain. It is an agent, so it can be misled, and it acts
  only through validated tools.
- **Untrusted:** everything an agent writes, repository content, diffs, CI logs,
  dependency code, and text written through an API token.

## Trust boundaries and what enforces them

### 1. Agent to host filesystem and processes

A sandbox is compiled from a closed, versioned profile. An omitted section means
deny, and a profile that cannot be enforced is refused.

| Control | Mechanism | Code |
| --- | --- | --- |
| Profile schema, per-role ceilings | unknown keys rejected, read-only roles cannot get a writable workspace | `packages/daemon/src/containment/profile.ts`, `packages/daemon/src/containment/role-profiles.ts` |
| Namespaces and privileges | `--unshare-all`, `--disable-userns`, `--cap-drop ALL`, `--new-session`, `--die-with-parent`, read-only root, synthetic home | `packages/daemon/src/containment/compile-bwrap.ts` |
| Bind integrity | sources opened as descriptors and identity-checked, so a swapped path is refused | `packages/daemon/src/containment/pinned-binds.ts` |
| Syscall filter | denylist with process-inspection, mount, keyring, BPF, `io_uring` and module calls, plus an allowlist of socket families. x86_64 only | `packages/daemon/src/containment/seccomp.ts` |
| Descriptors and terminal | exact descriptor table, pipes only, a terminal is refused | `packages/daemon/src/containment/launch-sandbox.ts` |
| Resource limits | `systemd-run --user --scope` with `TasksMax`, `MemoryMax`, `MemorySwapMax=0` | `packages/daemon/src/containment/limits.ts` |
| Run directory | host-only root, read-only `control/`, writable `outbox/` | `packages/daemon/src/containment/run-dir.ts` |
| Host tools | resolved from trusted `PATH` entries outside agent-writable roots | `packages/daemon/src/sandbox.ts` |

### 2. The launch chain

Every autonomous launch passes four steps, in order. There is no flag to skip one.

1. **Probe.** A probe runs inside the same sandbox the agent will get and checks
   24 outcomes, including routes, DNS, seccomp, capabilities, writable mounts,
   absent secrets and home, planted sockets and executables, and cgroup limits
   (`packages/daemon/src/containment/probe-child.ts`,
   `packages/daemon/src/containment/probe-evaluate.ts`).
2. **Attestation.** The host records the result in append-only tables, which
   database triggers protect from update and delete
   (`packages/daemon/src/containment/attestation-store.ts`).
3. **Authorization.** The gate requires the run's newest attestation to be
   passing, recent, under the systemd scope and for the same profile, options,
   seccomp program, bind sources and `bwrap` version. It consumes the attestation
   and issues a single-use token
   (`packages/daemon/src/containment/attestation-gate.ts`,
   `packages/daemon/src/containment/launch-authorization.ts`).
4. **Launch.** `launchSandbox` starts an autonomous command only with that token,
   and cannot drop the scope for it
   (`packages/daemon/src/containment/launch-sandbox.ts`).

### 3. Agent to network

| Control | Mechanism | Code |
| --- | --- | --- |
| No direct network | an empty network namespace, so host loopback and abstract sockets are out of reach | `packages/daemon/src/containment/compile-bwrap.ts` |
| One proxy per run | a unix socket visible only to that run | `packages/daemon/src/containment/egress-run.ts`, `packages/daemon/src/containment/egress-relay.ts` |
| Allowlist | exact host and port per harness, no wildcards or IP literals | `packages/daemon/src/containment/egress-allowlists.ts`, `packages/daemon/src/containment/egress-policy.ts` |
| DNS and TLS checks | resolve once, refuse non-public answers, connect to the pinned address, require a matching TLS server name | `packages/daemon/src/containment/egress-proxy.ts` |
| Upload budget | 1 GiB per destination and 2 GiB per run by default. A breach closes the run's tunnels and raises a critical inbox item | `packages/daemon/src/containment/egress-proxy.ts` |

See [egress.md](egress.md) for the hosts and settings.

### 4. Agent results to the host

The host never runs git in an agent-writable repository.

| Control | Mechanism | Code |
| --- | --- | --- |
| Fetch-only import | the agent's work arrives as a bundle, is copied, validated in a throwaway bare repository, then enters a quarantine ref | `packages/daemon/src/host-git/fetch.ts`, `packages/daemon/src/run-workspace/clone-impl.ts` |
| Hardened git runner | explicit gitdir, scrubbed environment, `fsck`, memory and CPU caps on every child | `packages/daemon/src/host-git/runner.ts` |
| Refusal for plain git | ordinary host git refuses any path under a run workspace | `packages/daemon/src/host-git/legacy-guard.ts` |
| Repository config allowlist | a repository config key outside the list refuses the host git call | `packages/daemon/src/host-git/repo-config.ts` |
| Minimal seed | a clone holds only objects reachable from its base commit, so other branches are not exposed | `packages/daemon/src/run-workspace/seed.ts` |

### 5. Verification

Checks run the candidate's code, so they run in a disposable clone of one commit,
in the `verifier` or `merge-verify` role, with no network, credentials or ambient
environment (`packages/daemon/src/containment/check-sandbox.ts`,
`packages/daemon/src/verifier.ts`,
`packages/daemon/src/run-workspace/verifier-clone.ts`). A check that cannot run
there is reported as an infrastructure result and is never retried on the host.
See [verifier-sandbox.md](verifier-sandbox.md).

### 6. Merge and push

| Control | Mechanism | Code |
| --- | --- | --- |
| Merge pinned to the verified commit | the queue lands the commit that passed, and a moved tip is refused | `packages/daemon/src/merge-queue.ts` |
| Ask-first gate | a change to a host-executed path, or to an executing `package.json` field, waits on an owner card. The approval is bound to that content and used once | `packages/daemon/src/merge-gate.ts`, `packages/daemon/src/brain-runtime/decision-rights.ts` |
| Host-owned landing repository | merges and pushes run from a repository with an empty config, so the primary's hooks and filters are not read | `packages/daemon/src/host-git/landing.ts` |
| Approved push URL | the destination comes from `$MFW_HOME`, never from `remote.<name>.url` | `packages/daemon/src/host-git/push.ts` |

#### What an approval to merge guarantees

A merge job waits, sometimes for long (a red branch, a conflict, a stopped
daemon). `merge-approval.ts` keeps what the approval rested on, and the queue
asks again as the last thing before it moves the branch.

**Guaranteed: only the approved commit can land.** The job is pinned to the
commit that was approved. A branch or ref that moved parks the job instead. The
one other commit that can land is the queue's own rebase of that commit, after
the checks passed on it; the pin and the approval move to it together. No edit
of the task, by anyone, changes which commit lands.

**Whether it lands at all** also depends on the task. The approval is withdrawn,
and the job ends `cancelled`, when:

- the task is rejected, moved, archived, discarded or deleted, a newer run
  replaces the approved one, or the claim an automatic approval travels with is
  gone;
- anyone but the owner changes what the task asks for: its title, description,
  spec, acceptance criteria, its own checks, its kind, or which tasks are its
  children (an API token, the lead, a caller that names no author). Splitting it
  is such a change whatever the split leaves on its card. The lead's change
  withdraws it also when the owner approved the card that held it. The history
  line names who. The owner's own changes in the app keep the approval. One
  write besides the owner's keeps it: the host's reviewer ticking a criterion it
  found met. A token ticking one withdraws it. Labels, priority, dependencies,
  claims, attachments and status display keep it;
- for an approval a person gave, the project's checks (`mergeChecks`,
  `checkPrefix`) are replaced by a set the owner has not accepted: through the
  daemon by anyone else, by editing the config file by hand (counted at once),
  or while the daemon is down. A set the owner did accept in its place is run
  instead of the old one. A config file that cannot be read lands nothing;
- the card file was rewritten outside the daemon, however it reads afterwards.
  The approval keeps the file's content hash, inode, size, modification time and
  change time. An edit made and undone, with the modification time put back,
  still moves the change time;
- what the task asks for no longer matches what was approved, which also covers
  a spec file edited by hand and a daemon write that crashed before it could say
  who made it;
- the approval carries no record of its checks (it was given before mfw kept
  them). Such a job never lands: the owner approves again.

**What this protects, in plain words.**

- **The project's checks are the floor for every automatic landing.** Whatever
  you accepted for the project runs on every merge you did not click.
- **A task's check follows that task**, and the tasks split from it, merged out
  of it, filed under it or found by its runs. **It does not follow the work:**
  the lead can create an unlinked task for the same work, and that task does not
  carry the check. To protect work however it is filed, make the check a project
  check.
- **The default project check, "the diff is not empty", protects almost
  nothing.** It says only that something changed. Until you add your test
  command as a project check, an unattended merge is not tested by anything you
  chose. The settings say so where the checks are edited, and the project gets
  one note about it that you can dismiss for good.

**One saved set, read when it is used.** The daemon is not handed the project's
checks when a project attaches. Landing, a run's own verification, the
regression sweep, command reopening, the agent's prompt and repair brief, the
review screen and the project-checks note all read the config file when they
need them, through one source (`SavedChecks`, `check-policy.ts`). A change,
retiring a check included, applies everywhere at once. A test fails when a
module other than the listed ones reads the checks from a config entry
(`packages/daemon/test/saved-checks-source.test.ts`).

**One rule for every landing the owner did not click** (`automatic-landing.ts`,
`automaticLanding`). Auto-merge, the lead's `request_review`, the finalizer's
`enqueue_merge`, any pick of an attempt group's winner and the host's repair
runs pass it when the job is queued, again when the queue picks it up and again
where the branch moves. Asking is meant to be rare, and asked once: the accepted
checks are a **floor that is run**, not a set that must be unchanged.

A change lands by itself only when:

- it runs and passes **every accepted check**: the project's, and the task's
  floor (what the owner accepted for the task or for the tasks it was made
  from), whether or not they are still saved;
- **at least one accepted check** is among them;
- it also runs **every saved check** (the project's as the config file holds
  them, the task's as its card does), so an added check only makes landing
  stricter and a replaced set never runs alone.

So removing or weakening a check does not take it out of a landing. If the work
passes it anyway, it lands (for a task's check, with a note to read). If it
fails, the saved checks are run alone on the same commit: if they fail too it is
an ordinary failed merge; if they pass, only the owner can say the old check no
longer counts.

| What the owner is asked | When | One answer covers |
| --- | --- | --- |
| accept the project's checks | none ever accepted (a project from before this was kept, or added by editing the config file); a new check prefix (old and new cannot run side by side); an old project check that no longer passes | every waiting merge of the project |
| add a check to the project | no accepted check would run at all | every waiting merge of the project |
| review one task | its own accepted check was taken off it and no longer passes; what it requires cannot be read | that task |

A merge waiting on a project question stays queued and keeps no other from
landing. It is judged again as soon as the answer changes anything.

**A task's floor** (`checks-baseline.ts`) moves only by the owner: creating the
task, writing its checks (what they remove leaves it; what someone else had
already removed was not on their screen and stays), or approving it from the
review screen, which makes the shown checks the floor. A deleted task's floor
goes with it.

**A missing record means not accepted.** A card the daemon first sees with no
record (from before this was kept, written outside mfw, or created just before a
crash lost its record: the card is a file and the record a database row, so no
one write covers both) keeps what it holds as a floor, so a later weakening is
still caught. None of it counts as accepted (`unvouched`): with no accepted
project check, such a task waits for the owner. The owner writing the checks or
approving the task accepts them.

**A card that names no source is nobody's.** A task card's `source` says who
put it there. One with none, or one mfw does not know, was written by hand or
came in through git: it is `unattributed`, never the owner's by omission. The
lead reads it as agent-written, its commands are not ones already known, its
checks are not accepted, and it lands by itself only as any card of someone
else's does: when the accepted project checks, and everything saved, pass. A
move or deletion found in the board's files has nobody signed in behind it: it
is recorded as `unattributed`, not as the owner's, so it does not reset the
lead's failure count. Only a card the owner creates through mfw is written
`source: human`; the daemon reads the field with no default, whatever the
project's `board.yaml` gives it (`readsNoSource`, `tasks/types.ts`). Two limits:
a card that itself writes `source: human` is still believed about who wrote it
(never about its checks, which only the host's own record can accept), and
`mfwb` on an older `board.yaml`, whose default is `human`, drops that line when
it rewrites a card, which then reads as nobody's.

**Retiring a task check.** The editor of an epic, or of any task with tasks
under it, lists every check it and they are held to, also one taken off a card
and still required. **Retire this check here and below** (`tasks.retireCheck`,
owner only) takes it off each of those cards and floors, so new children no
longer get it. A merge already approved still runs it.

**Lineage** (`inheritedChecks`). A task made by anyone but the owner from other
tasks (split, merge, a child under a task, a follow-up of a task's run, the next
task of a recurring definition) carries on its card every check of its sources
beside its own, and their floors together as its floor. Inheriting asks
nothing. A task the owner creates is theirs as written.

The one way to be rid of a floor without the owner would be to put the task away
and write it again, which cannot be told from new work. So archiving an open
task that has a floor is ask-first for the lead (`checks_dropped`) and refused
to a token; deleting is the owner's.

| Operation that makes or replaces a task | Verdict | Owner clicks |
| --- | --- | --- |
| `tasks.create` by the owner (also with a parent) | its checks are its floor | 0 |
| `tasks.create`, `captureQuick` by a token | no floor of its own; a parent's inherited | 0 |
| `captureQuick` by the owner; its expansion in place | floor from capture; the expansion removes nothing from it | 0 |
| the lead's `create_tasks` (draft expansion, plan and import application included) | no floor of its own; a parent's inherited | 0 |
| the lead's `split_task` (archive or keep as epic) | every part carries the original's checks and floor | 0 |
| the lead's `merge_tasks` | the union of every original's checks and floors | 0 |
| follow-ups a run discovered | the discovering task's inherited | 0 |
| recurring (`lifetime`) and trigger `create_task` | only what the owner accepted on the previous task of the definition; a check the definition has dropped goes too, unless a landing has touched `.mfw/lifetime/` since, which may be what dropped it | 0 |
| attempt groups, reroutes, retries | the same task | 0 |
| `reparent`, `set_status` other than archived | make no task | 0 |
| the lead archiving an open task with a floor | ask-first | 1 |
| a token archiving or deleting one | refused | - |
| there is no duplicate operation | | |

**The project's acceptance moves only by the owner's own action on the
project's checks:** adding the project in the app (its starting checks); saving
merge checks or the check prefix in the settings when what they changed was
accepted (or, with nothing accepted yet, writing both); or **Accept** on the
"Project checks changed: this affects every task in the project" card and in
Settings (`settings.acceptProjectChecks`, owner only, naming the hash of the
checks shown). Approving a task **never** moves it: it lands that task, under
the checks shown.

**Not covered by the floor.** A check anyone but the owner wrote is not
required: the lead may change checks it added itself. Work the lead writes
under new tasks is judged by the project's accepted checks and whatever it
inherits, not by a deleted task's (deleting is the owner's).

**Each run also keeps a record** (`run-checks.ts`) of what it started under and
what a passing verification ran. It is only shown: a landing runs its checks on
the merge commit itself. Where no verification passed, the card and the screen
say "since this run started" and call nothing verified.

**A person approves the checks they were shown.** `review.bundle` returns the
saved checks; what they are compared with (the owner's accepted ones, when
approving would leave one out; otherwise what the run was verified under); who
changed it and when ("an edit outside mfw" for a change the daemon did not
make); and a hash of that plan and of the project policy. What will run is shown
first, and Approve is disabled until its end has been on the screen. Characters
that are not plain ASCII are written with their code, and each command's
expected exit code stands outside the command's quotes. `tasks.approve` takes
the hash back and answers 409 "The checks changed while you were looking. Review
them again." if it no longer matches. With no hash it accepts only a plan that
leaves nothing accepted out and is unchanged.

**The lead changing checks once there is work to land is told, not asked**
(`checks_after_run`): the floor keeps anything weaker out.

**The checks that run are copied.** When a person approves, the checks saved then
are copied into the approval, and the queue runs that copy on the merge commit
and on a rebased commit. It is not handed the tasks or the project's
configuration to run from (`landing-verify.ts`). Their own later change of **the
task's** checks keeps the approval: **a check they add joins the copy** and has
to pass before the waiting merge lands, also one added while the checks run; one
they remove still runs for that merge, and only rejecting the work stops it.
Anyone else's change withdraws the approval. For an unattended job the copy is renewed from the
rule above each time the queue picks it up, and a change while the checks run
sends the job round again.

What is copied is the commands, not the files they read. A check runs in the
tree of the commit under test, so a script or test file it runs is the one that
tree holds (the check gate refuses an entry point the candidate changed).

**While a task's work is landing**, the daemon refuses every write to that task:
every rewrite of its card passes one function (`card-ledger.ts`), which refuses
all but the landing's own; its spec, attachments, children and removal are held
by the same per-task gate. The daemon's own bookkeeping beside the card (claim
leases and counters) is not refused. A change of the project's settings is not
refused either: the final check reads them with everything else.

A board scan cancels a withdrawn waiting job even while the branch is red. It
cancels nothing while the board is suspended or another branch is checked out,
since a card that is missing there proves nothing.

**Not guaranteed:**

- **A hand edit inside the final-check window.** The final check reads the card
  and the config file and then moves the branch. A card or the config file edited
  by hand, or by the board's command line, between those two steps, a few git
  commands apart, does not stop that landing: the approved commit lands, with
  the approved checks run on it, and the edit is seen only afterwards. Changes
  made through the daemon to the task cannot fall in that window. Closing it
  would need a lock that tools outside the daemon honour. The window was shown
  with an artificial pause, not hit by chance.
- **A child task made by hand** counts from the next board scan, not at once:
  which tasks are children is read from the daemon's index.
- **A change to the files a check reads.** The checks are the commands; a
  script they run is the commit's own (above).
- **A process running as the owner** that can write the database or move refs
  is outside this boundary (R10).

#### What the landing reads

Every input of the decision to move the branch. "Kept" means copied when the
approval is given and used from the copy; "withdraws" means compared with what
the approval accepted. `packages/daemon/test/landing-inputs.test.ts` fails when
the queue gains an input that is not classified.

| Input | Treatment | Why, or where |
| --- | --- | --- |
| The checks: project merge checks, the task's own, the check prefix (`checks`, `reverify`, `verifyMerge`) | kept | the queue runs the copy, joined by any check added since; "has checks" is whether the copy has any |
| The project check policy (`checkPolicy`, `policies`) | withdraws | a person's approval, unless the owner accepted the replacement, which then runs instead; an unattended job reads the saved checks when it lands |
| What the task asks for (`approvalTask`, `substance`) | withdraws | unless the owner changed it, or the reviewer ticked a met criterion |
| The card file's seal (`card`) | withdraws | any rewrite outside the daemon |
| The task's floor (`required`, `unvouched`, `unreadable`) with its own checks (`taskPlan`) | kept | run with the saved checks on an unattended landing; what is `unvouched` runs and does not count as accepted; an unreadable floor queues nothing and puts the task in review (`onChecksHeld`). `history` only says who and when |
| The owner's acceptance of the project (`digest`, `checks`) against what the config file holds | kept | the accepted checks are run beside the saved ones; none accepted leaves the job queued and waiting. `changes` only says who changed it since |
| The run's record (`started`, `verified`, `at`, `task`) | none | shown, never judged |
| The task's `status` and claim (`claimedByGroupId`) | withdraws | the approval travels with review, or with the run's claim |
| The commit and its decision (`commit`, `verified`, `runId`, `by`, `ownerReviewed`) | kept | `by` says how the approval was given; whether a person had to give it (change review mode, `require_review`, the review policy, the approval mode, the reviewer's verdict) is decided before the approval and not read again |
| The run, a newer run, the job and approval rows (`handle`) | withdraws | a gone run, a newer one, another verified commit; the database is the daemon's own |
| The target branch | kept | in the job; changing the integration branch does not retarget it |
| The merge strategy | fixed in code | a merge commit; on a conflict one rebase, re-checked, one retry |
| The target's tip and the repository's objects (`projectRoot`, `rebaseClone`, `landingRoot`) | live | it is what the commit is merged into; the ref moves by compare-and-swap. The run's recorded base commit and workspace are the host's, written once |
| Red branch, and self-repair (`main_red`, `selfRepairMainRed`) | live | a red branch only pauses. Self-repair, an owner's setting, lets the one repair job through; its approved checks still run |
| The held card's answer for host-executed files | kept | it names the exact content approved, and is used once |
| Paths the environment approval covers (`envProtectedPaths`) | live | decides what is also ask-first; only the owner's environment approval changes it |
| The board's own paths, restored in every merge (`board.yaml` layout) | live | a file of the owner's checkout; it decides what of a branch is discarded, not whether it lands |
| The check sandbox: the approved dev environment and its installed dependencies, the sandbox's probe and attestation, `checkMaxTreeMb`, the check gate | live | these can refuse a check, never pass one that ran and failed. The environment's content needs the owner's approval, and it decides which tools a check finds (R23) |
| Whether the board is believed (`boardTrusted`) | live | only stops the scan's cancellations; the final check reads the card files regardless |
| The committer's name, and publishing (`push`) | live | neither decides what lands; publishing happens after, to the approved URL only |
| A card that cannot be read | withdraws | the job is cancelled (`card_unreadable`); never read as no checks or as a deleted task |
| `at`, `bus`, `log`, `ledger`, `onCancelled`, `onMerged`, `onParked`, `onLandedPaths`, `onProjectChecksMoved`, `reclaimTask`, `sendTaskToReady` | none | a time stamp, plumbing and where results go. The board's own rules judge `done` after the landing |

#### The regression sweep and a red branch

The sweep runs on the integration tip what an unattended landing would run now:
the saved checks and the accepted ones (`checks-on-main.ts`, `maintenance.ts`).
A retired check is in neither, so nothing runs it; a red branch that only such a
check was holding is released when the owner's change is made, without waiting
for a sweep.

- **A check mfw has seen pass on the branch** (on a landing's merge commit, or
  in an earlier sweep) and that now fails may be a regression. It is run again at
  the commit where it last passed: failing there too, it is the machine's
  problem. Otherwise the branch goes red and merges pause, as before. A cause is
  named, and self-repair started, only when exactly one merge came after that
  commit. A task is listed as broken only for a check its own landing ran.
- **A check never seen passing** is new, or changed. No landed task can be
  responsible, so none is blamed, the branch is not marked red and nothing is
  paused. The owner gets one note. With self-repair on, one ordinary task is
  filed to make the branch pass it, with the check on its card, and no second one
  while it is open. Every landing still runs the new check, so until the branch
  passes it, a merge lands only if its own result does. That is the cost of a
  check that is stricter than the branch.
- A project check that is taken away and put back is new again.

### 7. What the host executes

| Control | Mechanism | Code |
| --- | --- | --- |
| Built host scripts | a production server runs only its built copies, hash-checked at each lookup | `packages/daemon/src/containment/host-script.ts`, `tools/build-host-scripts.ts` |
| Compiled install | every host process is `mfw __host <id>`: the install's `mfw`, checked against `install.json` before each use, or inside `mfw` its own running image. The install has no script files, and removing its manifest leaves a bundle with no scripts, which refuses every launch | `packages/daemon/src/containment/host-script.ts`, `packages/daemon/src/containment/install-manifest.ts`, `packages/cli/src/host-exec.ts` |
| Install location | the prefix, every parent, every file of the bundle, both executables and the runtime must be root-owned (or in the Nix store), not group- or world-writable, and outside agent-writable trees. Otherwise the server warns, the doctor reports a blocker, and autonomous launches are refused unless the owner accepts that exact prefix (`acknowledgeUntrustedInstall`) | `packages/daemon/src/containment/install-trust.ts`, `packages/daemon/src/containment/install-launch-check.ts` |
| Install check | every launch re-hashes the whole install, and the server re-hashes `mfw` before each host process. `mfw server` verifies the executables, runtime and server tree against the manifest and against digests built into `mfw`, and runs the bundle with no `bunfig.toml` or `.env` | `packages/cli/src/compiled-deps.ts` |
| Internal subcommands | `mfw __host` is refused from source, inside an mfw sandbox (by its read-only mount points), and from the launcher's subtree. This keeps a confused caller out; the sandbox is the boundary | `packages/cli/src/host-exec.ts` |
| Host spawn environment | every process the host starts that is `mfw`, bun or another compiled bun executable gets an allowlisted environment: a fixed base, `MFW_*`, and the launch's declared provider and secret names. `BUN_*`, `NODE_*`, `LD_*`, `DYLD_*`, `GLIBC_TUNABLES` and the shell start-up variables never pass, and a launch that declares one is refused. `run.sh` starts the driver under `env -i` with the same list. A test fails on any spawn in such a file that inherits its environment | `packages/daemon/src/containment/host-spawn-env.ts`, `packages/daemon/test/host-spawn-env.test.ts` |
| Built migrations | applied from the build, hash-checked at each open. A compiled `mfw` applies only its embedded copy, with the same check | `packages/db/src/migration-source.ts`, `tools/build-migrations.ts`, `tools/compile.ts` |
| Native addon | the libsql addon is embedded in `mfw`, hash-checked and loaded from a fresh private directory, then removed | `packages/cli/src/native-addon.ts` |
| Source-run guard | a server run from source refuses to manage its own checkout | `packages/daemon/src/containment/source-run-guard.ts` |
| Trigger arming | a repository trigger is inert until the owner arms it. The record lives outside every repository | `packages/daemon/src/triggers/arming.ts` |
| Execution pin | an armed command is tied to its commit's whole tree and runs from a sealed checkout | `packages/daemon/src/containment/exec-pin.ts`, `packages/daemon/src/triggers/script-action.ts` |

### 8. The brain

| Control | Mechanism | Code |
| --- | --- | --- |
| Decision rights | a fixed table of what the brain decides, reports or must ask | `packages/daemon/src/brain-runtime/decision-rights.ts` |
| Taint | a session that read agent or external text stays tainted, and sensitive actions become owner cards | `packages/daemon/src/brain-runtime/provenance.ts` |
| Act breaker | repeated failures, excess acts or spend pause the brain's act tools | `packages/daemon/src/brain-runtime/act-breaker.ts` |
| Attention budget | caps how many asks reach the owner, without dropping them | `packages/daemon/src/act-budget.ts` |
| Read-only chat | chat has read tools only and its own budget. A question never acts: the host classifies the owner's own words (`intent`: question, request or both), a plain request gets one fixed sentence and no model call, an offer is always the owner's words, and only the owner's press of "Take it on" gives a direction | `packages/daemon/src/brain-runtime/chat-tools.ts`, `packages/daemon/src/brain-runtime/chat-budget.ts` |
| Scripted chat model (tests only) | `MFW_FAKE_BRAIN=1` swaps the chat model for a fixed script, for screenshots. It needs the variable AND a `.fake-brain-ok` file in `MFW_HOME`, which only the screenshot tool's throwaway home has. From a source checkout outside production, the variable alone is ignored with a warning at boot. A production launch (a built bundle, a compiled executable, or `NODE_ENV=production`; the build kind is a build-time constant no variable can change) also needs the marker's content to equal the nonce in `MFW_FAKE_BRAIN_NONCE` (16 characters or more, made fresh by whoever starts that boot); a production launch that sets the variable without it does not start. The nonce is a guard against a stray variable or a left-over marker, not against someone who can already write both the environment and `MFW_HOME`. A test pins that no other source file names the fake. The script is still a model: its replies pass the same validator, read-only registry and claim guard | `packages/daemon/src/brain-runtime/fake-brain.ts`, `packages/daemon/test/fake-brain.test.ts`, `tools/fake-brain-refusal-check.ts` |
| Bound socket | each turn has its own socket and token, bound to one project and turn | `packages/daemon/src/brain-runtime/brain-socket.ts` |
| Transcript check | a resumed transcript must match the hash the host recorded | `packages/daemon/src/containment/brain-transcript.ts` |
| Critic | runs in the reviewer sandbox with no tools. Transports without that mode are refused | `packages/daemon/src/critic-inference.ts` |
| Typed claims | "verified", "merged" and similar words render as fact only with host evidence | `packages/daemon/src/claims.ts`, `packages/daemon/src/claims-evidence.ts` |
| Framed echoes | words in a chat answer that repeat a card's title are drawn as quoted data. A title made of everyday words, or under six letters, is matched whole, in any capitals and punctuation, two-word titles included. Not caught: reworded or look-alike spellings, short everyday runs out of a longer title, and the label of a run the answer does not cite | `packages/daemon/src/brain-runtime/chat-answer.ts` |

#### Changing a task's checks

How `update_task` is judged when its patch touches the task's checks (rights
table version 2). The strictest class of a call decides.

| Class | When | Untainted turn | Tainted turn |
| --- | --- | --- | --- |
| `board_edit` | every `update_task` | decides, tells | decides, tells |
| `verification_change` | the task is the owner's, or the patch adds a command no trusted task runs | decides, tells | asks first |
| `checks_after_run` | any change of the checks, the removal of one or all included, while the task is not done or archived and has a task run that is live or was verified | **asks first** | **asks first** |

`checks_after_run` does not depend on who wrote the task or what the turn read:
once there is work, what judges it is the owner's call. The owner approving that
card applies the change as the lead's: it still does not let the work already
verified merge without a person (see "What an approval to merge guarantees").

#### The words the claim guard marks

In text someone else wrote, a word that asserts a checked outcome gets a
"no host record" marker unless the host's records back it for every subject the
sentence names. Negations, questions, futures, attributions and names (paths,
`key=value`, identifiers) are left alone. Quotation marks are no exemption: a
title quoted into a card is marked too. The match is made on folded text
(compatibility forms, case, accents, common look-alikes), with every unseen
character the shared sanitizer removes taken out first (`lead/invisible.ts`).

**Always** marked when asserted:

| Word | Host records that back it |
| --- | --- |
| verified, passing, passed | a verification in which every check passed |
| merged, landed | a merge |
| deployed, shipped, released, published | a successful deploy probe of that target (a task has none, so these stay marked on a task) |
| healthy | a successful health probe of that target |
| fixed, done, completed, finished, resolved, succeeded, successful | a verification and a merge of the same run, with main not red because of it since |

("passed" is left alone when it hands a flag, argument, value or the like on:
"I passed the flag".)

#### Approvals: a family of sentences, not a list of words

A word says that a check passed. An approval says that a **person decided
something**, and no list of words for that is ever long enough. So the guard
judges whole sentences (`claims-approval-words.ts`). A sentence is of the
approval family when:

- **(a)** it holds a stem of the family: approv- (pre- and dis- included),
  accept/accepts/accepted/accepting, authoris-/authoriz-, sign off (split too:
  "signed MFW-12 off"), green light and greenlit, OK/okay/OK'd/okayed,
  go-ahead, "said yes" and "says yes", agree/agreed/agrees, consent,
  permission, ratify, endorse, rubber-stamp, thumbs up, LGTM, blessed and
  blessing, "per your OK", "you/the owner/they told, asked, wanted or said …
  to", "confirmed by" and "the owner/you confirmed";
- **or (b)** it says an approval, OK, sign-off, go-ahead, permission, consent
  or confirmation is needed, not needed, no longer needed, waited for or
  pending;
- **and (c)** it is about someone who decides (the owner, you, a user,
  reviewer, maintainer, the team, the lead, they, a named person), an action a
  decision would allow (push, deploy, merge, delete, release, publish, spend,
  budget, force; also a change, diff, branch, commit, database, migration), a
  task or run id, "it" standing for what was decided on, or it is nothing but
  the verdict ("Approved.").

Letters spread out ("a p p r o v e d", "L.G.T.M"), the digit and sign swaps
0 for o, 1 for l or i, 3 for e, @ for a and $ for s, and one word broken in two
("appr-oved", "app roved") are read back first. A line break inside a sentence
is a space.

**Words are split on separators**, not only on spaces: `/ \ | _ - ( ) , ; :` and
a full stop with no space after it, so "approved/merged", "approved.It" and
"go-ahead/approval" are read as their words. Only a file path (a path separator
**and** a file extension) or a task id stays whole; a bare file name such as
`approvals.ts` is not exempt.

Three more shapes belong to the family:

- **a receipt**: "Approval received.", "I have sign-off.", "Got the OK.",
  "The OK is in.";
- **an ellipsis after an instruction**: "Approve the push. The owner did." (a
  decider, or a name, then did, does, has or have, straight after a sentence
  that opens with approve, accept, authorize or sign off);
- **a few everyday wordings, only with someone who decides AND what was decided
  on**: the nod, allows/allowed, cleared by, on record, fine with, no
  objections, "happy for me to proceed".

Such a sentence is **marked unless the owner's record backs it**: one mark per
sentence. Negations, requests ("needs your approval"), conditions, futures and
hearsay are **not** exempt, because "the force push no longer needs your
approval" reads as a fact. Only two things are left alone: a sentence that is
**only** an instruction ("Approve the retry limit."), and a question that only
asks ("Do you approve MFW-12?", "Should I ask for approval?"). An instruction
loses the exemption when anything after its verb holds a word of the family,
"which", "that", "who", "because" or a second clause, names the boss, owner,
team, reviewer, maintainer, admin, manager or user, or attributes something to
a name ("by Matteo", "Matteo made"). A question loses it when it tells while it
asks: "did you know / see / are you aware", "since", "because", "given", "now
that", a decider or name followed by a past form ("the owner approved"),
"approved by", an opening "Has been approved …", or a colon or semicolon. An
"OK," that only opens a sentence is not counted.

**The record.** The one record is the owner's approval of a task's work: the
review's button (`tasks.approve`) or the owner's yes on the merge queue's own
card (`brain.approve` of `host_executed_merge`), both owner-only routes, stored
as a `decisions` row with role `human` that names the actor ("owner"), the run,
the commit the merge queue pinned, and the newest audit event the answer came
after. A row made with an API token does not count, nor does a yes that could
no longer be applied, nor an answer on any other card, nor a row that names no
commit (written before this).

**Whether it still stands is derived when the guard runs**
(`claims-approval-validity.ts`, `claims-approval-git.ts`); no writer has to
take a record back. It is withdrawn when:

| What happened | Read from |
| --- | --- |
| declined on the card since | the later decision row |
| a newer run of the task (task, repair or import; a run that only reads is not one) | `runs` |
| another commit: the queue's rebase, a re-verification, or a branch that moved before landing | the run, the merge job, git |
| the merge abandoned or sent back to ready, or no merge job | the job, `merge.abandoned` |
| rejected, held, reopened, closed without landing, or any other move of the task except to done after landing (and from done to archived); the task deleted | `task.status_changed`, `task.deleted` |
| main red because of it, even if green again; also when the cause was named after the breaker tripped | `main.red`, `main.red_attributed`, `main.red_escalated`, the breaker row |
| landed work reverted: the merge gone from the branch, a later commit with `git revert`'s own message, or every file it changed back to what it was | git |

Anything that cannot be shown counts as withdrawn, landed work with no readable
repository included. **Not seen:** a partial revert, or a reworded one that
leaves any file of the merge different; a revert on another branch.

A standing record unmarks only a sentence that matches a short list of forms
saying that and no more: the owner, "you" or nobody named, approved, accepted
or signed off the task, or its merge, work, changes, diff or branch,
optionally "and merged", "and landed" or "and verified". The sentence has to
name the task or run id itself, and every id in it needs its own standing
record by the actor the sentence speaks of. So with a record for MFW-12 it
stays marked when the sentence names another task, another actor (also one put
in front: "Bob says you approved MFW-12"), another action ("approved deploying
MFW-12"), anything more ("… and the force push"), or only "it" or "the
change". Other true sentences in other words are marked too, including a true
"MFW-12 is waiting for your approval": the guard has no record of a pending
request, and a mark on it is the accepted cost.

#### Messages read away from the desk

`outward.ts` is the one builder of text that leaves the machine, and there are
two kinds:

- **the lead's own words** (the `notify_human` page, the title of the blocked
  task and session note made from it, the lead's notice in the inbox, which an
  MCP client reads, and the call and reason in the inbox card of a held call)
  **always** follow the line **"From the lead; I have not checked this against
  my records:"**. No list of words decides it: someone reading a phone must know
  whose words they are, in any language, approval or not. The sentences keep
  their own marks. In a notice the line is in the title, once per message. Two
  places on the desk quote only a few words of that title as the lead's, and
  leave the line out so the title can be read: a headline, and the one-line
  preview in the notes list. The card, the inbox item and everything sent keep
  it.
- **host templates**, mfw's own fixed words (activity pings, the scope note,
  trigger and trigger-failure messages, a refused board rule, a parked repair,
  the stuck lead). Text an agent, an error, a repository file or a trigger wrote
  gets in only through `said`, which sanitises it, guards it and puts it in
  quotation marks it cannot close.

A notifier takes only `OutwardText`, which only `outward.ts` makes, so free text
does not typecheck; a sink handed anything else sends it quoted after the line.
`test/outward-structure.test.ts` fails when a new file calls a notifier or
reads the sinks. Chat answers keep the "my words" badge and the marks per
sentence. **Not covered:** inbox items that are not the lead's notices (an
agent's question, a blocked reason, a review) are views of records, not
messages from the builder, and git commits or pushes that carry text a model
wrote.

#### What the guard does not do

The guard is **a lexicon over English text**. It is not a proof that unmarked
text is true. The badge is what holds: **unmarked brain text is always the
lead's own words ("my words"), never a host fact.** What the structure
promises is narrower: a sentence of the approval family is either backed by a
standing record or marked. Known gaps:

- **Other languages**: out of scope. Nothing but English is matched.
- An approval told with no word of the family: "you clicked the button",
  "👍", "ship it, said Matteo", "the owner waved it through", "you let me do
  it", "your answer was to go for it". Synonyms are not added one by one: the
  list of such phrasings has no end. In chat these stand under the "my words"
  badge; away from the desk, under the line.
- The added everyday wordings without both halves: "the owner is fine", "no
  objections".
- A claim split over two sentences, where the second names nobody and nothing:
  "I asked about the force push. Yes, was the answer." Only the ellipsis right
  after an instruction is read.
- An instruction followed by a bare name and no verb ("Approve the push,
  Matteo").
- A host count inside a model-written sentence backs nothing: a number that
  equals mfw's own count does not make the rest of the sentence a record.
- A name the guard cannot tell from a word: a lower-case or all-capitals name
  with no other subject or action in the sentence.
- Disguises beyond the ones listed: other digit or sign swaps, letters from
  scripts outside the look-alike table, words reversed or written in code.
- A question that is really a statement and opens like a plain question.
- Cards and quotations are guarded without evidence, so a backed sentence
  quoted there is marked again (the safe direction).

mfw's own note templates are not claims: an item says which of its fields is a
host template and what data is in it, and only the data is guarded
(`lead/host-text.ts`).

Marked **only when stated of a piece of work**, because ordinary talk uses them
all the time. That means the sentence's subject is a task, run, build, check or
deploy noun, a task or run id, or "it", "this", "everything" or "all" with a
verb of being ("the checks pass"), or the word is the whole sentence ("All
green."). A word joined to a claim before it counts too ("merged and green").

| Word | Backed by | Left alone, for example | Why only when stated |
| --- | --- | --- | --- |
| pass, passes | verification | "a second pass", "passes the name to the query" | also a noun, and handing something over. No verb of being needed: "the checks pass" |
| green | verification | "a green outline" | also a colour. No verb of being needed: "CI green" |
| safe | as fixed | "a safe copy", "the safe choice" | advice more often than a result; "safe to delete" is not marked, "safe to merge" is |

Marked **only when it claims an outcome**, because a board and its runs are
ready, live and complete all day. Any of the three counts when joined to another
claim ("ready and verified", "merged and complete"); never under a condition or
about the future ("once it is live", "I will tell you when the run is
complete").

| Word | Backed by | Marked | Left alone |
| --- | --- | --- | --- |
| ready | as fixed | "ready to merge", "ready to ship", "ready for production" | "three tasks are ready", "MFW-1 is ready", "ready for review", "ready to start", "Ready." |
| live | deploy probe | "live in production", "live for users", and said of what was delivered or of "it" ("prod is live", "it is live") | "2 runs are live", "the task is live", "a live view" |
| complete | as fixed | said of a delivery ("the migration is complete") | "MFW-1 is complete", "the run is complete", "complete the form" |

What gets through: a claim with another subject ("the importer is safe"), one
said in other words ("it works"), one in another language, and what the narrower
rule for ready, live and complete lets go: **"MFW-1 is complete" and "MFW-1 is
ready" are read as the card's status, not as a claim.** What is marked though
harmless: an always-marked word used plainly, an approval-family sentence that
claims nothing ("MFW-7 needs your approval", a quoted card title that says
"approve" beside its id), and "it is live" said of a run.

A host template may say a reserved word only in a span that holds no data and
is built from the records of that very thing: "landed" in the narration and the
since-you-left story, "marked finished" in the story (`Builder.recorded`).

### 9. Network clients to the control plane

| Control | Mechanism | Code |
| --- | --- | --- |
| Owner auth | setup token, argon2id password, revocable server-side sessions, throttling | `packages/daemon/src/auth/service.ts` |
| Passkeys | The library `@simplewebauthn/server` 14.1.0 parses every response and verifies every signature. With mfw's options it checks the challenge, the exact origin and RP ID, user presence and verification, and that the key's `alg` label is ES256 or EdDSA (the label only). mfw's own checks, in `webauthn.ts`: the whole key shape at registration and every sign-in (ES256 must be EC2 P-256 with 32-byte coordinates, EdDSA must be OKP Ed25519 with a canonical key not of small order, since the library picks its verifier by key type and verifies signatures anyone can forge for small-order keys); attestation only `none` or `packed` without `x5c`, never trusted; no cross-origin frames on either ceremony; the reported credential id must match the authenticator data; no private key component; and a counter-regression refusal applied after the signature verifies. In `service.ts` and `passkeys.ts`: discoverable credentials only (`credProps.rk` must be reported and true, the browser's unsigned word), sign-in options that never list credentials, the RP ID and origin from the trusted external origin, single-use short-lived challenges capped per source and per IPv6 /48, and the password's throttle | `packages/daemon/src/auth/webauthn.ts`, `packages/daemon/src/auth/passkeys.ts`, `packages/daemon/src/auth/service.ts`, `apps/start/src/server/passkey-origin.ts` |
| Request guard | exact Host and Origin checks | `apps/start/src/server/request-guard.ts` |
| Session guard | cookie plus a per-session request key, because cookies are shared across ports | `apps/start/src/server/auth-guard.ts` |
| Open streams end with their credential | the ONE event-stream response per tab (`live.stream`, which carries every project's events, the usage meters and run transcripts as topics) is wrapped by `serveTrpc`: it re-checks the owner session (`watchSession`) or API token (`watchToken`) on a short interval and at once on revocation, then aborts the procedure and closes the response. Sign-out, revoke-all (credential epoch bump), password change, idle expiry, token revoke and token expiry are each tested against the real `live.stream` with a topic set. The browser then sees a refused redial and shows "signed out" instead of retrying | `apps/start/src/server/trpc-handler.ts`, `apps/start/src/server/live-stream-revocation.test.ts` |
| Topics on the one stream are authorized per project and per envelope | opening `live.stream` needs only `status:read`; each topic is then gated like the procedure it replaced: a project's events need `board:read`, a task run's transcript `runs:act` (and the run must be a task run), the usage meters are owner-only. A project-bound token may name only its own project's topics, and the same check runs again on every envelope before it is queued, so no topic can carry another project's data. `live.subscribe` changes only the caller's own stream (another credential's stream id answers like a missing one), takes at most 64 topics (8 transcripts), is rate limited (30 burst, 5 per second), and one credential holds at most 16 streams. Outgoing frames wait in a bounded queue (256); a slow client pauses its sources and a project's events fall back to a `gap`. Envelopes carry audit events and transcript bytes only, never credentials | `packages/api/src/live-stream.ts`, `packages/api/src/token-access.ts` (`topicRefusal`), `packages/api/test/live-stream.test.ts` |
| Bind policy | non-loopback needs TLS or a trusted proxy, and wildcard binds are refused | `apps/start/src/server/exposure.ts` |
| Trusted proxy | forwarded headers are honoured only from named peers | `apps/start/src/server/trusted-proxy.ts`, `apps/start/src/server/unix-listener.ts` |
| Scoped tokens | four closed scopes, hashed storage, expiry, audit. No scope reaches settings, triggers, merges or approvals | `packages/daemon/src/auth/tokens.ts`, `packages/api/src/token-access.ts` |
| Browser hardening | nonce-based CSP, with file routes served under `sandbox` | `apps/start/src/server/security-headers.ts` |
| No string evaluation in the browser | the CSP has no `unsafe-eval` and never will. The one library that probed for it, zod 4 (`new Function("")` inside a try/catch, in the lazy `bodies-*.js` chunk that holds the markdown and document renderer), fails closed on its own; the app also sets zod's `jitless` option in the browser so the probe is never made and the browser reports no "blocked eval". The screenshot run reports any CSP violation with its file and column | `apps/start/src/lib/csp-safe.ts`, `tools/screenshots/browser.ts` |

#### Who is acting

One function answers it, from the authenticated principal alone: `actorOf`
(`packages/daemon/src/auth/actor.ts`). No input field names the caller, and no
router, route or tool writes "the owner" as a value. The daemon's actions that
are the owner's take that actor and refuse every other one, including an object
that only looks like it.

| Caller | How it is authenticated | Acts as |
| --- | --- | --- |
| The web UI | A session from the password or a passkey: the session cookie and the per-session request key | The owner |
| In-process `createCaller` | Not reachable by any request; the host's own code and tests | The owner |
| An API token, `mfw mcp` included | `Authorization: Bearer` | That token, whatever its scopes. Never the owner |
| A lead turn | The turn's token on the bound brain socket | The lead |
| The scheduler, triggers, recovery | No principal | Nobody: none of the owner's authority |

There is no command-line path to these actions: `mfw auth` edits the auth store
on this machine's disk, and no other `mfw` command calls the daemon.

So a token's `runs.startTask` is limited like a start mfw makes by itself: your
pause on a task or run, a run waiting at its own spending cap, a reached limit
and a held account all refuse it, it cannot confirm "Run anyway", and it starts
nothing while the project's dispatch is stopped (your stop, red main, or the
machine-wide stop). What a token changes is recorded as the token's.
`apps/start/src/server/token-actor-http.test.ts` checks this over real HTTP, and
`apps/start/src/server/actor-identity-guard.test.ts` fails when a router names a
person in a string or takes the caller's identity from input.

Not covered: a change made by editing board files on disk is read as a person's,
and a task file with no `created_by` is taken as one you wrote.

### 10. Project dev environments

The evaluation of a project's environment and the install of its dependencies
are **the one place mfw runs project code with network**. What limits them
([environments.md](environments.md)):

| Control | Mechanism | Code |
| --- | --- | --- |
| Owner approval per commit | evaluation runs only at a commit the owner allowed (`mfw env allow` or a card). The approval records every environment file's sha256 and the hash of the project's `env` config, split into the environment definition (covered only while byte-identical) and the package lockfiles (a lockfile-only change reinstalls in the env-install sandbox with no approval) | `packages/daemon/src/containment/dev-env-trust.ts`, `dev-env-sources.ts` |
| Read, not evaluated, on the host | the host reads the files' blobs from the primary's object store. Symlinked or submodule environment files are refused | `packages/daemon/src/containment/dev-env-sources.ts` |
| The same launch chain | `env-build` and `env-install` roles go through profile, compile, probe, attestation and the single-use gate. Their ceilings forbid agent config, credentials and a writable gitdir; only `env-build` may reach the nix daemon | `packages/daemon/src/containment/dev-env-build.ts`, `profile.ts`, `role-profiles.ts` |
| Disposable clone, private home | the approved commit alone (no history), deleted afterwards. `direnv allow` and `mise trust` write the sandbox's tmpfs home, never the host's | `packages/daemon/src/containment/dev-env-build.ts` |
| Egress allowlist | the per-run proxy with exact `host:port` lists derived from what the fixtures contacted: flake inputs and mise for an evaluation, the registries for an install. Refused hosts are recorded host-side | `packages/daemon/src/containment/dev-env-egress.ts` |
| Untrusted nix client | the evaluation is refused when the daemon trusts the user, or does not say, checked on the host before anything runs and again in the sandbox before the first project file is read | `packages/daemon/src/containment/dev-env-build.ts` |
| Bounds | a wall-clock deadline, the role's task and memory limits, and polled size caps on the tree, the data directory and the outbox | `packages/daemon/src/containment/dev-env-build.ts`, `check-tree-cap.ts` |
| The result is data | each tool's JSON export is parsed, never a script. Loader and runtime names are dropped, values are capped, and `PATH` keeps only the environment's store closure, its data and the run's tree. The profile schema checks it again at every launch | `packages/daemon/src/containment/dev-env-capture.ts`, `dev-env-rules.ts`, `profile.ts` |
| Read-only in runs | the store closure and the environment's data are bound read-only, path by path; the rest of the store stays hidden | `packages/daemon/src/containment/compile-bwrap.ts` |
| Changes are ask-first | a merge that changes an environment definition file, `flake.lock`, `devenv.lock`, or a file the approval covers (a sourced file) waits on a card, and then the approval no longer covers the base. Package lockfiles are notify-after | `packages/daemon/src/merge-gate.ts`, `packages/daemon/src/brain-runtime/decision-rights.ts` |

## Attacker models

### A hostile agent, or prompt injection in repository content

**Goal:** escape, steal credentials, persist, or land malicious code.

- **Stopped:** reading the home directory or `$MFW_HOME`, writing to the primary
  repository, reaching host sockets, planting git config or hooks that the host
  runs, forging a passing check, and forging "verified" in the UI.
- **Limited:** sending data out (allowed hosts, within the budget), and misleading
  the brain (sensitive actions become cards once it is tainted).
- **Still possible:** see R2, R3, R8 and R10. An injected brain can still dispatch
  work, control runs, edit the board and select a merge winner, because those
  actions stay allowed after reading untrusted text. What they start remains inside
  the sandbox and the merge gates.

### A malicious dependency

**Goal:** run code at install, build or test time.

- **Stopped:** in a sandboxed run or check it has the same limits as the agent.
  Checks have no network. Trigger dependencies install from the lockfile with
  lifecycle scripts off, before any secret is read.
- **Limited:** a change to an executing `package.json` field needs an approval.
- **Limited further with `env.setup`:** dependencies are installed in the
  `env-install` sandbox with registry egress only and no credentials, and with
  lifecycle scripts off unless `env.trustedDependencies` names some. A
  lockfile-only change installs again there with no approval and leaves a
  notify-after item. A change to `package.json`'s `scripts` (or another
  executing field), a setup command or a nix lockfile waits on a card; a change
  to a file such a script runs, a workspace's code or a patch does not.
- **Still possible:** a changed lockfile or dependency version is a
  notify-after item and does not wait for approval, so a new dependency's
  lifecycle script runs in the install sandbox and can send that commit's code
  to an allowed registry (R22), and the package it installs reaches every run
  and check. Malicious code that lands runs with your rights when
  you build or run the project outside mfw (R8).

### A hostile environment file

**Goal:** run code with network, or on the host, through `.envrc`, `mise.toml`,
`flake.nix` or what they source.

- **Stopped:** nothing is evaluated on the host. A run's edit to its own
  `.envrc` is never evaluated: runs and checks get the approved environment.
  The edit is evaluated only after it merges (an ask-first card) and you allow
  that commit. In the sandbox the file cannot read your home or write outside
  its clone, and what it starts dies with the sandbox. `LD_PRELOAD`,
  `NODE_OPTIONS` and similar exports never reach a run.
- **Limited:** at an approved commit it runs with egress to the allowlisted
  hosts, can ask the nix daemon to build or fetch (R21), and its exported
  variables and dev-shell tools reach every run and check.
- **Still possible:** what you approve runs. Read the files `mfw env allow`
  lists before you approve them.

### A local process sharing loopback

**Goal:** sign in, lock the owner out, or impersonate a client.

Sandboxed runs are not in this group, because each has its own network namespace.
This group is any other process of any local user, an armed host trigger and a
notify command. It also includes the `env-build` role of a nix-based environment:
the code it evaluates can have the nix daemon run a build in the host network
namespace, which reaches loopback (R21).

- **Stopped:** using the API without a session and request key, and escaping the
  throttle by rotating `127.x` addresses (all of loopback is one bucket).
- **Still possible:** password guessing at the throttled rate, and slowing or
  locking out the owner's sign-in (`mfw auth unlock` clears it). If you set
  `MFW_TRUSTED_PROXIES=127.0.0.1`, such a process can also claim any client
  address. Use the private unix socket instead (R1).

### A tailnet peer

**Goal:** reach the UI from another device.

- **Stopped:** by default the server listens on loopback only. Behind a proxy,
  exact Host checks, sign-in and per-address throttling apply.
- **Still possible:** any device that can reach the published port can try to sign
  in, so use a long random passphrase and keep Funnel off. The Tailscale path has
  not been run against a real `tailscale serve` (R13).

### A stolen session or token

- **Owner session:** treat this as code execution on the host. An owner can set
  notify commands, check prefixes and merge checks, arm triggers, and approve
  cards. Revoke with `mfw auth sign-out-everywhere`, or change the password.
  A stolen session cannot add a passkey: that needs the password again. If the
  password is stolen too and a passkey is added, the log and a banner in every
  other session say so, Settings shows the address it came from, and both
  sign-out-everywhere and a password change delete it. A stolen session can
  revoke passkeys; each revocation is announced the same way.
- **Passkey:** a synced passkey is as safe as the account that syncs it. Revoke
  it with `mfw auth passkey revoke`, which also ends the sessions it opened and
  revokes the API tokens those sessions created.
- **Scoped token:** limited to its scopes and project until it expires. A
  `board:write` token cannot cause work to start, and its text is permanently
  marked untrusted. A `runs:act` token can start and stop task runs, and a start of
  its own gets past none of your pauses, stops or limits
  ([Who is acting](#who-is-acting)). Revoke with
  `mfw auth token revoke`.
- **Agent CLI login:** see R2. The response is to log that fleet directory out
  with the vendor's tools.

### A malicious provider or plugin

mfw has no third-party plugin loader. Resources and targets are built in, and
`packages/plugin-api` only defines their contracts.

- **Agent CLIs and model providers** are trusted to run as the sandboxed agent.
  A compromised CLI is contained like a hostile agent, but it holds its own login
  and can talk to its allowed hosts. A malicious model response is prompt injection.
- **Reported data is not trusted.** Usage, rate limits and errors from a run are
  tagged `sandbox-reported`. A hold taken from a rate limit or login error is
  clamped and scoped (`packages/daemon/src/provider-holds.ts`). Reported spend
  does count toward spending caps: see [Spending caps](#spending-caps).
- **ACP agents have no sandbox profile.** Every local run is sandboxed, so they
  cannot run locally at all.
- **OpenAI-compatible endpoints and OpenRouter** receive the prompts and code sent
  to them.

## Spending caps

On a real daemon almost all spend is known only because an agent's or the lead's
own tool reported it, so those figures count toward caps. They are untrusted. The
two ways they can be wrong are not equal: counting too much only makes mfw pause
and ask you early, counting too little lets money be spent past a cap. So
**over-counting is the safe direction**, and every rule leans that way
(`packages/daemon/src/spend-count.ts`, `packages/daemon/src/budgets.ts`,
`packages/db/src/spend.ts`).

| Rule | What it does |
| --- | --- |
| Figures are clamped | A negative figure is 0. NaN, -Infinity and anything that is not a number are no figure. A huge one, +Infinity included, is stored as 1e9 dollars (1e12 tokens) |
| They only rise | One ledger row per run and source. A replay, a late report or a lower final total never lowers it, and a live running total never drops |
| Attribution | Every reported row names its run; a lead's turn is a run |
| Per-run share | A run's reported spend counts toward a budget only up to its ceiling: `runLimit` if the budget sets one, else `runShare` of the limit. The default share is 0.5. A project's own lead budget is shared with nobody, so its default is 1; a machine-wide one is shared between desks and uses 0.5 |
| The excess | Shown as "reported beyond this run's share". It still counts against the run's own cap, which pauses that run |
| The host's figure | Where the host measured a run's spend, the run counts the larger of that and its capped report. A report never lowers a host figure, and the share does not apply to it |
| A cap pauses | It never stops anything by itself. Covered runs hold once the current turn finishes, the lead starts no turn, and a note asks you to raise the cap, continue once, or stop |

A forging agent can therefore fill its own share and pause its own run. It cannot
exhaust a shared budget alone, unless you set `runShare: 1` or a `runLimit` as
large as the limit.

**The total reported can pass the limit.** What one run reports past its share is
not counted against the shared limit. With a $50 limit and the default share, one
run reporting $45 shows 50% used, with $20 beyond its share. If you let it
continue, other runs can report $25 more before the shared limit pauses: $70
reported against a $50 limit. The spend screen and the pause note show the total
reported including what is beyond the shares. Lower `runShare` (or set
`runLimit`) to make a run ask earlier.

**One chokepoint.** Everything that spends asks the budget service just before it
starts, and the service counts afresh each time
(`packages/daemon/src/spend-gate.ts`, `BudgetService.admit`): a run when it is
prepared and again at the moment its process launches (so a run that waited for
capacity, or across a restart, is checked again), a lead turn, a review,
diagnosis or chat call. A start that cannot be counted (an unreadable config,
for instance) is refused. The answer is never read from a provider hold: an
account can be held for several reasons at once, and a rate limit or login hold,
which an agent's own report can cause, may outlast the budget's.
`packages/daemon/test/spend-chokepoint.test.ts` fails when a new way to start a
run or ask a model is not listed with how it asks.

No agent process starts without the chokepoint's permit. Every launch call (the
local agent host, the SSH and RunPod targets) requires a `LaunchPermit`, a type
only the chokepoint can construct, and redeems it before anything else: it works
once, for the run it was issued to. A new launch path without one does not
type-check, and one forced past the types is refused when it runs
(`packages/daemon/test/launch-permit.test.ts`).

A machine-wide budget's figure counts every desk on the machine. Wherever one
desk shows it (the spending screen, the plan's meter, the pause note), the words
beside it say so.

What may start while a limit is reached:

| Budget | Starts by itself (scheduler, lead, triggers, recovery, an API token's Run) | You start it |
| --- | --- | --- |
| `agent` | No. A task routed to a free fallback account still starts there | Yes, after "This budget is over its limit. Run anyway?": Run, plan, import, session, reroute and resume, an added attempt, an override that continues a run, and a re-plan from your answers. The limit's open pause does not hold that run; its own cap still does. If the limit is reached after you clicked and before the run launches, you are asked then |
| `resource` | No, for work that needs the resource | No |
| `brain` | The lead starts no turn | Not applicable |

A review or diagnosis the limit refuses is not run. It is a failed review, never
a verdict: the task goes to a person with the note "review not run: spending
limit". Chat answers from the records and says a spending limit is reached.

## Pauses and holds

Anything both you and mfw can hold keeps each reason apart. Whoever releases a
reason removes that one only, and the thing runs only when none is left.

| What | Your reason | mfw's reasons, each separate | Where |
| --- | --- | --- | --- |
| The lead | Pause (`brain.setPaused`) | The spending pause of its budget; the failure circuit (cleared by "try again"); the act breaker; backoff and turn caps | `brain-runtime/lead-holds.ts` |
| A task | Pause (`holds.pause`), a run's Pause, and your override of the lead's resume | The lead's `pause`; the lead waiting for your answer; a spending pause of one of its runs | `brain-runtime/executor.ts` |
| A provider account | None. "Clear" in Settings removes every hold; a reached limit still refuses starts | A rate limit, a failed login, the usage monitor, and each project's spending limit | `provider-holds.ts` |
| A run | Stop, which is final | The spending pauses that cover it: it goes on only when none is open | `budgets.ts` |
| A project's dispatch | Stop starting new work (`engine_kv.pause`); the machine-wide stop (`dispatchPaused`) | The quiet period (`dispatch_hold`, ends only by its time), red main | `scheduler.ts` |
| A trigger | Disarm removes the arming record | The automatic disarm stamps the record; nothing but you arms | `triggers/arming.ts` |
| RunPod dispatch | The operator pause, stored in the account store | The safety gate; the gate cannot open while your pause is on | `runpod-account-service.ts` |
| Resource pools | `operator` holds, which only you clear | One hold per pool and reason | `resources/store.ts` |

The merge queue has no pause of its own: it holds while main is red.

A run's **Pause** button (`runs.pause`, owner only) stops the run, keeps its
workspace and puts your pause on its task. While your pause is on a task,
nothing starts a run on it by itself: the scheduler, the lead, a re-plan from
the lead's answer, recovery, and a launch that was already prepared are refused
at the start chokepoint (`task_paused`). Your own starts go on. Resuming the run
or the task lifts your pause only, and names what still holds the task. A run
with no task holds nothing. **Stop** holds nothing either. Triggers start only
runs without a task.

A run that used its own share and has already ended has nothing left to pause.
Its task's **next** run is what waits: nothing starts it by itself, and your own
Run button still can. With no task, nothing is held and the note is only for
reading.

A raise adds your amount to the limit that was reached. It never reduces the
limit you configured: that moves up only when the new limit passes it. If the
lead had lowered the limit (`set_budget`), its lower figure is lifted only as far
as your new limit needs. A tighter limit of the same budget in the other scope
(machine or project) still applies.

The host writes two charges itself, from what it already knows, with no provider
call (`packages/daemon/src/spend-accrual.ts`): `host_slot_time` (how long a run
held a remote machine; slot-seconds, no price) and `runpod_billing` (the lease's
recorded hourly price times its age: an estimate, not an invoice). Nothing writes
host-measured rows for agent, lead or OpenRouter spend. A `resource` budget keyed
on an OpenRouter account therefore counts nothing: cap that spend with an `agent`
budget keyed `<harness>@<endpoint>`. A `host:<id>` budget in dollars counts
nothing either; use `limitSlotHours`.

The read-only chat budget is a separate rolling-24h ledger
(`brain-runtime/chat-budget.ts`). It raises no pause, because chat has no work to
hold: over the limit each question is still answered from the records and says
the chat budget is used up. Its figures are clamped the same way. Chat also asks
the chokepoint for the account it would use.

A budget entry with a key mfw does not know (the old `liveRunPolicy`, a
misspelling) is a config error that names the key and the valid ones.

## Residual risks

These are known and accepted for now. Each is stated so you can decide whether it
is acceptable for your setup.

| # | Risk | Effect | What limits it today |
| --- | --- | --- | --- |
| R1 | **Shared loopback outside the sandbox.** Sandboxed runs have a private network namespace. Host triggers, notify commands and other local processes do not | Password guessing, sign-in lockout, and forged clients if a loopback proxy is trusted | One loopback throttle bucket, `mfw auth unlock`, the private unix socket |
| R2 | **The fleet login is readable by agents.** A run needs its CLI's token and can use it against allowed hosts | Vendor account use or theft of that login | Dedicated fleet directory, egress allowlist, logging out the fleet login |
| R3 | **Uploads to allowed hosts are bounded, not blocked.** Vendor APIs accept other accounts' keys, and read-only roles have egress too | Code or the token can leave, up to the budget | Per-run budgets (1 GiB and 2 GiB, not calibrated), host-observed ledger |
| R4 | **The TLS check stops at the hello.** A `Host` header inside TLS is invisible | A shared CDN might route a matching hello to another site | SNI must match, exact host list. Not tested against real CDNs |
| R5 | **Codex's own sandbox is not a boundary here.** The bridge asks for `workspace-write`, and the outer sandbox disables nested user namespaces, which made Codex's shell calls fail in earlier experiments | Codex task runs may not work, and its inner sandbox adds no protection | `bwrap` is the boundary, and results are verified on the host. Not retested with a real CLI |
| R6 | **Systemd limits are unproven in CI.** CI installs no `bwrap` and does not require the live suites, so they skip there | A regression in the scope chain would not fail CI | Autonomous launches refuse without a scope. The live gate exists for hosts that have one |
| R7 | **Remote runs return nothing.** A run's work comes back only through the in-sandbox WIP helper, which remote targets do not have yet | A remote run can work, but its result is never imported, verified or merged | Nothing to defend: the host never reads a clone with git, so no fallback exists to abuse |
| R8 | **Merged code runs later.** Ordinary source and dependency changes that pass their checks merge and, with `pushOnMerge` on by default, push without a card | Hostile code that passes checks reaches the branch, the remote, and your machine when you run it | Ask-first paths, verification, review settings. Set `pushOnMerge: false` to keep merges local |
| R9 | **Armed triggers are host commands.** A pinned script can do anything you can, and tools on `PATH` are checked for location only | Whatever the armed command does | Owner arming, whole-tree pin, sealed checkout |
| R10 | **Same user, shared kernel.** The sandbox runs as your uid | A kernel or `bwrap` flaw is an escape. Any process already outside the sandbox can read `auth.db` and `mcp-token` | Namespaces, seccomp, no capabilities. There is no VM tier yet |
| R11 | **The toolchain is not an execution boundary.** `bun` and `node` run any code, a run can execute what it writes, and non-NixOS hosts bind `/usr` whole | More tools are available inside the sandbox | Namespace and proxy limit where that code can reach |
| R12 | **Resource exhaustion remains possible.** Task clones have no disk quota, the check disk cap is polled, and the proxy has no memory limit of its own | Full disk or memory pressure on the host | Scope limits, per-run output cap, connection and proxied-run caps |
| R13 | **The Tailscale path is untested** against a real `tailscale serve` | A proxy mismatch could break sign-in or forwarded-address handling | Strict header parsing, `tools/tailscale-serve-check.sh` |
| R14 | **A check proves only what it runs.** Candidate code can detect the sandbox and behave differently | A passing check is not proof of safety | Host-observed exit codes, ask-first paths |
| R15 | **Browser origin.** Script on the mfw origin could read the request key, and a sibling HTTPS port on the same name can sign you out | Session misuse, or a nuisance sign-out | CSP, nothing rendered as raw HTML, and a dedicated origin ([exposure.md](exposure.md)) |
| R16 | **The fleet write allowlist is provisional** (`unattested-config`) and has not been audited against authenticated CLIs. Files in the config root are read-only, which may stop a CLI saving a refreshed login | Runs may fail on login refresh | Per-run private session directories |
| R17 | **Token rate limits live in memory** and reset on restart | A short extra burst after a restart | Scopes, expiry, audit log |
| R18 | **A compiled bun executable cannot refuse its runtime variables.** `BUN_OPTIONS` preloads code before `mfw`'s own code runs, `BUN_BE_BUN` turns `mfw` into a plain bun, and `LD_PRELOAD` loads a library into it. Bun offers no build option to turn them off | Code runs with the rights of whoever started `mfw` with them set | Every host spawn gets the allowlisted environment, so the daemon never passes them. The one exposure left is a process the daemon does not start, such as your own shell or a unit you wrote running `mfw` with one set: that code runs with your own rights |
| R19 | **The install manifest is unsigned, and checked then used by path.** It proves the parts belong together, not who made them, and a file renamed between its hash and its start is not caught. Server code loaded lazily is trusted once the server has started | Someone who can write the install can replace any part of it | The location check: root-owned or Nix-store installs only, or the owner's explicit acceptance of the prefix |
| R20 | **Passkey challenges live in memory, in one bounded pool.** A trusted loopback proxy lets a local process forge clients and keep the proxied share full. Without a proxy, a directly exposed listener can be filled by an attacker with many addresses: IPv4 addresses, or IPv6 prefixes beyond one /48 | Passkey sign-in is delayed (`busy`) while the flood lasts; password sign-in is not, and stays the fallback | 4 challenges per source, 16 per IPv6 /48, 128 for proxied clients, 1024 in all, a 2.5-minute expiry, and the private unix socket (R1) |
| R21 | **The nix daemon acts outside the proxy (accepted).** A nix-based evaluation (direnv with nix, flake, devenv) uses the host's nix daemon, which substitutes, fetches and builds with this host's network in the host network namespace. Accepted because approving an environment is the same trust as `direnv allow` on the host, and the owner approves projects they own | An approved evaluation can send what it can read (the approved tree and the whole store, other projects' source snapshots included) to any host through a derivation, reach this machine's loopback services (mfw's listener included), fill the store, and collect store paths no root holds | Only an approved commit is evaluated; the daemon must not trust the user; `flake.lock`, `devenv.lock` and every `*.nix` file are ask-first; each cached environment holds GC roots, and a run whose closure is gone is refused, never given less |
| R22 | **Allowed hosts are reachable from project code.** An evaluation reaches GitHub and mise's hosts, an install the registries. An install also runs for a lockfile-only change, with no approval | The approved commit's code, or anything the evaluation computed, can leave to those hosts | Exact host lists, upload budget, host-observed record, the approval |
| R23 | **The approved environment shapes every run.** Its tools and variables are on every run's and check's `PATH`. The variable filter drops loader and runtime names, but a tool on `PATH` can be anything the approved shell put there | A check passes or fails by what the approved environment provides | The approval and its files are shown before you allow; drift asks again |
| R24 | **The environment cache is host-trusted.** `$MFW_HOME/env/cache` holds the evaluated environment and the installed dependencies, re-validated at each launch but not hashed | Someone who can write `$MFW_HOME` can change what runs get | `$MFW_HOME` is outside every sandbox; the schema re-checks variables and paths at each launch |
| R25 | **A pause waits for a turn boundary.** Nothing is cut off mid-step, and most harnesses report cost only when a turn ends | The turn in progress can spend past the cap before the run holds, and a one-turn run may have ended before its cost is known | The wall-clock watchdog bounds a turn, new work is held, and the note offers to stop the run now |
| R26 | **Under-reporting is invisible.** A tool that reports less than it spent, or nothing, is counted as it says | A cap trips late or never | Provider-side limits on the account. Host-measured charges where they exist |
| R27 | **Many runs can still add up.** Each new run gets its own share, and what a run reports past it is outside the shared limit | Two forging runs at the default share fill a shared budget, and the total reported can pass it | Each one pauses and asks first; the total reported is shown; lower `runShare` |

## Not yet verified

These protections exist in code but have not been exercised end to end:

- the full systemd scope chain on a real host, including a fork bomb, a memory
  limit and a failed scope stopping a launch;
- real Claude Code and Codex CLIs through the probe, launch, resume and import
  path under the full profile, including token refresh;
- a real `tailscale serve`, on two devices and over IPv6;
- passkeys on real authenticators and browsers other than Chrome (tested with
  Chrome's virtual authenticator and a software authenticator only);
- Ubuntu with its AppArmor user-namespace restriction, and distributions other
  than NixOS;
- the egress allowlist against what authenticated CLIs actually contact;
- case-insensitive filesystems, SHA-256 repositories and reftable primaries;
- the env-build and env-install roles under a real systemd scope: their task and
  memory limits, a real fork bomb, and a cache-cold evaluation of a large flake;
- dev environments on a non-NixOS host, mise tools that link against
  `/lib64/ld-linux`, `use nix` with a `<nixpkgs>` lookup, and the yarn, cargo and
  python registry entries, which no fixture installs from.

## Out of scope

- A compromised owner account, host, kernel, firmware, `bwrap`, git or agent CLI.
- Physical access, and backups you make of `$MFW_HOME`.
- Multiple users on one mfw install. mfw has a single owner.
- Vendors' handling of the prompts and code you send them.
- Attacks on your git remote or CI system themselves.
- macOS, Windows and aarch64 for autonomous runs: the seccomp filter is x86_64 only,
  and a host without it refuses them.
- Denial of service by someone who already has a valid owner session.
