# Project dev environments

A project can declare its development environment the usual way: an `.envrc`
for [direnv](https://direnv.net), a `mise.toml` or `.tool-versions` for
[mise](https://mise.jdx.dev), a flake `devShell`, or [devenv](https://devenv.sh).
mfw evaluates it **inside a sandbox, at a commit you approved**, and gives the
result to every run and every check of that project. Nothing of it is evaluated
on the host, and the host's own direnv and mise state (`~/.local/share/direnv`,
`~/.config/mise`) is never read or written.

## Quick start

```sh
mfw env status my-project        # what runs would get, and the fix if refused
mfw env allow my-project         # print what would be approved; approves nothing
mfw env allow my-project --rev <commit>   # approve exactly that commit (a prefix works)
mfw env build my-project         # optional: evaluate and install now, not at the next dispatch
```

`mfw env allow` prints every file and hash it would record, and what to read:
after an earlier approval, `git diff --stat` of the whole tree since that commit
with the environment files' diffs inline; for a first approval, every `*.nix`,
`.config/mise/**` and `.envrc*` file and every tracked path the root files name.
It approves only with `--rev <commit>` (the one you read) or `--yes` (whatever
the integration branch points at when it runs), because the branch can move
between your reading and your allowing. `mfw env deny my-project` refuses the project's runs
until it is allowed again.

The same approval is offered as a card in the inbox when a dispatch finds the
environment unapproved, or changed since you approved it. The card shows the
commit, each file's hash and the same plan; approving it is the same as
`mfw env allow --rev`.

Besides the environment's own files, an approval protects every tracked file
its root files name (a script an `.envrc` sources), every `*.nix` file at any
depth for a nix or direnv source, and `.config/mise/` (its `conf.d` included)
for a mise or direnv source: a merge changing them is an ask-first card.

## What is supported

The first source present wins:

| Source | Files | What runs in the env-build sandbox |
| --- | --- | --- |
| direnv | `.envrc` (with `use flake`, `use nix`, `dotenv`, `layout`, `source_env`, `PATH_add`, `watch_file`, ...) | `direnv allow`, then `direnv export json` |
| mise | `mise.toml`, `.mise.toml`, `.config/mise.toml`, `.tool-versions`, ... | `mise trust`, `mise install`, then `mise env --json` |
| flake | `flake.nix` with `devShells.<system>.default` | `nix print-dev-env --json` |
| devenv | `devenv.nix`, `devenv.yaml` | `devenv print-dev-env --json` |

Nothing an evaluation starts outlives it: a process an `.envrc` leaves in the
background is stopped with the sandbox. direnv 2.37 also waits for such a
process when it still holds the descriptors direnv gave the `.envrc`, so the
evaluation runs until `timeoutSeconds` and fails as timed out; detach it
(close its inherited descriptors) or do not start it from the `.envrc`.
direnv 2.38 does not wait.

A setup mfw cannot evaluate, such as a lone `shell.nix` or an `.nvmrc`, is
refused with a fix: add an `.envrc` (`use nix`) or a `mise.toml`, or set
`"env": { "source": "none" }` in the project's entry in `$MFW_HOME/config.json`
to run it on the plain host toolchain. A project is never run without the
environment it declares.

## Configuration

The project's `env` entry in `$MFW_HOME/config.json`. It is part of what you
approve: changing it asks again.

```json
{
  "name": "my-project",
  "env": {
    "source": "auto",
    "setup": ["bun install --frozen-lockfile"],
    "outputs": ["node_modules", "packages/*/node_modules"],
    "registries": ["registry.npmjs.org:443"],
    "extraHosts": ["gitlab.example.org:443"],
    "timeoutSeconds": 900
  }
}
```

| Key | Meaning | Default |
| --- | --- | --- |
| `source` | `auto`, `none`, `direnv`, `mise`, `flake` or `devenv` | `auto` |
| `setup` | commands that install dependencies, run in order in the env-install sandbox | none |
| `trustedDependencies` | packages whose lifecycle scripts may run during `setup`; any entry turns lifecycle scripts on for the install (per-package enforcement is the package manager's) | none: lifecycle scripts off for bun, npm, pnpm and yarn |
| `outputs` | what `setup` produces that runs reuse; one `*` segment allowed | the `node_modules` directories |
| `registries` | exact `host:port` pairs `setup` may reach | from the lockfiles present |
| `extraHosts` | further hosts the evaluation may reach, such as a flake input on another forge | none |
| `timeoutSeconds` | wall-clock limit of one evaluation or setup | 900 |

## The trust model

An approval names **one commit** and records the content hash of every
environment file at it: the source's files, every other environment file
present, and, with `setup`, the package lockfiles and `package.json`. Files the
evaluation reports reading, such as a file an `.envrc` sources or watches, are
added after the first evaluation. They belong to the approved commit, so adding
them grants nothing; they widen what counts as a change.

- A root environment file that names a path mfw cannot follow, because it
  leaves the repository's tree and may come back (a `..` after leaving it, or
  a way through `/proc` or `/dev/fd`), cannot be approved: write the path
  from the repository's folder.
- An approval that covers less than mfw now finds read at its own commit no
  longer stands. You are asked once more, and told which files it missed.

The hash is split in two classes:

| Class | Files | A change to it alone |
| --- | --- | --- |
| Environment definition | `.envrc` and what it sources, mise files, `flake.nix`, `flake.lock`, devenv files, `.tool-versions`, the `env` config (including `setup`), and the executing fields of `package.json` (`scripts`, `bin`, `workspaces`, ...) | asks again (an ask-first card on merge, then `mfw env allow`) |
| Package lockfiles | `bun.lock`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `uv.lock`, `poetry.lock`, `requirements.txt`, and the dependency fields of `package.json` | needs no approval: the merge leaves a notify-after "dependencies changed" item, and the dependencies are installed again, in the env-install sandbox with registry egress only, from that commit's lockfiles |

Nix lockfiles are in the definition class because a changed input makes the
nix daemon fetch and build from a new origin, outside the proxy. A change that
touches both classes asks again.

- Evaluation happens only at the approved commit.
- A later commit is covered while its environment definition is
  byte-identical, and the set of environment files itself is unchanged. Runs at
  that commit get the cached evaluation; nothing is evaluated again. Its
  dependencies are cached by its own lockfiles.
- A merge that changes a definition file is an ask-first card (the
  host-executed path class), and after it lands the approval no longer covers
  the base: runs are refused, and a new card asks you to allow the new commit.
- A run that edits its own `.envrc` is checked with the **approved**
  environment, never its own: an edit is evaluated only once you allow the
  commit it lands in.

## What runs where

| Step | Where | Reaches | Writes |
| --- | --- | --- | --- |
| Detect and hash the files | host, reading the repository's objects | nothing | nothing |
| Evaluate (`env-build` role) | a disposable clone of the approved commit | its own commands: the per-run proxy, with the flake and mise hosts (`containment/dev-env-egress.ts`) and `extraHosts`. For a nix-based source, also the host's nix daemon, which is **outside** the proxy (see below) | the clone, a private home, the environment's data directory (mise installs) |
| Install (`env-install` role) | a disposable clone of the approved commit, or of a later one whose package lockfiles alone changed, with the evaluated environment applied | the per-run proxy, with the registries only | the clone; `outputs` are then moved into the cache |
| Run (`task`, `repair`) and check (`verifier`, `merge-verify`) | the run's or check's own clone | as before: the run's harness hosts, or no network for a check | as before |

The evaluated environment is cached under `$MFW_HOME/env/cache`, keyed by the
approval's definition: the filtered variables, the `PATH` entries, the Nix
store paths they need, and the environment's data. The installed dependencies
are cached beside it, keyed also by the package lockfiles they came from. A project keeps its
3 newest evaluated environments; older ones are deleted with their data,
dependencies and GC roots, which releases the store paths they pinned. A run binds those
store paths and the data read-only, one by one; the rest of the store stays
hidden. Dependencies are copied into each fresh clone, with a reflink where the
filesystem has one.

The variables come from project code, so they are filtered before any sandbox
gets them, and the profile schema checks them again at every launch: names the
sandbox owns (`HOME`, `TMPDIR`, `XDG_*`, `GIT_*`, the proxy) and names that change
how programs load code or start a shell (`LD_*`, `DYLD_*`, `BUN_*`,
`NODE_OPTIONS`, `GLIBC_TUNABLES`, `BASH_ENV`, ...) are dropped, values are
size-capped, and `PATH` keeps only entries inside the environment's store
closure, its data, or the run's own tree. `mfw env status` lists what was dropped. In a check (`verifier`,
`merge-verify`) the entries in the run's tree, such as `PATH_add bin` or
`layout node`, come after the toolchain: the tree is the candidate's, so a
tracked `bin/bun` cannot stand in for the check's own tools.

A check's `checkPrefix` that only loads the environment (`direnv exec .`,
`nix develop -c`, `devenv shell`, `mise exec --`) is dropped: the approved
environment is already applied. Without an approved environment such a prefix
is refused rather than run.

## The nix daemon is outside the proxy

direnv with nix (`use flake`, `use nix`), flake and devenv sources use the
host's nix daemon through its socket. The proxy contains the evaluation's own
commands, not the daemon: through it, the approved code can have the daemon
fetch and build with this host's network outside the proxy, reach this
machine's loopback services, and read the whole Nix store. This is an accepted
risk: approving an environment is the same trust as `direnv allow` or
`mise trust` on the host, and you approve projects you own. mise needs no
daemon.

## Requirements and refusals

- The tool for the source on the host's `PATH`: `direnv`, `mise`, `nix` or
  `devenv`.
- For direnv, flakes and devenv: Nix in multi-user (daemon) mode, and a daemon
  that does **not** trust your user (`trusted-users`). A trusted client could add
  unsigned paths to the store or choose its own substituters, so the evaluation
  is refused when the daemon says it trusts you, or does not say. Keep your user
  in `allowed-users` instead.
- `mfw doctor` reports each project's environment: none, approved and evaluated,
  approved but not evaluated yet (a warning: the next dispatch does it), or the
  refusal with its fix.

A dispatch refused for the environment says why: `env_not_approved` (allow it,
or approve the card), or `env_unavailable` with the last lines of the
evaluation's log. `mfw env build <project>` retries and prints the whole log.
