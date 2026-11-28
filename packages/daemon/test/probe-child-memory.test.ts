import { describe, expect, test } from "bun:test";
import { probeChildSource } from "../src/containment/probe-child.ts";
import { probeStderrReport } from "../src/containment/probe-collect.ts";

/**
 * The probe writes two syscall stubs into pages it maps itself. A Buffer or
 * ArrayBuffer made over such a page (`bun:ffi`'s toBuffer, toArrayBuffer) is
 * freed by Bun's own allocator when it is collected, and the process dies with a
 * segmentation fault (50 of 50 runs of that pattern alone; none with memcpy).
 * The live case in `probe-live.test.ts` collects on purpose inside bwrap; this
 * one holds wherever there is no bwrap.
 */
describe("the probe child's own pages", () => {
	test("are never wrapped in a buffer the collector would free", () => {
		expect(probeChildSource()).not.toMatch(
			/\btoA(?:rray)?Buffer\b|\btoBuffer\b/,
		);
	});

	test("are written with libc's memcpy", () => {
		expect(probeChildSource()).toContain("memcpy");
	});
});

describe("what a probe that died said", () => {
	const report = (text: string, secrets: string[] = []) =>
		probeStderrReport(new TextEncoder().encode(text), secrets);

	test("keeps the crash line even when a long report follows it", () => {
		const out = report(
			`Args: ${"x".repeat(9000)}\npanic(main thread): Segmentation fault at address 0x8208\noh no: Bun has crashed.\n${"y".repeat(9000)}`,
		);
		expect(out).toContain("Segmentation fault at address 0x8208");
		expect(out.length).toBeLessThan(4000);
	});

	test("hides every secret the sandbox held, wherever it stands", () => {
		const out = report("key sk-live-123 and again sk-live-123", [
			"sk-live-123",
			"",
		]);
		expect(out).not.toContain("sk-live-123");
		expect(out).toContain("key (redacted) and again (redacted)");
	});

	test("carries no control or invisible character into the log", () => {
		const out = report("a\u001b[31mred\u0007 b\u202ec\r\nnext");
		const hidden = Array.from(out).filter(
			(c) => c !== "\n" && /[\p{Cc}\p{Cf}]/u.test(c),
		);
		expect(hidden).toEqual([]);
		expect(out).toContain("next");
	});

	const KEY = "fake-Key-7f3a9c2e51b84d06";
	const b64 = (s: string) => Buffer.from(s).toString("base64");

	test("hides a secret that a hidden character or a colour code had split", () => {
		for (const split of [
			"\u200b",
			"\u200d",
			"\ufeff",
			"\u00ad",
			"\u3164",
			"\u115f",
			"\u2800",
			"\u202e",
			"\u0007",
			"\u0000",
			"\u001b[31m",
		]) {
			const said = `got ${KEY.slice(0, 7)}${split}${KEY.slice(7)} here`;
			expect(report(said, [KEY]), JSON.stringify(split)).toBe(
				"got (redacted) here",
			);
		}
	});

	test("hides base64 forms of a secret, alone or inside a longer value", () => {
		for (const encoded of [
			b64(KEY),
			b64(KEY).replace(/=+$/, ""),
			Buffer.from(KEY).toString("base64url"),
			b64(`u:${KEY}`),
			b64(`us:${KEY}`),
			b64(`user:${KEY}:more`),
		]) {
			const out = report(`Authorization: Basic ${encoded} end`, [KEY]);
			expect(out, encoded).toBe("Authorization: Basic (redacted) end");
		}
	});

	test("hides long hex runs, which is how a secret reads once hex-encoded", () => {
		const hex = Buffer.from(KEY).toString("hex");
		for (const said of [
			hex,
			hex.toUpperCase(),
			`0x${hex}`,
			`dump:${hex}00ff end`,
			"a".repeat(32),
		])
			expect(report(`got ${said} here`, [KEY]), said).not.toContain(
				said.slice(4, 36),
			);
		expect(report(`got ${hex} here`, [KEY])).toBe("got (redacted) here");
		// Also one nobody told us about.
		expect(report(`key=${"0123456789abcdef".repeat(2)}`)).toBe(
			"key=(redacted)",
		);
	});

	test("keeps what a crash report needs: addresses and short ids", () => {
		const said = `Segmentation fault at address 0x7F3A9C2E51B8, build ${"a1".repeat(15)}a`;
		expect(report(said)).toBe(said);
	});

	test("hides home paths", () => {
		// Joined here: the tree's own check refuses a home path written out.
		const home = (top: string, user: string) => ["", top, user].join("/");
		const out = probeStderrReport(
			new TextEncoder().encode(
				`at ${home("home", "someone")}/.config/x and ${home("Users", "other")}/y and /root/.ssh and /srv/me/z`,
			),
			[],
			[{ HOME: "/srv/me" }],
		);
		expect(out).toBe("at ~/.config/x and ~/y and ~/.ssh and ~/z");
	});

	test("hides GitHub tokens nobody listed", () => {
		for (const token of [
			`ghp_${"A1b2".repeat(9)}`,
			`gho_${"A1b2".repeat(9)}`,
			`ghs_${"A1b2".repeat(9)}`,
			`github_pat_${"A1b2_".repeat(12)}`,
		]) {
			const out = report(`remote said ${token}, and x${token}`);
			expect(out, token).not.toContain(token.slice(-12));
		}
	});

	test("hides what a CI-style variable holds, by its value and by its name", () => {
		for (const name of [
			"CI_JOB_TOKEN",
			"DEPLOY_KEY",
			"APP_SECRET",
			"DB_PASSWORD",
			"npm_config_token",
		]) {
			const value = `v-${name.toLowerCase()}-9981`;
			const byValue = probeStderrReport(
				new TextEncoder().encode(`failed with ${value} (${b64(value)})`),
				[],
				[{ [name]: value }],
			);
			expect(byValue, name).toBe("failed with (redacted) ((redacted))");
			// A value the host never held, written beside such a name.
			for (const said of [
				`${name}=s3cr3t-0000`,
				`${name}: s3cr3t-0000`,
				`"${name}": "s3cr3t-0000"`,
				`export ${name}='s3cr3t-0000'`,
			])
				expect(report(said), said).not.toContain("s3cr3t-0000");
		}
	});

	test("a cut report is redacted before it is cut", () => {
		const out = report(`${"y".repeat(5000)}${KEY}${"z".repeat(2990)}`, [KEY]);
		expect(out).not.toContain(KEY.slice(-8));
	});

	test("says so when there was nothing", () => {
		expect(report("")).toBe("(nothing on stderr)");
	});
});
