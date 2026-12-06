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

The host never runs git in a run's clone. A run's files reach the primary's work
tree, where the host does run git, only through a merge. What that git takes as
its repository and config is the primary's own, which no merge writes: files that
would make a folder of the tree another repository are not taken, whoever wrote
them (boundary 4a). The owner's global config still applies there (R32).

A run can make a repository inside its own clone. The host's git does not go
there: the refusal for plain git covers every folder of the clone, a result that
adds a gitlink is refused at import, `fsck` refuses a tree with an entry named
`.git`, and a remote workspace carries no path that has a `.git` part, at any depth
(`packages/daemon/test/run-workspace-clone.test.ts`,
`packages/daemon/test/remote-workspace.test.ts`).

| Control | Mechanism | Code |
| --- | --- | --- |
| Fetch-only import | the agent's work arrives as a bundle, is copied, validated in a throwaway bare repository, then enters a quarantine ref | `packages/daemon/src/host-git/fetch.ts`, `packages/daemon/src/run-workspace/clone-impl.ts` |
| Hardened git runner | explicit gitdir, scrubbed environment, `fsck`, memory and CPU caps on every child | `packages/daemon/src/host-git/runner.ts` |
| Refusal for plain git | ordinary host git refuses any path under a run workspace | `packages/daemon/src/host-git/legacy-guard.ts` |
| Repository config allowlist | the server's runner for git in a repository it did not create refuses the call when the config of the repository git would take (4a), or of one inside it that git could go into (4b), has a key outside the list. It reads each one's `config` and `config.worktree`, not your global or system config. The hardened runner, the seed, the landing repository and the push do not use this audit: each names its repository and sets what it needs itself | `packages/daemon/src/host-git/repo-config.ts` |
| No transport | every git the server runs on a repository gets `GIT_NO_LAZY_FETCH=1` and `GIT_ALLOW_PROTOCOL=none`, except the calls made for a transport: the rebase's two fetches and a bundle import (`file`), a submodule seed (its one allowlisted scheme), and the push (https and ssh, plus `file` for an approved local path, whose hooks inherit them). So a config that claims a partial clone cannot get the program it names for a fetch run, also where the allowlist does not stand: a seed reads the primary without it | `packages/board-core/src/quiet-git.ts`, `packages/daemon/src/git.ts`, `packages/daemon/src/host-git/runner.ts`, `packages/daemon/src/host-git/push.ts`, `packages/daemon/test/host-git-transport.test.ts` |
| Minimal seed | a clone holds only objects reachable from its base commit, so other branches are not exposed | `packages/daemon/src/run-workspace/seed.ts` |

#### 4a. Which repository git takes

A `HEAD` beside a `commondir`, or beside `objects` and `refs`, makes any folder a
repository to git, with a config that can name programs. A clone, a merge or a
copy can bring those files.

| Control | Mechanism | Code |
| --- | --- | --- |
| No repository from ordinary files | every git mfw starts outside a sandbox sets `safe.bareRepository=explicit`, and so does the git a remote mirror runs. Git then takes no such folder when it looks for its repository, from the folder or below it. Tested with git 2.54.0 and 2.56.0, also with symlinks and a `refs` that is a link. It still takes a linked worktree, a submodule, and a bare repository handed to it by name, which is how mfw uses its own bare repositories. A test fails when a git start in shipped code has neither this nor a listed reason | `packages/board-core/src/quiet-git.ts`, `packages/daemon/test/bun-start-scan.test.ts` |
| The audited repository, by name | the server's runner asks git which repository it would take, with a `rev-parse` that runs nothing, reads that repository's config, and runs the command with `--git-dir` and `--work-tree` naming it. A caller may not name another, and variables that point git elsewhere (`GIT_DIR`, `GIT_COMMON_DIR` and the like) are dropped from the server's environment | `packages/board-core/src/repository.ts`, `packages/daemon/src/git.ts`, `packages/daemon/src/host-git/repository.ts` |
| Refused repositories | a `.git` that is a symbolic link, wherever it leads, and a git directory kept inside a work tree other than under that tree's own `.git`, where ordinary files could change it. Attaching says why and how to fix it. Some tools make `.git` links (Android's `repo`, or a hand-moved `.git`); the way out is to move the folder back, or a bind mount to keep it on another disk | `packages/board-core/src/repository.ts`, `packages/daemon/test/repository-from-content.test.ts` |
| Only a repository the folder owns | git takes a folder's repository from its `.git`, and a copy can bring a `.git` file that names any other: plain `git add` and `commit` then write that one's index and move its branch. So the `.git` that leads there must be the git directory itself, with no `commondir` naming another; or a file naming the part of a linked worktree that its repository holds under `worktrees/` and records as this folder's; or a file naming a git directory whose own config names this folder in `core.worktree`, as git writes for a submodule. Nothing else counts, also not that the directory lies outside every work tree: it may be another repository's bare one, or one kept apart. The folder git then works in must be that one. `core.worktree` is allowed by the config allowlist only where it is such a record. A git directory the server names itself (`GIT_DIR`, its landing repository) is not asked this | `packages/board-core/src/repository-pointer.ts`, `packages/daemon/test/repository-pointer.test.ts` |
| No part of another repository | in that git directory, and in the common one of a linked worktree, a symbolic link that leads outside both, or nowhere yet, is refused: git writes through an `objects`, `logs` or `index` link, appends to a linked reflog and overwrites what a linked `COMMIT_EDITMSG` leads to. The large-file stores, `lfs` and `annex`, where a filter your own global config names writes, are looked through at attach (the project's repository, a board's own and those recorded inside) and before `mfw board --commit`, not before the server's every git command: a large store would hold the server on each one. Links that stay inside work, and so do a `hooks` link and an `info/exclude` link that lead out (the server runs no `git init` through such a `hooks` link, nor through a `.git` link; a `.git` folder it would run in, a repository yet or not, must pass this row whole, so that no `commondir` there has `init` write another folder). A `commondir` file, read as git reads it (line ends off its end, then up to a NUL), must lead to the common directory git named. The stores are looked through one walk at a time: a wait is logged at attach, and a walk that makes no progress for two minutes is refused, so that the next can go. A read that holds the server's thread cannot be given up. Folders are listed by the bytes of their names. A link must be a path mfw uses (the next row), and so must what it leads through; it is followed one name at a time, never by `realpath`. A folder that cannot be read, a link that leads to nothing or through a file, and a store too large to get through, are refused. `objects/info/alternates` and `http-alternates` that name anything are refused: they borrow another repository's objects | `packages/board-core/src/repository-pointer.ts`, `packages/board-core/src/repository-links.ts`, `packages/daemon/test/repository-pointer.test.ts`, `packages/daemon/test/repository-copy-links.test.ts` |
| Paths taken exactly | every path that decides what is audited (a git or common directory, a work tree, a repository recorded in the index, in `HEAD` or in a base commit and its `.gitmodules`, a `.git` file, a worktree's record, `core.worktree`, `commondir`, a link in a git directory and what it leads to) is taken as the bytes git or the file system gives, and used only where they decode strictly and hold no backslash, which this Bun reads as a separator. Otherwise it is refused, named with each byte that is no text as `%XX`. It is never looked for under a looser reading: that may name another folder, which mfw would check while git used the first. A comment or a `branch` line of `.gitmodules` decides nothing and may be written in anything, as may ordinary files and folders | `packages/board-core/src/repository-path.ts`, `packages/daemon/test/repository-odd-paths.test.ts`, `packages/daemon/test/audit-paths-scan.test.ts` |
| Nothing that is each process's own | a link or pointer that reaches `/proc`, `/dev/fd`, `/dev/stdin` and their like, or a link that lies in a procfs mounted anywhere, means something else to each program that follows it (`self`, `cwd`, `fd`): mfw would check one file while git, run from another folder, wrote another. It is refused however it gets there: directly, relatively, through further links, in `hooks` and `info/exclude` too, in a `.git` file, a `commondir`, a worktree's record, `core.worktree`, a nested repository's `.git`, and a link in a board or state folder. A pointer's path is followed as git follows it, a link before the `..` after it, never collapsed first | `packages/board-core/src/link-walk.ts`, `packages/board-core/src/confined.ts`, `packages/daemon/test/repository-process-links.test.ts` |
| Nothing there only where proven | wherever mfw audits or follows what git can reach, two failures count as nothing there: that no entry of a name exists, and that something which is no folder stands in the way, where the links on the way lead every process there alike (never through `/proc` and its like). Nothing can be below a file, and git sees nothing there. A name or a path longer than the system takes, no permission, a loop, a failing disk and any error not named here are refused: git reaches places by shorter ways, from inside a folder and a link at a time, and a nested repository once passed over as missing, behind a very long relative link, ran its filter under the server's `git status`. A check root that `board.yaml` declares is the exception: one that cannot be resolved is no folder, and `--root` or your recorded folder then stands in | `packages/board-core/src/presence.ts`, `packages/daemon/test/repository-lookups.test.ts`, `packages/daemon/test/lookup-absence-scan.test.ts` |
| Which git asks | the server's runner, for every command that opens a repository (`config` and `init` included, without the key allowlist), the push, the merge's landing and `mfw doctor`; a run's seed, before it reads the primary; the board tool before `--commit` and `--push`; and the `mfw board check` listing and link check. The hardened runner, which takes only a plain clone or a bare repository, refuses a `commondir` naming another, such links and borrowed objects | `packages/daemon/src/git.ts`, `packages/daemon/src/host-git/runner.ts`, `packages/daemon/src/run-workspace/seed.ts`, `packages/board-core/src/scan.ts`, `packages/board-core/src/board-folder.ts`, `packages/board/test/commit-repository.test.ts` |
| `mfw board --commit` and `--push` | they keep your own config and environment (without the variables above), run only in the repository the board is in, or a submodule of it whose git directory is under `modules/`, and go into no repository inside that one (4b). A submodule kept in place is refused: `git submodule absorbgitdirs` moves it there | `packages/board/src/git.ts`, `packages/board/test/commit-repository.test.ts` |
| Merge gate | a change under a folder the merged tree makes a repository, or under the folder its `commondir` names, waits on an owner card (boundary 6), although mfw's git would not take it: your own tools might | `packages/daemon/src/merge-gate.ts`, `packages/daemon/test/merge-host-executed-gate.test.ts` |
| Merge gate and committed links | a change to what a protected link reaches waits on the same card. Links are followed as a program in the merged checkout follows them: link after link, a `..` after a link from where the link leads, an absolute target from the root of the disk, names byte for byte, every link below a folder reached, and a link that is only the way to a protected folder (`.github`, `.config`). What git does not track is read from your checkout. Only a name proven not to be there counts as nothing: a path through `/proc` or `/dev/fd`, one round in a loop or past something that cannot be looked at, and a `commondir` path mfw does not read, may be any file, so every file the merge changes is listed and the card says why, which links, and how that ends. Each distinct target is followed once; past 5,000 followed paths or 2,000 different link targets in one tree it follows no more, holds every changed file and says so | `packages/daemon/src/merge-gate.ts`, `packages/daemon/src/commit-links.ts`, `packages/daemon/test/merge-gate-links.test.ts`, `packages/daemon/test/merge-gate-scale.test.ts` |

**What the setting does not cover:** a `.git` file, link or folder that a copy or
an unpacked archive brought. Git tracks no path named `.git`, so a clone or a
merge cannot bring one, but a copy can, and any git takes it, whatever it points
at. For mfw's git the refusals above apply to it, and for the server's the config
allowlist. In a document folder, `--commit` refuses one that is not the board's
repository.

**Layouts that behave differently** under the two rules about ownership and parts.
Each refusal names the folders and says what to do:

- A git directory kept apart with `git init` or `git clone --separate-git-dir` is
  refused until it names its folder:
  `git --git-dir=<git directory> config core.worktree <folder>`. Git writes no
  such record itself, and without one a copied `.git` file naming the same
  directory looks the same. Do this only for a directory you made for that folder.
- A linked worktree or its repository moved by hand is refused until
  `git worktree repair` has rewritten its record. A copy of a linked worktree's
  folder stays refused: git there would use the original's index and branch.
- A repository with `alternates` (`git clone --shared` or `--reference`) is
  refused, at attach and by every git above; before, only its runs were. The way
  out is `git repack -a -d`, then deleting the file.
- A link in a git directory that leads out of it, such as `objects` or `lfs` on
  another disk, or the links `git-new-workdir` makes, is refused. A bind mount
  keeps a folder on another disk; `git worktree add` replaces the workdir script.
- A submodule, a folder in one, and a worktree linked by relative paths are now
  taken where they were refused for `core.worktree` or
  `extensions.relativeworktrees`.
- A link in a git directory, a pointer or a link in a board folder that goes
  through `/proc` or `/dev/fd` is refused, also where it comes back inside. The
  way out is the real path, or a link that reaches it without them. The refusal
  of a pointer names the file that holds it.
- A recorded repository below, or whose `.git` is, a link that goes round, or
  that may not be searched or cannot be looked up, is refused where it was taken
  for missing. The refusal names the recorded folder, and the way out: mend what
  stands there, or `git rm --cached` it and commit. A file where a folder of its
  path was is nothing there, as git has it.
- The Docs and Files pages say that a path is outside the workspace only where a
  name or a link leads out. Any other refusal is shown in its own words.
- A repository whose path holds a line break, a backslash or bytes that are not
  valid Unicode is refused, and so is a repository recorded inside it in such a
  folder, and a link in its git directory named so or leading through such a name,
  also one that stays inside: a submodule or an added folder with a Latin-1 name
  is one. The way out is to rename it, and to commit that where git records it,
  since `HEAD` is read too: the refusal of a recorded folder says so. The list of a project's worktrees shown in the app
  still reads git's names as text; git run in one of them is audited as the
  folder it is run in.

**What the two rules do not cover:**

- A hard link. A copy made with `cp -al` shares files with the original, and git
  appends to a shared reflog in place. An archive cannot link to a file outside
  itself.
- A link that appears below `lfs` or `annex` after attach is not seen by the
  server's git until the project is attached again, as at a restart. No run can
  make one: no sandbox is given the primary's `.git`
  (`packages/daemon/test/role-sandbox-live.test.ts`). Your own programs can, and
  so can the script of a trigger you armed.
- What lies below `hooks` in a git directory is not looked through, and `hooks`
  may be a link to anywhere but `/proc` and its like: the server's git runs no
  hook, and its `git init`,
  which writes sample hooks there, is refused through a link that leads out. That
  check is of the repository git takes from the folder the command is started in,
  not of another folder named to `git init`. A submodule's repository under
  `modules` is checked when git goes into it.
- The folders are looked at, then git runs. A program on your machine that changes
  them between the two is not stopped. A run cannot: it writes only its own clone.

#### 4b. Repositories inside a repository

Git also goes into a repository that lies inside the work tree and is recorded
there (a gitlink: a submodule, or a repository added as a folder), and into the
ones recorded in that. `status`, a diff of the work tree, `add` and `commit` do.
That repository's own config then decides what runs, and a copy can bring it
while the project's own config is clean.

| Control | Mechanism | Code |
| --- | --- | --- |
| Audited as the project is | before the server's runner starts `add`, `commit`, `diff`, `merge`, `rebase` or `status`, each repository recorded as a gitlink in the index that command uses or in `HEAD`, and so on inward, passes the rules of 4a and the allowlist, and git must then work in the folder it went into. A repository git cannot open, a list of gitlinks it cannot give whole, or more than 200 of them refuses the command. Attaching, `mfw doctor` and the push make the same check. The refusal names the folder, the file and the keys, with the fix, and the Files and Repo pages show it instead of a project with no changes | `packages/daemon/src/host-git/repo-config.ts`, `packages/daemon/src/host-git/gitlinks.ts`, `packages/daemon/test/nested-repository.test.ts` |
| Commands that stay out | the runner starts the others on its list (`log`, `show`, `rev-parse`, `ls-files`, `worktree` and the rest, named in the code) with only the project's own audit | `packages/daemon/src/git.ts` |
| Any other command | one on neither list, or any with `--submodule` or `--autostash`, first has every folder of the work tree that holds a `.git` audited the same way, recorded or not: some of these, `checkout` without `-q` and `stash apply` among them, go into what they have only just recorded. `submodule` and `--recurse-submodules` are not run, since they can give a repository stored under `.git/modules` a work tree where that search finds nothing. The server gives this runner none of these in a project. `clone` and `version` are run without any audit; for `config` and `init` only the repository git would take is checked (4a), not its keys | `packages/daemon/src/git.ts` |
| Your settings that would take git in | every git of this runner is started with `diff.submodule=short`, `merge.autoStash=false`, `rebase.autoStash=false` and `submodule.recurse=false`. With an autostash, a merge or a rebase went into what it had just recorded. So the server's merges and rebases do not stash your uncommitted changes, whatever your settings say: where git then cannot proceed, it refuses | `packages/daemon/src/host-git/environment.ts` |
| The board tool goes into none | `mfw board --commit` asks git to commit only where the document differs from `HEAD`, and then with `--allow-empty`. Otherwise git says there is nothing to commit with a `status`, which ran a nested repository's filter, file monitor and hook. `--push` pushes no submodule: a push of one ran its `core.sshCommand`. It runs with `--recurse-submodules=no`, or with `check`, which ran nothing in one, where your `push.recurseSubmodules` or `submodule.recurse` ask for submodules. Where your setting is `only`, nothing is pushed. Your other settings apply, so no config is audited for this | `packages/board/src/git.ts`, `packages/board/test/commit-repository.test.ts` |

**What this does not cover:**

- Which commands go where was found by trying them with git 2.54.0 and 2.56.0.
  The tests run each command on the two lists against a repository whose config
  names a program, so a git that goes further from one of them fails them where
  they run with that git. Another version, another option or a setting that was
  not tried could still take git in.
- Each config is read, then git runs. A program on your machine that changes a
  repository inside the project between the two is not stopped. A run cannot: it
  writes only its own clone.
- A repository you ran `git submodule add`, `git submodule init`,
  `git submodule update --init` or `git clone --recurse-submodules` in is refused
  by the allowlist itself, whatever the submodule's own config holds: git writes
  `submodule.*` keys into the repository's config.
- `mfw board --commit` and `--push` use the repository they commit in, the
  board's own or its submodule that holds the document, as your own git would:
  its config and its hooks apply, none of it audited, and a copy of a folder can
  bring both. A hook of yours that runs git there goes into the repositories
  inside it.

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
| Ask-first gate | a change to a host-executed path, to an executing `package.json` field, or under a folder that the result makes a git repository (4a), waits on an owner card. The approval is bound to that content and used once | `packages/daemon/src/merge-gate.ts`, `packages/daemon/src/brain-runtime/decision-rights.ts` |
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

**An approval on the review screen names what it showed:** the commit, exactly
the files it could not show, and the checks that would run. mfw reads the whole
change again when the approval arrives. A change it cannot read, a commit that
moved, another set of unshown files, checks that changed since, or no checks
named makes no job. **A pick of an attempt group's winner** names the commit and
the unshown files, and shows no checks: it is never taken as the owner having
seen them, and it lands under the rule below for a landing nobody clicked.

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
- the approval carries no record of its checks (it was recorded before mfw kept
  them). Such a job never lands on it. A task's work, whoever or whatever had
  approved it, goes to its review, which says why; approving there lands the
  same finished commit, and no agent runs again. It is not landed unasked
  because nothing records what the run was started under, so mfw cannot tell
  whether the run lowered its own checks.

**What this protects, in plain words.**

- **The project's checks are the floor for every automatic landing.** Whatever
  you accepted for the project runs on every merge you did not click.
- **A task's check follows that task**, and the tasks split from it, merged out
  of it, filed under it or found by its runs. **It does not follow the work:**
  the lead can create an unlinked task for the same work, and that task does not
  carry the check. The task mfw files when a landed task's check has never
  passed is such an unlinked task (see "The regression sweep and a red
  branch"). To protect work however it is filed, make the check a project
  check.
- **The default project check, "the diff is not empty", protects almost
  nothing.** It says only that something changed. Until you add your test
  command as a project check, an unattended merge is not tested by anything you
  chose. The settings say so where the checks are edited, and the project gets
  one note about it that you can dismiss for good.

**The commit that lands for a group is the picked one or nothing.** Once one
attempt of a competing group is picked (by the owner, the lead, or an approval
of it, which is a pick), no other attempt of that group is approved, queued or
landed while the pick stands (`group-pick.ts`). The review screen shows the
picked attempt and approves only it; the queue refuses any other, cancels
another's job when a pick is made, and checks again as the last thing before it
moves the branch. A pick ends only when its task is sent back (rejected, or
moved to ready, backlog, draft, done or archived), the task is gone, the picked
attempt is gone or newer work replaced it; the group then closes. A picked
attempt that fails verification when it lands is never replaced by another
attempt: the merge waits, or the task goes back. After one attempt has landed,
no other attempt of that group lands.
`packages/api/test/group-pick-lifecycle.test.ts` tries every lead tool, every
route a token may write through, every step that finishes a run and the host's
own passes against a pick; one added without a case fails there.

**An owner's pending decision belongs to the owner** (`owner-decision.ts`).
Whatever the owner answers that sends a run to land or picks an attempt is
their decision, through whichever screen, card or route it came, and is kept in
the project's database until the work lands or the owner ends it.

- **What is their answer.** Their approval on the review screen (by click or by
  key, also over a job the host had queued), their pick, their yes on a card that
  names a run to land (the merge queue's card for files this machine runs; the
  lead's pick held on a card) and their "try again" on a parked merge. Each calls
  one function (`ownerAnswered`) in the transaction that gives the run that
  authority. A table (`owner-authority.ts`) says, for every kind of card,
  whether a yes lands a run, and a kind it does not name cannot be said yes to.
  What the host lands with no answer of theirs is never one, and nor is the
  host's own repair run: only the host makes one, for the task whose merge
  turned the branch red, so it is not held by the decision and landing it
  forgets nothing. A test reads the card kinds, the writes that give a run this
  authority and the routes that reach the queue from the source, and fails on one
  with no record (`packages/api/test/owner-answers-recorded.test.ts`).

- **While it waits, only the owner ends it.** Every lead call that would change
  what the task asks for, move it, split or merge it, file work under it or
  away from it, start or pick an attempt of it, or ask for its merge is refused,
  the owner's yes to a card holding such a call included; the lead is told to
  use `notify_human`. An API token is refused the same way for a content edit, a
  criteria operation, a move and a run start.
- **The owner's own acts end it:** reject, move, discard, delete or wipe, giving
  up or sending back its merge job, discarding its run, and a no to the merge
  queue's card for it. Their edits of what the task asks for keep an approval, as
  above.
- **Anything else that ends it** (a merge that cannot be made, checks that
  changed, newer work, a change nobody can attribute, an upgrade that cannot keep
  it) leaves it recorded as ended, with why. Then nothing of the task lands by
  itself: every later result waits for the owner in review, whether or not the
  task asks for review. A note on the desk says it ended and why. It goes when
  work of the task lands, or when the owner closes the task.
- **Nor is the hold left behind.** While a decision is recorded, standing or
  ended, the lead cannot split the task, merge it into another or file a task
  under it: a task made that way would have no decision of its own to wait on.
  It may still send the task back and run it again. As with its checks, the
  hold does not follow the work into an unlinked task the lead creates.

It is read from the database each time it is asked, so a restart keeps it. At
boot mfw records the decisions an earlier version left waiting: their approvals
(a job the card's yes sent to land was marked automatic, and is theirs all the
same), their yes on those cards, their retries and their picks. Work the host
queued with no answer of theirs is not adopted. Where one task has two (a pick,
then the approval of another attempt), the later is the owner's.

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
(never about its checks, which only the host's own record can accept: its
commands are not ones the lead already knows either), and
the board's command line, on an older `board.yaml` whose default is `human`, drops that line when
it rewrites a card, which then reads as nobody's.

**Retiring a task check.** The editor of an epic, or of any task with tasks
under it, lists every check it and they are held to, also one taken off a card
and still required. **Retire this check here and below** (`tasks.retireCheck`,
owner only) takes it off each of those cards and floors, so new children no
longer get it. A merge already approved still runs it. A task made from these
and not filed under them, a follow-up for one, keeps it.

The project's settings list every task and recurring definition that carries a
task check failing on the integration branch, each to be retired on its own.
From a recurring definition, **Leave it off its next tasks** writes the
retiring beside the definition, never into its file: tasks made from it from
then on go without the check, until the checks the file lists are seen to have
changed. Then the file's list counts in full again.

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
first, every command whole and wrapped in the page's own flow. When the checks
changed, a box stands after the last of them for the owner to tick that they
have read them; Approve stays off until they do, and any change of the checks on
screen clears the tick. mfw does not try to tell what they looked at: the tick
is their word. Characters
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

#### A landing that keeps failing

git refuses to move the branch when a file of yours would be overwritten, a
lock file is left behind, or the branch moved under mfw. From the second
failure in a row (`landing-block.ts`), of that, of any other error while
landing, or of a park that is to be retried (a conflict, a check that could not
be run), one note on the desk says so, which no dismissal hides: git's own words
where git refused, quoted, and the way out. Where mfw would not run git (its
runner's check of the repositories git would go into), the words are the check's,
quoted and said to be mfw's, never git's. The review screen, the desk's
greeting, the plan and the run list say the landing keeps failing, never that
the work is queued. A refused branch is tried again once the project folder has
changed (no sooner than 15 seconds after the last try), and otherwise every 15
minutes, so it neither repeats events on every tick nor keeps interrupting the
regression sweep with another verification. The note goes once the work lands
or its job ends. A park whose automatic retries ran out ends the note too: the
merge is no longer tried, so the task goes back to the board, and a merge that
stays parked has the parked merge's own note.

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
| The commit and its decision (`commit`, `verified`, `runId`, `by`, `ownerReviewed`, `waitsInReview`) | kept | `by` says how the approval was given; whether a person had to give it (change review mode, `require_review`, the review policy, the approval mode, the reviewer's verdict) is decided before the approval and not read again. `waitsInReview` is set for a pick of an attempt whose task waits in review with no claim: it changes only where the task may wait. The pick is no review, since it shows no checks, so the rule for a landing the owner did not click applies |
| The run, a newer run, the job and approval rows (`handle`) | withdraws | a gone run, a newer one, another verified commit, another attempt of its group picked or landed; the database is the daemon's own |
| The owner's pending decision (`handle`) | waits for the owner | while it is recorded, nothing of the task lands unasked but the work the owner decided on, and after something else ended it, nothing at all: see "An owner's pending decision belongs to the owner". It can only make a landing wait |
| The target branch | kept | in the job; changing the integration branch does not retarget it |
| The merge strategy | fixed in code | a merge commit; on a conflict one rebase, re-checked, one retry |
| The target's tip and the repository's objects (`projectRoot`, `rebaseClone`, `landingRoot`) | live | it is what the commit is merged into; the ref moves by compare-and-swap. The run's recorded base commit and workspace are the host's, written once |
| Red branch, and self-repair (`main_red`, `selfRepairMainRed`) | live | a red branch only pauses. Self-repair, an owner's setting, lets the one repair job through; its approved checks still run |
| The held card's answer for host-executed files | kept | it names the exact content approved, and is used once |
| Paths the environment approval covers (`envProtectedPaths`) | live | decides what is also ask-first; only the owner's environment approval changes it |
| The board's own paths, restored in every merge (`board.yaml` layout) | live | a file of the owner's checkout; it decides what of a branch is discarded, not whether it lands |
| The check sandbox: the approved dev environment and its installed dependencies, the sandbox's probe and attestation, `checkMaxTreeMb`, the check gate | live | these can refuse a check, never pass one that ran and failed. The environment's content needs the owner's approval, and it decides which tools a check finds (R23) |
| Whether the board is believed (`boardTrusted`) | live | stops cancellations read off a card when the board on disk is not believed; a card that does not match there neither cancels nor lands |
| The committer's name, and publishing (`push`) | live | neither decides what lands; publishing happens after, to the approved URL only |
| A card that cannot be read | withdraws | held queued until it has stayed unreadable for `CARD_SETTLE_MS`, then the job is cancelled (`card_unreadable`); never read as no checks or as a deleted task |
| Whose repository a job's run belongs to, and its run folder (`heldElsewhere`, `ownRunPath`) | live | this machine's own records. They can only hold a job (never settled, merged or pushed from a copy) or keep its rebase out of another repository's folder; neither lands anything |
| Landings that keep failing, and the clock they are retried by (`landing_blocked`, `now`) | live | decide only when a job is tried again; the try reads everything above afresh |
| `at`, `bus`, `log`, `ledger`, `onCancelled`, `onMerged`, `onParked`, `onLandedPaths`, `onStranded`, `ownerRequires`, `reclaimTask`, `sendTaskToReady` | none | a time stamp, plumbing and where results go. The board's own rules judge `done` after the landing |

#### The regression sweep and a red branch

The sweep runs on the integration tip what an unattended landing would run now:
the saved checks and the accepted ones (`checks-on-main.ts`, `maintenance.ts`),
and every check the branch is red for, whoever holds it or nobody.

**What ends a red branch.** Two things, and no other:

1. **The sweep sees the failing check pass at the tip of the branch the red is
   about**, the one it went red on. It runs it with the check prefix the owner
   accepted (never accepted: the prefix it went red under), so no other change
   of the settings file makes a check pass. A run that crashed or timed out, one
   that also fails where it last passed, and one the AI's second opinion calls
   flaky are not passes.
2. **The owner's "Stop requiring this check"**, on the red branch's note
   (`tasks.stopRequiring`, owner only; no token, lead or run reaches it).

**A pass is only as good as what the check runs.** Merged work let through a
red branch, its repair, cannot change what the check enters through (the
command's own script, the package's scripts, its Makefile:
`containment/check-gate.ts`), but it can change what those reach: a script they
call, a test, a module, or a file the check reads. Changed so that the check
passes without the code being fixed, the sweep sees a real pass and lifts the
red. The sweep itself pins nothing: it runs the check at the branch's tip,
whatever is there. This follows from the design (a red ends when its check
passes); mfw does not judge whether the code or the check was fixed.

Nothing the lead, a token, a run, the repository or the settings file does ends
it any other way, and neither does archiving, deleting, splitting, merging,
editing or retiring on tasks, an unreadable card or definition, a restart, an
upgrade or what is checked out. Who holds a check decides what is shown, never
whether the branch is red. While it is red, its note is listed with the Stop button: no
dismissal, of the note or of its escalation, old or new, hides it, and every
other hold on merges keeps its note the same way.
`packages/api/test/red-lifecycle.test.ts` tries every lead tool, every route a
token may write through and every step that finishes a run; one added without a
case fails there. The lead may put the failing check on new tasks while the
branch is red without asking: those tasks must pass it like any, it changes
nothing about what lifts the pause, and one stop of the check covers them all.

**The branch is the host's record** (`merge-holds.ts`). A red records the
branch it is about, and the sweep runs what it tracks there, so only a pass on
that branch or the owner's Stop ends it, even after the project's saved branch
changes. Work lands on the branch the project's config saves. With none saved
(a project added in the app), mfw records one at the first start of this
version: the one it last ran or merged work on, else the one checked out. It
uses that at every later start. A start that finds another branch checked out
moves nothing: every merge is held, with a note, until the recorded branch is
checked out again, and only `integrationBranch` in mfw's `config.json` moves
it. While mfw runs, what the owner checks out changes nothing, as before.

- **What "Stop requiring" ends** (`stopped-checks.ts`). The exact command with
  its expected exit code, in every place that has it then: the project's saved
  and accepted checks, every card and floor in any column, every waiting
  approval, every recurring definition and every card that cannot be read. The
  owner is shown the whole command and the full list and count first. No other
  check changes, and nothing is accepted that was not. A card that cannot be
  read and a definition's file are not written: the host keeps that they go
  without it, for the card until a write of its checks through mfw, for a
  definition while its file lists the check as it did then (read-only readings
  never change that).
- **Afterwards the check is new wherever it is written again, and required
  there.** Copies made from the places it was stopped in do not get it back. The
  owner writing or accepting it makes it an ordinary check again. The lead cannot
  add it (refused), a draft expansion is applied without it, and a token cannot
  send checks at all. Anything else that lists it, a card edited by hand or a new
  definition, is held to it; if it then turns the branch red, the note says the
  owner had stopped it.

- **A check mfw has seen pass on the branch** (on a landing's merge commit, or
  in an earlier sweep) and that now fails may be a regression. It is run again at
  the commit where it last passed: failing there too, it is the machine's
  problem. Otherwise the branch goes red and merges pause, as before. A cause is
  named, and self-repair started, only when exactly one merge came after that
  commit. A task is listed as broken only for a check its own landing ran.
  What passed on a merge commit is written down before the branch moves, so a
  landing finished after a crash is seen like any other.
- **After an upgrade** from a version that kept regressions by task, the sweep
  turns each row into the checks it names among what that task is held to
  (`earlier-sweep-records.ts`) and tracks them. A row naming a check it cannot
  find (the task is gone, or the check no longer written anywhere) stays as a
  row and keeps the branch red; the same "Stop requiring" action drops it. A
  check that passes at the last tip the old sweep passed on counts as seen
  passing there. So a red branch stays red, and a regression it had not yet
  noticed is still one.
- **A check never seen passing** is new, or changed. No landed task can be
  responsible, so none is blamed and the branch is not marked red for it. The
  owner gets one note. Every automatic landing still runs a new **project**
  check, so until the branch passes it, a merge lands only if its own result
  does; the note says so, and a mistyped one is removed in the project's
  settings. A landed **task's** new check binds only the tasks and recurring
  definitions that carry it.
- **What is kept about such a check** (`unmet-checks.ts`) is a digest and who
  carried it, not the check. Whether it is still required is read each time it
  is needed: from the saved and accepted project checks, else from everything
  that carries it then (`TaskService.carriedChecks`). That is every task not
  archived, by the landing gate's own union of its card and floor, and every
  recurring definition mfw makes tasks from (`.mfw/lifetime/`, and armed
  `create_task` triggers), for what its next task would be held to. So a
  follow-up, a child, a part of a split or merge, or a definition keeps it
  required after the task it was first seen on is archived or has it retired,
  and the notes, the settings' list and the gate read the same thing. A card
  that cannot be read forgets nothing. Every sweep runs these checks again,
  whoever carries them, until it sees them pass or nothing requires them; a
  task that has not landed adds only that check to the sweep, never its other
  ones. This record gates no merge and starts and stops no work.
- **The task mfw files for them is an ordinary task** (`new-check-task.ts`),
  with self-repair on. **It carries no requirement.** A merge of it must pass
  what any merge must: the project's checks, and any check put on that task
  itself. **It is not held to the landed task's check it was filed for**, and
  neither are tasks split from it, merged out of it, filed under it or found by
  its runs. Whether that check passes is told by the sweep, never by the task
  closing. Its text, written once, names the checks as data and says this. Once
  filed, mfw does not move, close, replace, rewrite or stop it: not when its
  checks pass or are retired, and not when another check fails. When it is open
  and none of its checks is awaited any more, a note says so; an agent may
  still be started on it until someone archives it.
- **The bound.** At most one such task is open. A check is written on one such
  task only, once, while it stays required and unpassed: a merged, closed or
  deleted one is not filed again for it, and the note says that. A check that
  appears while the task is open gets one after it closes.
- **A red branch holds it like all work.** What gets through is one rule
  (`recovery`, `lead/red-hold.ts`), the merge queue's and the notes': the
  recorded repair run, else the work of the one task the break was traced to,
  and nothing with self-repair off or once the failure has stayed for several
  sweeps. It is never what the branch waits for: it is filed only for checks
  with no passing record, and only a check with one can turn the branch red.
- **A red branch and a project check never seen passing** (a typo, say) hold
  merges twice over: every merge has to pass that check, the admitted repair
  too. Taking only it out does not lift the pause; where the red branch admits
  nothing, it lets nothing through either. Stopping only what the branch is red
  for lifts the pause, and every merge still has to pass the new check. Both
  notes name both checks and say which of these holds, read from the live state
  each time (`lead/red-hold.ts`).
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
| Trigger arming | a repository trigger is inert until the owner arms it. The record lives outside every repository, one file per project identity and repository path (never the project's name), and a file stating another is read as unarmed | `packages/daemon/src/triggers/arming.ts`, `packages/daemon/src/project-binding.ts` |
| Project identity | the id comes from a file in the repository, so nothing is granted or owned by the id alone: grants, leases, pools, tokens and RunPod Pods are filed under id and real path. A folder carrying an id the host holds a database for at another path is given an id of its own, which has been granted nothing, only where the host can show it is the newcomer: its database is one the host itself made for that id at another path, or it holds no mfw history. Which of two folders the host saw first proves nothing. Otherwise, or where both paths are one folder, attaching is refused and the folder keeps its id and database. An id only an earlier version attached is nobody's yet: while the folder that version registered last and another configured one both state it, neither is attached, the identity and database of both stay as they are, and Home says which the other folder is. Once the registered one has given the id up, a folder with a database from that version is the project. A folder neither registered last nor configured is not looked for (**open**: where the registered one is a copy and the original is not configured, nothing the machine kept points at the original, so the copy takes the identity and the host's records of it, and nothing says so; [install.md](install.md) says what to do before upgrading). A record naming no path grants nothing and is never used to stop, delete or adopt a Pod | `packages/daemon/src/project-binding.ts`, `packages/daemon/test/project-identity.test.ts`, `shared-identity-upgrade.test.ts`, `packages/daemon/test/runpod-unbound.test.ts` |
| Only the owner says which project a secret grant belongs to | mfw never changes a grant's project id or a path a grant names. `mfw grants regrant` writes one thing: the path of a grant that names none, for a configured repository carrying that id that the host's own ledger knows at that path, after the owner types yes, with the paths looked at again right before the write and a grant that changed meanwhile refused. A grant that matches no attached project (an id and a path, both) is told: by the command, and on the desk of a project with its id, or on every desk where no attached project has it. Both say which grant it is, what stops, and the file the owner edits; they offer no edit that hands it to a project, give no reason, and say to give a secret only to the project meant to hold it, never to a copy. The command prints each id and path as the file writes it, in ASCII with every other character escaped. A desk's note shows them only to know a grant by, says to take no value from it, and keeps its own file name and command as written | `packages/daemon/src/grants-cli.ts`, `stranded-grants.ts`, `host-notes.ts`, `packages/daemon/test/stranded-grants.test.ts` |
| Project database | it belongs to ONE identity and path. The host records, outside every repository, every database it created or took, by the random id it wrote into it. A database that does not carry the current one is moved aside unread, never deleted, and the project starts fresh. A database without an id is taken once, at a path the host knew before databases had ids. Only the owner takes one back (`mfw adopt-database`, at a terminal, with the server stopped); one this host has no record of needs a longer typed answer. Where the host knows the repository's id at another path, adoption gives the repository a new one, after the answer. A database the host has since filed under another binding was copied before that, and is not taken back | `packages/daemon/src/database-binding.ts`, `packages/daemon/test/foreign-database.test.ts`, `adopt-recovery.test.ts` |
| A run that is not this repository's | a database an earlier version let a copy keep still names the original's runs. A run that is not over is held (never watched, finalized, stopped, swept, read or contacted) when it was recorded for another binding, when a folder it records is outside the repository and its own run clones (links followed), or when a live tmux session under its id was started in another folder. A process is signalled only if it carries this run folder's token; one launched before tokens, only where the host's own launch records give this folder, and no other, the id. A launch is refused over another folder's session | `packages/daemon/src/ownership.ts`, `leftover-processes.ts`, `agent-host.ts`, `packages/daemon/test/foreign-runs.test.ts` |
| A held run is never silent | finished work waiting to merge is held only when the host's own records give its run to another repository: a lease under a binding this database had not been through on its way to this one, or a run clone marked for another repository. A machine or clone merely out of reach, and anything the database says of itself, hold no merge. Every held run and held merge is a note on its desk with an action that ends the hold. Every way a merge job ends closes its run. A run still left merging with nothing to merge is closed by the server: as its merge ended, where one did; where none was queued, at the next server start or once it has been merging for five minutes, with a task it still claims handed to review. Where the board's rules refuse a closed run's card its move, the card goes to review, or stays with no claim: the run closes either way. Stop is refused for a run with a merge pending, also one that only looks foreign. A held run is not counted or listed as at work: not on the desk, in the lists of live runs, in the flow tree's live figures, in health (which counts it as held) or in what the lead is given as live. It still keeps its task claim and its place among the desk's runs, histories show the state last recorded, and the lead's reads of them mark it held. A hold ended this way contacts, stops and changes nothing outside the desk | `packages/daemon/src/ownership.ts` (`claimedByAnother`), `merge-queue.ts`, `host-remote-runs.ts`, `packages/daemon/test/held-runs.test.ts`, `packages/api/test/held-run-counts.test.ts`, `merge-job-ends.test.ts` |
| Held runs and the one Codex login | the login is the machine's and a run is one binding's. A held run waits for no login: a step it left waiting puts no login note and is counted in no wait. A wait is not a hold, and nothing that waits is counted as at work. A held run of this desk that the host's record gives the login to says so on its note; closing it does not give the login back, which comes back only once no process of that run is left. A start refused after that raises a note that names the run and `mfw agents status codex`, and says the owner has to end it where this desk knows the run as its own and nothing watches it. A run id says nothing about whose a claim on the login is, since a copied database carries the original's: the host's record of a claim states the desk that made it, and no other desk renews it, takes it or gives it up, before or after the owner closes its own run of that id. A claim that states no desk (an earlier version's) is no desk's to take or give up while it lives. A refused start's note is mfw's own words over the host's record as it stands, and is labelled so; a run id goes into it only in the shape mfw makes. A launch that takes no stored login gives up no claim. A RunPod Pod's cleanup record is filed only against a host lease of the Pod's own project, never one found by run id alone. The login's own cleanup signals only processes that mount the folder this home lent, going by the host's record and nothing a project says, and adopting a database moves neither that record nor a lent login. A grant counts as bringing Codex's own key only where it states this project's id and path, as only such a grant is given to a run | `packages/daemon/src/containment/codex-checkout.ts`, `codex-lane.ts`, `containment/agent-launch.ts`, `resources/runpod-bridge.ts`, `refusal-fix.ts`, `host-remote-runs.ts`, `inbox.ts`, `packages/daemon/test/held-login.test.ts`, `codex-checkout.test.ts`, `agent-launch.test.ts`, `runpod-core-bridge.test.ts`, `codex-wait.test.ts` |
| Host records named by ids from that database | a lease, waiter, Pod lease or SSH reference or folder is used only when the host's record shows it is this binding's. The lead's stored conversation, spend charges, project budget windows and budget holds are filed under the binding, so an id shared with another database reaches nothing of it. A raise also lifts the budget hold an earlier version filed under the desk's name. Left open: provider rate-limit reports are as before, and reopen-command approvals are still keyed by repository path, so a different repository put at that path inherits those whose task id and definition match | `project-dispatch-admission.ts`, `ssh-execution-target.ts`, `runpod-execution-target.ts`, `containment/brain-transcript.ts`, `resources/budget-windows.ts`, `packages/daemon/test/binding-lookups.test.ts` |
| Some links in a repository | at attach, mfw refuses `.mfw` unless it is a real folder, a link in the folders it keeps its own files in there (`state`, `locks`, `backups`, `.board` at any depth; the direct entries of `runs`, `brain` and `set-aside`), a committed `config.yaml`, `AGENTS.md`, `lifetime` or `triggers` entry that links out of the repository, and a link out of the board folder at `board.yaml`, `tasks`, `adrs` or an entry directly in `tasks/`. The `.mfw` check runs again before a database is moved or adopted and before run folders or backups are pruned; the board check does not run again. After attach, every use of a path of the repository's is checked again by the guard (boundary 11); what that cannot do is R31. A swap made between a check and the move by a program running as the owner outside the sandbox is not defended against | `packages/daemon/src/ownership.ts`, `packages/daemon/test/state-folder.test.ts` |
| New ways to act | a scan of the daemon, board, core, database and API sources lists, by file, signals, deletes and moves, writes and copies, tmux sessions by name, `ssh` command lines, pushes, reads of a run's stored folder past the registry, and the ownership checks themselves. A new call of those kinds, one aimed at something else, or a check that is gone fails until someone records whose it is. It reads text: it does not see a call under another name or through an object, anything inside a shell or remote script, file reads, `mkdir`, `chmod`, writes through an open handle, git commands other than a push, a target spelled the same whose value changed, or the web app, CLI and tools sources, and it cannot tell whether a recorded reason is true | `packages/daemon/test/ownership-guards.test.ts` |
| Execution pin | an armed command is tied to its commit's whole tree and runs from a sealed checkout. A path it names that goes through `/proc` or `/dev/fd`, or goes up (`..`) from a link, is not pinned: the program run could reach another file than the one mfw read. A file outside the repository is followed one name at a time, and a path longer than any system call takes is not pinned. A pin made before this reading is read again: one that holds less than the command runs disarms its trigger, once, saying why | `packages/daemon/src/containment/exec-pin.ts`, `packages/daemon/src/triggers/script-action.ts`, `packages/daemon/test/exec-pin-links.test.ts`, `packages/daemon/test/approval-upgrade.test.ts` |

**What the host reads back before it deletes, moves or signals.** No sandbox can
write these records; the checks are against damage and hand edits. Each is
believed only in the shape mfw writes, or nothing is touched. This list is from
reading every delete, move and signal in the daemon once; no test keeps it
complete.

| Record | What it names | What is accepted | Code |
| --- | --- | --- | --- |
| Codex lane record | processes to end, the folder the login leaves and that is deleted, where a bad entry is moved | every field as written; the folder only as this home's `checkout/<uuid>/root`, under any spelling that leads to this home; the id only a uuid ([agent-config.md](agent-config.md#how-the-loan-is-kept-safe)) | `codex-checkout.ts` |
| Egress proxy config | the socket folder it deletes, the index and counters it writes over | the socket and index named for that run and that home, the counters beside the config | `egress-run.ts` |
| Egress index | a proxy to end | a pid with its start time; never pid 1 or mfw itself. The folder deleted comes from the file's name | `egress-run.ts` |
| Remote runtime's pid | a process group to end | a pid above 1 whose recorded start time no live process contradicts; else no signal, and no kill is recorded | `runpod-remote-runtime.ts` |
| Kept dependencies | paths copied into a clone, deleted there if the copy fails | plain paths below the tree | `dev-env-deps.ts` |
| Run rows (database) | a run's folder that cleanup deletes; a parent's report that a continuation deletes | a run id; a folder proven this project's clone | `maintenance.ts`, `run-engine.ts` |

**The agents' own config** ([agent-config.md](agent-config.md)). Nothing one run
writes into it may change what a later run executes or is instructed by. A
project's own files in a work tree are outside it: landing a change to
`.claude/`, `.codex/`, `.mcp.json`, `CLAUDE.md` or `AGENTS.md` takes the
ask-first gate above, and runs that continue or review the same work see it
before that ([agent-config.md](agent-config.md#a-swapped-login)).

| Control | Mechanism | Code |
| --- | --- | --- |
| Not your config | `~/.claude`, `~/.claude.json` and `~/.codex` are never mounted; the compiler refuses a bind that reaches them, from a profile or from the toolchain | `packages/daemon/src/containment/compile-bwrap.ts` |
| Per-run config | settings, instructions, skills and plugins are read-only, with an empty stand-in for any missing one; the rest is new each launch; only a run's transcripts (for Codex also its databases and writer locks) carry over, to that run alone | `packages/daemon/src/containment/fleet-config.ts` |
| Shared login | every config dir is private to its launch. The only shared writable place is Claude's login directory. Codex's `auth.json` is lent to one run at a time: moved into its config dir, and back once no process of the run is left; a stored API key is mounted read-only. No other part of the agent area can be bound writable, and the template update's own sign-in can never be mounted | `compile-bwrap.ts`, `codex-checkout.ts` |
| Account pin | a run with a login gets a read-only managed policy naming the account it must belong to; the CLI's own check is meant to refuse a login a run swapped in. Required for Claude; for Codex only when the owner gives the workspace id. Read in the binaries and vendor docs, not seen from a real CLI; what it leaves open is R28 and R29 | `fleet-pin.ts`, `profile.ts` |
| Host access | the host resolves every name in a directory a run can write inside the open directory, following no link, and runs no CLI on such a file | `pinned-fs.ts` |
| Template changes | made with a sign-in no run sees, on a copy; shown file by file with hashes, executable content marked, and applied only on the owner's yes | `fleet-cli.ts`, `fleet-template.ts` |
| Probe | a real write on every read-only entry must fail, and the writable mounts must be exactly the expected ones | `probe-child.ts`, `probe-evaluate.ts` |
| Audit | the login directory is checked by metadata before and after each launch against exact names and types; anything else blocks new launches until the owner clears it | `fleet-config.ts` |
| Descriptors | what a sandbox mounts is held on descriptor numbers above the child's range, so a spawn cannot swap one mount source for another | `fd-lift.ts`, `launch-sandbox.ts` |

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
| `verification_change` | the task is the owner's (unless all the patch does is add commands the owner approved for reuse), or the patch adds a command that is not in an accepted check, not on the edited task and not approved for reuse | decides, tells | asks first |
| `checks_after_run` | any change of the checks, the removal of one or all included, while the task is not done or archived and has a task run that is live or was verified | **asks first** | **asks first** |

`checks_after_run` does not depend on who wrote the task or what the turn read:
once there is work, what judges it is the owner's call. The owner approving that
card applies the change as the lead's: it still does not let the work already
verified merge without a person (see "What an approval to merge guarantees").

#### Commands the lead may reuse

A held call shows each command it would put on a task that is not known yet,
whole, every character that is not plain ASCII named by its code, with the exit
code it expects. The owner's yes records each exact string **with that exit
code**, in the same transaction that moves the card, in the project's database
in the daemon's folder (`lead-commands.ts`): no card, agent or repository
content can write it. From then on the identical command, byte for byte and
expecting the same exit code, is not asked about again, and every other held
call that waited only for those is answered by the same yes. The same command
expected to end otherwise is another check. A command too long to show whole is
shown cut, how much is left out is said outside it, and it is not recorded. A
call held before commands were kept with it gets its list at the next start, by
the same rule. The owner sees the records in the project's settings and takes
any back (`settings.withdrawLeadCommand`, owner only).

This is not what makes a command **known**: a command in a check the owner
accepted, or already on the edited task, is known whatever exit code a call
names, as before.

A record means only that the lead may use the command. It adds no required
check, accepts nothing for automatic merging and moves no floor: only the rule
for the lead's own calls reads it.

**After an upgrade** from a version that kept no such records, the commands on
the cards the project already had are listed once, where the owner accepts the
project's checks, and that one answer can record them (**Accept these checks,
and let the lead reuse these commands**, or **Accept the checks only**). The
list is taken at the first reading of the board, only for a project whose checks
were never accepted, and is never added to: a card that arrives later is not on
it. The accept names a hash of everything shown and, to approve any command,
the digest of the listed commands; there is no default, so a call that does not
say, from an older open tab or a script, is refused. Who a card says wrote it is
never read, so read the list: a command an agent put on a card is on it too.
Adding a project in the app lists nothing. If the checks were accepted by saving
them in the settings instead, the list stays on the same panel until answered.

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
| Read, not evaluated, on the host | the host reads the files' blobs from the primary's object store. Symlinked or submodule environment files are refused, and so is one that the sandbox would reach through a linked folder. A file the evaluation watched, or a root environment file names, that is reached through a link of the commit is recorded as the file it is. Once a word or a link has left the commit's tree in the sandbox it is followed no further: a `..` after that, or a way back through `/proc` or `/dev/fd`, leaves nothing that can be approved, and the owner is told which and how to write it. What such a way reaches by itself (a link inside a system or store path, or one the evaluation makes as it runs) is not followed. An approval made before this that covers less than is evaluated at its commit is asked for again, once, saying why, and what it missed is ask-first at a merge meanwhile | `packages/daemon/src/containment/dev-env-sources.ts`, `packages/daemon/src/containment/dev-env-trust.ts`, `packages/daemon/test/dev-env-links.test.ts`, `packages/daemon/test/approval-upgrade.test.ts` |
| The same launch chain | `env-build` and `env-install` roles go through profile, compile, probe, attestation and the single-use gate. Their ceilings forbid agent config, credentials and a writable gitdir; only `env-build` may reach the nix daemon | `packages/daemon/src/containment/dev-env-build.ts`, `profile.ts`, `role-profiles.ts` |
| Disposable clone, private home | the approved commit alone (no history), deleted afterwards. `direnv allow` and `mise trust` write the sandbox's tmpfs home, never the host's | `packages/daemon/src/containment/dev-env-build.ts` |
| Egress allowlist | the per-run proxy with exact `host:port` lists derived from what the fixtures contacted: flake inputs and mise for an evaluation, the registries for an install. Refused hosts are recorded host-side | `packages/daemon/src/containment/dev-env-egress.ts` |
| Untrusted nix client | the evaluation is refused when the daemon trusts the user, or does not say, checked on the host before anything runs and again in the sandbox before the first project file is read | `packages/daemon/src/containment/dev-env-build.ts` |
| Bounds | a wall-clock deadline, the role's task and memory limits, and polled size caps on the tree, the data directory and the outbox | `packages/daemon/src/containment/dev-env-build.ts`, `check-tree-cap.ts` |
| The result is data | each tool's JSON export is parsed, never a script. Loader and runtime names are dropped, values are capped, and `PATH` keeps only the environment's store closure, its data and the run's tree. The profile schema checks it again at every launch | `packages/daemon/src/containment/dev-env-capture.ts`, `dev-env-rules.ts`, `profile.ts` |
| Read-only in runs | the store closure and the environment's data are bound read-only, path by path; the rest of the store stays hidden | `packages/daemon/src/containment/compile-bwrap.ts` |
| Changes are ask-first | a merge that changes an environment definition file, `flake.lock`, `devenv.lock`, or a file the approval covers (a sourced file) waits on a card, and then the approval no longer covers the base. Package lockfiles are notify-after | `packages/daemon/src/merge-gate.ts`, `packages/daemon/src/brain-runtime/decision-rights.ts` |

### 11. Repository content and the host's file access

What a repository carries (a commit, a pull, a copy) must not make the server or
`mfw board` read, write or delete outside the folder that content belongs to. The
roots are the project's repository, its `.mfw/`, and the board folder. The board
folder may be anywhere the owner puts it with `boardRoot` in mfw's own config
(or `--config` and `MFW_BOARD` for `mfw board`); nothing in a repository can name a
place outside. These checks open files through `/proc`, so they need Linux.

| Control | Mechanism | Code |
| --- | --- | --- |
| Checked where used | board documents, task specs and attachments, templates, ADRs, documentation folders, trigger and lifetime definitions, and mfw's state files are reached through one guard. It opens each folder from the one before it, so the kernel follows no link while a file is read or changed. A link is followed only after the place it leads is found to be inside the root, and the walk then starts again from the root. A pull that puts a link in place of a folder takes effect on the next use | `packages/board-core/src/confined.ts` |
| Paths in `board.yaml` | `dir`, `primary`, `siblings`, `ownership.exemptions` and coverage tables must be relative, without `..`, and stay out of `.git` and `.mfw`; `id.sequence` and a document's `id:` must be plain file names. A board that breaks this does not load (a document with such an `id:` is reported as malformed) | `packages/board-core/src/paths.ts`, `packages/board-core/src/ids.ts` |
| Links on a board | a link that ends inside the board folder works. One that leaves it, or reaches `.git` or `.mfw`, is refused with the fix. A task's `spec.md` and `files/` must stay inside the task's own folder, and a template inside `templates/`, because they reach prompts and are served over HTTP | `packages/daemon/src/tasks/extras.ts`, `packages/daemon/src/task-service.ts` |
| mfw's state | no link at all under `.mfw/` (or, for `mfw board` alone, under the board's `.board/`, `locks/` and `state/`), lock files included. `.mfw/triggers`, `lifetime`, `AGENTS.md` and `config.yaml` are committed files: they may link within the repository, not into `.git` or the rest of `.mfw`. The database and its journals are checked before each new connection, and a run's folder each time it is named. The rule is for what a repository can shape: the host's own home (`MFW_HOME`) is the owner's, through their own links too, even when it is named `.mfw` | `packages/board-core/src/confined.ts`, `packages/db/src/client.ts`, `packages/daemon/src/run-registry.ts` |
| Where the board folder is | judged at attach, or when `mfw board` is given `--config` or `MFW_BOARD`, and then held to. For the server, inside the code repository it must resolve inside it. Elsewhere, and for the CLI, a link that a git repository carries may not take it out of that repository, however the link is reached; your own uncommitted links may. A link git cannot vouch for, also when it reports an error and exits 0 (it does when a folded folder's tree is missing), may not lead out. At attach the server audits the repository git would take from a separate board folder as it does the project's (4a), and refuses with the reason. A repository further up that only holds a link on the way is not audited: the only git run in it is this check, with no transport and no fetch. Every later command in the board repository goes through the runner, which audits that repository each time and refuses it, so such a board is not committed (`packages/daemon/test/board-repo-config.test.ts`). A link that appears on the way later is refused. `mfw board` does not judge a board it finds by searching upward from where you are: after a `cd` through a committed link into another board's folder, every command, `delete` included, acts on that board. Accepted, because judging the path the shell took would also refuse a boards repository whose own committed link leads to its code | `packages/board-core/src/board-folder.ts`, `packages/daemon/src/project-boundaries.ts` |
| `mfw board check` roots | a `roots` entry in `board.yaml` is read inside the git work tree the board is in (or the board folder). Elsewhere only where the owner recorded it, with `mfw board roots set`, for that board file's real path and that root name, in a file in their mfw home that is refused inside any repository, and only while `board.yaml` says what it said then. `--root` and `MFW_BOARD_ROOT_<NAME>` are for one run: neither is applied to a folder recorded for another board that this board does not use, and the variable only to a folder this board uses, or where `MFW_BOARD` names the board and nothing is recorded for the root. A root `board.yaml` names is followed one name at a time: through `/proc` or `/dev/fd`, or by a name with a backslash or that is no text, it is not read (name the real folder, record it, or pass `--root`). A scan follows no link. A listing that git could not give whole, because it failed, reported an error or said it could not open a folder, fails the check instead of passing it on fewer files. Its git listing, and the link check above, take no repository that ordinary files make and none the folder is not shown to own (4a), turn off the settings that run a program while git reads, and allow no transport and no lazy fetch. Tests show that a file watcher the config names does not run, nor, in a config that claims a partial clone with an object missing, the program it names for the fetch in each of four ways (`remote.origin.uploadpack`, `core.sshCommand`, an `ext::` address, `core.gitProxy`), where git left to itself runs it. That is what was tested, with git 2.56.0: it is not a sandbox for git, and a setting or version the tests do not cover could still run a program. Somebody who can write a repository's `.git/config` should be taken to be able to run code when you use git there yourself, `--commit` and `--push` in the repository they commit in included (4b). Committed files are enough too where a setting of your own names a program by a relative path (R32) | `packages/board-core/src/checks.ts`, `packages/board/src/owner-roots.ts`, `packages/board-core/src/scan.ts`, `packages/board-core/test/quiet-git.test.ts` |
| Links in viewers and docs | the file, repository and docs viewers read through the same guard as the board, which follows a link one name at a time: one through `/proc` or `/dev/fd`, or to a name that is no text, is refused with the fix, and a backslash is a letter of a name | `packages/board-core/src/confined.ts`, `packages/daemon/test/viewer-links.test.ts` |
| Repository viewer | a worktree is shown only when its `.git` leads back to this repository and the repository's record names it, so a copied repository shows nothing of the original's | `packages/daemon/src/repo-view.ts` |
| Branch names | an integration branch that git would read as an option is refused at attach | `packages/daemon/src/boot.ts` |
| Never silent | every path the guard refuses in a running server is listed across the top of the app, on its own desk, with mfw's fix and what it does instead, until it is no longer refused: a template held back, a document or definition left out, an exclude rule not written | `packages/daemon/src/desk-notices.ts` |
| What a refusal says | a fixed sentence chosen by two typed codes. The paths, link targets and branch names it is about are separate values, each shown inside a quote frame it cannot close, in the web app, the API and the CLI | `packages/board-core/src/refusal-text.ts`, `packages/daemon/src/refusal-view.ts` |

A test fails when one of the files that handle these paths opens something with
`node:fs`, a shell or an older helper more often than was reviewed, or when a new
host file that names `.mfw` uses `node:fs`
(`packages/daemon/test/path-containment-scan.test.ts`). It reads text, not what a
path holds; the older host files it lists as not covered are not checked. What
the path checks cannot do is R31.

## Attacker models

### A hostile agent, or prompt injection in repository content

**Goal:** escape, steal credentials, persist, or land malicious code.

- **Stopped:** reading the home directory or `$MFW_HOME`, writing to the primary
  repository, reaching host sockets, planting git config or hooks that the host's
  git reads (through the run's clone, or as files a merge makes into a repository,
  4a), forging a passing check, and forging "verified" in the UI. Not covered:
  what your own global git settings point into the work tree (R32).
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
- **Agent CLI login:** see R2 and R16. Revoke the session with the vendor, then
  `mfw agents login <cli>`.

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

While `config.json` cannot be read, no start is allowed, and what is already
live goes on being counted against the limits as the file last gave them.

**A Pod is not deleted while a run's result may be only on it.** The RunPod
account records this before the remote agent is started, and ends it only when
the whole result has been downloaded to this machine, or the start is known to
have failed there. A download counts, for a Pod as for an SSH host, only once it
reads whole, its digests hold and it is the one the remote side named; until
then the remote copy is kept. Every delete mfw makes goes through that record: a run's own
teardown, stopped and orphaned Pods, runs and projects that are gone, the
runtime, spend, price and Pod caps, and your own cleanup in mfw. Where the
account has no record (a lease from before it kept one), the project's records
are asked, and their yes is written down. A run that waits for you (another
folder's, or one that ended unconfirmed) counts as holding a result. A Pod whose
project cannot attach is not deleted by anything automatic; only your own
confirmed cleanup removes it, and only where the account records no result.

So **a limit no longer caps what a Pod can cost.** When a Pod that holds a
result is past its runtime or spend limit, or a cap or a lowered price no longer
allows it, mfw asks the run to stop, whatever it can see of the run, and asks
again every minute. While it cannot reach a Pod it asks RunPod after it each
second at first and then ever less often, at most every 15 s. A stop that
arrives is followed by bringing the result back and deleting the Pod. A Pod mfw
cannot reach cannot be stopped or collected this way: it stays, and **bills until
you delete it at RunPod, past `maxRunSpend` too, and deleting it there destroys
whatever has not come back**, with the hard caps not enforced against it. The old
behaviour, deleting it at its limit, is gone with the only copy of the work it
would have destroyed. Its note becomes critical, and asks you to act, once mfw
has watched it past a limit for 15 minutes without the result coming back. That
time is on record, so restarting the server does not start it over, and each look
adds at most five minutes of the time since the one before, so a sleeping host or
a stopped server adds little. The note says mfw got nowhere only after the server
that is running has itself been asking the run to stop that long, counted between
its own requests in the same way.

A held Pod that a listing leaves out is not counted as free. Until it is taken as
gone, it counts at its last listed price when mfw decides whether to rent another
Pod, and in the hourly sums, and the pages mark that price as the last listed
one. Every listing that shows a Pod on record saves its price, whatever is then
done with the Pod, so it is what the latest listing to show it said. Where that
listing gave no price, or with RunPod turned off, they say unknown. No other Pod
is deleted on its account: where only it puts the account over a cap, dispatch
closes and the desk says why.

A price of 0 is no price: the pages say unknown, and no Pod is rented while a
listed one shows it. While a listing gives no price above 0, the spend ledger and
a held Pod's own spend limit go on at mfw's estimate: the last price above 0 any
listing showed of that Pod, or, for a Pod never priced, the most its run may pay
an hour. The ledger books it in rows of its own (source `runpod_estimate`),
which every `runpod:` budget counts and which are never added to what was
measured: every figure that holds some, in a spending note, a meter, a page, a
refusal or what the lead is told, gives it apart as mfw's estimate, with the
reason. A spending note and the spending page also say between which times of a
rental the estimate was charged, as recorded at each charge, and whether that
starts before the budget's period; where that is not recorded for all of it, a
detached desk's share included, they say nothing about its time. Neither gives a
cause mfw did not see. A held Pod's run is asked to stop on it, and its note says
the figure is an estimate; no Pod is deleted on it.

**What you are told** is worked out each time from what is true then: the latest
listing of the account, what the run's project says at that moment, and the
limits as they stand (`packages/daemon/src/runpod-held.ts`). No reason is stored,
so none outlives what caused it. It is said on the project's desk, on Home and
on the RunPod page, also when no desk can open, when RunPod is turned off in the
configuration, and for a Pod of another RunPod account kept under the same mfw
home. The RunPod page offers no delete for any Pod a result may be on, a healthy
run's included. Advice to delete or remove a Pod, and a command that deletes one,
say what that destroys: the judge's own sentences are checked over every case,
and every other sentence that a test finds in the source, the scripts and these
documents is listed and checked. It finds them by their words, such as delete,
terminate, remove or destroy said of a Pod or its billing, so it does not catch
one worded some other way
(`apps/start/src/server/pod-delete-words.test.ts`). Text saved with a run says
what happened and gives no advice. A listing that leaves a held Pod out
concludes nothing: mfw takes it as gone only when listings that miss it, one
after another, cover ten minutes, each adding at most five, so a sleeping host or
a stopped server adds little; any listing that shows it, for whatever reason,
starts the count over. Its SSH key is never removed while its result is held, and
a Pod that is listed again is taken back. Only the result is covered: what the
collection leaves out (ignored files, logs on the Pod) goes with the Pod, and a
Pod RunPod stops has already lost what was not on a volume.

**The RunPod account's hard caps can cost you a healthy Pod.** mfw deletes only
Pods it may delete. If another owner's Pods (ones mfw leaves alone, for example
because no attached project owns them or their price is not mfw's to act on) put
the account over its Pod count or hourly price, mfw deletes its own newest Pod
that holds no result, even one that is working, until the account is within the
caps or none of those are left. The desk then says which Pod it deleted, when,
and why, for seven days or until you dismiss the note; it does the same for
every other delete mfw makes outside a run's own end and your own cleanup, which
the run's record and your click already say. If the caps still cannot be met,
the desk says they are not being enforced. Where Pods mfw keeps for a result hold
the account over a cap, the desk also says how many Pods in RunPod's latest
listing mfw has no record of renting, which count toward the caps too. It is a
count and no more, worked out when the note is shown and left out after a failed
listing. The desk never says that removing a Pod would bring the account within a
cap: what a listing leaves out, and what a Pod costs, can be other than it shows.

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
recorded hourly price times its age: an estimate, not an invoice), with
`runpod_estimate` for what is charged while no price is listed, as described for
RunPod above. Nothing writes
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
| R2 | **The fleet login is readable by agents.** A run needs its CLI's token and can use it against allowed hosts | Vendor account use or theft of that login | The egress allowlist is the control. A login of the agents' own, which you can revoke |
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
| R16 | **A hostile run can change the shared login.** It needs write access so a refreshed token is kept. It can corrupt, remove or replace it, and mfw never reads the file | Later runs stop until you log in again | Dedicated login, metadata audit, the account pin (R28, R29), logging in again and revoking the old session |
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
| R28 | **A swapped Claude login can still reach runs.** A live run takes up the new token, and fetches that account's managed settings again every hour (whether it also does so at once is not established). The post-fetch filter that compares them with the pin lets them through when it cannot judge the token; the signature filter acts only on signed answers. A starting run fetches too, and starts `SessionStart` hooks just before its startup check ends | A live run's remaining prompts may go to another account. That account's hooks, environment or helpers could reach a run if the filters fail; whether an attacker can make them fail is unknown | Later runs are refused by the startup check. Both filters are on by default, and runs fetch no vendor feature flags that could turn them off; **whether a project's own settings can turn flags back on is unknown.** An API key leaves no login to swap. Run length is not a limit on this: the 45-minute default wall limit is not enforced for Claude logins (a project can raise it or turn it off, and time held at a spending pause is not counted). All of it read in the binary, none seen from the real CLI ([agent-config.md](agent-config.md#a-swapped-login)) |
| R29 | **A swapped Codex login is not stopped without a workspace pin**, and whether the pin holds against a forged `auth.json` is unknown | A later Codex run could send its work under another account and load that workspace's managed config | `mfw agents pin codex`, or an API key, which shares no login at all. `status` and the doctor warn that there is no pin. `status` also shows a **hint**, not detection, when the lent file came back changed: a genuine refresh looks the same ([agent-config.md](agent-config.md#how-the-loan-is-kept-safe)) |
| R30 | **The agent config layouts are only partly checked against the real CLIs**: sign-ins and one prompt each. Not a token refresh, the account pin or the lent Codex login | Runs may fail on a login refresh or on a read-only tree | Every unknown path is named; a login that cannot be used fails closed |
| R31 | **The repository path checks have limits** (boundary 11). A program that can already write outside a root could move a folder mfw holds open out of it. Hard links and mounts are not detected. A path handed to another program (git, tmux, a sandbox bind, SQLite) is checked, then opened a moment later; so are the host's writes into a run folder, and a driver already running keeps its folder's path. | A program that can already write outside the repository can reach what these checks otherwise refuse | None of this needs less than local write access outside the repository |
| R32 | **Your own git settings can run a file a repository brought.** Where your config names a program by a relative path (`core.hooksPath = .githooks`, a filter, `core.sshCommand` or a credential helper such as `./tool.sh`), git runs the file found there. Shown with `mfw board done --commit --push` on a clone for each of these four; with no such setting nothing from the clone ran. The server's git keeps your global config too: it sets hooks off, so of these a filter is what its work in the primary can reach, with `.gitattributes` choosing it (a run may not change that file). Your own git and tools (a shell prompt, an IDE) also take a folder that ordinary files make a repository unless you set `safe.bareRepository=explicit` yourself | A cloned or merged file runs with your rights | Use absolute paths in your git settings, and set `safe.bareRepository=explicit` in your global config. A run's change to a folder that makes a repository asks first (4a) |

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
