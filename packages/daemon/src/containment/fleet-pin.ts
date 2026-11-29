/**
 * Which account a run's login must belong to (docs/agent-config.md, "A
 * swapped login").
 *
 * A run can overwrite the login it is given with another account's. Both CLIs
 * fetch configuration that belongs to the signed-in account (hooks, env,
 * helpers), so a later run would execute what that account says. The pin is the
 * CLI's own admin setting, written by the host into a managed policy directory
 * the sandbox sees read-only. The account id comes from the owner's own
 * sign-in, before any run could touch it. It is an identifier, not a secret,
 * and no token file is read for it.
 */

import { rmSync } from "node:fs";
import {
	type FleetCli,
	readJson,
	stateFile,
	writeState,
} from "./fleet-paths.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isAccountId = (id: string): boolean => UUID.test(id);

const pinFile = (mfwHome: string, cli: FleetCli) =>
	stateFile(mfwHome, `${cli}.account.json`);

/** Claude's organisation id, or Codex's ChatGPT workspace id; null when unset. */
export function readAccountPin(mfwHome: string, cli: FleetCli): string | null {
	const id = (readJson(pinFile(mfwHome, cli)) as { id?: unknown })?.id;
	return typeof id === "string" && isAccountId(id) ? id.toLowerCase() : null;
}

export function writeAccountPin(
	mfwHome: string,
	cli: FleetCli,
	id: string | null,
): void {
	if (id === null) {
		rmSync(pinFile(mfwHome, cli), { force: true });
		return;
	}
	if (!isAccountId(id)) throw new Error("an account id is a UUID");
	writeState(pinFile(mfwHome, cli), { id: id.toLowerCase() });
}

/**
 * The managed policy files for one launch, by name inside the CLI's system
 * policy directory (`/etc/claude-code`, `/etc/codex`); null when there is
 * nothing to pin.
 */
export function managedPolicyFiles(
	cli: FleetCli,
	pin: string | null,
): Record<string, string> | null {
	if (pin === null || !isAccountId(pin)) return null;
	const id = pin.toLowerCase();
	return cli === "claude"
		? {
				// Claude asks the server which organisation the stored token is of,
				// and refuses to start for any other.
				"managed-settings.json": `${JSON.stringify({ forceLoginOrgUUID: id }, null, 2)}\n`,
			}
		: {
				"requirements.toml": `allowed_chatgpt_workspaces = ["${id}"]\n`,
				"managed_config.toml": `forced_chatgpt_workspace_id = "${id}"\n`,
			};
}

/**
 * The vendor's managed settings page asks admins to also set the sign-in pins
 * on its servers "until every client runs 2.1.299 or later", so an older
 * claude may not apply a pin from a file. The check itself was read in
 * {@link PIN_READ_IN}. Neither was seen with a real CLI.
 */
const PIN_SINCE = "2.1.299";
const PIN_READ_IN = "2.1.332";

const older = (a: string, b: string): boolean => {
	const [x, y] = [a, b].map((v) => v.split(".").map(Number));
	for (let i = 0; i < 3; i++) {
		const d = (x?.[i] ?? 0) - (y?.[i] ?? 0);
		if (d !== 0) return d < 0;
	}
	return false;
};

/** What a claude of this version is known to do with the pin. */
export interface ClaudePinVersion {
	/** `too-old` may ignore the pin; `unknown` could be that old. */
	state: "ok" | "too-old" | "unknown";
	words: string;
	fix?: string;
}

export function claudePinVersion(
	version: string | null | undefined,
): ClaudePinVersion {
	const fix = `update Claude Code to ${PIN_SINCE} or later, or give claude agents an API key, which leaves no login a run could swap`;
	if (!version || !/^\d+\.\d+\.\d+/.test(version)) {
		return {
			state: "unknown",
			words: `NOT CHECKED: mfw could not read claude's version, so it cannot tell whether claude applies the pin. This blocks nothing: mfw lets claude agents start all the same`,
			fix: `check that \`claude --version\` says ${PIN_SINCE} or later`,
		};
	}
	if (older(version, PIN_SINCE)) {
		return {
			state: "too-old",
			words: `claude ${version} is TOO OLD: before ${PIN_SINCE} it may not apply the account pin, so a run that swaps the login could hand later runs to another account`,
			fix,
		};
	}
	return {
		state: "ok",
		words:
			version === PIN_READ_IN
				? `claude ${version}: the version the pin was read in`
				: older(PIN_READ_IN, version)
					? `claude ${version}: newer than ${PIN_READ_IN}, where the pin was read`
					: `claude ${version}: at or above ${PIN_SINCE}, as the vendor's page asks; the pin was read in ${PIN_READ_IN}`,
	};
}
