# Installing a compiled build

A compiled install is how mfw is meant to run outside development. It is one
directory, and nothing in it is read from a checkout:

```
<prefix>/bin/mfw               the CLI and every host process (compiled)
<prefix>/bin/mfw-board         the board CLI (compiled)
<prefix>/lib/mfw/install.json  the install manifest: a sha256 for each part
<prefix>/lib/mfw/server/       the server bundle (`mfw-server`: engine, API, UI)
<prefix>/lib/mfw/public/       the web UI's assets
<prefix>/lib/mfw/runtime/bun   the pinned bun that runs the server (tarball installs)
<prefix>/share/mfw/            third-party notices for the executables
```

From a checkout, `bun run build && bun run start` is the development setup. It
runs the same bundle, but from the working tree.

## What runs on the host

- `mfw server` checks the whole install against `install.json`, and against the
  digests `mfw` was built with, then runs the bundle with the pinned bun and no
  `bunfig.toml` or `.env`. A mismatch refuses to start.
- Every helper the server starts on the host (the agent launcher, the egress
  proxy, the drivers and bridges, the brain transcript step) is
  `mfw __host <id>`: the same `mfw`, checked against its hash in the manifest
  before each use. Inside `mfw`, a helper re-executes `/proc/self/exe`, the
  image already running. The install has no script files to load.
- The scripts a sandbox runs (the egress relay, the WIP helper, the brain's MCP
  server) are embedded in `mfw` and copied out of it into each run.
- The database migrations are embedded in `mfw` with their hash manifest, and
  the server bundle carries its own verified copy. Neither reads a checkout, and
  `MFW_MIGRATIONS_DIR` is refused.
- The libsql addon is embedded in `mfw`. On first use it is written to a fresh
  private directory under `$TMPDIR`, checked against the hash recorded at build,
  loaded and removed. `$TMPDIR` must be writable and allow execution (not mounted `noexec`); the
  install itself never needs to be writable.
- `mfw board` runs the `mfw-board` next to `mfw` (checked against the manifest),
  or one on `PATH` only from a root-owned directory agents cannot write.
- `mfw __host` is refused from a checkout, inside an mfw sandbox, and from
  inside the agent launcher.
- Every process the host starts that is `mfw` or bun gets an allowlisted
  environment: a fixed base (`PATH`, `HOME`, locale, temp, the user bus, TLS and
  proxy settings), `MFW_*`, and the run's declared provider and secret names.
  `BUN_*`, `NODE_*`, `LD_*`, `DYLD_*` and `GLIBC_TUNABLES` never pass, and a
  provider environment that sets one is refused at launch.

`mfw` cannot refuse bun's runtime variables itself: `BUN_OPTIONS` preloads code
before any of its own code runs, and `BUN_BE_BUN` makes it a plain bun. The
server never passes them. If you set one in your own shell, or in a unit you
write, and run `mfw` there, that code runs with your own rights. Keep them out
of the environment `mfw server` starts in.

The hashes catch a partial install, mixed versions and damaged files. They do not
stop someone who can write the install, so the install's location is checked too.
At `mfw server` start, in `mfw version`, in `mfw doctor` and at every agent launch,
the prefix, `bin/`, `lib/mfw/` and every parent, every file under `lib/mfw/`, both
executables and the runtime must be owned by root (or be in the Nix store), not be
group- or world-writable, and not sit inside a tree agents write (your home, the
temp directories, project roots). An install that fails still runs, loudly: the
server warns at every start, the doctor reports a blocker, and **every autonomous
launch is refused** until you fix it or accept that exact prefix in
`$MFW_HOME/config.json`:

```json
{ "acknowledgeUntrustedInstall": "<the prefix that mfw version names>" }
```

Accepting it means any process running as you can change the code the next
autonomous run uses on the host.

Each launch re-hashes the whole install, and the server re-hashes `mfw` before
it starts each host process, reading through one open descriptor. The process is
then started by path, through `run.sh` and tmux, where no descriptor can follow,
so a file renamed between the hash and the start is not caught: that needs write
access to the install, which the location check rules out. Server code the bundle
loads lazily is trusted for the life of the server once it starts.

## With Nix

The flake builds the install into the store, with nixpkgs' bun as the pinned
runtime:

```sh
nix build .#mfw          # result/bin/mfw, result/bin/mfw-board, result/lib/mfw
```

The `node_modules` step is a fixed-output derivation, and its hash in
`flake.nix` is not set yet (`pkgs.lib.fakeHash`). Until it is, `nix build .#mfw`
fails with a hash mismatch, and evaluating the flake warns with this one-time
command (it needs the network):

```sh
nix build .#mfw.nodeModules 2>&1 | grep 'got:'
```

Put the `sha256-...` it prints in place of `pkgs.lib.fakeHash`, and refresh it
the same way whenever `bun.lock` changes.

For the service, import the flake's module. It runs `mfw server` from the store
and keeps the scheduler off until you enable it:

```nix
imports = [ inputs.mfw.homeManagerModules.default ];
```

Importing `packaging/mfw.home-manager.nix` by path instead runs a checkout
(development), as before.

## From a tarball

Assemble the install on a build machine (nothing is downloaded except the bun
release asset, and only when you ask for it):

```sh
bun install --frozen-lockfile
bun run build
# The official bun, checked against packaging/bun-runtime.json. Pass --zip to use
# a release zip you downloaded yourself instead.
bun run tools/fetch-bun-runtime.ts --out ./bun-official
bun run tools/install-build.ts --prefix ./mfw-install --runtime ./bun-official \
  --bun-executable ./bun-official --read-only
tar -C ./mfw-install --owner=0 --group=0 --numeric-owner -czf mfw.tar.gz .
```

`--bun-executable` compiles `mfw` and `mfw-board` from the official bun. A bun from
Nix links against the Nix store, so executables made from it run only where that
store is present. `--runtime` is the bun that runs the server; it is copied into
`lib/mfw/runtime/` and hashed into the manifest.

Install it as root, so that agents cannot change it:

```sh
sudo mkdir -p /opt/mfw && sudo tar -C /opt/mfw --no-same-owner -xzf mfw.tar.gz
/opt/mfw/bin/mfw version     # verifies every part of the install
```

Then point `packaging/mfw-server.service` at `/opt/mfw/bin/mfw server` (the
compiled line in the unit).

Sandboxed runs also need a `bun` on the service's `PATH`: the egress relay and
the WIP helper run on it inside the sandbox. It must be in a root-owned directory
(a distribution package, `/usr/local/bin` installed as root, or the Nix profile);
mfw ignores one in a directory you can write, and refuses the launch. Do not add
`~/.bun/bin` to make it work: anything you can write, any process running as
you can replace.

## Installing a new version

mfw is in early development, and there is no migration path between development
versions: a new version may change the database schemas, the configuration and
the layout under `$MFW_HOME`, and it does not read what an older one wrote.
Install the new version as a fresh start:

1. Stop the service, and stop any agents still running (from the UI, or
   `tmux -L mfw kill-server`).
2. Delete `$MFW_HOME` and each project's `.mfw/` (the board, in its own folder,
   is plain files and stays).
3. Install the new version (a new Nix generation, or a new prefix such as
   `/opt/mfw-0.2.0`), and point the service or a symlink at it.

If you run from a checkout, or did before moving to a compiled install, also do
the board tool's
[one-time steps](../packages/board/README.md#if-you-ran-mfw-from-a-checkout-before-once):
old launchers, aliases, agent configs, the installed agent skill, the service
file, and the records for check roots outside a board's repository.
4. `mfw version` must print `install: ... verified`; then start the service and
   repeat first-run setup.

A database from another version is refused at open with the fix, never read.

## Copying or moving a repository

A project is its identity, kept in `.mfw/state/project.json` in the repository,
together with the repository's real path (symbolic links resolved). Everything
the machine grants it or records as its own is filed under both: trigger arming,
project API tokens, workload secret grants, resource leases and pools, and
RunPod Pods.

So a copy, a moved folder, or a clone of a repository that committed that file
is **not** the same project. **A copy this machine can tell is a copy needs
nothing from you.** It can when it holds a database for that identity at another
path, and the folder you attach either carries a database this machine made for
that other path, or has no mfw history at all (no `.mfw/mfw.db`, `runs` or
`set-aside`). Then mfw gives the new folder an identity of its own (it rewrites
that folder's `.mfw/state/project.json`, never the other's). It gets a fresh
database: the one that came with the copy (`.mfw/mfw.db`, with `.mfw/runs`) is
moved into a folder under `.mfw/set-aside/`. Nothing in it is deleted, and
nothing in it is used. The desk says where it is.

Otherwise mfw cannot tell which of the two folders is the project, so it refuses
to attach, leaves that folder's identity and database as they are, and says what
to do. This happens when the folder carries a database this machine did not
make (a second `MFW_HOME` that attached a copy before the original, or a copy an
older version made), when this machine knows the identity only from before
databases were recorded or only from a secret grant, or when both paths are one
folder, as through a bind mount. If the refused folder is a copy, delete
`.mfw/state/project.json` in it (never in the original) and attach it again. If
it is the project, stop the server and run `mfw adopt-database` with its path
(below): it asks first, and gives the repository a new identity. For one folder
reached by two paths, attach it by the path mfw already knows.

The new project has been granted nothing: arm its triggers, create its tokens,
and add its secret grants. A grant in `$MFW_HOME/workload-secret-grants.json`
names the new id and the path:

```json
{ "id": "deploy-key", "projectId": "<id from project.json>",
  "root": "/the/real/path/of/the/repository", "taskIds": null,
  "environment": "DEPLOY_KEY", "source": { "kind": "secret", "id": "deploy" } }
```

Resources and RunPod Pods that the old path still holds stay as they are: mfw
does not release, stop or delete them for the new project. Remove what you no
longer need from the Resources and RunPod pages, remembering that removing a Pod
destroys whatever is on it (mfw refuses to delete one that may hold a run's only
result).

**A database belongs to one project.** The machine records, outside the
repository, every database it created or took, and for which identity and path.
Any other one it finds is set aside as above.

**If you moved the project**, one command takes its history back. Stop the
server and run

```sh
mfw adopt-database /the/new/path/of/the/repository
```

then start the server. You can run it before the moved folder was ever attached:
the configured project then follows it to the new path. It shows what it would
take (where the database was made, its runs, which are not over, and how many
merges are not done: those can land and be pushed once the server starts) and
writes only after you type `yes` at a terminal. Host capacity, spend charges, run
clones and the lead's stored conversation move to the new path. Secret grants,
trigger arming, tokens and remote machines do not. The server must be stopped
because it is the only writer of the machine's records.

The same command brings history back after you ran the repository with another
`MFW_HOME`, or after `host.db` was lost. Nothing is ever deleted or written over:
the database it replaces is set aside too. When several could be taken back, it
offers the one set aside last and lists the others; name one after the path to
take it instead. For a database this machine has no record of creating it says
so, and takes it only if you type `it is mine`: a database shipped inside
somebody else's repository looks the same, and what it records would act on this
machine. Its runs on this machine become this repository's; its remote runs stay
filed as they were, so mfw holds them with a note. It refuses a copy whose
original is still there, and a copy made before the project was moved: this
machine has since taken the database to the new path. A database this machine
has no record of creating brings with it none of the ids and paths it was filed
under before: where this machine's records give the run of finished work waiting
to merge to one of them, that merge is held, with a note.

**Secret grants after a move.** A grant names a project's id and path, and works
only for a project with both. A moved project has another path and, once
adopted, another id, so its grants (one giving Codex's API key among them) give
nothing. **mfw never changes which project a secret grant belongs to, or a path
a grant names: you do.** For a moved project:

1. Stop the server.
2. Run `mfw adopt-database /the/new/path/of/the/repository`, read what it shows,
   and type `yes`.
3. Start the server.
4. Arm its triggers and create its tokens again, and see to its remote machines.
5. For each of its secret grants, edit
   `$MFW_HOME/workload-secret-grants.json`: in that grant's entry, set
   `"projectId"` and `"root"` to the project's id and path as they are now.

For step 5, run `mfw grants regrant`. For every grant that no attached project
has, it prints the id and path the grant names and what it gives, the file to
edit, and each attached project's id and path as the file writes them; it
changes none of these grants. It means by attached a configured project whose
repository it can read now and that the server has attached under that id at
that path. Each desk notes such grants too: the desk of a project with the
grant's id and, where no attached project has that id, every desk. A note shows
a grant's values so that you can tell which grant it is. It may add a mark of
its own to a name, so take the values you copy from the command's output.

**Give a secret only to the project you mean to hold it, never to a copy of
it.** mfw does not say why a grant matches no attached project: it cannot know.
If the project a grant names is only not attached now (its folder cannot be
read, or it is out of your configuration for the moment), change nothing. The
grant works again once that project is attached under the id and path it names.
A grant that names a project's id with another path than the project's also
keeps that project from attaching under that id, as above, until the grant or
the folder's identity is put right.

**Links in a repository.** At attach, mfw refuses a repository whose `.mfw` is a
link, or which has a link where mfw keeps its own files there, or a link out of
the board folder at `board.yaml`, `tasks/`, `adrs/` or directly inside
`tasks/`, and says which to remove. Committed `config.yaml`, `AGENTS.md`,
`lifetime/` and `triggers/` may be links that stay inside the repository. It
looks at `.mfw` again before it moves or adopts a database or prunes run folders
or backups. After attach, every path of the repository's is checked again where
it is used, so a link that a `git pull` brings in later is refused there too;
what those checks cannot do is risk R31 in
[threat-model.md](threat-model.md).

**Upgrading** from a version that filed these under the bare identity:

- **What a project's own database records stays its own.** For a project this
  machine already knew at that path, the runs and queued tasks in its database
  keep their resource leases (moved into the project's pools, so limits and
  resource budgets count them), and their SSH hosts and RunPod Pods are watched
  and stopped as before.
- **Nothing is granted by that.** Secret grants without `root` grant nothing,
  triggers come up unarmed, and project tokens made by name reach nothing. Each
  desk's inbox says so. To give the grants their repository path, run
  `mfw grants regrant` on the machine: it shows each grant and the path it would
  write, and writes only after you type `yes` at a terminal.
- **What nobody can attribute is never touched and still counts.** Such a lease
  counts against every project resource of its name, on every desk, until it is
  released: mfw releases it if it can prove its process is gone, or you force it
  once nothing uses what it holds. Such a RunPod Pod is left running; the desk
  names it and offers no command (look in the RunPod console), remote dispatch
  to RunPod stays closed while it exists, and the desk says so if the account's
  spend caps cannot be enforced because of it.
- **A run that is not this repository's is held.** A database of a copy that the
  older version already ran still names the original's runs. mfw leaves each one
  that is not over alone: it does not stop its session or processes, touch its
  folder or contact its machine. The same holds for a run whose tmux session was
  started in another folder. A note on the desk says what it still holds there
  (its task claim, its slots, its place among the desk's runs); **Stop tracking
  it**, then **Close it here**, frees that and touches nothing else. Finished
  work waiting to merge lands as usual, unless this machine's records give its
  run to another repository: then a note offers **Stop merging it here**, which
  ends the merge and closes the run. Until you act, a held run is not counted as
  an agent at work. It still keeps its place among the desk's runs, and its
  history shows the state it was last recorded in.
- **A run left waiting for a merge that will never come is closed.** If a run
  says it is merging and its merge has already ended, mfw closes it the way the
  merge ended. If no merge was ever queued for it, mfw closes it when the server
  next starts, or once it has been merging for five minutes, and hands a task it
  still claims to review. If your board's rules refuse the card's move, it goes
  to review instead; if they refuse that too, it stays where it is with no run
  claiming it. The run is closed either way.
- **Two folders with one identity are both left alone.** An earlier version did
  not keep a copy apart from its original, and kept nothing that says which is
  which. If the folder it registered last and another configured project both
  state one identity, mfw attaches neither and leaves both as they are, and Home
  says which the other folder is. In the folder that is the copy, **never in the
  original**, delete `.mfw/state/project.json`, then restart the server. The
  original keeps its identity, history and records. The copy gets an identity of
  its own, and the database that came with it is set aside, not deleted.
- **Before upgrading, check one case mfw cannot see.** If the older version
  registered a copy last and the original is no longer one of your configured
  projects, nothing the machine kept points at the original. mfw then takes the
  copy for the project: it keeps the identity and the machine's records, and
  nothing says so. The original, added later, is refused with nothing in it
  changed, but those records stay with the copy. So keep the original configured
  for the upgrade, or delete `.mfw/state/project.json` in the copy (never in the
  original) before it.
- **The lead starts a new conversation once.** The one an earlier version stored
  was filed under its session id alone, which a copy shares, so nobody's is
  resumed.
- **Older budget holds.** Raising the limit also lifts a budget hold the earlier
  version filed under the desk's name.
- **A run on a machine mfw cannot reach** can always be stopped being
  tracked: **Stop** ends it as *unconfirmed* without contacting the machine. Its
  note shows a command to stop it by hand only when the machine's own records
  show the run is this project's and no other's; otherwise it names what it
  knows. It keeps what it holds until you confirm on its note that the machine
  is gone, and confirming frees nothing another project holds.

A mistake in a file you edit by hand (`workload-secret-grants.json`,
`hosts.json`, `credentials.json`) does not stop the server or a project: what the
file declares is left out, and each desk names the file and where it stops being
valid. In the grant file, one invalid entry is left out alone; if which entry was
meant is not certain, none is used. mfw never rewrites a file it could not read.

## `mfw version`

It prints the version, commit, build time and bun version, then the integrity
hashes: the embedded migration manifest, the libsql addon, the embedded scripts,
the server tree and runtime digests the executable was built with, and each entry
of `install.json`, with whether the install verifies. `mfw doctor` reports the
same check as `install.build`.

## Building it yourself

| Command | Output |
| --- | --- |
| `bun run compile -- --out <dir>` | `mfw` and `mfw-board` alone (no server) |
| `bun run build:install -- --prefix <dir> --runtime <bun>` | a full install |
| `bun run smoke:compiled` | assembles a temporary install and runs the auth smoke and a caged agent launch against it |
| `bun run smokes` | every smoke, in the order a full gate runs them. The browser ones need `bun run build` in `apps/start` first, and Chrome on `PATH` (`MFW_SMOKE_CHROME=1` makes a missing one a failure) |
| `bun run smoke:one-stream` | headless Chrome: a tab with seven desks and a transcript holds one event connection |
| `bun run smoke:navigation` | headless Chrome with the back/forward cache on: 20 full-page navigations, eight tabs, a hidden transcript, Back after sign-out, the veil on a returning tab (also on a slowed network), sign-out reaching other tabs, and a quiet console |
Builds are reproducible in the ways that matter here: the stamped time is
`SOURCE_DATE_EPOCH`, or the commit time when that is unset; no builder path is
embedded; and `MFW_BUILD_GIT_SHA` names the commit for a build without the
repository. Only `x86_64-linux` is built today. Other targets need their libsql
addon installed and a pinned bun; the compile step refuses a target it cannot
build.
