# Experimental features

mfw is pre-release. The features below work to some degree, but they have not
reached the safety or testing bar of the default local sandbox. Their behaviour
and settings can change without notice. Do not rely on them for anything you
cannot afford to lose.

| Feature | Status | How it is switched on | Main limit |
| --- | --- | --- | --- |
| [Remote targets (SSH)](#remote-targets-ssh-and-runpod) | off by default, never autonomous | `MFW_EXPERIMENTAL_REMOTE=1` | no sandbox-profile parity; work does not come back yet |
| [RunPod](#remote-targets-ssh-and-runpod) | off by default, never autonomous | `MFW_EXPERIMENTAL_REMOTE=1` plus account setup | same, and it spends money |
| [ACP agents](#acp-agents) | not runnable locally | none | no sandbox profile yet |
| [Scoped API tokens](#scoped-api-tokens) | on, awaiting outside review | `mfw auth token create` | no second-party review yet |
| [Checks without dependencies](#checks-without-dependencies) | always | none | a check that needs `node_modules` and the like cannot pass yet |
| [Passkeys](#passkeys) | on, awaiting review | Settings > Passkeys | Chrome's virtual authenticator only |
| [Host-run triggers](#host-run-triggers) | inert until armed | arm in the Triggers view | run as your user |
| [Tailscale and proxy exposure](#tailscale-and-proxy-exposure) | opt-in | `MFW_LISTEN_SOCKET`, `MFW_TRUSTED_PROXIES` | not run against a real `tailscale serve` |
| [Codex under the sandbox](#codex-under-the-sandbox) | enabled, unproven | choose Codex as the provider | inner sandbox conflict, not retested |
| [Model endpoints and OpenRouter](#model-endpoints-and-openrouter) | opt-in | provider settings | prompts and code go to that service |

`mfw doctor` reports the host and project settings behind several of these, such
as isolation, exposure and egress. It does not yet list every active item here.

## Remote targets (SSH and RunPod)

Remote execution is gated by `MFW_EXPERIMENTAL_REMOTE=1` and is refused for
autonomous runs (`packages/daemon/src/remote-experimental.ts`). A remote agent
runs in a same-uid `bwrap` with open network access, so none of the local egress
protections apply to it. RunPod also rents paid machines, so check your account
for leftovers after using it.

A remote run is staged from the trusted primary (the base commit, or the work
an earlier run handed back). What it collects is written into the run's local
clone, but nothing turns that into an imported result yet, so a remote run's
work is not verified or merged.

## ACP agents

Cursor, Gemini CLI, opencode, pi and other Agent Client Protocol agents have no
sandbox profile yet. Every local run is sandboxed, so a launch on one of them is
refused, and so are the brain's chat and the change-review critic on an ACP
transport. Their adapters remain for the day they get a profile.

## Scoped API tokens

Tokens for MCP clients and scripts have had an internal security review. They
stay labelled experimental until a second party reviews them. Prefer short
lifetimes and the narrowest scope.

A token for one project is bound to that project's identity and repository path,
not to its name. Renaming the project keeps it. Moving or copying the repository,
or attaching another one under the same name, does not give it access. The
project must be attached before you create such a token. Tokens that an earlier
version bound by name reach nothing: create new ones.

## Passkeys

Passkey signatures are verified by `@simplewebauthn/server`. mfw's own checks
around it, including the limit to ES256 and EdDSA keys (the library checks only
the algorithm label), are listed in the
[threat model](threat-model.md#9-network-clients-to-the-control-plane). It is
tested with a software authenticator and Chrome's virtual authenticator, and
has had internal security reviews, but has not been tried on real devices. CI must run `bun run smoke:auth` with Chrome
installed and `MFW_SMOKE_CHROME=1`: that is the only run against a signer other
than mfw's own test authenticator, and without the variable a missing Chrome only
skips it. RSA keys (RS256), which some older Windows
Hello setups create, are not accepted.

Adding a passkey needs the browser to report the `credProps` extension, which
says whether the passkey was stored on the device. mfw refuses the passkey
when the browser leaves it out, because one that is not stored there could
never sign in. Chrome reports it (tested with its virtual authenticator).
Recent Firefox and Safari releases are expected to, but that has not been
checked here. Older releases, and password-manager extensions that take over
WebAuthn without passing it through, cannot add a passkey; use the password
or another browser. The password always keeps working.

## Checks without dependencies

A check runs in a disposable clone of the commit. It has the repository's
tracked files, the approved environment, and the dependencies `env.setup`
installed. Anything else it needs is reported as an infrastructure result rather
than a failure. A project with a dev environment (`.envrc`, `mise.toml`, a flake
devShell, devenv) runs once you approve it with `mfw env allow`; see
[environments.md](environments.md).

## Host-run triggers

A trigger with a `script` action runs an owner-approved command on the host, as
your user and outside the sandbox. Arming pins the command to its commit's whole
tree and runs it from a sealed checkout. The pin controls what starts, but the
command can then do anything you can. Review the file list when you arm one.

Arming and its secret grants belong to one project identity at one repository
path. After moving the repository, arm its triggers again. Arming saved by an
earlier version, which kept it under the project's name, is not used: every
trigger starts unarmed, and each project's inbox lists what to arm again.

## Tailscale and proxy exposure

[exposure.md](exposure.md) describes the private-socket setup. It has been tested
with a simulated proxy, not with a real `tailscale serve`. Run
`tools/tailscale-serve-check.sh` and the browser checklist before relying on it.

## Codex under the sandbox

The Codex bridge requests Codex's `workspace-write` sandbox, while mfw's sandbox
disables the nested user namespaces such a sandbox normally needs. In earlier
experiments this made Codex's shell calls fail, and the current path has not been
retested with a real CLI. mfw verifies results on the host, so a run that did no
work does not pass its checks. Expect Codex task runs to need work.

## Model endpoints and OpenRouter

OpenAI-compatible endpoints and OpenRouter receive the prompts and code a run
sends them. Their keys are stored in `$MFW_HOME/credentials.json`.
