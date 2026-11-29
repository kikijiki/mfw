/** What `mfw doctor` says about the agents' own login and config. */
import { describe, expect, test } from "bun:test";
import type { FleetFacts } from "../src/doctor/probes.ts";
import { runDoctor } from "../src/doctor/run.ts";
import { fixture } from "./support/doctor-fixture.ts";

const facts = (over: Partial<FleetFacts> = {}): FleetFacts => ({
	cli: "claude",
	login: { state: "ready" },
	blocked: null,
	unknown: [],
	...over,
});

const check = async (f: FleetFacts) => {
	const report = await runDoctor(fixture({ fleet: async () => [f] }), {});
	const found = report.checks.find((c) => c.id === "agents.claude");
	if (!found) throw new Error("no agents check");
	return found;
};

describe("the doctor's agent checks", () => {
	test("a good login is ok", async () => {
		expect(await check(facts())).toMatchObject({ status: "ok" });
	});

	test("a missing login names the command", async () => {
		const c = await check(
			facts({
				login: {
					state: "absent",
					detail: "not logged in",
					fix: "run `mfw agents login claude`",
				},
			}),
		);
		expect(c).toMatchObject({ status: "problem", severity: "warn" });
		expect(c.fix).toContain("mfw agents login claude");
	});

	test("a block comes before anything else", async () => {
		const c = await check(
			facts({ blocked: 'new claude agents are blocked: "x" is a link' }),
		);
		expect(c.detail).toContain("blocked");
		expect(c.fix).toContain("mfw agents clear claude");
	});

	test("an unknown path is named", async () => {
		const c = await check(facts({ unknown: ["new-thing.json"] }));
		expect(c.status).toBe("problem");
		expect(c.detail).toContain('"new-thing.json"');
	});

	test.each([
		["2.1.250", "TOO OLD", "update Claude Code to 2.1.299 or later"],
		[null, "cannot tell whether claude applies the pin", "2.1.299 or later"],
	])("a pinned claude login with version %s is a warning with its fix", async (version, said, fix) => {
		const c = await check(facts({ claudeVersion: { version } }));
		expect(c).toMatchObject({ status: "problem", severity: "warn" });
		expect(c.detail).toContain(said);
		expect(c.fix).toContain(fix);
	});

	test("a new enough claude is ok", async () => {
		expect(
			await check(facts({ claudeVersion: { version: "2.1.332" } })),
		).toMatchObject({ status: "ok" });
	});
});
