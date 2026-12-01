import {
	type CheckIssue,
	type CheckRuleInfo,
	type CheckStat,
	collectIssues,
	errorText,
	listAllDocuments,
	quoted,
	ruleCatalog,
} from "@mfw/board-core";
import { ownerRootsFile, readRootBook, rootSettings } from "../owner-roots.ts";
import { CliError, type Command, type CommandContext } from "./types.ts";
import { checkUnder, descendantsOf } from "./workflow-shared.ts";

/** Where an issue points: a document, or a line of an external file. */
function subjectOf(i: CheckIssue): string {
	if (i.file !== undefined) return i.line ? `${i.file}:${i.line}` : i.file;
	if (i.id) return `${i.type ?? ""} ${i.id}`.trim();
	return i.path ?? "(unknown)";
}

function ruleList(ctx: CommandContext, rules: readonly CheckRuleInfo[]): void {
	if (ctx.json) {
		ctx.out(JSON.stringify(rules));
		return;
	}
	for (const r of rules) {
		ctx.out(`${r.id}\t${r.severity}\t${r.reads}\t${r.description}`);
	}
}

export const check: Command = {
	name: "check",
	usage: [
		"check [<id>] [--rule a,b] [--under <id>] [--board-only] [--root name=path] [--strict] [--json]",
		"      (every rule: structure, references, hierarchy, cycles, readiness, file scopes, field rules, refs;",
		"       exit 1 on an error issue, 3 if a check cannot run; advisory issues print but pass unless --strict;",
		"       --under reports only issues on documents in that subtree and skips the refs rules, which name files)",
		"check --list [--json]   (the rules, their severity and what they read)",
	],
	async run(ctx, args) {
		if (args.positional.length > 1)
			throw new CliError("check takes at most one id", 2);
		const [id] = args.positional;
		if (args.override) {
			throw new CliError(
				"--override applies to writes; check always reports every violation",
				2,
			);
		}
		if (args.list) {
			ruleList(ctx, ruleCatalog(ctx.project.config));
			return;
		}
		const known = new Set(ruleCatalog(ctx.project.config).map((r) => r.id));
		for (const r of args.rule ?? []) {
			if (!known.has(r)) {
				throw new CliError(
					`unknown rule '${r}' (rules: ${[...known].join(", ")})`,
					2,
				);
			}
		}
		const { config, store, root } = ctx.project;
		const unknown = Object.keys(args.roots ?? {}).find(
			(name) => !(name in (config.roots ?? {})),
		);
		if (unknown !== undefined) {
			throw new CliError(
				`--root: board.yaml declares no such root (it declares: ${Object.keys(config.roots ?? {}).join(", ") || "none"})`,
				2,
			);
		}
		const elsewhere =
			!args.boardOnly &&
			((config.refs ?? []).length > 0 ||
				(config.coverage ?? []).some((c) => c.root !== undefined));
		const told = new Set<string>();
		let issues: CheckIssue[];
		let within: Set<string> | undefined;
		const stats: CheckStat[] = [];
		try {
			// One listing for the whole run (check takes no locks, so it is consistent).
			const docs = await listAllDocuments(store, config);
			if (id !== undefined && !docs.some((d) => d.id === id)) {
				throw new CliError(`'${id}' not found`, 2);
			}
			checkUnder(config, docs, args.under);
			if (args.under !== undefined) {
				within = descendantsOf(config, docs, args.under);
				within.add(args.under);
				const refsIds = new Set((config.refs ?? []).map((r) => r.id));
				if (
					args.rule?.length &&
					args.rule.every((r) => refsIds.has(r)) &&
					!ctx.json
				) {
					ctx.err(
						"note: refs rules report a file and line, never a document, so --under skips them",
					);
				}
			}
			// Your record is read only when a rule looks outside the board.
			const owner = elsewhere
				? rootSettings(
						ctx.project,
						await readRootBook(ownerRootsFile(ctx.env, root)),
						ctx,
					)
				: undefined;
			issues = await collectIssues(store, config, root, {
				docs,
				...(owner ? { owner } : {}),
				// A root read from somewhere the board does not mean is said aloud.
				onRoot: (name, dir, from) => {
					const note = `note: root '${name}' is read from ${quoted(dir)}, as ${from} says`;
					if (!told.has(note)) ctx.err(note);
					told.add(note);
				},
				// A subtree report keeps document-keyed issues only; `refs` issues
				// name a file and line, so --under always dropped them.
				documentsOnly: args.under !== undefined,
				...(args.rule && args.rule.length > 0
					? { rules: new Set(args.rule) }
					: {}),
				boardOnly: args.boardOnly,
				stats,
				cwd: ctx.cwd,
				env: ctx.env,
				...(args.roots ? { rootOverrides: args.roots } : {}),
			});
		} catch (e) {
			if (e instanceof CliError) throw e;
			throw new CliError(errorText(e), 3);
		}
		const only = args.rule && args.rule.length > 0 ? new Set(args.rule) : null;
		issues = issues.filter(
			(i) =>
				(only === null || only.has(i.rule)) &&
				(id === undefined || i.id === id || i.related?.includes(id)) &&
				(within === undefined || (i.id != null && within.has(i.id))),
		);
		const errors = issues.filter((i) => i.severity === "error").length;
		const advisory = issues.length - errors;
		const failed = errors > 0 || (args.strict && advisory > 0);
		if (ctx.json) {
			ctx.out(
				JSON.stringify({
					ok: !failed,
					issues,
					...(stats.length > 0 ? { scans: stats } : {}),
				}),
			);
		} else {
			for (const i of issues) {
				ctx.out(`${i.severity} ${i.rule} ${subjectOf(i)}: ${i.message}`);
			}
			for (const s of stats) {
				ctx.out(
					s.kind === "refs"
						? `scanned ${s.rule}: ${s.matches} ref(s) in ${s.files} file(s)${s.skipped > 0 ? `, ${s.skipped} skipped` : ""}`
						: `coverage ${s.rule}: ${s.open} open of ${s.rows} row(s), ${s.covered} covered, ${s.waived} waived`,
				);
			}
			if (issues.length === 0) ctx.out("ok");
			else if (!failed) ctx.out(`ok: ${advisory} advisory issue(s)`);
		}
		if (failed) throw new CliError("", 1);
	},
};
