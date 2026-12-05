# mfw-board: the board CLI

`mfw-board` (also run as `mfw board`) operates a **board**: markdown documents (tasks, specs, ADRs, anything the
board defines) with YAML frontmatter, kept as plain files on disk. It is the only
board CLI; `@mfw/board-core` is the library behind it (locks, atomic writes,
validation) and has no binary. No server is needed, and it is safe to run while
mfw-server works on the same board: both go through the same per-document locks.

```sh
/path/to/mfw/packages/board/src/cli.ts <command> ...   # or `mfw-board` / `mfw board` where it is on PATH
```

From a checkout, run the file itself (or the `mfw-board` launcher that
`shim install` writes), never `bun <file>`: bun reads `.env` and `bunfig.toml`
from the folder you are in before the script starts, so the repository you are
working on could run code as you or choose which board and folders the command
acts on. The file's first line and the launcher pass
`--config=/dev/null --no-env-file`; pass both yourself if you call `bun`. A
start without them warns, and is refused in a folder that holds such a file. A
compiled `mfw-board` reads neither.

Ran mfw or `mfw-board` from a checkout before this? Do the
[one-time steps](#if-you-ran-mfw-from-a-checkout-before-once).

The agent skill (`skill/SKILL.md`) is the compact version of this file for coding
agents; install it with `mfw board skill install`.

## If you ran mfw from a checkout before: once

Anything old that starts bun on mfw's files still lets bun read the current
folder's `.env` and `bunfig.toml`. In a folder that holds one, mfw refuses it
(exit 78), but a `bunfig.toml` preload there has already run by then, so do
these before you next use it in such a folder. If you only ever used a
compiled install, only steps 4 and 6 are for you.

1. **The `mfw-board` launcher:** run
   `/path/to/mfw/packages/board/src/cli.ts shim install`, with the same
   `--dir <dir>` if you used one. `shim status` calls the old one `outdated`.
2. **Aliases and scripts** that start `bun` or `bun run` on
   `packages/cli/src/main.ts` or `packages/board/src/cli.ts` (the main README's
   `mfw` alias did): run the file itself, as in
   `alias mfw="/path/to/mfw/packages/cli/src/main.ts"`, or put
   `--config=/dev/null --no-env-file` right after `bun`.
3. **MCP configs** with `"command": "bun"`: make the two flags the first
   arguments and give the script's full path:
   `["--config=/dev/null", "--no-env-file", "/path/to/mfw/packages/cli/src/main.ts", "mcp"]`.
   (The main README had `["run", "packages/cli/src/main.ts", "mcp"]`, a path
   looked up in whatever folder the agent started in.)
4. **The agent skill**, wherever you installed it: the old copy tells agents to
   start the CLI file with `bun` and no flags. Run
   `mfw-board skill install` again in each project that has it, and
   `mfw-board skill install --global` if you installed it for your user.
   `skill status` (with `--global` for that one) calls an old copy `stale`.
   A copy from before the tool's rename sits in a folder named `mfwb` beside
   those (`.claude/skills/mfwb/`, say), which `skill status` no longer looks
   for: delete it.
5. **The server as a service:** if you copied `packaging/mfw-server.service`,
   copy it again, or add the two flags right after `bun` in its `ExecStart`;
   then `systemctl --user daemon-reload` and
   `systemctl --user restart mfw-server`. If Home Manager imports
   `packaging/mfw.home-manager.nix` by path, run `home-manager switch` again.
   `bun run start` gets the flags with the new checkout. (Not tried with a real
   systemd.)
6. **Check roots outside the board's repository:** `check` reads one only where
   you recorded it. For each board with such a root, run the
   `mfw board roots set <name> <folder>` command its failing `check` prints.
   Record it again if the root's value in `board.yaml` changes, the board
   moves, or you use another clone or worktree of the board. A script that sets
   only `MFW_BOARD_ROOT_<NAME>` for such a root, unrecorded, now exits 3:
   record the root, pass `--root <name>=<folder>`, or set `MFW_BOARD` too.
   A root that `board.yaml` reaches through `/proc` or `/dev/fd`, or by a name
   with a backslash or that is no text, is not read either: name the real folder
   there, or give it the same two ways.

## Concepts

- **Board**: a directory with a `board.yaml`. It declares the document **types**,
  their fields, id scheme and workflow. Everything project-specific lives there.
- **Document**: `<dir>/<ID>-<slug>.md` (or a directory with a primary file). The
  frontmatter holds `mfw: 1`, `id`, `rev` and the type's fields; the body is
  markdown. Which type a document has is decided by where it lives, not by a field.
- **Id**: always `<KEY>-<number>` (`MFW-12`, `WH-0042`, `ABC-ADR-0104`). Permanent:
  never renumbered or split. Types sharing an `id.sequence` share one number space.
- **Kind vs type**: a *type* is a different kind of document (task, spec, ADR). The
  kind of a task (epic, task, subtask, bug) is an ordinary field of the `task` type.
- **Workflow** (opt-in, per type): status classes, `ready`, transitions.
- **Hierarchy** (opt-in): `parent` / `children` relations between documents.

### Finding the board

Like `.gitignore`: from the current directory upward, the first directory with a
`board.yaml` at its root wins. (A board still in the old `.mfw/` layout is not found:
attach its project in mfw, which moves it out, or point `--config` at it.)
Override with `--config <path-to-board.yaml>` (before or after the command) or the
`MFW_BOARD` environment variable. No board found: exit 3.

### `--type`

Commands that act on an existing document (`show`, `update`, `reparent`, the field
operations, transition verbs) find its type from the id. `list` and `create` default
`--type` to `task` when the board has one, else to its only type.

### Links and paths stay inside the board

A board's files come with a repository, so they cannot lead `mfw board` (or mfw-server)
anywhere else on your computer:

- Paths in `board.yaml` (`dir`, `primary`, `siblings`, `ownership.exemptions`,
  coverage tables) are relative to the board, without `..`, and never in `.git`
  or `.mfw`. `id.sequence` and each document's `id:` are plain file names.
- A symlink that ends inside the board folder works, for reading and writing. One
  that leaves it is refused with the fix: put the real files in the board, or
  choose a board folder that holds both. The board folder itself may be your own
  link.
- Nothing mfw keeps for itself (`.board/`, `locks/`, `state/`, lock files) may
  be a link.
- `mfw board skill install` (project scope) does not write through a link that leaves
  the project.
- A board you name with `--config` or `MFW_BOARD` is reached by your path. A link
  on the way that a git repository carries may not take the board outside that
  repository; a link of your own, which no repository carries, may.
- **A board found by searching upward is not judged that way.** If you `cd` into
  a folder through a link that a repository carries, the search finds the board
  on the other side of the link, and every command, `delete` included, acts on
  it. So in a repository you do not trust, look at where you are (`pwd -P`)
  before you run the board tool in a folder you reached through one of its
  links. A link in a folder with no `.git` is not judged either way. mfw-server
  uses only the folder you configured, and judges it.
- These checks open files through `/proc`, so the board CLI and mfw-server need
  Linux with `/proc` mounted.

## `board.yaml` in one screen

```yaml
mfw: 1
builtins:                        # optional: severity of the two policy-dependent built-in checks
  unreachable: error             # error (default) | advisory | off
  conflicts: advisory
hierarchy:                       # optional
  parent: parent
  children: children
  maxDepth: 3
  rules:                         # what may sit under what, matched on a field's value
    - { child: { type: task, where: { kind: epic } }, parents: [] }
    - { child: { type: task, where: { kind: task } }, parents: [{ type: task, where: { kind: epic } }] }
types:
  task:
    layout: flat                 # flat | directory
    dir: tasks
    id: { strategy: own-sequence, key: ABC, pad: 3, sequence: cards }   # key is mandatory
    ownership: { field: owns, exemptions: shares.yaml }                 # optional file scopes
    statusClasses: { terminal: [done], live: [todo, doing], parked: [deferred], queued: [todo] }
    ready: { columns: [kind, agent], dependsOn: depends_on }
    transitions:                 # each verb becomes a command
      start: { from: [todo], to: doing }
      done: { from: [todo, doing], to: done, arg: outcome, date: closed }
    commit: { prefix: abc }
    rules:                       # assertions over fields; see "Rules" below
      - id: done-resolved
        field: acceptance
        when: { status: done }
        forbid: { result: pending }
    fields:
      title: {}
      kind: { values: [epic, task], default: task }
      status: { values: [todo, doing, done, deferred], default: todo }
      depends_on: { ref: task, list: true, acyclic: true, optional: true }
      parent: { ref: task, optional: true }
      children: { ref: task, list: true, optional: true }
      owns: { type: string, list: true, optional: true }
```

Field kinds: enum (`values`), ref (`ref: type`, a list of types, or `any`; `list`,
`acyclic`), scalar (`type: string|number|boolean|date|json`, `pattern`), and
`type: checklist`. Common keys: `optional`, `list`, `default`, `required_when`.

## Rules

A type's `rules:` assert things about its fields. Each rule has a board-wide `id`
and checks the items of one field: the elements of a list, the rows of a `json`
list, the items of a checklist, or a scalar's value.

| key | meaning |
| --- | --- |
| `field` | the field whose items are checked |
| `when` | only while the document's fields hold these values (like `required_when`) |
| `forbid: {key: value\|[values]}` | a row / checklist item violates when `key` holds one of the values |
| `must_match` / `must_not_match` | the item's text must (not) match this regex; `key` names the row key holding the text (checklists use `text`) |
| `flags` | regex flags: `i`, `m`, `s` |
| `strip` | removed from the text before `must_match` / `must_not_match` applies |
| `unless` | an item whose original text matches this is exempt from `must_not_match` |
| `severity` | `error` (default) or `advisory` |
| `message` | template with `{id}`, `{text}`, `{field}`, `{rule}` |

`mfw board check` reports every violation. An **error** rule is also a write gate: a
create, update, row or checklist edit, or transition that would introduce a
violation is refused, nothing is written, and the offending items are listed. A
document that already violates a rule stays editable; only new violations block.
`--override <rule[,rule]>` on any write lets it through (and prints that it did);
advisory rules never block.

## Refs: markers outside the board

`roots` names directories other than the board's (paths relative to `board.yaml`);
a `refs` rule scans files in one for a pattern that must name a board document:

```yaml
roots:
  code: ../../app                 # outside the board's repository: see `roots set` below
refs:
  - id: held-markers
    root: code
    paths: ["crates/**/*.rs"]    # root-relative globs (the `owns` grammar)
    pattern: 'held for (?<id>TSK-\d+)'   # one line at a time; (?<id>...) is the document id
    flags: i                     # optional
    to: task                     # the type the id must resolve to
    status: [planned, doing, deferred]     # allowed status values; omit for existence only
    severity: error              # or advisory
    max_bytes: 1048576           # larger files are skipped and reported
```

`board.yaml` is repository content, so a root it names is read only inside the
git work tree the board is in (or, outside git, inside the board folder). A board
kept apart from the code it checks (a repository of boards, or a board on its own
branch) needs you to say once where that code is:

```sh
mfw board roots set code /path/to/app    # the failing check prints this command
mfw board roots                          # what this board has, and what you recorded
mfw board roots unset code
```

The record is yours: `board-roots.json` in your mfw home (`$MFW_HOME`, by default
`~/.local/share/mfw`), kept by the board file's real path and the root's name. It
is never read from inside a git repository (a home folder kept in git is fine) or
from the board folder. It counts only while `board.yaml` says for that root what
it said when you recorded it.

For one run, `--root code=<path>` or `MFW_BOARD_ROOT_CODE=<path>` points a root
elsewhere, for example at another worktree of the same code. Both are accepted
for a folder this board already uses (its recorded one, or the one `board.yaml`
names inside its own repository), in any worktree of that repository. Beyond
that, neither is ever accepted for a folder you recorded for another board, and
what is accepted is named on stderr. A variable names no board, so beyond the
board's own folders it is also refused unless `MFW_BOARD` names this same board
in the same environment (as a CI job can) and you have recorded nothing for this
board's root. A root that is refused is exit 3.

An id that is unknown, not an id of `to`, or in another status is an issue at
`file:line`. A capture cut short of a longer token (`TSK-641` inside `TSK-6410`)
is never reported. Files come from `git ls-files` (so `.gitignore` holds; symlinks
and submodules are not followed), otherwise a walk that skips `.git`,
`node_modules` and `target`; binary and oversized files are skipped and listed as
advisory issues, and a rule that matched no file at all says so. A root that does
not exist is exit 3, not a violation.

## Coverage: every row of a table is accounted for

A `coverage` rule says every open row of a table (a TSV, header line first, no
quoting) must be named by exactly one document, or be waived:

```yaml
coverage:
  - id: review-ledger
    source: reviews/ledger.tsv           # relative to the board, or to `root:` (a `roots` entry)
    id_column: id
    open_when: { column: resolution, equals: open }   # only these rows need covering
    alias_column: merged                 # comma list of ids a row absorbed ...
    alias_none: "-"                      # ... and the cell value meaning none
    waivers: { file: reviews/not-carded.tsv, id_column: id }
    closed_by: { type: task, field: closes, status: [planned, doing, done, deferred] }
    referenced_by: { type: task, field: contributes }  # a mention that does not close
```

An open row closed by no document, or by more than `exactly` (default 1), is an
issue at its table line. A document naming an id that is neither a row nor an alias
is an issue on that document (both fields). `closed_by.status` limits which
documents count as closers (a dropped one need not). A waiver that names no row,
a row that is not open, or one a document already closes is an advisory issue. A
missing table or column is exit 3. A rule with a `root` is skipped by
`check --board-only`.

## Commands

Global flags: `--config <board.yaml>`, `--json` (machine-readable output where noted),
`--override <rule[,rule]>` (writes: allow new violations of those error rules).
Exit codes: 0 ok; 1 the command failed (for `check`: an error issue); 2 usage error;
3 board/config/environment error (no board, invalid `board.yaml`, a file a check needs is unreadable).

### Check roots

`mfw board roots [set <name> <folder> \| unset <name>]` records where a check
root outside the board's repository is on this computer (see Refs above).

### Read

| Command | What it does |
| --- | --- |
| `mfw board list [--type t] [--json] [field=a\|b ...] [field~a\|b ...]` | Documents of a type. `field=a\|b`: equals a or b; `field~a\|b`: list contains. Filters AND together. |
| `mfw board show [--type t] [--json] <id>` | One document: frontmatter and body. |
| `mfw board check [<id>] [--rule a,b] [--under id] [--board-only] [--root name=path] [--strict] [--json]` | Runs every rule and prints each issue as `severity rule subject: message`; `--board-only` skips rules that read outside the board (`refs`), `--root` repoints a `roots` entry for this run. Built-in rules: `document`, `id`, `reference`, `hierarchy`, `cycle`, `owns-glob`, `exemptions` (always errors), `unreachable` and `conflicts` (error unless `builtins:` in `board.yaml` says `advisory` or `off`), `inert-exemption` (advisory). Exit 1 on an error issue (advisory ones only with `--strict`), 3 if a check cannot run. `<id>` limits output to one document, `--under` to a subtree, `--rule` to named rules. `--under` reports only issues on documents in the subtree and skips the `refs` rules (their issues name a file and line, never a document), so it does not scan the code roots. |
| `mfw board check --list [--json]` | The rules, their severity and what they read. |

### Create and edit

| Command | What it does |
| --- | --- |
| `mfw board create [--type t] [--id id] [--body text] [field=value ...]` | New document with the next id. `list` fields take comma-separated values, `json` fields a JSON literal (a `json` list a JSON array). |
| `mfw board update [--type t] <id> [--base-rev n] [--body text] [field=value ...]` | Change fields or body. `--base-rev` fails the write if the document changed since you read it. Writes that would close a dependency cycle through an `acyclic` field are refused. |
| `mfw board append\|prepend <id> <field> <value...>` | Add to a list field (enum/ref lists refuse duplicates). |
| `mfw board insert <id> <field> <index> <value...>` | Insert into a list at a 0-based index. |
| `mfw board remove <id> <field> <value> [--if-present]` | Remove the first occurrence. |
| `mfw board move <id> <field> <from> <to>` | Reorder a list item. |
| `mfw board inc\|dec <id> <field> [n]` | Add to or subtract from a number (unset counts as 0). |
| `mfw board toggle <id> <field>` | Flip a boolean. |
| `mfw board unset <id> <field>` | Clear an optional field (a list becomes empty). |
| `mfw board row <id> <field> add '<json>' \| set <rowId> '<json>' \| remove <rowId>` | Edit rows of a `json` list keyed by `id`. |
| `mfw board note <id> [--section name] <text>` | Append a timestamped entry under `## Progress` (or the named section). |
| `mfw board checklist <id> <field> add <text>` | Checklist fields: add an item (ids `c1`, `c2`, ... are assigned). Also `toggle\|done\|undone\|remove <selector>` and `edit <selector> <new text>`; a selector is an item id or a unique text prefix. |

The field operations run under the document's lock on a fresh read, so two agents
appending to one list both land. All take `--type`, `--base-rev`, `--json`. Text that
starts with `--` goes after a bare `--`.

### Hierarchy

| Command | What it does |
| --- | --- |
| `mfw board reparent [--type t] [--json] <id> <parentId\|->` | Move a document under another (`-` clears the parent). Both sides stay in sync; refusals (cycle, depth, rules) exit 1 and write nothing. |
| `mfw board delete [--type t] [--json] <id>` | Delete a document and drop it from its parent's `children`. Refused (exit 1, nothing written) while it has children or another document lists it in `depends_on`. |
| `mfw board repair [--json]` | Rebuild every parent's `children` from the children's `parent` fields (reads the board once; only parents whose list is wrong are locked and rewritten, so a consistent board is a read-only no-op). Use after editing parents by hand. Any write touching a parent does this for that parent too. |

### Workflow: what is ready, what to schedule

| Command | What it does |
| --- | --- |
| `mfw board ready [--type t] [--under id] [--json] [--unblocks] [field=a\|b ...]` | Documents that can start: status in `queued` and every dependency (`depends_on` plus hierarchy children) finished. `--unblocks` adds how many open documents each one frees. |
| `mfw board levels [--under id] [--format md\|tsv\|json]` | Each document's level: the longest dependency chain below it. Level 0 starts now, level 1 after those, and so on. |
| `mfw board view board [--type t] [--under id] [--format md\|tsv\|json]` | Counts per type and status, with the status class. |
| `mfw board graph [--under id] [--format mermaid\|dot\|json] [--all]` | The dependency graph (arrows run dependency to dependent; children dashed; ready highlighted). Finished documents only with `--all`. |
| `mfw board plan [--under id] [--max n] [--json]` | A conflict-free batch of ready documents to start in parallel: ranked by what they unblock, skipping any whose file scope overlaps work in progress or an earlier pick (reasons listed). Needs `ownership` to avoid file clashes; without it nothing conflicts. When nothing can start it lists the in-progress work blocking the most tasks and what becomes ready when it finishes. |
| `mfw board conflicts [--type t] [--json]` | Live documents whose file scopes overlap with nothing ordering them (`check` fails on them). |

File scopes are opt-in (`ownership: {field, exemptions?}` on a type). The exemptions
file lets two documents share files on purpose: `append_only` globs, and `pairs` of
`{cards: [A, B], paths: [...]}`.

### Transition verbs

The `transitions:` of a type become commands: `mfw board <verb> <id> [<text>] [--type t]
[--date YYYY-MM-DD] [--commit] [--push] [--json]`. Examples with the config above:

```sh
mfw board start ABC-12                       # todo -> doing, checked atomically under the lock
mfw board done ABC-12 "landed in abc123"     # text is required exactly when the verb declares `arg`
mfw board done ABC-12 "backfill" --date 2026-09-30   # a verb's `date` field is today; backdate explicitly
mfw board done ABC-12 "..." --commit         # then commit ONLY that document's file
```

`--commit` commits just that file (other changes stay out); `--push` implies it and
then pushes. Where git has no change to the file, nothing is committed and the
call says so. Neither goes into a repository inside the board's, so `--push`
pushes no submodule: where your git settings ask for submodules it only checks
that their commits are pushed, and with `push.recurseSubmodules=only` it pushes
nothing. Both refuse a repository the folder is not shown to own: a `.git` file
that no worktree record or `core.worktree` ties back to that folder, a
`commondir` in a `.git` folder, a link in it that leads out of it, a link or
pointer that goes through `/proc` or `/dev/fd`, one that cannot be looked up
(only a missing one, or one with a file in its way, counts as missing), or
borrowed objects (alternates). A git directory made with `--separate-git-dir` must name
its folder: `git --git-dir=<git directory> config core.worktree <folder>`.
A document folder that is a submodule with its `.git` folder still in place
counts as another repository: `git submodule absorbgitdirs` in the board's
repository moves it where `--commit` takes it. `--commit` also looks through the
repository's `lfs` and `annex` stores for a link that leads out, since your own
large-file filter writes there; on a large store that takes a few seconds. A
repository, a link in its `.git` or a recorded folder whose name holds a line
break, a backslash or bytes that are not valid Unicode is refused
too.
Dates are never read out of the text. A wrong current status exits 1
with the file untouched. A parent cannot finish while a child is open.

### Claiming work (optional)

| Command | What it does |
| --- | --- |
| `mfw board claim <id> [--run id] [--worktree path] [--lease-ms n] [--from status]` | Bind a ready task to a run and worktree under one lock, checking dependencies and file-scope overlap with active tasks. Does not change status. |
| `mfw board release <id> --run <id>` | Unbind it. Transitions into a finished or parked status release it too. |

### The skill

| Command | What it does |
| --- | --- |
| `mfw board skill install [--global] [--here] [--target list] [--dry-run]` | Copy the mfw board skill into detected agent tools (claude, codex, opencode, pi), at the git root (`--here`: the current directory) or per user (`--global`). Skips a tool that already reads another install. |
| `mfw board shim install [--dir dir] [--dry-run]` | Write an `mfw-board` launcher (a two-line `sh` script that runs this checkout's CLI under bun) into `dir`, default `~/.local/bin`, so `mfw-board` is on PATH for scripts. Run it once as `packages/board/src/cli.ts shim install` (the file itself). The launcher passes bun's `--config=/dev/null --no-env-file`. Never overwrites a file it did not write; re-running is a no-op, and a launcher an older mfw wrote (`outdated`) is rewritten. |
| `mfw board shim status [--dir dir]` | Whether the launcher is installed, outdated (the checkout moved) or missing. |
| `mfw board skill status [--global] [--target list]` | Where it is installed and whether it is current. |

## Typical flow

```sh
mfw board ready --unblocks            # what can start, and what finishing it frees
mfw board plan --max 4                # a batch that will not collide
mfw board claim ABC-12                # optional: bind it to your worktree
mfw board start ABC-12
mfw board note ABC-12 "found the cause"
mfw board checklist ABC-12 acceptance done c2
mfw board done ABC-12 "landed in abc123" --commit
mfw board graph --under ABC-3 > plan.mmd
```

`create` and `update` take the body from `--body <text>` or `--body-file <path>` (`-` reads stdin), which avoids argv limits and shell quoting for long bodies. `mfw board --help` and `mfw board <command> --help` print usage and exit 0; for `create`/`update` they also list each field's allowed values.
