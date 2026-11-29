/** A complete, made-up fleet section for tests of the profile and compiler. */
import { FLEET_RULES } from "@mfw/plugin-api/harness-registry";
import type {
	FleetCli,
	FleetMounts,
} from "../../src/containment/fleet-config.ts";

const FILES =
	/(\.(json|jsonl|md|toml)|^\.env|^\.sandbox_migration|^installation_id)$/;
const kindOf = (rel: string) => (FILES.test(rel) ? "file" : "dir");

/**
 * `login: false` is an API key launch. With a login, Claude gets its separate
 * login dir and the account pin, and Codex the form of a stored API key: the
 * file alone, read-only, in the private config dir.
 */
export function fleetMounts(
	cli: FleetCli,
	dirs: { launch: string; template: string; login?: string },
	login: boolean = true,
): FleetMounts {
	const rule = FLEET_RULES.get(cli);
	if (!rule) throw new Error(`no rule for ${cli}`);
	const loginDir = dirs.login ?? `${dirs.template}-login`;
	return {
		cli,
		root: `${dirs.launch}/root`,
		...(login && rule.login.mode === "own-dir"
			? { loginDir, policyDir: `${dirs.launch}/policy` }
			: {}),
		...(login && rule.login.mode === "lent-file"
			? {
					loginFiles: [...rule.shared].map((rel) => ({
						rel,
						source: `${loginDir}/${rel}`,
					})),
				}
			: {}),
		readOnly: rule.readOnly.map((rel) => ({
			rel,
			source: `${dirs.template}/${rel}`,
			kind: kindOf(rel),
		})),
		private: [
			{
				rel: rule.transcriptDir,
				source: `${dirs.launch}/${rule.transcriptDir}`,
				kind: "dir",
			},
		],
	};
}
