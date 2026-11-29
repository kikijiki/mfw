/**
 * Keeps what was typed into the server's page before React took it over.
 *
 * React leaves the text in a field it hydrates, but its own state does not
 * have it: the first render after that writes the old value back over it. And
 * when the page's code is still on its way as React takes over, the server's
 * fields can give way to a loading line and be drawn anew later. So what the
 * fields hold is noted before React starts, kept up to date while it works,
 * with what each field is, and then typed in again as input the app hears:
 * into the same field, or into the one drawn in its place.
 */

/** The old views are the only screens the server renders with fields in them. */
const FIELDS = ["input", "textarea", "select"]
	.map((tag) => `[data-scaffold] ${tag}`)
	.join(", ");

/** Kinds of input that hold no typed text. */
const NOT_TEXT = new Set([
	"button",
	"checkbox",
	"file",
	"hidden",
	"image",
	"radio",
	"reset",
	"submit",
]);

/** What says which field one is, in a page drawn again. Not its id: React makes
 *  ids up afresh when it draws without the server's. */
const NAMED_BY = ["name", "aria-label", "placeholder", "data-testid"];

/** How long a field not drawn yet is waited for. */
const DRAWN_WITHIN_MS = 30_000;

export interface Field {
	tagName: string;
	type?: string;
	value: string;
	/** What the server sent; a select says it option by option. */
	defaultValue?: string;
	options?: ArrayLike<{ value: string; defaultSelected: boolean }>;
	isConnected: boolean;
	getAttribute?(name: string): string | null;
	matches(selector: string): boolean;
	dispatchEvent(event: Event): boolean;
}

export interface Page {
	querySelectorAll(selector: string): Iterable<unknown>;
	addEventListener(
		type: string,
		listener: (event: Event) => void,
		capture: boolean,
	): void;
	removeEventListener(
		type: string,
		listener: (event: Event) => void,
		capture: boolean,
	): void;
}

/** The two things read off the browser around the page. */
export interface Around {
	/** The address on screen now. */
	where(): string;
	/** Call `changed` whenever the page's elements change; returns how to stop. */
	watch(changed: () => void): () => void;
}

const browser: Around = {
	where: () =>
		globalThis.location
			? `${globalThis.location.pathname}${globalThis.location.search}`
			: "",
	watch: (changed) => {
		const root = globalThis.document?.body;
		if (!root) return () => {};
		const seen = new MutationObserver(changed);
		seen.observe(root, { childList: true, subtree: true });
		const given = setTimeout(() => seen.disconnect(), DRAWN_WITHIN_MS);
		return () => {
			clearTimeout(given);
			seen.disconnect();
		};
	},
};

const takesText = (field: Field): boolean =>
	field.tagName !== "INPUT" || !NOT_TEXT.has(field.type ?? "text");

/** What the field held when the server sent it. */
const sent = (field: Field): string => {
	if (!field.options) return field.defaultValue ?? "";
	const all = Array.from(field.options);
	return (all.find((o) => o.defaultSelected) ?? all[0])?.value ?? "";
};

const kindOf = (field: Field): string =>
	JSON.stringify([
		field.tagName,
		field.type ?? "",
		...NAMED_BY.map((name) => field.getAttribute?.(name) ?? ""),
	]);

/** The page's fields that nothing but their order tells from one of this kind. */
const alike = (page: Page, kind: string): Field[] =>
	(Array.from(page.querySelectorAll(FIELDS)) as Field[]).filter(
		(f) => takesText(f) && kindOf(f) === kind,
	);

/** What was typed, and which field it was typed in: `nth` of `of` alike. */
interface Typed {
	field: Field;
	value: string;
	kind: string;
	nth: number;
	of: number;
}

/**
 * Note what has been typed so far and what is typed from now on. The function
 * it returns types it all in again, once; call it when React has the page.
 */
export function noteEarlyInput(page: Page, around = browser): () => void {
	const address = around.where();
	const typed = new Map<Field, Typed>();
	const keep = (field: Field) => {
		const kind = kindOf(field);
		const same = alike(page, kind);
		typed.set(field, {
			field,
			value: field.value,
			kind,
			nth: same.indexOf(field),
			of: same.length,
		});
	};
	for (const found of page.querySelectorAll(FIELDS)) {
		const field = found as Field;
		if (takesText(field) && field.value !== sent(field)) keep(field);
	}
	const note = (event: Event) => {
		const field = event.target as unknown as Field | null;
		if (field?.matches?.(FIELDS) && takesText(field)) keep(field);
	};
	page.addEventListener("input", note, true);
	return () => {
		page.removeEventListener("input", note, true);
		const left = new Set(typed.values());
		typed.clear();
		/** Type in what can be placed now; whether nothing more is to be done. */
		const place = (): boolean => {
			// Another address shows other fields: none of this is theirs.
			if (around.where() !== address) return true;
			for (const one of left) {
				let field: Field | undefined = one.field;
				if (!field.isConnected) {
					const same = alike(page, one.kind);
					// While only some are drawn, which is which cannot be told.
					field = same.length === one.of ? same[one.nth] : undefined;
				}
				if (!field) continue;
				left.delete(one);
				retype(field, one.value);
			}
			return left.size === 0;
		};
		if (place()) return;
		let done = false;
		const stop = around.watch(() => {
			if (done || !place()) return;
			done = true;
			stop();
		});
	};
}

/**
 * Put `value` in the field as typing would: React tells a field changed by
 * comparing it with the last value written through the element's own setter,
 * so that one is given another value first, and the new one goes in beneath it.
 */
function retype(field: Field, value: string): void {
	const proto = Object.getPrototypeOf(field);
	const set = Object.getOwnPropertyDescriptor(proto, "value")?.set;
	if (!set) return;
	if (field.tagName !== "SELECT") field.value = value === "" ? "0" : "";
	set.call(field, value);
	field.dispatchEvent(
		new Event(field.tagName === "SELECT" ? "change" : "input", {
			bubbles: true,
		}),
	);
}
