import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import {
	CLAIM_CLASSES as DAEMON_CLAIM_CLASSES,
	STRONG_WORDS,
} from "../../../../../packages/daemon/src/claims.ts";
import { Catalog } from "./Catalog";
import {
	Button,
	Checkbox,
	Chip,
	CLAIM_CLASSES,
	CLAIM_MARK,
	ClaimSpan,
	Confirm,
	Cost,
	Empty,
	ErrorLine,
	IconButton,
	Input,
	Loading,
	Menu,
	Note,
	NoteSlip,
	Peek,
	Receipt,
	RelativeTime,
	Segmented,
	Select,
	Sheet,
	Switch,
	TabPanel,
	Tabs,
	Textarea,
	Tip,
} from "./index";

const html = (node: React.ReactElement) => renderToString(node);
const noop = () => {};

describe("Button and IconButton", () => {
	test("a button never submits a form unless asked", () => {
		expect(html(<Button>Go</Button>)).toContain('type="button"');
		expect(html(<Button type="submit">Go</Button>)).toContain('type="submit"');
	});
	test("variants and sizes are data attributes, disabled is the real attribute", () => {
		const out = html(
			<Button variant="danger" size="sm" disabled>
				Delete
			</Button>,
		);
		expect(out).toContain('data-variant="danger"');
		expect(out).toContain('data-size="sm"');
		expect(out).toContain("disabled");
	});
	test("pending says so to assistive tech", () => {
		expect(html(<Button pending>Save</Button>)).toContain('aria-busy="true"');
	});
	test("an icon button is named by its label and hides the icon", () => {
		const out = html(<IconButton label="Send" icon={<svg />} pressed />);
		expect(out).toContain('aria-label="Send"');
		expect(out).toContain('aria-pressed="true"');
		expect(out).toContain('aria-hidden="true"');
	});
});

describe("Chip and ClaimSpan", () => {
	test("the claim classes are the daemon's", () => {
		expect([...CLAIM_CLASSES]).toEqual([...DAEMON_CLAIM_CLASSES]);
		expect(Object.keys(CLAIM_MARK).sort()).toEqual([...CLAIM_CLASSES].sort());
	});
	test("each class renders its own look, in words as well as the underline", () => {
		for (const claim of CLAIM_CLASSES) {
			const chip = html(<Chip claim={claim}>some fact</Chip>);
			expect(chip).toContain(`data-claim="${claim}"`);
			expect(chip).toContain(CLAIM_MARK[claim].label);
			const span = html(<ClaimSpan claim={claim}>some fact</ClaimSpan>);
			expect(span).toContain(`data-claim="${claim}"`);
			expect(span).toContain(CLAIM_MARK[claim].says);
		}
	});
	test("a pointable claim is a button described by its class", () => {
		const out = html(
			<ClaimSpan claim="inference" onSelect={noop}>
				text
			</ClaimSpan>,
		);
		expect(out).toContain("<button");
		const id = /aria-describedby="([^"]+)"/.exec(out)?.[1];
		expect(id).toBeTruthy();
		expect(out).toContain(`id="${id}"`);
	});
	test("ClaimSpan and Chip never make a strong word of their own", () => {
		const own: string[] = [];
		for (const claim of CLAIM_CLASSES) {
			own.push(html(<ClaimSpan claim={claim}>x</ClaimSpan>));
			own.push(
				html(
					<ClaimSpan claim={claim} onSelect={noop}>
						x
					</ClaimSpan>,
				),
			);
			own.push(html(<Chip claim={claim}>x</Chip>));
			own.push(JSON.stringify(CLAIM_MARK[claim]));
		}
		const words = new RegExp(`\\b(${STRONG_WORDS.join("|")})\\b`, "i");
		for (const out of own) expect(out).not.toMatch(words);
	});
	test("what the caller passes is a text node, never markup", () => {
		const out = html(
			<ClaimSpan claim="host-observed">
				{"<img src=x onerror=alert(1)>"}
			</ClaimSpan>,
		);
		expect(out).not.toContain("<img");
		expect(out).toContain("&lt;img");
	});
	test("a plain chip is a span; with onClick it is a button", () => {
		expect(html(<Chip>about</Chip>)).toStartWith("<span");
		expect(html(<Chip onClick={noop}>about</Chip>)).toStartWith("<button");
	});
});

describe("Tip", () => {
	test("with no label the child is untouched", () => {
		expect(
			html(
				<Tip label={undefined}>
					<span>hi</span>
				</Tip>,
			),
		).toBe("<span>hi</span>");
	});
	test("with a label the child stays the trigger", () => {
		expect(
			html(
				<Tip label="more">
					<button type="button">hi</button>
				</Tip>,
			),
		).toContain("<button");
	});
});

describe("Tabs", () => {
	const tabs = [
		{ id: "plan", label: "Plan" },
		{ id: "board", label: "Board", count: 12 },
		{ id: "runs", label: "Runs", href: "/runs" },
	];
	test("is a tablist of tabs, all visible, the selected one tabbable", () => {
		const out = html(
			<Tabs
				idBase="t"
				label="Pages"
				tabs={tabs}
				value="board"
				onValueChange={noop}
			/>,
		);
		expect(out).toContain('role="tablist"');
		expect(out).toContain('aria-label="Pages"');
		expect((out.match(/role="tab"/g) ?? []).length).toBe(3);
		expect((out.match(/aria-selected="true"/g) ?? []).length).toBe(1);
		expect((out.match(/tabindex="0"/g) ?? []).length).toBe(1);
		expect((out.match(/tabindex="-1"/g) ?? []).length).toBe(2);
		expect(out).toContain('aria-controls="t-panel-board"');
		expect(out).toContain('<a role="tab"');
		expect(out).toContain('href="/runs"');
	});
	test("the row itself draws every tab it is given: no menu, no overflow control", () => {
		const many = Array.from({ length: 14 }, (_, i) => ({
			id: `p${i}`,
			label: `Page ${i}`,
		}));
		const out = html(
			<Tabs
				idBase="t"
				label="Pages"
				tabs={many}
				value="p0"
				onValueChange={noop}
			/>,
		);
		expect((out.match(/role="tab"/g) ?? []).length).toBe(14);
		expect(out).not.toContain("aria-haspopup");
		expect(out).not.toContain("<select");
	});
	test("an unknown value falls back to the first tab", () => {
		const out = html(
			<Tabs
				idBase="t"
				label="Pages"
				tabs={tabs}
				value="gone"
				onValueChange={noop}
			/>,
		);
		expect(out).toMatch(
			/id="t-tab-plan"[^>]*aria-selected="true"|aria-selected="true"[^>]*id="t-tab-plan"/,
		);
	});
	test("a panel is labelled by its tab", () => {
		const out = html(
			<TabPanel idBase="t" id="board">
				x
			</TabPanel>,
		);
		expect(out).toContain('role="tabpanel"');
		expect(out).toContain('aria-labelledby="t-tab-board"');
		expect(out).toContain('id="t-panel-board"');
	});
});

describe("forms", () => {
	test("a label, hint and error are wired to the control", () => {
		const out = html(
			<Input label="Port" hint="1 to 65535" error="Not a number" />,
		);
		const id = /<input[^>]*\sid="([^"]+)"/.exec(out)?.[1];
		expect(out).toContain(`for="${id}"`);
		expect(out).toContain('aria-invalid="true"');
		expect(out).toContain(`aria-describedby="${id}-hint ${id}-error"`);
		expect(out).toContain('role="alert"');
	});
	test("a field without an error is not marked invalid", () => {
		expect(html(<Input label="Name" />)).not.toContain("aria-invalid");
	});
	test("textarea and select take the same wiring", () => {
		expect(html(<Textarea label="Done when" hint="h" />)).toContain(
			"aria-describedby",
		);
		const sel = html(
			<Select
				label="Agent"
				options={[{ value: "a", label: "A" }]}
				placeholder="Choose"
			/>,
		);
		expect(sel).toContain("<select");
		expect(sel).toContain('<option value="">Choose</option>');
	});
	test("a switch is a named role=switch that says on or off in words", () => {
		const on = html(
			<Switch label="Notifications" checked onCheckedChange={noop} />,
		);
		expect(on).toContain('role="switch"');
		expect(on).toContain('aria-checked="true"');
		expect(on).toContain("aria-labelledby");
		expect(on).toContain(">on<");
		expect(
			html(
				<Switch label="Notifications" checked={false} onCheckedChange={noop} />,
			),
		).toContain(">off<");
	});
	test("a checkbox is a labelled role=checkbox", () => {
		const out = html(
			<Checkbox label="Tell me" checked onCheckedChange={noop} />,
		);
		expect(out).toContain('role="checkbox"');
		expect(out).toContain('aria-checked="true"');
		const id = /<button[^>]*\sid="([^"]+)"/.exec(out)?.[1];
		expect(out).toContain(`for="${id}"`);
		expect(
			html(
				<Checkbox
					label="Some"
					checked="indeterminate"
					onCheckedChange={noop}
				/>,
			),
		).toContain('aria-checked="mixed"');
	});
	test("a lens is a named group of radios with exactly one chosen", () => {
		const out = html(
			<Segmented
				label="View"
				value="b"
				onValueChange={noop}
				options={[
					{ value: "a", label: "A" },
					{ value: "b", label: "B" },
				]}
			/>,
		);
		expect(out).toContain('aria-label="View"');
		expect((out.match(/role="radio"/g) ?? []).length).toBe(2);
		expect((out.match(/aria-checked="true"/g) ?? []).length).toBe(1);
	});
});

describe("Note, slip and receipt", () => {
	test("a note is an article named by its title, with its kind", () => {
		const out = html(
			<Note
				kind="review"
				title="Ready for your eyes"
				actions={<Button>Look</Button>}
			>
				4 files
			</Note>,
		);
		expect(out).toContain("<article");
		expect(out).toContain('data-kind="review"');
		const id = /aria-labelledby="([^"]+)"/.exec(out)?.[1];
		expect(out).toContain(`id="${id}"`);
		expect(out).toContain("<h3");
	});
	test("a slip is one button", () => {
		const out = html(<NoteSlip title="Round per line?" onOpen={noop} />);
		expect(out).toStartWith("<button");
		expect(out).toContain("Round per line?");
	});
	test("a receipt offers Undo only when there is an inverse", () => {
		expect(html(<Receipt>Done.</Receipt>)).not.toContain("<button");
		expect(html(<Receipt onUndo={noop}>Done.</Receipt>)).toContain("Undo");
		expect(html(<Receipt>Done.</Receipt>)).toContain('role="status"');
	});
});

describe("Empty, Loading, ErrorLine", () => {
	test("empty says one sentence and hides the drawing", () => {
		const out = html(<Empty>Nothing yet.</Empty>);
		expect(out).toContain("Nothing yet.");
		expect(out).toContain('aria-hidden="true"');
	});
	test("loading is a status with words, no shimmer", () => {
		const out = html(<Loading lines={2} label="Loading the plan" />);
		expect(out).toContain('role="status"');
		expect(out).toContain("Loading the plan");
		expect(out).toContain('aria-busy="true"');
		expect((out.match(/<i /g) ?? []).length).toBe(2);
	});
	test("an error is an alert that names the gap in words", () => {
		const out = html(<ErrorLine>I don't have a record.</ErrorLine>);
		expect(out).toContain('role="alert"');
		expect(out).toContain("no record");
	});
});

describe("time and money", () => {
	const now = Date.parse("2026-01-01T12:00:00Z");
	test("relative time is a <time> with a machine value", () => {
		const out = html(<RelativeTime value={now - 3 * 3_600_000} />);
		expect(out).toContain("<time");
		expect(out).toMatch(/dateTime="\d{4}-\d{2}-\d{2}T/);
	});
	test("no value shows the placeholder", () => {
		expect(html(<RelativeTime value={null} placeholder="running" />)).toContain(
			"running",
		);
	});
	test("cost is tabular and formatted", () => {
		const out = html(<Cost usd={1.5} />);
		expect(out).toContain("$1.50");
		expect(out).toContain("dk-num");
		expect(html(<Cost usd={null} />)).toContain("-");
	});
});

describe("overlays (rendered in place; the focus behaviour is Radix's)", () => {
	test("closed overlays render only their trigger", () => {
		expect(
			html(<Sheet open={false} onOpenChange={noop} title="T" portal={false} />),
		).toBe("");
		const menu = html(<Menu trigger={<Button>Menu</Button>} items={[]} />);
		expect(menu).toContain('aria-haspopup="menu"');
		expect(menu).toContain('aria-expanded="false"');
		const peek = html(
			<Peek
				open={false}
				onOpenChange={noop}
				trigger={<Button>Peek</Button>}
				title="T"
			/>,
		);
		expect(peek).toContain('aria-haspopup="dialog"');
	});
	test("an open sheet is a modal dialog named by its title, with a close button", () => {
		const out = html(
			<Sheet
				open
				onOpenChange={noop}
				portal={false}
				title="Name it"
				kicker="New desk"
				description="Pick a name."
			>
				<p>body</p>
			</Sheet>,
		);
		expect(out).toContain('role="dialog"');
		const labelled = /aria-labelledby="([^"]+)"/.exec(out)?.[1];
		expect(out).toContain(`id="${labelled}"`);
		expect(out).toContain("Name it");
		expect(out).toContain("Close");
	});
	test("an open confirm is an alertdialog with Cancel and the action", () => {
		const out = html(
			<Confirm
				open
				onOpenChange={noop}
				portal={false}
				title="Stop it?"
				body="Ends the run."
				confirmLabel="Stop"
				tone="danger"
				onConfirm={noop}
			/>,
		);
		expect(out).toContain('role="alertdialog"');
		expect(out).toContain("Cancel");
		expect(out).toContain('data-variant="danger"');
	});
	test("type-the-name keeps the action disabled until typed", () => {
		const out = html(
			<Confirm
				open
				onOpenChange={noop}
				portal={false}
				title="Wipe?"
				body="Gone."
				confirmLabel="Wipe"
				expect="harbor"
				onConfirm={noop}
			/>,
		);
		expect(out).toContain("Type harbor to confirm");
		expect(out).toMatch(/<button[^>]*disabled[^>]*>Wipe</);
	});
	test("an open menu is a menu of items with a current one marked", () => {
		const out = html(
			<Menu
				open
				portal={false}
				trigger={<Button>Menu</Button>}
				items={[
					{ id: "a", label: "Hold on", onSelect: noop },
					{ id: "s", separator: true },
					{ id: "b", label: "Settings", current: true, onSelect: noop },
				]}
			/>,
		);
		expect(out).toContain('role="menu"');
		expect((out.match(/role="menuitem"/g) ?? []).length).toBe(2);
		expect(out).toContain('aria-current="true"');
		expect(out).toContain('role="separator"');
	});
	test("an open peek is a dialog named by its title", () => {
		const out = html(
			<Peek
				open
				onOpenChange={noop}
				portal={false}
				trigger={<Button>Peek</Button>}
				title="Session test"
				status="failed"
			>
				A failing test.
			</Peek>,
		);
		expect(out).toContain('role="dialog"');
		expect(out).toContain('aria-label="Session test"');
		expect(out).toContain("failed");
	});
});

describe("the catalog", () => {
	const out = html(<Catalog now={Date.parse("2026-01-01T12:00:00Z")} />);
	test("renders every primitive without a native title tooltip", () => {
		expect(out).not.toMatch(/\stitle="/);
		for (const marker of [
			"dk-btn",
			"dk-iconbtn",
			"dk-chip",
			"dk-claim",
			"dk-tabs",
			"dk-note",
			"dk-input",
			"dk-select",
			"dk-toggle",
			"dk-check",
			"dk-seg",
			"dk-receipt",
			"dk-empty",
			"dk-loading",
			"dk-error",
		])
			expect(out).toContain(marker);
	});
	test("it is the documented page of the prototype's catalog: all fifteen sections, each with an anchor, a heading and a nav link", () => {
		const ids = [
			"tokens",
			"type",
			"faces",
			"status",
			"claims",
			"buttons",
			"inputs",
			"notes",
			"tabs",
			"lists",
			"code",
			"charts",
			"time",
			"states",
			"overlays",
		];
		for (const id of ids) {
			expect(out).toContain(`id="${id}"`);
			expect(out).toContain(`href="#${id}"`);
		}
		// Status is a shape and a word: every mark of the prototype's set is named.
		for (const word of [
			"landed",
			"working",
			"needs you",
			"in review",
			"failed",
			"up next",
			"draft",
			"goal reached",
		])
			expect(out).toContain(word);
		// Every chart and trace has a text equivalent.
		const charts = out.slice(
			out.indexOf('id="charts"'),
			out.indexOf('id="time"'),
		);
		expect(charts.match(/<svg/g)?.length).toBe(1);
		expect(charts).toContain('aria-label="CPU over the last hour');
		// The ledger has real headers, and a diff line is signed and not by colour alone.
		expect(out).toContain('<th scope="col"');
		expect(out).toContain("−</td>");
		expect(out).toContain("+</td>");
	});
	test("status is never colour alone: every claim names its class in words", () => {
		for (const claim of CLAIM_CLASSES) {
			expect(out).toContain(`data-claim="${claim}"`);
			expect(out).toContain(CLAIM_MARK[claim].label);
		}
	});
});
