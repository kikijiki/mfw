/**
 * Reads what a commit's environment files name, in a process of its own, and
 * says what that cost: `bun env-words-measure.ts <root> <commit> <path>...`
 * (the paths are asked for as watched files are).
 */
import { readFileSync } from "node:fs";
import {
	approvalPlan,
	rootNamedPaths,
} from "../../src/containment/dev-env-plan.ts";
import { hashCommitFiles } from "../../src/containment/dev-env-sources.ts";

const [root, commit, ...asked] = process.argv.slice(2) as [
	string,
	string,
	...string[],
];
const began = performance.now();
let last = began;
let longestGap = 0;
const beat = setInterval(() => {
	const now = performance.now();
	longestGap = Math.max(longestGap, now - last);
	last = now;
}, 10);
const said = async (work: () => Promise<unknown>) =>
	work().then(
		(v) => JSON.stringify(v).length,
		(e: Error) => e.message.length,
	);
const lengths = [
	await said(() => rootNamedPaths(root, commit)),
	await said(() => approvalPlan(root, commit, null)),
	...(asked.length
		? [
				await said(() =>
					hashCommitFiles(
						root,
						commit,
						asked.map((n) => `lib/${"a/".repeat(Number(n))}x`),
						{ through: "follow" },
					),
				),
			]
		: []),
];
clearInterval(beat);
longestGap = Math.max(longestGap, performance.now() - last);
const peak = Number(
	/VmHWM:\s+(\d+) kB/.exec(readFileSync("/proc/self/status", "utf8"))?.[1],
);
console.log(
	JSON.stringify({
		ms: Math.round(performance.now() - began),
		gap: Math.round(longestGap),
		peakMb: Math.round(peak / 1024),
		longest: Math.max(...lengths),
	}),
);
