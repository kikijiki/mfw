/**
 * The ask-first card for a project's dev environment (decision rights, the
 * B5 card mechanism): raised when a dispatch finds the environment at the
 * integrated base not approved, or changed since the approval. It shows
 * exactly the commit and every file and hash approving it records, and
 * approving it is the same gesture as `mfw env allow --rev <commit>`.
 *
 * Approval is bound to that content: when the owner says yes, the files at
 * the card's commit are hashed again, and the card fails as stale unless they
 * are byte for byte what it showed. A decline denies the environment.
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import type { ProjectDbHandle } from "@mfw/db/client";
import { appendEvent, type EventBus } from "@mfw/db/eventlog";
import { ulid } from "@mfw/db/ids";
import { brainActions } from "@mfw/db/schema";
import type { EnvConfig } from "./dev-env-config.ts";
import { type ApprovalPlan, planLines } from "./dev-env-plan.ts";
import { type DevEnvResolution, narrowerWords } from "./dev-env-resolve.ts";
import {
	allowEnv,
	denyEnv,
	EnvTrustStore,
	envConfigHash,
	type Narrower,
	proposeApproval,
} from "./dev-env-trust.ts";

/**
 * What an approved evaluation can reach, said plainly. The run's proxy
 * contains its own commands, not the nix daemon: an accepted risk, the same
 * trust as `direnv allow` on the host (threat model R21).
 */
export function envReachStatement(source: string): string {
	const proxied =
		"Inside the env-build sandbox its own commands reach the network only through the run's proxy, which allows the listed hosts.";
	if (source === "mise" || source === "none" || source === "setup")
		return proxied;
	return `${proxied} A nix-based source also uses the host's nix daemon, which fetches and builds with this host's network OUTSIDE the proxy, can reach this machine's loopback services, and can read the whole Nix store.`;
}

/** How many of the files an approval missed a card keeps. */
const NARROWER_LISTED = 50;

/** `brain_actions.tool` of the card. Not an act tool: the brain cannot call it. */
export const ENV_ALLOW_TOOL = "env_allow";

export interface EnvCardArgs {
	project: string;
	commit: string;
	source: string;
	files: { path: string; sha256: string }[];
	/** For a drift: what changed since the approved commit. */
	changed?: string[];
	previousCommit?: string;
	/** The approval of `previousCommit` covers less than is evaluated at it. */
	narrower?: Narrower;
	setup?: string[];
	configHash: string;
	/** `env.trustedDependencies`: lifecycle scripts run when not empty. */
	trustedDependencies?: string[];
	/** What the owner reads: the whole-tree diff, or the files that shape it. */
	plan?: ApprovalPlan;
}

const digest = (
	args: Pick<EnvCardArgs, "commit" | "files" | "configHash" | "narrower">,
) =>
	createHash("sha256")
		.update(
			[
				args.commit,
				args.configHash,
				...args.files.map((f) => `${f.path}\0${f.sha256}`),
				// A question of its own: the card that gave the narrower approval
				// showed the same files.
				...(args.narrower ? [JSON.stringify(args.narrower)] : []),
			].join("\n"),
		)
		.digest("hex")
		.slice(0, 32);

/** The card's arguments for a refusal the owner can answer, or null for any other. */
export function envCardArgs(
	project: string,
	config: EnvConfig | undefined,
	r: DevEnvResolution,
): EnvCardArgs | null {
	if (r.kind !== "refused" || !r.commit || !r.status) return null;
	const s = r.status;
	if (s.state !== "not_approved" && s.state !== "drifted") return null;
	const kind = s.detection.kind;
	return {
		project,
		commit: r.commit,
		source:
			kind === "none" ? "setup" : kind === "unsupported" ? "unsupported" : kind,
		files: s.detection.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
		...(s.state === "drifted"
			? {
					changed: s.changed,
					previousCommit: s.record.commit,
					...(s.narrower
						? {
								narrower: {
									...s.narrower,
									paths: s.narrower.paths.slice(0, NARROWER_LISTED),
								},
							}
						: {}),
				}
			: {}),
		...(config?.setup?.length ? { setup: [...config.setup] } : {}),
		configHash: envConfigHash(config),
		...(config?.trustedDependencies?.length
			? { trustedDependencies: [...config.trustedDependencies] }
			: {}),
	};
}

/**
 * Raise the card once per commit and content: the idempotency key carries
 * both, so a dispatch that keeps being refused does not pile up cards.
 */
export async function raiseEnvCard(
	handle: ProjectDbHandle,
	bus: EventBus,
	args: EnvCardArgs,
	now: () => Date = () => new Date(),
): Promise<boolean> {
	const actionId = ulid();
	const stored = await handle.withTx(async (tx) => {
		const inserted = await tx
			.insert(brainActions)
			.values({
				id: actionId,
				idemKey: `env_allow:${digest(args)}`,
				sessionId: "dev-env",
				turnRunId: `env-${args.commit.slice(0, 12)}`,
				tool: ENV_ALLOW_TOOL,
				args: args as unknown as Record<string, unknown>,
				status: "held",
				effects: {
					rights: {
						actionClass: "host_executed_merge",
						cause: "default",
						classes: ["host_executed_merge"],
					},
				},
				createdAt: now(),
			})
			.onConflictDoNothing()
			.returning({ id: brainActions.id });
		if (inserted.length === 0) return null;
		return appendEvent(tx, {
			type: "brain.action",
			payload: {
				actionId,
				tool: ENV_ALLOW_TOOL,
				status: "held",
				sessionId: "dev-env",
			},
		});
	});
	if (stored) bus.publish([stored]);
	return stored !== null;
}

/** The card's text: what approving records, file by file. */
export function describeEnvCard(raw: Record<string, unknown>): {
	title: string;
	detail: string;
} {
	const a = raw as unknown as EnvCardArgs;
	const files = Array.isArray(a.files)
		? a.files
				.map((f) => `${f.path} (sha256 ${String(f.sha256).slice(0, 16)}…)`)
				.join(", ")
		: "";
	const changed =
		Array.isArray(a.changed) && a.changed.length
			? ` Changed since the approved commit ${String(a.previousCommit ?? "").slice(0, 12)}: ${a.changed.join(", ")}.`
			: "";
	const narrower = a.narrower
		? ` The approval of ${String(a.previousCommit ?? "").slice(0, 12)} ${narrowerWords(a.narrower, String(a.previousCommit ?? "").slice(0, 12))}.`
		: "";
	const trusted =
		Array.isArray(a.trustedDependencies) && a.trustedDependencies.length
			? ` LIFECYCLE SCRIPTS ON for the install (trustedDependencies: ${a.trustedDependencies.join(", ")}).`
			: Array.isArray(a.setup) && a.setup.length
				? " Lifecycle scripts are off for the install."
				: "";
	const setup =
		Array.isArray(a.setup) && a.setup.length
			? ` Setup commands: ${a.setup.map((c) => JSON.stringify(c)).join(", ")}.`
			: "";
	const plan = a.plan ? ` ${planLines(a.plan).join("\n").slice(0, 6000)}` : "";
	return {
		title: `decide: dev environment of ${a.project} at ${String(a.commit).slice(0, 12)}`,
		detail: `A yes lets mfw evaluate this ${a.source} environment, once, at commit ${a.commit}, and give the result to every run. ${envReachStatement(String(a.source))} It records these files: ${files}.${changed}${narrower}${setup} ${trusted} Declining refuses the project's runs until \`mfw env allow\`.${plan}`,
	};
}

/**
 * Carry out the owner's answer. Approve: only if the files at the card's
 * commit are still exactly the ones shown.
 */
export async function applyEnvCard(
	input: {
		mfwHome: string;
		root: string;
		config: EnvConfig | undefined;
	},
	raw: Record<string, unknown>,
	approved: boolean,
): Promise<{ ok: true } | { ok: false; message: string }> {
	const a = raw as unknown as EnvCardArgs;
	const root = realpathSync(input.root);
	const store = new EnvTrustStore(input.mfwHome);
	if (!approved) {
		await denyEnv(store, {
			project: a.project,
			root,
			commit: a.commit,
			config: input.config,
			via: "card",
		});
		return { ok: true };
	}
	const setting = input.config?.source ?? "auto";
	const { detection, configHash } = await proposeApproval({
		project: a.project,
		root,
		commit: a.commit,
		setting,
		config: input.config,
	});
	const now = detection.files.map((f) => `${f.path}\0${f.sha256}`).join("\n");
	const shown = (a.files ?? []).map((f) => `${f.path}\0${f.sha256}`).join("\n");
	if (detection.kind === "unsupported") {
		return { ok: false, message: `${detection.reason}. Fix: ${detection.fix}` };
	}
	if (now !== shown || configHash !== a.configHash) {
		return {
			ok: false,
			message:
				"the environment files or the project's env config changed since this card was raised; the next dispatch raises a new card",
		};
	}
	await allowEnv(store, {
		project: a.project,
		root,
		commit: a.commit,
		setting,
		config: input.config,
		via: "card",
	});
	return { ok: true };
}
