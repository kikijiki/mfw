# Agent config: what a run can read, write and leave behind

mfw's agents never use your own `~/.claude`, `~/.claude.json` or `~/.codex`. No
sandbox mounts them, and the compiler refuses any bind that reaches them.

The rule the layout serves: **nothing one run writes may change what a later run
executes or is instructed by.** For the agents' own config files the layout
enforces it. It does not cover a project's files in a work tree, which are
repository content ("A project's own settings", below). For a login a run swaps
for another account's it rests on the vendor's own checks, with the gaps listed
under "A swapped login". The source of truth is the `fleet` section of each
harness manifest (`packages/plugin-api/src/harness-builtins.ts`), held to a
ceiling per CLI (`FLEET_RULES` in `harness-registry.ts`). The generated lists are
in [harness-matrix.md](harness-matrix.md). A layout's version is a hash of its
whole manifest section, so no change to it can go unversioned.

## Signing in

```sh
mfw agents login claude     # runs claude; type /login, then /exit
mfw agents login codex      # runs codex login
mfw agents refresh claude   # optional: update the template's skills and plugins
mfw agents migrate          # move logins an earlier mfw kept, instead of logging in again
mfw agents pin claude       # the account a run's login must belong to (see "A swapped login")
mfw agents pin codex <id>   # the same for codex: your ChatGPT workspace id; `none` removes it
mfw agents status           # what is there, and what blocks new agents
```

`login` and `refresh` run the vendor's CLI on the host, outside any sandbox, so
they need you at a terminal. They get a short allow-list of your environment:
nothing from a surrounding agent session, and no API key. A run that uses an API
key needs no login and is given none.

`login` signs in into a new directory that nothing else uses, then moves only the
login file into place, by name. For Claude it also keeps the account ids from the
new `.claude.json` (the same allow-list as below) and **pins the organisation**
that sign-in recorded. For Codex it asks the CLI what kind of login it just made,
which sets the one-run limit, and removes any earlier workspace pin.

`migrate` moves `agents/<cli>/.credentials.json` and `agents/codex/auth.json` to
where they are now, after asking you. It moves them by name, sets mode `0600`
and never opens them for reading. It refuses a link, a hard link or anything but
a plain file, and never overwrites a login. `login` offers the same move first,
and `status` and `mfw doctor` point at it.

mfw checks a login by its metadata: a regular file, yours, mode `0600`, one name,
not empty, at most 64 KiB. It never reads it. A run that can write the login can
also change its mode, so mfw puts the mode of a plain, singly named login file
(and of `login/`) back before a launch and after one, and says that it did.
A Claude login also needs its account pin.

## The directories

Under `$MFW_HOME/agents/<cli>/`:

| Directory | Who writes it | What a run gets |
| --- | --- | --- |
| `template/` | you, `login` (account ids) and `refresh` (after you agree) | single entries, read-only; an empty stand-in for each one it lacks; a copy of a few caches |
| `login/` | `login`, `migrate`, and the CLI inside a run when it saves its login | Claude: the directory. Codex: nothing (the file is lent) |
| `checkout/<id>/root/` (Codex) | the run that is lent the login | its own config dir |
| `refresh/` | `refresh` only | **nothing. No sandbox can mount it.** |

Every run's config directory is its own. A name a run creates there reaches no
other run, whether or not mfw has heard of the name.

## Claude

Claude 2.1.332 reads `CLAUDE_SECURESTORAGE_CONFIG_DIR`, which moves
`.credentials.json` and its locks into a directory of their own. This was found
by reading the binary, **not by running it**.

| Path in the sandbox | Access | Source |
| --- | --- | --- |
| `/fleet-login/claude/` | read-write, **shared** | `login/`: the login, its temporary files and locks |
| `/fleet-login/` | read-write, private tmpfs | holds the second lock Claude makes beside that directory |
| `/etc/claude-code/` | read-only | `managed-settings.json`, made by the host: the account pin |
| `/fleet/claude/` (`CLAUDE_CONFIG_DIR`) | read-write, **this launch only** | a new directory every launch |
| `settings.json`, `settings.local.json`, `CLAUDE.md`, `agents/`, `commands/`, `hooks/`, `output-styles/`, `plugins/`, `rules/`, `skills/` | read-only | `template/`, or an empty stand-in |
| `.claude.json` | this launch only | generated from allow-listed keys |
| `plugins/store/`, `cache/` | this launch only | a copy of the template's, without links or execute bits |
| `backups/`, `sessions/`, `history.jsonl`, `todos/` and other state | this launch only | empty |
| `projects/` | **this run only**, kept across its launches | only `*.jsonl` files survive a relaunch |

`.claude.json` keeps `hasCompletedOnboarding`, `userID`, `anonymousId`,
`installMethod`, `lastOnboardingVersion` and, under `oauthAccount`, the account
and organisation ids. Each must be a boolean or a short identifier without
spaces. MCP servers, project trust, approved tools, environment, hooks, key
helpers and API keys are left out. A run's own copy is deleted and never read
back.

## Codex

Codex has no setting that moves `auth.json`, and **the real CLI saves it by
rename** (seen in a sign-in; the other names it made were `.auth-<6 characters>`,
`auth.json.lock` and `auth.lock`). A rename onto a mounted file fails with
`EBUSY`, so a single-file mount can never keep a refreshed login.

**So one run at a time is lent the file.** The host renames `auth.json` from
`login/` into the run's own config dir, `checkout/<id>/root/`. Codex renames and
rewrites it there as it likes. When the sandbox has exited the host renames it
back. It is never opened or copied, and there is only ever one of it.

| Path in `/fleet/codex/` (`CODEX_HOME`) | Access |
| --- | --- |
| `auth.json` | **lent**: the one stored file, moved in before the launch and back after it |
| `auth.json.lock`, `auth.lock`, `.auth-*` | this launch only, made by the CLI |
| `config.toml`, `hooks.json`, `AGENTS.md`, `AGENTS.override.md`, `.env`, `environments.toml`, `instructions.md`, `managed_config.toml`, `agents/`, `plugins/`, `prompts/`, `rules/`, `skills/` | read-only, from `template/` or a stand-in |
| `.sandbox_migration`, `installation_id`, `models_cache.json` | this launch only, copied from the template |
| `cloud-config-bundle-cache.json`, `<name>.config.toml`, `.tmp/`, `memories/`, `history.jsonl` and other state | this launch only, empty |
| `sessions/`, `sqlite/` (`CODEX_SQLITE_HOME`), `thread-writer-locks/` | **this run only**, kept as one unit across its launches |
| any other name | this launch only; reported by name, then deleted |

`/etc/codex/` holds the workspace pin, read-only, when you set one. Without
`template/config.toml`, the stand-in turns telemetry, update checks and remote
plugins off.

### How the loan is kept safe

- **Holding the file is the lock.** A host record
  (`agents-state/fleet/codex.checkout.json`) is created and flushed to disk
  **before** the file moves and removed after it is back. Every change to it is
  made under a kernel file lock, so of many processes exactly one gets the login.
- **Moved back only when the run is dead.** The host waits until no process has
  the lent directory mounted (`/proc/<pid>/mountinfo`), kills any that stays,
  and only then touches the file. A process gives up its files before its mounts.
  The list covers the processes the host's user can look at.
- **Checked on the way back**, without following a link: a plain file of yours,
  one name, not empty, at most 64 KiB; the mode is put back to `0600`. Anything
  else is set aside under `agents/codex/set-aside/`, new Codex agents are
  blocked, and the message names the path. A login that is simply gone is
  reported as "sign in again". Two copies are never kept.
- **"The login file changed" is a hint, never detection.** Once the file has
  moved, mfw notes its inode, size, modification time and **change time**, and on
  its return says so when any differs (`mfw agents status` shows the note). A run
  can set the modification time back, so an overwrite in place can leave the
  first three as they were; it cannot set the change time. **A genuine token
  refresh changes them too** (codex saves by rename: a new file), and so does
  anything that only touches the file, such as a `chmod`. So the note cannot tell
  a refresh from a swapped login, its absence is not proof that nothing changed
  (mfw does not claim that every filesystem times every kind of write), and
  mfw acts on neither. Not verified: how often the real codex rewrites or touches
  the file.
- **A run's modes cost nothing.** The run owns its config directory and may take
  your own access to it away. The host puts the directory's mode back before it
  looks, treats "cannot look" as an error and never as "gone", and removes what
  is left whatever modes are on it, without following a link. A leftover that
  still cannot be deleted is named, and never keeps the lane.
- **A crash is repaired.** If the launcher or the daemon dies, the next look
  returns the login, but not while any process of that run is alive. A look is
  a daemon start, `mfw agents status codex`, the next launch, and every time
  anything asks whether it must wait for the login. The lent directory is
  outside every run's workspace, so no cleanup can delete a login with it.
- **What a finished run left behind is ended.** A process that still has the lent
  directory once its holder is done with it belongs to a run nothing supervises
  any more, so a look sends it `SIGKILL`: at once when the holder gave the login
  up (its release already tried), and after 30 seconds when the holder died
  without a word, to let the sandbox go by itself. A live holder's processes are
  never touched, and a holder seen alive again starts that count over. This is
  why `mfw agents status codex` can end a process.
- **Only this loan's processes, checked right before the signal.** The lent
  directory is one loan's (`checkout/<random id>/root`), so another run's, or
  another mfw home's, is never matched, nor the folders around or inside it.
  Right before each `SIGKILL` the pid must still be the process that was found
  (same start time) with that directory still mounted. mfw never signals
  itself. A copy of a lent directory that keeps the same random id, such as a
  copied home, would be matched too.
- **Every signal is on record first.** One function sends them all. Before it
  does, it writes the pids, whose run they were left over from and when to
  `agents-state/fleet/codex.kills.json` (the last 50) and says so on stderr;
  afterwards it adds which did not end. What it cannot record it does not
  signal, and for as long as that lasts the wait, the critical note below and
  `status` say that mfw signals nothing because it cannot write that file,
  never that it tried, and the fix in a refusal, in the note and in `status`
  names the file. `mfw agents status codex` lists the last ones, and the
  desk keeps a note of them for a day, which asks nothing. The same processes
  surviving and being tried again are one entry.
- **One that survives that keeps the login lent, and is named.** While it lives,
  everything that would use the login waits, and the lead, a queued task, a
  waiting review, `status` and the refusal's fix say that it is a process left
  over from an earlier run, never that someone who is merely waiting for the
  login has it. The fix gives its number. After 2 minutes the desk puts a
  critical note with the `kill -9` command; a process that does not end then
  (one stuck in the kernel, for instance) needs the machine restarted.
- **One spelling of the home.** `MFW_HOME` may go through a link or a linked
  parent folder, or be relative: the launchers, the server and the CLI may each
  spell it their own way. The lane brings whatever it is given to one form,
  every link followed, once per call, and compares, builds and acts only in that
  form, so a link repointed meanwhile changes nothing about what that call acts
  on. The folder of its records, `agents-state/fleet`, is brought to that form
  the same way, so it (or `agents-state`) may be a link you made earlier.
- **A release says where the login is.** One that cannot finish says that the
  login is back, was set aside, or stays with the run, from how far it got. Its
  holder is done with it either way, even one that lives on (the daemon, for a
  review), so every later look tries again.
- **The record is believed only as mfw writes it.** What it names is signalled,
  moved and deleted, so its every field is checked, and the lent directory must
  be exactly `<this home>/agents/codex/checkout/<uuid>/root`, written whole and
  plainly, where `<this home>` is any spelling that leads to this home (as an
  earlier mfw may have written it). Only the uuid is taken from it. This is
  checked when the record is read and again right before a move or a delete,
  where a link that has come to stand on the way refuses it. The folder of the
  records is checked again as the lock is taken and before each record is
  removed. A link that appears during a call is what the message then blames,
  not the record behind it, so nothing tells you to delete a file through it.
  (A swap in the instant between such a check and the system call is not closed,
  and records are not checked again before they are written.) A record that
  differs in anything is left as it is: mfw ends, moves and removes nothing.
- **A refused claim is a wait only where a look finds why.** A look checks the
  record, the folders a loan moves the login through and the folder of the
  records, takes the lane's lock without waiting
  (`agents-state/fleet/codex.lane.db`), and tries again a take-back that failed
  before. What it finds is one of three: a **record** mfw cannot believe (fix:
  stop Codex agents, delete the record, sign in again if no login is stored); a
  **link** on the way to `agents/codex/login` or `agents/codex/checkout` (fix: a
  real folder there; an API-key login is never lent, so this does not apply to
  it); or **files** mfw cannot work with (a permission, a missing folder,
  something standing where the records go, a lock file that cannot be opened or
  is not a database; fix: what the message says of the path it names, and for
  the lock file, with mfw and Codex stopped, move it out of the way). While a
  look finds one, whatever would use the login waits and says which it is, the
  desk has a critical note with the fix, `mfw agents status codex` fails and
  prints the same fix, and `mfw doctor` reports it. A take-back that fails is
  marked in the record, and every look tries it again, so the note goes at the
  first look after you put it right. The status also fails, with the `kill -9`
  command, while processes mfw could not end keep the login.
- **Anything else is a failure, not a wait.** A refusal a look does not find,
  such as a lock that another process holds for longer than the 20 seconds a
  claim waits, or a disk with no room for the next record, fails the claim,
  naming the file or folder. The lead counts it as a failed turn and stops after
  three; a start or a review fails as any other failed one does. No note about
  the lane stands for it, and `mfw agents status codex` fails for it only when
  it had a login to take back and could not. Of all these fixes, only the one
  for a damaged record asks you to delete a record or sign in again.

### Who takes the lane

Every consumer of a ChatGPT login (or one of unknown kind) takes the same one:

| Consumer | While another holds it |
| --- | --- |
| task and repair runs | not started: refused before the task is claimed, saying what has the login. Their one slot is also a requirement in the host ledger. A start the lead asked for is tried again by itself; one you made yourself is yours to make again |
| plan, import, action and session runs | refused before anything is written, with the reason |
| the lead's turns | no turn is opened; the same events wake it later |
| the reviewer of a finished task run | the review step is left for a later pass, for as long as it takes (see below) |
| `mfw agents login`, `migrate`, `refresh` (codex) | refused, naming the holder |

**Allowed to start means the login is yours.** In the step that finds the login
free, a run or a review **claims** the lane: the same record, with nothing moved.
Everyone else is refused as if it were lent, and only that run's own launcher can
turn the claim into the loan. So nothing can take the login between the check and
the launch. A start that fails, and a launch the sandbox refuses, give the claim
back; the supervisor drops the claim of a run that ended. The claim states the
desk (project and repository path) that made it, and no other desk renews it,
takes it or gives it up: run ids come out of project databases, and a copied
database carries the original's. A claim that states no desk, as an earlier
version wrote it, cannot be told to be anyone's: no desk takes it while it
lives. So just after an upgrade, a run the old version had allowed and not yet
launched can be recorded as never started, and its task goes back to ready; the
claim lapses within 5 minutes.

**Going back to an older version** has one effect. A claim records its desk,
which a version from before cannot read. If such a claim is on disk when you
downgrade (a start was allowed and had not launched), the older mfw says it
cannot read its record of who has the Codex login, refuses every Codex start and
`mfw agents` login, and the claim never expires there. The one fix: stop every
Codex agent on this machine and delete
`$MFW_HOME/agents-state/fleet/codex.checkout.json`. A claim moves nothing, so
the stored login stays where it is; if there is no `auth.json` in the Codex
login folder after that, sign in again with `mfw agents login codex`.

A claim nobody takes
over lapses after 5 minutes. It is renewed at each step of a start and survives
a daemon restart. When the process that made it is gone (a command interrupted
before its launch), what waits is told that nothing has started on the claim,
and within how long it ends.

One case is left: a claim that lapsed before the launch (a daemon down for more
than 5 minutes between allowing a run and launching it, or a start stalled that
long) while someone else has the login. That run is recorded as **never
started**, with who has the login, and its task goes back to ready. A lead's
spawn is then recorded as failed ("nothing started"), so the lead hears it and
can spawn again. A spawn is recorded as applied only when a run of it started.

**A review that has to wait holds nothing up.** The supervisor claims the login
before it starts the review step. While another holds it, the step is not begun:
the run stays `finalizing` and keeps its task claim and slots, and the supervisor
goes on to everything else in the project, the watchdog that may have to stop the
holder among it. Each pass asks again, and meanwhile new tasks stand back. **The
wait has no time limit.** It is journalled and announced (`run.waiting`) once,
and again if the holder changes. From the start the desk says so wherever it
would otherwise show the run: the home desk, the lead's status, the card, the
plan, the desk's tab and the run's page, each saying who had the login when mfw
last tried. None of them counts it as an agent at work. After 15 minutes it also
gets a note (below). The review itself still runs inside
that pass once it starts, as it did before. A review a lead asks for (the
`review` action) answers a call the lead is waiting on, and the lead may be who
has the login, so it never waits: it fails at once, names the holder and says to
ask again once that has ended.

The critic never runs Codex. `codex login status` runs only inside `login`, on the
new login. For Codex, `mfw doctor` and `mfw agents status` look at metadata and
the record only (for Claude, `status` and `doctor` also ask its version, see "A swapped
login"). The usage meter runs `codex app-server` as **you**, with the server's own
environment: your `~/.codex`, or a `CODEX_HOME` you started the server with. mfw
points it at no agent login, so its figures are your account's. **mfw refuses to
start** when that home (`CODEX_HOME`, or `~/.codex` without it) is inside
`$MFW_HOME/agents/`, links followed, and says to unset or move it.

`packages/daemon/test/agent-cli-spawn-sites.test.ts` lists every source file of
every package and app, and of `tools/`, in TypeScript or JavaScript, that can
start an agent CLI, with how many processes it starts, and every one that can
find the stored login, by a helper or by a path written out or kept in parts. A
new file, or one more spawn in a listed one, fails until someone says why it
may. It sees bun's shell `$` and spawns renamed on import too. It matches how
such code is written; it is not a proof against code written to avoid it, and
its header says what it misses.

**Nothing starves.** A lead turn, a review or another agent run that is waiting
keeps new tasks from taking the login for up to 3 minutes, so a queue of tasks
cannot hold it for ever. **The limit has a price:** while one Codex task runs,
a Codex lead cannot think or steer until that task ends. (A question typed on
the desk is still answered from the records: chat never runs Codex.) The desk
says so while it lasts: the lead's face reads "waiting for the codex login", and
a card says what has the login (and, for a run of that desk, quotes its task) and
that the lead takes its turn once it is free. The wait is recorded once as
`brain.waiting`, so the page hears of it at once. If it matters, run the lead on
Claude, or give Codex an API key.

**A wait that goes on puts a note.** After 15 minutes, a waiting review or lead
gets a note among yours. It says since when and who had the login, asks for
nothing (unless the holder is a command at your terminal, which only you can
finish) and is gone when the wait is. It is shown on the desk when nothing there
needs you. The lead's wait is kept in the project's database, so restarting the
server does not start its 15 minutes over. A task that was refused has no such
wait: it is refused at once, as above.

**API keys are unaffected.** A run granted `OPENAI_API_KEY`, and a run whose
route is an endpoint of yours (with a key variable of any name, or none), gets no
login, takes no slot and never waits. The scheduler decides this from the grant
record's variable name, never a value. A grant counts only where it states this
project's id **and** its repository path: no other grant is ever given to a run,
so a run with only such a grant takes the stored login and waits its turn. A key written into a provider's plain
`env` also keeps the login out of the run, but the scheduler still queues it.
That Codex needs no ChatGPT login for a custom model provider is from its
documentation, not verified against the real CLI.

A stored API-key login never changes, so every run mounts it alone and
read-only. `agents login` records that the file it signed in is an API key, with
that file's inode, size and modification time. The answer lifts the limit only
while the stored file is still that one. A login moved in by `migrate`, put there
by hand, or left by a sign-in that was killed counts as unknown and takes the
lane. If you hold an API-key login from an earlier build, log in again to run
Codex agents side by side. Until then, what waits says that mfw does not know
what kind of login it is (it does not call it a ChatGPT one) and that signing in
again restores that; `migrate` and `status` say the same.

### Why not the other shapes

- **A shared writable root.** A name mfw did not cover was a channel between runs
  (`agents/`, the cloud config bundle and `<name>.config.toml` were three), and
  covering names can never be shown to be complete.
- **A root mounted read-only, with the login files writable over it.** A save by
  rename still fails.
- **A copy per run.** Two copies of a rotating refresh token get the account
  signed out, and mfw would be reading the token's bytes.

## The audit

Before and after every launch that uses a login, the host lists `login/` and looks
at metadata only. The allow-list is exact names, each with one type:

| CLI | Name | Must be |
| --- | --- | --- |
| Claude | `.credentials.json` | a login file |
| Claude | `.oauth_refresh.lock/`, `.storage-write.lock/` | an empty directory |
| Claude | `.oauth_refresh.lock.owner` | a plain file of at most 4 KiB (a **leftover** unless its lock was touched in the last 15 s) |
| Claude | `<login or note>.tmp.<8 hex>`, `<login or note>.tmp.<pid>.<12 hex>` | a plain file of at most 64 KiB (always a **leftover**) |
| Codex | `auth.json` | a login file (absent while it is lent) |

Everything else blocks new launches of that CLI: any other name, a name that is
not UTF-8, a link, another user's entry, the wrong type, an executable, content
in a lock, or more than 8 young leftovers at once. The block remains until
`mfw agents clear <cli>`, even if the entry disappears. Running agents are not
touched, and nothing is moved. `mfw agents status` and `mfw doctor` name the
path. The Claude lock names were read in the 2.1.332 binary. Both temp-file
spellings are in its code, and the 8-digit one was also seen from the real CLI
while it signed in. Claude also has an MCP refresh lock with a free-form name;
runs have claude.ai MCP off, so it is not allowed.

**Leftovers never block, and need nothing from you.** A save in progress in one
run, or one that a killed run never finished, leaves a temp file or a lock note.
Once a leftover has been unchanged for 5 minutes (its change time, which a run
cannot set), the next launch, run end or `mfw agents status` removes it by name,
without opening it, and says so. It is not removed sooner because that would fail
a save still in progress, and a refreshed login with it. 5 minutes is what
2.1.332 itself waits before deleting the temp files of its staged writes.

Why this is safe, and how far that is known: no code found in the binary reads a
temp file back as a login (the matches create, rename, delete or skip such names;
binary strings cannot prove there is none), and a run that can leave one can
already put the same bytes in the shared login itself. The lock note **is** read
by Claude, to decide whether to take over a stale lock; a run could already leave
one beside a lock that still looked held. If the interrupted save held the only
copy of a refreshed token, later runs may be asked to sign in; removing the file
does not change that, since Claude was not seen to recover from it.

A lock directory a killed run leaves is Claude's to break (2.1.332 treats the
write lock as stale after 15 s and the refresh lock after 60 s), so it never
blocks either.

A Codex run cannot create anything in `login/`: the directory is not mounted. The
two empty lock files an earlier layout made there are removed by themselves. The
files codex makes while saving (`.auth-<6 characters>`, `auth.json.lock`,
`auth.lock`, `log/`, `tmp/`) land in the run's own config dir and are deleted
with it.

A private config directory is listed when its launch ends. Names the layout does
not know are printed in the run's log, recorded for `status` and `doctor`, and
deleted with the directory.

## A swapped login

A run can replace the login it holds with another account's, one an attacker
controls. Both CLIs fetch configuration that belongs to **the signed-in
account** from the vendor: hooks, environment and helpers for Claude (applied
without asking in `-p` mode), and a config and requirements bundle for Codex.
Without a defence, one run could choose what another executes. The account pin
is that defence. **It is the vendor's own check, known here from the CLI's
strings and the vendor's docs, and not seen to work with a real CLI.** What it
leaves open for Claude is listed below.

**Claude: the organisation is pinned.** Each run that gets the login also gets a
read-only `/etc/claude-code/managed-settings.json` holding
`forceLoginOrgUUID`, the organisation your own sign-in recorded (an identifier,
not a secret; personal accounts have one too). Claude 2.1.332 then asks **the
server** which organisation the stored token is of before it starts, `-p`
included, and refuses any other. A forged local file cannot answer that. Without
a pin, a Claude login is refused. API-key runs get no login and no pin.
Anthropic's [managed settings page](https://code.claude.com/docs/en/managed-settings)
says login keys are taken from the local file even when remote settings set them
too. It also asks admins to set those keys in server-managed settings as well
**until every client runs 2.1.299 or later**, so an older `claude` may treat them
differently. (Read through search results, not the whole page.)

**An older `claude` is refused at sign-in and named afterwards.** When there is a
pinned Claude login to protect, mfw asks the `claude` on your `PATH` for its
version (`--version` only, with no home directory). `mfw agents login claude`
will not sign in a `claude` older than 2.1.299; `mfw agents status` is not ready
with one, and `mfw doctor` warns, each with the fix (update Claude Code, or use
an API key). **A version that cannot be read blocks nothing:** `login` signs in
and `status` stays ready, and each says plainly that the version was not checked,
so the pin may not be applied. 2.1.299 is the vendor's figure; the check mfw relies on was read in
2.1.332, and a newer or in-between version is reported as such. **The running
daemon does not check:** a `claude` downgraded after sign-in shows up only in
those three commands.

**Codex: a pin only you can give.** The workspace id is inside `auth.json`, which
mfw does not read. `mfw agents pin codex <workspace id>` mounts
`/etc/codex/requirements.toml` (`allowed_chatgpt_workspaces`) and
`managed_config.toml` (`forced_chatgpt_workspace_id`), read-only. **A wrong id
makes Codex sign your login out.** Without a pin, `status` and `mfw doctor` warn.
An API key is the only choice that closes this completely.

Evidence: **real** = the owner's run of the real CLI; **stand-in** = real bwrap
with stand-in programs; **binary** = strings read in Claude Code 2.1.332 or Codex
0.172.0; **docs** = the vendor's published pages; **unknown**.

| Option (Claude) | Evidence | Verdict |
| --- | --- | --- |
| Pin the organisation in a managed policy | binary: the startup check, against the server; docs: a local pin applies even when server settings set one; stand-in: the mount. **Unknown:** the real CLI with a file that is not root's | **used** |
| Keep Anthropic's feature flags out of runs (`DISABLE_GROWTHBOOK=1`) | binary: each pin filter on fetched settings is skipped only for a flag value the server sent; with flag fetching off nothing is fetched and no disk cache is read. Binary: with telemetry off, which is mfw's default, 2.1.332 already fetches none outside Anthropic's own remote environments, so the variable changes something only in a project that opts in to telemetry. Inferred from that, not seen: such a project also gets no flag the vendor could use to switch a feature off remotely. Stand-in: every run gets it, over the run's own environment. **Unknown:** the real CLI; whether a project's own `.claude/settings.json` can turn flags back on | **used** |
| End every Claude process before its hourly re-fetch | binary: the poll is hourly, from the first fetch | not done: it would cut off long runs and runs waiting at a spending pause. Nothing keeps a run with a Claude login shorter than the poll |
| Stop the other Claude runs when the login changes | a genuine token refresh rewrites the login too, and without reading it the two look alike | not used: it would stop the fleet at every refresh |
| Switch off server-managed settings | binary: no setting or variable; `CLAUDE_CODE_REMOTE_SETTINGS_PATH` is compiled out of this release. Claude skips the fetch for some other Anthropic surfaces (`CLAUDE_CODE_ENTRYPOINT=local-agent`) and for a custom base URL; docs mention the base URL | not used: it poses as another product or reroutes the API, and would also drop your own organisation's policy |
| Block the settings path at the proxy | the proxy sees only `CONNECT host:443`; settings and inference share the host | impossible without reading TLS |
| A local managed file that cancels hooks, env, helpers | docs and binary: server-managed settings outrank the file, apart from a few keys such as the sign-in pins | cannot work |
| A read-only login dir, refreshed outside runs | real: Claude saves by rename in that dir. **Unknown:** whether an in-run refresh that cannot be saved spends the rotating refresh token | not used: may lose the login |
| A copy of the login per run | reuse of a rotating refresh token under concurrency; mfw would copy token bytes | not used |

| Option (Codex) | Evidence | Verdict |
| --- | --- | --- |
| Pin the workspace in `/etc/codex` | docs: these keys count only from local files, not from the cloud bundle; binary: both key names, and "current credentials belong to … Logging out". **Unknown:** whether the check reads claims a hostile `auth.json` can forge | **opt-in** |
| Switch off the cloud config bundle | binary and docs: no switch found. **Unknown:** which plans receive one | none exists |
| Block it at the proxy | same host as inference | impossible without reading TLS |
| Refuse a changed file (inode, change time) | a genuine refresh changes both | cannot tell the two apart: **a hint only** (see below) |
| mfw reads the account id in `auth.json` and compares | would break "mfw never reads a token file" | not used (your decision to change) |

### What stays, for Claude

Everything here was read in the 2.1.332 binary. None of it was seen with the
real CLI or against the real service.

**A run started after the swap.** The startup check asks the server which
organisation the stored token is of, and refuses to start for another one, or
when it cannot find out. That is what stops later runs until you sign in again.
Claude also
fetches that account's managed settings while it starts, and it starts
`SessionStart` hooks just before the startup check finishes, so only the
filters below stand between a hook in those settings and its start.

**A run already running when the login is swapped.**

- It **uses the other account's token from then on**: Claude re-reads the login
  when the file's modification time moves. The rest of its prompts and code may
  go to that account.
- It **fetches managed settings again every hour** (`3600000` ms, counted from
  its first fetch, in `-p` mode too), with whatever token it then holds. Fetched
  settings are applied without asking in `-p` mode, and the running session is
  told its policy changed.
- It **may fetch them at once**, too. A "sibling-login watch" reloads managed
  settings as soon as another process signs in. It sits in a session controller
  that looks to be the interactive screen's; **whether `-p` runs use it is not
  established.** The other fetches found follow a sign-in the session made
  itself. That is not proof there is no other trigger.

**The two filters on fetched settings** compare them with the pin, and both are
on unless Anthropic's feature-flag server says otherwise. mfw gives every Claude
run `DISABLE_GROWTHBOOK=1`, so no flag is fetched or read from disk (with
telemetry off, mfw's default, the binary fetches none anyway). Whether a
project's own settings can turn flags back on is **unknown**. What the filters do
not cover:

- The first asks the server whose the fetching token is, and **refuses only on a
  definite answer** (another organisation, or an invalid policy). **When it
  cannot judge, for example because that lookup fails, it applies the
  settings** (the binary says so: "did not judge the credential that fetched
  them"). Whether another account's holder can make the lookup fail while the
  settings are still served is **unknown**.
- The second keeps only restrictions from an answer **signed** for another
  organisation. Whether Anthropic signs these answers for every account is
  **unknown**.

So mfw does **not** claim that a swapped login can never bring that account's
hooks, environment or helpers into a Claude run. What is claimed: with the pin
honoured, a later run does not start on another organisation's login, and
applying another organisation's settings takes a failure of the filters above.

**Run length is not a safeguard here.** By default mfw's watchdog ends a run
after 45 minutes of running time, counted from before the CLI starts, and a
lead's turn after 10 minutes, so with those defaults a run usually ends before
its first hourly fetch (which says nothing of a fetch at once, if there is one).
**Nothing enforces this for a run with a Claude login:** a project can raise the
limit (`watchdog.wallMs`) or turn it off, and mfw neither refuses nor warns;
time held at a spending pause is not counted; and nothing ends a run while the
daemon is down. An API key avoids the question: an API-key run gets no login a
run could swap.

**A project's own settings.** Claude also reads `.claude/settings.json` from
the work tree, which is repository content, so a run can change it there.

- **Landing the change takes your approval.** mfw's merge gate treats
  `.claude/` and `.codex/` at any depth, and `.mcp.json`, `CLAUDE.md` and
  `AGENTS.md` among others, as files this machine later runs or loads. A merge
  that changes one waits on a card for your yes, bound to that content
  (`merge-gate.ts`, `isHostExecutedPath` in `decision-rights.ts`; the full list
  is there).
- **Before it lands, later runs of the same work can already see it.** The gate
  guards landing through mfw's merge queue, not the work tree. A run that
  continues another (a repair, a resume, an answered question) works in the same
  work tree, with whatever the earlier run left in it. A reviewer reads a
  checkout of the run's branch, with what was committed there. Not verified:
  what a real CLI does with such a file in either case.

## Updating the template (`refresh`)

A run can overwrite the login it is given, including with another account's. If
the template were updated with that login, whatever that account syncs (skills,
plugins, settings) would instruct every later run. So `refresh` never uses it:

1. It signs in with **its own login**, kept in `refresh/login/`, which no run
   ever mounts. The first time, it asks you to sign in for it.
2. It gives the CLI a **copy** of the template as its config, with hooks
   disabled, and runs one prompt with no tools. For Codex the update's login is
   moved into that copy for the run and moved back after.
3. It copies the template entries of the result into a snapshot, plain files and
   directories only. Links and special files are named and left out.
   `.claude.json` is never taken, so the account runs report stays the one
   `login` wrote.
4. It **shows every added, changed and removed file with its hash**, marks each
   one that can run code (execute bit, `#!`, script suffix, anything under
   `hooks/`, settings and config files), and changes nothing until you type
   `yes`. Paths are shown whole, in printable ASCII with escapes for everything
   else, so look-alike names read differently. An entry is replaced as a whole,
   so a link of yours inside one is listed as removed. If the template or the
   update changed while you were reading, nothing is applied.

Replaced entries are kept in `refresh/replaced/` until the next update, because a
running agent may have them mounted.

## Host access to what a run can write

A run can put a link, a FIFO or a second name of a file wherever it can write.
The host resolves each such name inside an already open directory without
following it, and checks and uses the same handle
(`packages/daemon/src/containment/pinned-fs.ts`).

| Host access | What it does there |
| --- | --- |
| Login audit (`fleet-config.ts`) | lists an open directory; `lstat` per name inside it |
| Login check before a launch | `lstat` metadata only |
| Mode repair of the login | a handle that opens nothing; only a plain, singly named file of yours |
| Lending the Codex login and taking it back (`codex-checkout.ts`) | `rename` between open directories, after checking the file on a handle that opens nothing; a bad return is renamed aside, never followed |
| Stored Codex API key | opened without following a link; checked on the descriptor bwrap mounts read-only |
| Claude login mount | the directory is opened without following a link, and that descriptor is mounted |
| `agents login`, `migrate` | the CLI never runs on `login/`; the login is moved in by `rename`, which replaces a link and never follows it |
| `codex login status` | asked once, about the fresh login in the sign-in directory. The daemon runs no CLI on any file a run can write |
| `agents refresh` | never touches `login/` |
| Transcripts kept for a relaunch | walked through open directories; links, second names and non-transcripts removed; modes changed on open descriptors |
| Brain transcript copy and restore | walked and read through open directories; restore creates each file anew and enters no link |
| A launch's private config dir | names listed, then deleted without following links |
| Run outbox (`exit`, `wip-ack.json`, env output and log, reports) | `readRegularFile`: no link, no blocking, regular files only, bounded. Bundles go through `host-git/fetch.ts`, which rejects a link anywhere from the outbox down |
| Idle watchdog on an older run's events file | `lstat` |

Not covered here: the run's clone (work tree and git directory), which the host
handles through `host-git` and the WIP helper.

**One writer.** Claude replaces its login by rename, so a reader sees the old file
or the new one. The Codex login has one holder at a time. mfw writes its own
records to a new name and renames them into place.

## What the probe checks

Every launch probes the exact sandbox first. `mounts_writable` requires the set of
writable mounts to be exactly the expected one. `fleet_readonly` tries a real
write on every read-only agent config entry and requires `EROFS` from each. A
missing, repeated or different answer fails, and an autonomous run does not start.
The probe never reads a login file.

## What stays at risk

- **A run can read the fleet login** and use it against the hosts its egress list
  allows. The egress policy is the control.
- **A hostile run can change the shared login.** It can empty, corrupt or remove
  it, which stops later runs until you log in again. It can replace it with
  **another account's**. For Claude the pin's startup check then stops later
  runs; what a run already going may still do is under "A swapped login". **For Codex without a pin, later runs would send their prompts and your
  code under that account, and might load that workspace's managed config.**
  mfw's note that the file changed is only a hint: a genuine refresh looks the
  same. If a login changes when you did not expect it, log in again and revoke
  the old session with the vendor.
- **The login file itself carries data between runs.** Its content is the CLI's,
  so a run can put anything in it, up to 64 KiB. Claude's lock note can carry
  4 KiB to a run that starts while the lock looks held. Extended attributes and
  times of the shared entries are not audited.
- A Claude run can hold a shared lock and delay other runs' token refresh while
  it lives. A long Codex run holds the Codex lane for as long as it lives, and a
  process mfw cannot end keeps it until you end it or restart the machine.
- If the machine loses power while the Codex login is lent, the record and each
  rename are flushed to disk; what the CLI itself had written when the power went
  is the CLI's.
- A run can leave the Codex login set aside or gone: then you sign in again.
- `refresh` runs the vendor's CLI on the host, unsandboxed, on downloaded
  content. Hooks are disabled by flag, which is not verified.
- A run can still poison **its own** later launches through its transcript, which
  is inherent in resuming.
- Each Codex brain turn is a new run id, so only the transcript reaches the next
  turn; `sqlite/` does not. Whether `codex exec resume` needs the database as
  well as the rollout file is not verified.

## Checked with the real CLIs, and not

The owner ran both sign-ins and one prompt each with the real CLIs (Claude Code
2.1.332): both worked. Claude saves its login by rename inside its login
directory, and `CLAUDE_SECURESTORAGE_CONFIG_DIR` is honoured. Codex saves
`auth.json` by rename. That was seen while signing in; a token refresh may
differ.

Everything else is tested with stand-in programs under real bwrap. Not verified
against a real CLI:

- that Claude reads and enforces the pin from a managed settings file that is not
  owned by root, and that your own login passes it;
- that Codex works with the lent login, that a token refresh inside a run is
  kept, and what a workspace pin does;
- that either CLI works with its plugin and skill trees read-only, and that the
  download switches in the manifest stop the attempts (each is marked
  `unverified`), nor that `--settings` and `features.hooks=false` disable hooks
  during `refresh`;
- that Codex accepts the empty stand-ins, keeps all its databases under
  `CODEX_SQLITE_HOME`, and rewrites its per-launch files without error;
- that Codex resumes from `sessions/`, `sqlite/` and `thread-writer-locks/`.
