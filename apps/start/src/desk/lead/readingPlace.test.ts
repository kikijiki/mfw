import { describe, expect, test } from "bun:test";
import { type Mark, ReadingPlace } from "./readingPlace";

/** A scroller whose content can be laid out again: each mark sits at `at` px from the content's top. */
function scroller(width = 500) {
	const el = {
		offsetWidth: width,
		clientWidth: width,
		clientHeight: 400,
		scrollHeight: 2000,
		scrollTop: 0,
	};
	const lines = new Map<string, number>();
	/** The mark for a line: where it is now, from the top of the view. */
	const mark = (name: string): Mark => ({
		top: () => {
			const at = lines.get(name);
			return at === undefined ? null : at - el.scrollTop;
		},
	});
	return { el, lines, mark };
}

describe("keeping the reader's place across a change of width", () => {
	test("pinned to the end, it stays at the end however the lines rewrap", () => {
		const s = scroller();
		s.el.scrollTop = 1600;
		const place = new ReadingPlace(() => s.mark("none"));
		place.read(s.el);
		for (const [width, height] of [
			[300, 3100],
			[864, 1500],
			[420, 2400],
		] as const) {
			s.el.offsetWidth = width;
			s.el.scrollHeight = height;
			expect(place.resized(s.el)).toBe(true);
			expect(s.el.scrollTop).toBe(height - s.el.clientHeight);
			// the browser reports the scroll: still at the end
			place.read(s.el);
		}
	});

	test("reading upward, the line being read stays where it was on the screen", () => {
		const s = scroller();
		s.el.scrollTop = 700;
		s.lines.set("line", 760);
		const place = new ReadingPlace(() => s.mark("line"));
		place.read(s.el);
		// narrower: everything above rewrapped taller, the line moved 98px down in the content
		s.el.offsetWidth = 300;
		s.el.scrollHeight = 2600;
		s.lines.set("line", 858);
		place.resized(s.el);
		expect(858 - s.el.scrollTop).toBe(60);
		// and wider again
		place.read(s.el);
		s.el.offsetWidth = 864;
		s.el.scrollHeight = 1700;
		s.lines.set("line", 640);
		place.resized(s.el);
		expect(640 - s.el.scrollTop).toBe(60);
	});

	test("the scroll the repair itself caused does not pick another mark: width after width, it is the same character", () => {
		const s = scroller();
		s.el.scrollTop = 700;
		s.lines.set("mine", 760);
		// after a rewrap the first line in view starts with other words: finding again would take those
		let finds = 0;
		const place = new ReadingPlace(() =>
			s.mark(finds++ === 0 ? "mine" : "line-start"),
		);
		place.read(s.el);
		let at = 760;
		for (const [width, moved] of [
			[300, 98],
			[864, -150],
			[520, 60],
		] as const) {
			s.el.offsetWidth = width;
			at += moved;
			s.lines.set("mine", at);
			s.lines.set("line-start", at - 25);
			place.resized(s.el);
			expect(at - s.el.scrollTop).toBe(60);
			place.read(s.el);
		}
		expect(finds).toBe(1);
		// the reader scrolls on their own: now it is a new place
		s.el.scrollTop += 40;
		place.read(s.el);
		expect(finds).toBe(2);
	});

	test("a scroll event that arrives between the new layout and the repair does not take the new position as the place", () => {
		const s = scroller();
		s.el.scrollTop = 700;
		s.lines.set("line", 760);
		const place = new ReadingPlace(() => s.mark("line"));
		place.read(s.el);
		s.el.offsetWidth = 300;
		s.el.scrollHeight = 2600;
		s.lines.set("line", 858);
		// the browser clamps or anchors on its own and says so before the observer runs
		s.el.scrollTop = 730;
		place.read(s.el);
		place.resized(s.el);
		expect(858 - s.el.scrollTop).toBe(60);
	});

	test("only a change of width moves the view: a desk that is still loading (taller, shorter, a scrollbar) is left where it opens", () => {
		const s = scroller();
		// nothing in the thread yet: it is "at the end" of nothing
		s.el.scrollHeight = 400;
		const place = new ReadingPlace(() => s.mark("none"));
		place.read(s.el);
		expect(place.resized(s.el)).toBe(false);
		// the lead's lines arrive, then the quick replies take height from the thread, and a scrollbar takes its inside width
		s.el.scrollHeight = 900;
		s.el.clientHeight = 360;
		s.el.clientWidth = 492;
		expect(place.resized(s.el)).toBe(false);
		expect(s.el.scrollTop).toBe(0);
	});

	test("with the width, a height change (the chips wrapping) is repaired in the same go", () => {
		const s = scroller();
		s.el.scrollTop = 1600;
		const place = new ReadingPlace(() => s.mark("none"));
		place.read(s.el);
		s.el.offsetWidth = 300;
		s.el.clientHeight = 360;
		expect(place.resized(s.el)).toBe(true);
		expect(s.el.scrollTop).toBe(1640);
	});

	test("a line that is gone leaves the view where the browser put it", () => {
		const s = scroller();
		s.el.scrollTop = 700;
		s.lines.set("line", 760);
		const place = new ReadingPlace(() => s.mark("line"));
		place.read(s.el);
		s.lines.delete("line");
		s.el.offsetWidth = 300;
		s.el.scrollTop = 690;
		place.resized(s.el);
		expect(s.el.scrollTop).toBe(690);
	});

	test("a view that is not laid out (the sheet away, a hidden pane) is not a place and not a resize", () => {
		const s = scroller();
		s.el.scrollTop = 700;
		s.lines.set("line", 760);
		const place = new ReadingPlace(() => s.mark("line"));
		place.read(s.el);
		const hidden = { ...s.el, offsetWidth: 0, clientWidth: 0, clientHeight: 0 };
		expect(place.resized(hidden)).toBe(false);
		place.read(hidden);
		s.el.offsetWidth = 300;
		s.lines.set("line", 900);
		place.resized(s.el);
		expect(900 - s.el.scrollTop).toBe(60);
	});
});
