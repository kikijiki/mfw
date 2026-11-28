import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

/**
 * No new way out. The types stop free text reaching a notifier (`OutwardText`),
 * and the sink treats anything that slips past them as unchecked. This stops a
 * NEW sender: one that talks to the sinks itself, mints the type with a cast, or
 * calls the notifier from a file nobody has looked at.
 */

const ROOT = join(import.meta.dir, "../../..");
const sources = [...new Glob("packages/*/src/**/*.ts").scanSync({ cwd: ROOT })]
	.filter((f) => !f.endsWith(".test.ts"))
	.map((f) => ({ file: f, text: readFileSync(join(ROOT, f), "utf8") }));

const files = (pattern: RegExp) =>
	sources
		.filter((s) => pattern.test(s.text))
		.map((s) => s.file)
		.sort();

/** Every file that calls a notifier, with where its text comes from. */
const SENDERS: Readonly<Record<string, string>> = {
	"packages/daemon/src/boot.ts":
		"the lead's page as built; host templates; two typed pass-through adapters",
	"packages/daemon/src/finalize/step-runner.ts":
		"kinds only, and the quoted scope note",
	"packages/daemon/src/supervisor.ts": "activityMessage: host templates",
	"packages/daemon/src/triggers/notify-action.ts": "host template, quoted",
	"packages/daemon/src/triggers/service.ts": "host template, quoted",
};

const CALL =
	/(?:notifier\??|this\.deps|deps\.notifier)\s*\.\s*(?:notify|send)\??\.?\(|\bnotify(?:Stuck)?\(\s*(?:"[a-z_]+"|kind\b|reason\b)/;

describe("every way out goes through outward.ts", () => {
	test("the scan sees the sources", () => {
		expect(sources.length).toBeGreaterThan(200);
	});

	test("only the sinks read the webhook, the command and the sink's environment", () => {
		expect(files(/MFW_NOTIFY_(?:MESSAGE|TYPE):/)).toEqual([
			"packages/daemon/src/notify.ts",
		]);
		expect(
			files(
				/cfg\.(?:webhook|command)\b[^\n]*\b(?:fetch|sh)\b|fetch\(this\.cfg\.webhook/,
			),
		).toEqual(["packages/daemon/src/notify.ts"]);
		const sink = sources.find((s) => s.file.endsWith("daemon/src/notify.ts"));
		expect(sink?.text).toContain("wireText(notification.message)");
	});

	test("only these files call a notifier: a new one is read before it is added", () => {
		const others = files(CALL).filter(
			(f) =>
				!f.endsWith("/notify.ts") &&
				// JSON-RPC "notify" on an agent bridge's own pipe, inside this machine.
				!f.startsWith("packages/daemon/src/agents/bridges/"),
		);
		expect(others).toEqual(Object.keys(SENDERS));
	});

	test("a message handed to a notifier is built there, or passed on whole", () => {
		const bad: string[] = [];
		for (const { file, text } of sources) {
			if (!(file in SENDERS)) continue;
			// The object of each notify call: every `message:` in it.
			for (const call of text.matchAll(/\.notify\??\.?\(\s*"[a-z_]+",\s*\{/g)) {
				let depth = 1;
				let i = call.index + call[0].length;
				const from = i;
				for (; depth > 0 && i < text.length; i++)
					depth += text[i] === "{" ? 1 : text[i] === "}" ? -1 : 0;
				const body = text.slice(from, i);
				for (const m of body.matchAll(/\bmessage\b(\s*:\s*([^\n]*))?/g)) {
					const value = m[2];
					// Shorthand passes on a value typed `OutwardText`.
					if (value === undefined) continue;
					const built =
						/^(?:hostLine`|activityMessage\(|detail\.error\b)/.test(value) ||
						value === "";
					if (!built) bad.push(`${file}: message: ${value}`);
				}
			}
		}
		expect(bad).toEqual([]);
	});

	test("the type is made only in outward.ts: no cast, no direct template call", () => {
		expect(files(/as\s+(?:unknown\s+as\s+)?OutwardText\b/)).toEqual([]);
		expect(
			files(/\bhostLine\s*\(/).filter((f) => !f.endsWith("/outward.ts")),
		).toEqual([]);
		expect(files(/new Outward\(/)).toEqual(["packages/daemon/src/outward.ts"]);
		for (const { file, text } of sources)
			if (file in SENDERS)
				expect([
					file,
					/\bas (?:any|never)\b[^\n]*message|message[^\n]*\bas (?:any|never)\b/.test(
						text,
					),
				]).toEqual([file, false]);
	});

	test("the lead's notices in the inbox are built there too", () => {
		const inbox = sources.find((s) => s.file.endsWith("daemon/src/inbox.ts"));
		expect(inbox?.text).toContain(
			["title: `brain: $", "{introduced(written.title)}`"].join(""),
		);
		expect(
			files(/kind:\s*"brain_notice"/).filter((f) => !f.includes("/lead/")),
		).toEqual(["packages/daemon/src/inbox.ts"]);
	});
});
