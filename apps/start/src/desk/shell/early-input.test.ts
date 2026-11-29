import { describe, expect, test } from "bun:test";

import { bootScript } from "../ui/BootScript";
import { type Field, noteEarlyInput } from "./early-input";
import { loadRenderedOldView } from "./OldView";

/** What the server's page does before React has it. */

/** A page that shows an old view, with no fields in it. */
const page = () => {
	const heard: string[] = [];
	return {
		heard,
		querySelector: (selector: string) =>
			selector === "[data-scaffold]" ? {} : null,
		querySelectorAll: () => [],
		addEventListener: (type: string) => {
			heard.push(type);
		},
		removeEventListener: () => {},
	};
};

describe("the old view's code, before React takes the page", () => {
	test("a download that stalls holds the page up only so long", async () => {
		const p = page();
		const started = performance.now();
		await loadRenderedOldView(p, () => new Promise(() => {}), 40);
		expect(performance.now() - started).toBeLessThan(2_000);
		// Typing is noted from here on all the same.
		expect(p.heard).toEqual(["input"]);
	});

	test("one that fails holds nothing up, and one that arrives is waited for", async () => {
		await loadRenderedOldView(page(), () => Promise.reject(new Error("gone")));
		let arrived = false;
		await loadRenderedOldView(page(), async () => {
			await Bun.sleep(20);
			arrived = true;
		});
		expect(arrived).toBe(true);
	});
});

/** A text field as the browser keeps one: its value is read and set through
 *  the prototype, and typing is heard as an `input` event. */
class FakeField implements Field {
	tagName = "INPUT";
	type = "text";
	defaultValue = "";
	isConnected = true;
	heard: string[] = [];
	#value = "";
	constructor(readonly attributes: Record<string, string> = {}) {}
	get value(): string {
		return this.#value;
	}
	set value(next: string) {
		this.#value = next;
	}
	getAttribute(name: string): string | null {
		return this.attributes[name] ?? null;
	}
	matches(): boolean {
		return true;
	}
	dispatchEvent(): boolean {
		this.heard.push(this.#value);
		return true;
	}
}

/** A page whose old view can be replaced, as React replaces the server's. */
function liveScreen(first: FakeField[]) {
	let fields = first;
	let listener: ((event: Event) => void) | null = null;
	let address = "/p/demo/settings";
	const watchers = new Set<() => void>();
	return {
		page: {
			querySelectorAll: () => fields,
			addEventListener: (_: string, heard: (event: Event) => void) => {
				listener = heard;
			},
			removeEventListener: () => {
				listener = null;
			},
		},
		around: {
			where: () => address,
			watch: (changed: () => void) => {
				watchers.add(changed);
				return () => void watchers.delete(changed);
			},
		},
		type(field: FakeField, value: string) {
			field.value = value;
			listener?.({ target: field } as unknown as Event);
		},
		/** These are the page's fields now; the others are gone. */
		draw(next: FakeField[]) {
			for (const field of fields)
				if (!next.includes(field)) field.isConnected = false;
			fields = next;
			for (const changed of [...watchers]) changed();
		},
		go(to: string) {
			address = to;
		},
		watching: () => watchers.size,
	};
}

describe("what was typed, when the server's fields are drawn again", () => {
	/** A name, two fields nothing tells apart but their place, a note. */
	const form = () => [
		new FakeField({ name: "title" }),
		new FakeField(),
		new FakeField(),
		new FakeField({ "aria-label": "note" }),
	];
	const values = (fields: FakeField[]) => fields.map((f) => f.value);

	test("goes into the new field that is what the old one was", () => {
		const old = form();
		const screen = liveScreen(old);
		const [title, , second, note] = old as [
			FakeField,
			FakeField,
			FakeField,
			FakeField,
		];
		// Typed before the noting began, and while it ran.
		title.value = "a name";
		const retype = noteEarlyInput(screen.page, screen.around);
		screen.type(second, "in the second");
		screen.type(note, "a note");
		// The code stalled: the fields give way to a loading line, then return.
		screen.draw([]);
		const drawn = form();
		screen.draw(drawn);
		retype();
		expect(values(drawn)).toEqual(["a name", "", "in the second", "a note"]);
		// Each was typed in, so the app has heard it.
		expect(drawn.map((f) => f.heard.at(-1) ?? null)).toEqual([
			"a name",
			null,
			"in the second",
			"a note",
		]);
		expect(screen.watching()).toBe(0);
	});

	test("waits for a form drawn in steps, and guesses at none while it is partly there", () => {
		const old = form();
		const screen = liveScreen(old);
		const retype = noteEarlyInput(screen.page, screen.around);
		screen.type(old[1] as FakeField, "in the first of two");
		screen.draw([]);
		retype();
		const drawn = form();
		// Only the second of the two alike is there yet, in the first's place:
		// which it is cannot be told.
		screen.draw([drawn[0] as FakeField, drawn[2] as FakeField]);
		expect(values(drawn)).toEqual(["", "", "", ""]);
		screen.draw(drawn);
		expect(values(drawn)).toEqual(["", "in the first of two", "", ""]);
		expect(screen.watching()).toBe(0);
	});

	test("goes nowhere once the person has left that address", () => {
		const old = form();
		const screen = liveScreen(old);
		const retype = noteEarlyInput(screen.page, screen.around);
		screen.type(old[0] as FakeField, "for the settings");
		screen.draw([]);
		screen.go("/p/demo/triggers");
		const other = form();
		screen.draw(other);
		retype();
		expect(values(other)).toEqual(["", "", "", ""]);
		expect(screen.watching()).toBe(0);
	});
});

describe("a form of the server's page, before React takes it", () => {
	/** The inline script on a stand-in page; how often a send was stopped. */
	const stopped = (setAttribute: () => void) => {
		const listeners = new Map<string, (event: unknown) => void>();
		const run = new Function(
			"document",
			"localStorage",
			"matchMedia",
			"location",
			"URLSearchParams",
			"innerWidth",
			"addEventListener",
			bootScript(),
		);
		const start = () =>
			run(
				{ documentElement: { setAttribute } },
				{ getItem: () => null },
				() => ({ matches: false }),
				{ search: "", pathname: "/" },
				URLSearchParams,
				1440,
				(
					type: string,
					listener: (event: unknown) => void,
					capture?: boolean,
				) => {
					// After the app's own handlers, not before them.
					expect(capture).toBeFalsy();
					listeners.set(type, listener);
				},
			);
		let kept = 0;
		return {
			start,
			send: () => {
				listeners.get("submit")?.({ preventDefault: () => kept++ });
				return kept;
			},
		};
	};

	test("the browser does not send it by itself", () => {
		const page = stopped(() => {});
		page.start();
		expect(page.send()).toBe(1);
	});

	test("nor when another part of the inline script fails", () => {
		const page = stopped(() => {
			throw new Error("no");
		});
		expect(page.start).toThrow("no");
		expect(page.send()).toBe(1);
	});
});
