/**
 * A proxy writes over, and deletes, the paths its config names, and the sweep
 * signals the pid an index names. Both are acted on only in the shape mfw
 * writes. Every bad path here is inside this test's own temp folder, so a
 * proxy that believed one could reach nothing else.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	parseRunEgressConfig,
	prepareRunEgress,
	processStartTicks,
	type RunEgressConfig,
	recordProxyProcess,
	removeRunEgressEndpoints,
	sweepRunEgress,
} from "../src/containment/egress-run.ts";

let root: string;
let mfwHome: string;
let runDir: string;
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "mfw-eg-paths-")));
	mfwHome = join(root, "h");
	runDir = join(root, "runs", "r1");
	mkdirSync(mfwHome, { recursive: true, mode: 0o700 });
	mkdirSync(runDir, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const made = () =>
	prepareRunEgress({ mfwHome, runDir, runId: "r1", allow: [] });
const configOf = (path: string) =>
	JSON.parse(readFileSync(path, "utf8")) as RunEgressConfig;

/** A folder and a file that are none of the proxy's business. */
function precious() {
	const dir = join(root, "precious");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "keep.json");
	writeFileSync(file, "the owner's\n");
	return { dir, file };
}

describe("a proxy's config", () => {
	test("is accepted as mfw writes it", () => {
		const paths = made();
		expect(
			parseRunEgressConfig(
				paths.configPath,
				readFileSync(paths.configPath, "utf8"),
			),
		).toEqual(configOf(paths.configPath));
	});

	test.each<[string, (c: RunEgressConfig) => Partial<RunEgressConfig>]>([
		[
			"a socket elsewhere",
			() => ({ socketPath: join(precious().dir, "e.sock") }),
		],
		[
			"a socket in another run's folder",
			(c) => ({
				socketPath: join(
					dirname(dirname(c.socketPath)),
					"0".repeat(12),
					"e.sock",
				),
			}),
		],
		[
			"a socket of another home",
			(c) => ({
				socketPath: join(
					dirname(dirname(dirname(c.socketPath))),
					"0".repeat(8),
					"s",
					dirname(c.socketPath).split("/").pop() as string,
					"e.sock",
				),
			}),
		],
		[
			"a socket path that climbs",
			(c) => ({
				socketPath: `${dirname(c.socketPath)}/../${dirname(c.socketPath).split("/").pop()}/e.sock`,
			}),
		],
		["an index elsewhere", () => ({ indexPath: precious().file })],
		[
			"an index for another run",
			(c) => ({
				indexPath: join(dirname(c.indexPath), `${"0".repeat(12)}.json`),
			}),
		],
		["counters elsewhere", () => ({ statsPath: precious().file })],
	])("is refused with %s", (_, damage) => {
		const paths = made();
		const config = configOf(paths.configPath);
		const text = JSON.stringify({ ...config, ...damage(config) });
		expect(() => parseRunEgressConfig(paths.configPath, text)).toThrow(
			/not the shape mfw writes/,
		);
	});

	test("with a socket elsewhere, the proxy's cleanup deletes nothing", () => {
		const paths = made();
		const { dir, file } = precious();
		const config = {
			...configOf(paths.configPath),
			socketPath: join(dir, "e.sock"),
		};
		// An index naming this very process is what lets a cleanup go ahead.
		writeFileSync(
			config.indexPath,
			JSON.stringify({
				runId: "r1",
				socketDir: dir,
				pid: process.pid,
				startTicks: processStartTicks(process.pid),
			}),
		);
		removeRunEgressEndpoints(config);
		expect(existsSync(file)).toBe(true);
		expect(existsSync(config.indexPath)).toBe(true);
	});

	test("with an index elsewhere, the proxy writes over nothing", () => {
		const paths = made();
		const { file } = precious();
		const config = { ...configOf(paths.configPath), indexPath: file };
		expect(() => recordProxyProcess(config)).toThrow(
			/not the shape mfw writes/,
		);
		expect(readFileSync(file, "utf8")).toBe("the owner's\n");
	});
});

describe("the sweep", () => {
	test.each([
		["this process", process.pid],
		["the first process", 1],
	])("never signals %s, whatever an index says", async (_, pid) => {
		const paths = made();
		writeFileSync(
			paths.indexPath,
			JSON.stringify({
				runId: "r1",
				socketDir: paths.socketDir,
				pid,
				startTicks: processStartTicks(pid),
			}),
		);
		expect(processStartTicks(pid)).not.toBeNull();
		const kill = spyOn(process, "kill").mockImplementation(() => true);
		try {
			await sweepRunEgress(mfwHome, async () => false, { graceMs: 0 });
			expect(kill).not.toHaveBeenCalled();
		} finally {
			kill.mockRestore();
		}
	});
});
