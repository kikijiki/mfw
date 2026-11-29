import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	clampLeadWidth,
	clearLeadFraction,
	DESK_CHROME_X,
	defaultLeadWidth,
	fractionOf,
	LEAD_MIN,
	LEAD_WIDTH_KEY,
	leadWidth,
	parseLeadFraction,
	readLeadFraction,
	SCREEN_MIN,
	type SplitStorage,
	splitKey,
	splitLimits,
	writeLeadFraction,
} from "./split";

const memory = () => {
	const data = new Map<string, string>();
	return {
		data,
		getItem: (k: string) => data.get(k) ?? null,
		setItem: (k: string, v: string) => void data.set(k, v),
		removeItem: (k: string) => void data.delete(k),
	};
};

const WIDTHS = [871, 900, 1024, 1280, 1440, 1600, 1920, 2560];

describe("the splitter's limits", () => {
	test("the conversation: 300px at least, 60% of the window at most, and the screen keeps 480px", () => {
		expect(splitLimits(1280)).toEqual({ min: 300, max: 710, enabled: true });
		expect(splitLimits(1440)).toEqual({ min: 300, max: 864, enabled: true });
		expect(splitLimits(1920)).toEqual({ min: 300, max: 1152, enabled: true });
		for (const w of WIDTHS) {
			const { max } = splitLimits(w);
			expect(max).toBeLessThanOrEqual(0.6 * w);
			expect(w - DESK_CHROME_X - max).toBeGreaterThanOrEqual(SCREEN_MIN);
		}
	});

	test("a window with no room to move the divider disables it", () => {
		// 56 padding + 34 gap + 300 + 480 = 870: at exactly that there is nothing to drag.
		expect(splitLimits(870).enabled).toBe(false);
		expect(splitLimits(871).enabled).toBe(true);
		expect(splitLimits(821).enabled).toBe(false);
		expect(splitLimits(800).enabled).toBe(false);
		expect(splitLimits(0).enabled).toBe(false);
		for (const w of [0, 390, 800, 821, 870]) {
			const l = splitLimits(w);
			expect(l.max).toBeGreaterThanOrEqual(l.min);
		}
	});

	test("the phone never has a splitter", () => {
		for (const w of [360, 390, 640, 820])
			expect(splitLimits(w).enabled).toBe(false);
	});
});

describe("clamping a width", () => {
	const limits = splitLimits(1440);
	test("below, above, inside, fractional and nonsense", () => {
		expect(clampLeadWidth(10, limits)).toBe(300);
		expect(clampLeadWidth(-500, limits)).toBe(300);
		expect(clampLeadWidth(5000, limits)).toBe(864);
		expect(clampLeadWidth(500, limits)).toBe(500);
		expect(clampLeadWidth(500.4, limits)).toBe(500);
		expect(clampLeadWidth(Number.NaN, limits)).toBe(300);
		expect(clampLeadWidth(Number.POSITIVE_INFINITY, limits)).toBe(864);
	});

	test("the default is the prototype's 41% where there is room, 380px at least", () => {
		expect(defaultLeadWidth(1920)).toBe(Math.round(0.41 * (1920 - 56)));
		expect(defaultLeadWidth(1440)).toBe(Math.round(0.41 * (1440 - 56)));
		expect(defaultLeadWidth(1000)).toBe(387);
		expect(defaultLeadWidth(960)).toBe(380);
		expect(defaultLeadWidth(950)).toBe(380);
		// where 380px would leave the screen under 480px, the default gives way
		expect(defaultLeadWidth(900)).toBe(splitLimits(900).max);
		expect(splitLimits(900).max).toBe(330);
	});

	test("the default is one continuous function of the window: no jump at any width", () => {
		// 870 used to be 380px and 871 301px: at every width from the phone's edge up, one pixel of window moves it by at most one pixel.
		let was = defaultLeadWidth(821);
		for (let w = 822; w <= 3000; w++) {
			const now = defaultLeadWidth(w);
			expect(now - was).toBeGreaterThanOrEqual(0);
			expect(now - was).toBeLessThanOrEqual(1);
			was = now;
		}
		for (const w of [821, 850, 870, 871])
			expect(defaultLeadWidth(w)).toBeLessThanOrEqual(301);
		for (let w = 870; w <= 3000; w++)
			expect(w - DESK_CHROME_X - defaultLeadWidth(w)).toBeGreaterThanOrEqual(
				SCREEN_MIN,
			);
	});

	test("the stylesheet's own default is the same formula, so the first paint is the settled one", () => {
		const css = readFileSync(join(import.meta.dir, "shell.css"), "utf8");
		const columns =
			/\.dk-desk__main \{[^}]*?grid-template-columns:\s*([^;]+);/.exec(
				css,
			)?.[1];
		expect(columns?.replace(/\s+/g, " ")).toBe(
			"max( 300px, min(max(380px, round(nearest, 41vw - 22.96px, 1px)), 100vw - 570px) ) 1fr",
		);
		// the same numbers, evaluated: 41vw - 22.96px is 41% of (100vw - 56px), and 570 is the desk's own 90px and the screen's 480. Where the share ends in .5 the two ways of writing it may round apart by that one pixel.
		for (let w = 821; w <= 3000; w++) {
			const css = Math.max(
				300,
				Math.min(Math.max(380, Math.round(0.41 * w - 22.96)), w - 570),
			);
			expect(Math.abs(css - defaultLeadWidth(w))).toBeLessThanOrEqual(1);
			if (Math.abs(((0.41 * (w - 56)) % 1) - 0.5) > 1e-6)
				expect(css).toBe(defaultLeadWidth(w));
		}
	});

	test("a saved fraction is a share of the window, clamped to what fits now", () => {
		expect(leadWidth(0.5, 1440)).toBe(720);
		expect(leadWidth(0.5, 1920)).toBe(960);
		expect(leadWidth(0.9, 1440)).toBe(864);
		expect(leadWidth(0.01, 1440)).toBe(LEAD_MIN);
		// the window shrinks: the width is clamped, the fraction is untouched
		expect(leadWidth(0.6, 960)).toBe(390);
		expect(leadWidth(0.6, 1920)).toBe(1152);
		expect(leadWidth(null, 1440)).toBe(defaultLeadWidth(1440));
	});

	test("every pixel width survives the trip through its stored fraction", () => {
		const store = memory();
		for (const w of WIDTHS) {
			const { min, max } = splitLimits(w);
			for (let px = min; px <= max; px++) {
				writeLeadFraction(store, fractionOf(px, w));
				expect(leadWidth(readLeadFraction(store), w)).toBe(px);
			}
		}
	});
});

describe("the divider's keys", () => {
	const limits = splitLimits(1440);
	const key = (
		k: string,
		mods: Partial<Record<string, boolean>> = {},
		at = 500,
	) =>
		splitKey(
			{
				key: k,
				shiftKey: false,
				altKey: false,
				ctrlKey: false,
				metaKey: false,
				...mods,
			},
			at,
			limits,
		);

	test("Left and Right step 16px, with Shift 64px", () => {
		expect(key("ArrowLeft")).toEqual({ kind: "width", px: 484 });
		expect(key("ArrowRight")).toEqual({ kind: "width", px: 516 });
		expect(key("ArrowLeft", { shiftKey: true })).toEqual({
			kind: "width",
			px: 436,
		});
		expect(key("ArrowRight", { shiftKey: true })).toEqual({
			kind: "width",
			px: 564,
		});
	});

	test("a step stops at the limits", () => {
		expect(key("ArrowLeft", { shiftKey: true }, 330)).toEqual({
			kind: "width",
			px: 300,
		});
		expect(key("ArrowRight", {}, 860)).toEqual({ kind: "width", px: 864 });
	});

	test("Home and End are the narrowest and the widest, Enter resets", () => {
		expect(key("Home")).toEqual({ kind: "width", px: 300 });
		expect(key("End")).toEqual({ kind: "width", px: 864 });
		expect(key("Enter")).toEqual({ kind: "reset" });
	});

	test("other keys and chords are not the divider's (Alt+arrows are history)", () => {
		for (const k of ["a", "Tab", "Escape", " ", "ArrowUp", "ArrowDown"])
			expect(key(k)).toBeNull();
		for (const mod of ["altKey", "ctrlKey", "metaKey"])
			expect(key("ArrowLeft", { [mod]: true })).toBeNull();
	});
});

describe("the width is remembered on this device, and never required", () => {
	test("stored as a fraction; clearing forgets it", () => {
		const store = memory();
		expect(readLeadFraction(store)).toBeNull();
		writeLeadFraction(store, 0.375);
		expect(store.data.get(LEAD_WIDTH_KEY)).toBe("0.375000");
		expect(readLeadFraction(store)).toBe(0.375);
		clearLeadFraction(store);
		expect(store.data.size).toBe(0);
		expect(readLeadFraction(store)).toBeNull();
	});

	test("anything but a share between 0 and 1 is ignored", () => {
		for (const raw of [
			null,
			undefined,
			"",
			" ",
			"abc",
			"0",
			"1",
			"-0.4",
			"1.5",
			"520",
			"NaN",
			"Infinity",
			"0.4px",
			"<img src=x onerror=alert(1)>",
			"‮0.4",
			`0.${"4".repeat(5000)}`,
			0.4,
			{},
		])
			expect(parseLeadFraction(raw)).toBeNull();
		expect(parseLeadFraction("0.4")).toBe(0.4);
	});

	test("a fraction that is not one is never written", () => {
		const store = memory();
		for (const f of [0, 1, -1, 2, Number.NaN, Number.POSITIVE_INFINITY])
			writeLeadFraction(store, f);
		expect(store.data.size).toBe(0);
	});

	test("storage that throws or is missing is never a crash", () => {
		const broken: SplitStorage = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("blocked");
			},
			removeItem: () => {
				throw new Error("blocked");
			},
		};
		for (const s of [broken, null]) {
			expect(readLeadFraction(s)).toBeNull();
			expect(() => writeLeadFraction(s, 0.4)).not.toThrow();
			expect(() => clearLeadFraction(s)).not.toThrow();
		}
	});
});
