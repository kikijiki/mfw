/**
 * The desk's shell in a real browser with real input, against the built app:
 *
 *  - strip: the desks across the top with 3, 7 and 20 of them, at seven window
 *    sizes: all shown when they fit; when not, the row scrolls and fades, the
 *    desk you are at is in view, "More desks" lists exactly the ones that are
 *    not (checked against the elements' own rectangles), a waiting one keeps
 *    its ring, "New desk" stays; the keys; and one page resized again and again
 *    against a fresh load at each size;
 *  - sheet: a docked desktop task page narrowed to a phone is the open sheet,
 *    and docked again when widened;
 *  - nodesk: an address with no desk: a 404 document that says so, with no
 *    folder tabs, in the server's own HTML too;
 *  - paint: with a saved lean and width, 20 reloads at 1280 and 1440: the
 *    panes, the screen's head and the tab row are where they stay from the first
 *    painted frame (frame by frame, and by the layout-shift entries);
 *  - spend: the spending block under the plan at 821, 1100 and 390;
 *  - tabstops: Tab and Shift+Tab through the strip, from Home, a desk and More,
 *    with 3, 7 and 20 desks at 1280, 821 and 390: one stop, More, New desk;
 *  - notes: a desk with a real note rings and says so, on its tab, on More and
 *    in More's list, whatever its lead is doing;
 *  - phone: the current desk keeps seven characters of its name;
 *  - addresses: hostile addresses, and desks with `"`, `<` or `{` in their
 *    names, signed in and out: no redirect loop, nothing off this host;
 *  - names: 81 characters refused; desks of 80, 200 and 600 get live updates,
 *    capped labels and no refused request;
 *  - spacing: names stored with spaces, tabs or no-break spaces at the ends,
 *    asked for in every such spelling: a 200, no hydration error;
 *  - manynames: Home with 40 desks of 80 Chinese or emoji characters, and a
 *    desk named with 600 emoji;
 *  - legacy: a stored name with text-direction and unseen characters: desk
 *    settings and Home draw none, and Home quotes every name.
 *
 *   bun run check:shell [--chrome PATH] [--out DIR] [--only strip,sheet,nodesk,paint,shifts,spend,tabstops,pictures,phone,notes,addresses,names,spacing,manynames,legacy]
 *
 * after `MFW_BASE_PATH=/ bun run build` in apps/start.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openProjectDb } from "@mfw/db/client";
import { ChromeBrowser } from "./screenshots/chrome.ts";
import { seedChatThread } from "./screenshots/seedChat.ts";
import {
	browserSignInScript,
	type DevServer,
	freePort,
	SCREENSHOT_PASSWORD,
	startDevServer,
	trpc,
	trpcRaw,
} from "./screenshots/server.ts";

const ROOT = resolve(import.meta.dir, "..");
const option = (name: string) => {
	const i = process.argv.indexOf(name);
	return i > 0 ? process.argv[i + 1] : undefined;
};
const appDir = join(ROOT, "apps", "start");
const out = resolve(option("--out") ?? join(ROOT, ".work", "shell"));
const chrome =
	option("--chrome") ??
	spawnSync("sh", ["-c", "command -v google-chrome-stable google-chrome"], {
		encoding: "utf8",
	})
		.stdout.split("\n")[0]
		?.trim();
if (!chrome) throw new Error("no Chrome: pass --chrome PATH");
const only = option("--only")?.split(",");
const wanted = (name: string) => !only || only.includes(name);

mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(ROOT, ".work", "shell-check-"));
/** The daemon's home and the repositories of the section being run (`world`). */
let home = "";
let repos = "";

function gitRepo(name: string): string {
	const repo = join(repos, name);
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) =>
		spawnSync(
			"git",
			[
				"-C",
				repo,
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.com",
				...args,
			],
			{ encoding: "utf8" },
		);
	git("init", "-q", "-b", "main");
	writeFileSync(join(repo, "README.md"), "x\n");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	return repo;
}

let failed = 0;
let passed = 0;
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (ok) passed++;
	else failed++;
};

/** Twenty desks, in the order they are attached: names of the lengths real projects have. */
const DESKS = [
	"harbor",
	"orders",
	"northwind-site",
	"beacon",
	"ledger",
	"relay",
	"quill",
	"atlas",
	"payments-gateway",
	"docs",
	"inventory",
	"search",
	"notifications",
	"mobile",
	"billing",
	"analytics",
	"ingest",
	"identity",
	"scheduler",
	"extraordinarilylongprojectname",
];

let b: ChromeBrowser;
let server: DevServer;
let attached = 0;
let taskId = "";

/** Attach desks until there are `n`. */
async function desks(n: number) {
	for (; attached < n; attached++) {
		const name = DESKS[attached] as string;
		await trpc(server.base, "system.addProject", {
			name,
			root: gitRepo(name),
			integrationBranch: "main",
			template: "mfw-default",
			schedulerAutostart: false,
			maxConcurrent: 1,
		});
	}
}

async function task(project: string, title: string, to?: string) {
	const t = await trpc<{ id: string }>(server.base, "tasks.create", {
		project,
		title,
	});
	if (to) await trpc(server.base, "tasks.move", { project, id: t.id, to });
	return t.id;
}

async function until(expression: string, ms = 8_000): Promise<boolean> {
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		if (await b.eval<boolean>(expression).catch(() => false)) return true;
		await Bun.sleep(100);
	}
	return false;
}

async function size(w: number, h = 900) {
	await b.setViewport(w, h, 1);
	await Bun.sleep(700);
}

async function open(to: string, ready = ".dk-screen") {
	const status = await b.goto(`${server.base}${to}`);
	await b.waitFor(ready, 20_000);
	await b.settle(500, 12_000);
	return status;
}

const shot = async (name: string) => {
	await b.settle(300, 6_000);
	await b.screenshot(join(out, `${name}.png`));
};

async function clickAt(selector: string): Promise<boolean> {
	const r = await b.eval<{ x: number; y: number } | null>(`(() => {
		const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.getBoundingClientRect().width > 0);
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
	})()`);
	if (!r) return false;
	await b.mouse("mouseMoved", r.x, r.y);
	await b.mouse("mousePressed", r.x, r.y);
	await b.mouse("mouseReleased", r.x, r.y);
	await Bun.sleep(150);
	return true;
}

// ---------------------------------------------------------------------------
// the desk strip
// ---------------------------------------------------------------------------

interface Strip {
	desks: number;
	/** Desks wholly inside the scrolling row and clear of its fades, by their own rectangles. */
	inView: string[];
	notInView: string[];
	current: string | null;
	currentInView: boolean;
	more: { text: string; waiting: boolean } | null;
	add: boolean;
	home: boolean;
	sideways: boolean;
	rowWidth: number;
}

/** In the page: the strip as it is drawn. A desk's name is its link's own address. */
const STRIP = `(() => {
	const row = document.querySelector('.dk-chrome__desks');
	const box = row.getBoundingClientRect();
	const fade = parseFloat(getComputedStyle(row).getPropertyValue('--dk-fade'));
	// half a pixel at the left, as the component has it (desksOutOfView); more at the right, where it counts in the row's whole-pixel width
	const from = box.left + (row.scrollLeft > 1 ? fade : 0) - 0.5;
	const to = box.right - (row.scrollLeft + row.clientWidth < row.scrollWidth - 1 ? fade : 0) + 0.75;
	const desks = [...row.querySelectorAll('[data-desk]')];
	const name = (el) => decodeURIComponent(el.getAttribute('href').split('/').pop());
	const inView = [], notInView = [];
	for (const el of desks) {
		const r = el.getBoundingClientRect();
		(r.left >= from && r.right <= to ? inView : notInView).push(name(el));
	}
	const cur = row.querySelector('[data-current="true"]');
	const more = document.querySelector('.dk-desktab--more');
	const hittable = (el) => {
		if (!el) return false;
		const r = el.getBoundingClientRect();
		if (r.width === 0 || r.left < 0 || r.right > innerWidth + 0.5) return false;
		const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
		return !!hit && el.contains(hit);
	};
	const actions = document.querySelector('.dk-chrome__actions').getBoundingClientRect();
	return {
		desks: desks.length, inView, notInView,
		current: cur ? name(cur) : null,
		currentInView: !!cur && inView.includes(name(cur)),
		more: more ? { text: more.textContent, waiting: more.hasAttribute('data-waiting') } : null,
		add: hittable(document.querySelector('.dk-desktab--add')),
		home: hittable(document.querySelector('.dk-desktab--home')),
		sideways: document.scrollingElement.scrollWidth > innerWidth || document.querySelector('.dk-chrome').scrollWidth > innerWidth + 0.5 || actions.right > innerWidth + 0.5,
		rowWidth: Math.round(box.width),
	};
})()`;
const strip = () => b.eval<Strip>(STRIP);

const menuRows = () =>
	b.eval<{ name: string; hint: string; face: string | null }[]>(
		`[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((e) => ({
			name: e.querySelector('.dk-menu__words')?.firstChild?.textContent ?? '',
			hint: e.querySelector('.dk-menu__hint')?.textContent ?? '',
			face: e.querySelector('.dk-miniface')?.getAttribute('data-s') ?? null,
		}))`,
	);

/** What a page that did not come up looks like, for the log. */
const pageState = () =>
	b.eval<string>(
		`JSON.stringify({ url: location.href, ready: document.readyState, visible: document.visibilityState, desk: !!document.querySelector('.dk-desk'), desks: document.querySelectorAll('[data-desk]').length, text: document.body?.innerText.slice(0, 300), pending: performance.getEntriesByType('resource').filter((e) => e.responseEnd === 0).map((e) => e.name).slice(0, 8), got: performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/')).map((e) => e.name.split('/api/')[1].slice(0, 90) + ' ' + Math.round(e.duration)).slice(-8) })`,
	);

async function stripChecks(label: string, n: number, at: string) {
	const s = await strip();
	// a page that did not come up: what it looks like, for the log
	if (s.desks !== n) console.log(`     ${label}: ${await pageState()}`);
	check(s.desks === n, `${label}: every one of the ${n} desks is in the strip`);
	check(
		s.current === at && s.currentInView,
		`${label}: the desk you are at is wholly in view (${s.current}; row ${s.rowWidth}px)`,
	);
	check(
		s.add && s.home && !s.sideways,
		`${label}: Home and New desk are on screen and clickable, nothing is wider than the window`,
	);
	check(
		(s.more !== null) === s.notInView.length > 0,
		`${label}: More only when some desk is out of view (${s.inView.length} in view, ${s.notInView.length} not)`,
	);
	if (s.more) {
		await clickAt(".dk-desktab--more");
		await until(`!!document.querySelector('[role="menu"]')`);
		const rows = await menuRows();
		if (rows.length !== s.notInView.length)
			console.log(
				`     ${label}: measured out of view ${s.notInView.join(",")}; More lists ${rows.map((r) => r.name).join(",")}; now ${(await strip()).notInView.join(",")} ${await b.eval<string>(`(() => { const row = document.querySelector('.dk-chrome__desks'); const box = row.getBoundingClientRect(); return JSON.stringify({ scrollLeft: row.scrollLeft, client: row.clientWidth, content: row.scrollWidth, desks: [...row.querySelectorAll('[data-desk]')].slice(-5).map((e) => { const r = e.getBoundingClientRect(); return [Math.round((r.left - box.left) * 100) / 100, Math.round((r.right - box.left) * 100) / 100]; }) }); })()`)}`,
			);
		const menu = await b.eval<{ top: number; bottom: number; h: number }>(
			`(() => { const r = document.querySelector('[role="menu"]').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: innerHeight }; })()`,
		);
		check(
			rows.length === s.notInView.length &&
				s.more.text.startsWith(`+${s.notInView.length}`),
			`${label}: More lists exactly the ${s.notInView.length} not in view (menu ${rows.length}, button "${s.more.text}")`,
		);
		check(
			rows.every((r) => r.name !== "" && r.hint !== "" && r.face !== null) &&
				menu.top >= 0 &&
				menu.bottom <= menu.h,
			`${label}: each row has its face, name and state, and the menu is inside the window`,
		);
		const waitingHidden = s.notInView.includes("orders") && n >= 2;
		check(
			s.more.waiting === waitingHidden &&
				(!waitingHidden || rows.some((r) => r.face === "waiting")),
			`${label}: a waiting desk out of view keeps its ring on More and in the list (${waitingHidden})`,
		);
		await b.key(["Escape"]);
		await until(`!document.querySelector('[role="menu"]')`);
		await Bun.sleep(200);
	}
	return s;
}

const SIZES: readonly (readonly [number, number])[] = [
	[1280, 800],
	[1366, 768],
	[1440, 900],
	[1600, 900],
	[1920, 1080],
	[821, 900],
	[390, 844],
];

/**
 * A desk whose lead waits on the owner needs a lead that is set up, and setting
 * one up in a real daemon could start an agent. So the daemon stays without
 * leads, and the browser is told that "orders" has an idle one: with its blocked
 * card in the (real) inbox, its face is then the waiting one.
 */
const ORDERS_HAS_A_LEAD = `
	const LEADS = {
		idle: { enabled: true, state: 'idle' },
		paused: { enabled: true, state: 'paused' },
		'not set up': { enabled: false, state: 'off' },
		offline: { enabled: true, state: 'off' },
		stopped: { enabled: true, state: 'failed' },
	};
	const lead = () => LEADS[localStorage.getItem('shell-check:orders-lead')] ?? LEADS.idle;
	const real = window.fetch;
	window.fetch = async (input, init) => {
		const res = await real(input, init);
		const url = String(input && input.url || input);
		if (!url.includes('brain.states')) return res;
		const names = decodeURIComponent(new URL(url, location.href).pathname.split('/trpc/')[1]).split(',');
		const body = await res.clone().json();
		const at = names.indexOf('brain.states');
		const one = Array.isArray(body) ? body[at] : body;
		const rows = one?.result?.data?.json;
		for (const row of rows ?? []) if (row.project === 'orders') Object.assign(row, lead());
		return new Response(JSON.stringify(body), { status: res.status, headers: res.headers });
	};
`;

const stripReady = (n: number) =>
	until(
		`document.querySelectorAll('.dk-chrome__desks [data-desk]').length === ${n}`,
		15_000,
	);

async function stripSection() {
	await b.addPreload(ORDERS_HAS_A_LEAD);
	const counts = option("--counts")?.split(",").map(Number) ?? [3, 7, 20];
	let waitingTask = false;
	for (const n of counts) {
		await desks(n);
		if (!waitingTask) await task("orders", "A card waiting on you", "blocked");
		waitingTask = true;
		const names = DESKS.slice(0, n);
		for (const [w, h] of SIZES) {
			await size(w, h);
			// the first, the middle and the last desk
			for (const at of [
				names[0] as string,
				names[Math.floor(n / 2)] as string,
				names[n - 1] as string,
			]) {
				await open(`/p/${at}`);
				await stripReady(n);
				await Bun.sleep(300);
				const s = await stripChecks(`${n} desks, ${w}, at ${at}`, n, at);
				if (n === 3 && w >= 1280)
					check(
						s.notInView.length === 0,
						`3 desks, ${w}: all of them fit, so all are shown`,
					);
			}
			console.log(
				`     ${n} desks at ${w}: ${(await strip()).inView.length} in view at the last desk`,
			);
			await shot(`strip-${n}-${w}`);
		}
		// client navigation: the newly current desk comes into view
		await size(821);
		await open(`/p/${names[0]}`);
		if (n > 3) {
			await clickAt(".dk-desktab--more");
			await until(`!!document.querySelector('[role="menu"]')`);
			// a long list scrolls inside the window: the last row is brought into the menu before the click
			await b.eval(
				`(() => { const el = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].at(-1); el.setAttribute('data-pick', ''); el.scrollIntoView({ block: 'nearest' }); })()`,
			);
			await Bun.sleep(200);
			await clickAt("[data-pick]");
			await until(`location.pathname === '/p/${names[n - 1]}'`);
			await Bun.sleep(600);
			const s = await strip();
			check(
				s.current === names[n - 1] && s.currentInView,
				`${n} desks, 821: choosing a desk from More goes there and brings it into view (at ${s.current}, in view ${s.currentInView}, row ${s.rowWidth}px)`,
			);
		}
	}
	if (attached === 20) {
		await keys();
		await resizes();
	}
}

async function keys() {
	const n = attached;
	await size(1280, 800);
	await open("/p/harbor");
	const focused = () =>
		b.eval<{ href: string; seen: boolean; role: string | null }>(`(() => {
			const el = document.activeElement;
			const row = document.querySelector('.dk-chrome__desks').getBoundingClientRect();
			const r = el.getBoundingClientRect();
			const home = el.classList.contains('dk-desktab--home');
			return { href: el.getAttribute('href') ?? el.className, role: el.getAttribute('role'), seen: home || (r.left >= row.left - 0.75 && r.right <= row.right + 0.75) };
		})()`);
	await b.eval(
		`document.querySelector('.dk-chrome__desks [aria-selected="true"]').focus()`,
	);
	check(
		(await b.eval<number>(
			`document.querySelectorAll('.dk-strip__list [tabindex="0"]').length`,
		)) === 1,
		"keys: the strip is one Tab stop",
	);
	const press = async (key: string, want: string) => {
		await b.key([key]);
		await Bun.sleep(250);
		const f = await focused();
		check(
			f.href === want && f.role === "tab" && f.seen,
			`keys: ${key} focuses ${want}, in view (got ${f.href}, in view ${f.seen})`,
		);
	};
	await press("ArrowRight", "/p/orders");
	await press("ArrowLeft", "/p/harbor");
	await press("ArrowLeft", "/");
	await press("ArrowLeft", `/p/${DESKS[n - 1]}`);
	await press("ArrowRight", "/");
	await press("End", `/p/${DESKS[n - 1]}`);
	await press("Home", "/");
	check(
		(await b.eval<string>("location.pathname")) === "/p/harbor",
		"keys: moving selects nothing",
	);
	for (let i = 0; i < 12; i++) await b.key(["ArrowRight"]);
	await Bun.sleep(300);
	let f = await focused();
	check(
		f.href === `/p/${DESKS[11]}` && f.seen,
		`keys: twelve steps right reach a desk that was out of view, and it is shown (${f.href})`,
	);
	await b.key(["Tab"]);
	await Bun.sleep(200);
	f = await focused();
	check(
		f.href.includes("dk-desktab--more"),
		`keys: Tab leaves the list for More (${f.href})`,
	);
	await b.key(["ArrowDown"]);
	check(
		await until(`!!document.querySelector('[role="menu"]')`),
		"keys: Down opens More's menu",
	);
	await b.key(["Escape"]);
	await until(`!document.querySelector('[role="menu"]')`);
	// focus goes back to More after the menu has gone
	await until(
		`!!document.activeElement?.classList.contains('dk-desktab--more')`,
	);
	await Bun.sleep(300);
	await b.key(["Tab"]);
	await Bun.sleep(200);
	check(
		(await focused()).href.includes("dk-desktab--add"),
		`keys: and the next Tab is New desk (${(await focused()).href}; menu ${await b.eval<boolean>("!!document.querySelector('[role=menu]')")}; active ${await b.eval<string>("document.activeElement?.className ?? ''")})`,
	);
	await open("/p/harbor");
	await b.eval(
		`document.querySelector('.dk-chrome__desks [aria-selected="true"]').focus()`,
	);
	await b.key(["ArrowRight"]);
	await b.key(["Enter"]);
	check(
		await until(`location.pathname === '/p/orders'`),
		"keys: Enter goes to the focused desk",
	);
	await Bun.sleep(500);
	await b.eval(
		`document.querySelector('.dk-chrome__desks [aria-selected="true"]').focus()`,
	);
	await b.key(["ArrowRight"]);
	await b.key([" "]);
	check(
		await until(`location.pathname === '/p/northwind-site'`),
		"keys: and so does Space",
	);
	await shot("strip-keys-1280");
}

/**
 * Every Tab stop between the brand and the actions, by what it is: a desk or
 * Home by its address, else its class. Walked with real Tab and Shift+Tab, so
 * whatever the browser makes focusable shows up (a scroll box, for one).
 */
const WHERE = `(() => {
	const el = document.activeElement;
	if (!el || el === document.body) return 'body';
	if (!el.closest('.dk-strip')) return 'outside';
	if (el.classList.contains('dk-desktab--more')) return 'more';
	if (el.classList.contains('dk-desktab--add')) return 'add';
	if (el.getAttribute('role') === 'tab') return el.getAttribute('href');
	return 'OTHER:' + el.tagName + '.' + el.className + ' ' + (el.textContent ?? '').slice(0, 60);
})()`;
const where = () => b.eval<string>(WHERE);

/** The stops of the strip, walked from just before it (`dir` 1) or just after it (-1). */
async function walk(dir: 1 | -1): Promise<string[]> {
	// a mark of our own right before or after the strip, to start the walk from
	await b.eval(`(() => {
		document.getElementById('walk-mark')?.remove();
		const mark = document.createElement('button');
		mark.id = 'walk-mark';
		mark.style.cssText = 'position:absolute;width:1px;height:1px;opacity:0';
		const strip = document.querySelector('.dk-strip');
		if (${dir} === 1) strip.before(mark); else strip.after(mark);
		mark.focus();
	})()`);
	const stops: string[] = [];
	for (let i = 0; i < 8; i++) {
		await b.key(dir === 1 ? ["Tab"] : ["Shift", "Tab"]);
		await Bun.sleep(60);
		const at = await where();
		if (at === "outside" || at === "body") break;
		stops.push(at);
	}
	await b.eval("(document.getElementById('walk-mark')?.remove(), 1)");
	return stops;
}

async function oneStop(label: string, roving: string) {
	const more = await b.eval<boolean>(
		"!!document.querySelector('.dk-desktab--more')",
	);
	const want = [roving, ...(more ? ["more"] : []), "add"];
	const forward = await walk(1);
	check(
		forward.join(" > ") === want.join(" > "),
		`tabstops ${label}: Tab goes ${want.join(" > ")} (got ${forward.join(" > ")})`,
	);
	const back = await walk(-1);
	check(
		back.join(" > ") === [...want].reverse().join(" > "),
		`tabstops ${label}: Shift+Tab goes back the same way (got ${back.join(" > ")})`,
	);
}

async function tabStopsSection() {
	for (const n of [3, 7, 20]) {
		await desks(n);
		const last = DESKS[n - 1] as string;
		for (const [w, h] of [
			[1280, 800],
			[821, 900],
			[390, 844],
		] as const) {
			await size(w, h);
			// at Home: Home is the roving stop
			await open("/", ".dk-chrome__desks");
			await stripReady(n);
			await Bun.sleep(300);
			await oneStop(`${n} desks ${w}, at Home`, "/");
			// at a desk
			await open(`/p/${last}`);
			await stripReady(n);
			await Bun.sleep(300);
			await oneStop(`${n} desks ${w}, at the last desk`, `/p/${last}`);
			// arrowed from a desk to Home: the arrows move the one stop there, Tab leaves the list from it
			await b.eval(
				`document.querySelector('.dk-strip__list [tabindex="0"]').focus()`,
			);
			await b.key(["Home"]);
			await Bun.sleep(200);
			check(
				(await where()) === "/",
				`tabstops ${n} desks ${w}: Home key reaches Home (${await where()})`,
			);
			await b.key(["Tab"]);
			await Bun.sleep(200);
			const after = await where();
			check(
				after === "more" || after === "add",
				`tabstops ${n} desks ${w}: Tab from Home (arrowed there) leaves the list (got ${after})`,
			);
			// from what follows the list, back: onto the roving stop, which is where the arrows left it or where you are
			await b.key(["Shift", "Tab"]);
			await Bun.sleep(200);
			const backAt = await where();
			check(
				backAt === "/" || backAt === `/p/${last}`,
				`tabstops ${n} desks ${w}: Shift+Tab from ${after} lands on a tab (got ${backAt})`,
			);
			// at Home, arrow from Home onto a desk and back, and Enter there still goes there
			await open("/", ".dk-chrome__desks");
			await stripReady(n);
			await b.eval(`document.querySelector('.dk-desktab--home').focus()`);
			await b.key(["ArrowRight"]);
			await Bun.sleep(200);
			check(
				(await where()) === `/p/${DESKS[0]}`,
				`tabstops ${n} desks ${w}: Right from Home reaches the first desk (${await where()})`,
			);
			await b.key(["Enter"]);
			check(
				await until(`location.pathname === '/p/${DESKS[0]}'`),
				`tabstops ${n} desks ${w}: and Enter goes there`,
			);
		}
	}
	await size(1440);
}

/** One page through these windows, never reloaded, against a fresh load at each. */
async function resizes() {
	const n = attached;
	const at = DESKS[12] as string;
	const steps = [
		1280, 390, 1280, 2560, 900, 1920, 820, 821, 390, 2560, 1100, 1440,
	];
	const fresh = new Map<number, Strip>();
	for (const w of new Set(steps)) {
		await size(w);
		await open(`/p/${at}`);
		await stripReady(n);
		await Bun.sleep(300);
		fresh.set(w, await strip());
	}
	await size(steps[0] as number);
	await open(`/p/${at}`);
	await stripReady(n);
	await b.eval("window.__same = true");
	for (const [i, w] of steps.entries()) {
		if (i > 0) await size(w);
		await Bun.sleep(300);
		const s = await strip();
		const want = fresh.get(w) as Strip;
		check(
			s.currentInView &&
				s.add &&
				!s.sideways &&
				(s.more !== null) === (want.more !== null) &&
				// where the row is scrolled to depends on where it came from, so one desk more or less may be whole
				Math.abs(s.inView.length - want.inView.length) <= 1 &&
				(s.more !== null) === s.notInView.length > 0,
			`resize ${i + 1} (${w}): as a fresh load: ${s.inView.length} in view (fresh ${want.inView.length}), current in view ${s.currentInView}, More ${s.more?.text ?? "none"}`,
		);
	}
	check(
		await b.eval<boolean>("window.__same === true"),
		`resizes with ${n} desks: all in one page`,
	);
}

// ---------------------------------------------------------------------------
// a note is never missed
// ---------------------------------------------------------------------------

/** In the page: the desk with the note, on its tab and on More, as it is drawn. */
const NOTE_MARKS = `(() => {
	const drawn = (root) => {
		const ring = root?.querySelector('.dk-miniface .dk-face__ring');
		if (!ring) return false;
		const r = ring.getBoundingClientRect();
		const s = getComputedStyle(ring);
		return r.width > 10 && s.stroke !== 'none' && parseFloat(s.strokeWidth) > 5 && s.opacity !== '0';
	};
	const tab = document.querySelector('.dk-chrome__desks [href="/p/orders"]');
	const more = document.querySelector('.dk-desktab--more');
	const row = document.querySelector('.dk-chrome__desks').getBoundingClientRect();
	const t = tab.getBoundingClientRect();
	return {
		tabRing: drawn(tab),
		tabWords: tab.textContent,
		hidden: t.right > row.right + 0.75 || t.left < row.left - 0.75,
		moreRing: drawn(more),
		moreWords: more?.querySelector('.dk-sr')?.textContent ?? '',
	};
})()`;

async function notesSection() {
	await b.addPreload(ORDERS_HAS_A_LEAD);
	await desks(20);
	await task("orders", "A real note for the owner", "blocked");
	const last = DESKS[19] as string;
	for (const [w, h] of [
		[1280, 800],
		[821, 900],
		[390, 844],
	] as const) {
		await size(w, h);
		for (const lead of ["idle", "paused", "not set up", "offline", "stopped"]) {
			await open(`/p/${last}`);
			await b.eval(
				`(localStorage.setItem('shell-check:orders-lead', ${JSON.stringify(lead)}), 1)`,
			);
			await open(`/p/${last}`);
			await stripReady(20);
			await until(`!!document.querySelector('.dk-pile')`);
			await Bun.sleep(400);
			const s = await b.eval<{
				tabRing: boolean;
				tabWords: string;
				hidden: boolean;
				moreRing: boolean;
				moreWords: string;
			}>(NOTE_MARKS);
			const said =
				/Has a question for you|\d+ things for you|· \d+ waiting/.test(
					s.tabWords,
				);
			check(
				s.tabRing && said,
				`notes ${w} ${lead}: the desk's tab is ringed and says it waits ("${s.tabWords}")`,
			);
			check(
				s.hidden && s.moreRing && s.moreWords.includes("1 waiting for you"),
				`notes ${w} ${lead}: out of view, More is ringed and says 1 waiting (${s.hidden}, "${s.moreWords}")`,
			);
			await clickAt(".dk-desktab--more");
			await until(`!!document.querySelector('[role="menu"]')`);
			const row = await b.eval<{ ring: boolean; hint: string } | null>(`(() => {
				const item = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((e) => e.querySelector('.dk-menu__words').firstChild.textContent === 'Orders');
				if (!item) return null;
				return { ring: !!item.querySelector('.dk-miniface[data-ring] .dk-face__ring'), hint: item.querySelector('.dk-menu__hint').textContent };
			})()`);
			check(
				!!row?.ring &&
					/question for you|\d+ things for you|· \d+ waiting/.test(row.hint),
				`notes ${w} ${lead}: its row in More is ringed and says so (${JSON.stringify(row)})`,
			);
			await b.key(["Escape"]);
			await until(`!document.querySelector('[role="menu"]')`);
			if (w !== 390 && lead === "paused") await shot(`notes-paused-${w}`);
		}
	}
	await b.eval("(localStorage.removeItem('shell-check:orders-lead'), 1)");
	await size(1440);
}

// ---------------------------------------------------------------------------
// the current desk's name on a phone
// ---------------------------------------------------------------------------

/**
 * For each of the bar's controls: its drawn size, how far from its middle a tap
 * still lands on it (across and down), and how many points of its own drawn box
 * land on something else.
 */
const TARGETS = `(() => {
	const names = [['home', '.dk-desktab--home'], ['more', '.dk-desktab--more'], ['add', '.dk-desktab--add'], ['find', '.dk-find'], ['notes', '.dk-pile'], ['meeting', '.dk-chrome__pill']];
	return names.flatMap(([name, sel]) => {
		const el = document.querySelector('.dk-chrome ' + sel);
		if (!el || !el.getBoundingClientRect().width) return [];
		const r = el.getBoundingClientRect();
		const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
		const mine = (x, y) => { const hit = document.elementFromPoint(x, y); return !!hit && el.contains(hit); };
		const run = (dx, dy) => { let n = 0; while (n < 120 && mine(cx + dx * (n + 1), cy + dy * (n + 1))) n++; return n; };
		let stolen = 0;
		for (let x = r.left + 1; x < r.right - 1; x += 3) if (!mine(x, cy)) stolen++;
		return [{ name, seen: Math.round(r.width) + 'x' + Math.round(r.height), reach: (run(-1, 0) + run(1, 0) + 1) + 'x' + (run(0, -1) + run(0, 1) + 1), stolen }];
	});
})()`;

async function phoneSection() {
	await b.addPreload(ORDERS_HAS_A_LEAD);
	await desks(20);
	await task("orders", "A card that waits", "blocked");
	for (const w of [360, 390, 430, 520, 700, 820]) {
		await size(w, 844);
		for (const at of [DESKS[0], DESKS[8], DESKS[19]] as string[]) {
			await open(`/p/${at}`);
			await stripReady(20);
			await until(`!!document.querySelector('.dk-pile')`);
			await Bun.sleep(500);
			const s = await b.eval<{
				shown: number;
				full: number;
				seven: number;
				inRow: boolean;
				fits: string[];
				text: string;
			}>(`(() => {
				const name = document.querySelector('.dk-chrome__desks [data-current="true"] .dk-desktab__name');
				const probe = document.createElement('span');
				probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap';
				probe.textContent = '0000000';
				name.parentElement.appendChild(probe);
				const seven = probe.getBoundingClientRect().width;
				probe.remove();
				const row = document.querySelector('.dk-chrome__desks').getBoundingClientRect();
				const tab = name.parentElement.getBoundingClientRect();
				const clickable = (sel) => {
					const el = document.querySelector(sel);
					if (!el) return true;
					const r = el.getBoundingClientRect();
					const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
					return r.left >= -0.5 && r.right <= innerWidth + 0.5 && !!hit && el.contains(hit);
				};
				return {
					shown: name.getBoundingClientRect().width,
					full: name.scrollWidth,
					seven,
					inRow: tab.left >= row.left - 0.75 && tab.right <= row.right + 0.75,
					fits: [...(document.querySelector('.dk-chrome').scrollWidth <= innerWidth + 0.5 ? [] : ['bar ' + document.querySelector('.dk-chrome').scrollWidth]), ...['.dk-desktab--home', '.dk-desktab--more', '.dk-desktab--add', '.dk-find', '.dk-pile', '.dk-chrome__pill'].filter((x) => !clickable(x)).map((x) => x + ' ' + JSON.stringify(document.querySelector(x).getBoundingClientRect()))],
					text: name.textContent,
				};
			})()`);
			check(
				s.shown >= Math.min(s.full, s.seven) - 0.5 && s.inRow,
				`phone ${w} at ${s.text}: the name has at least seven characters' room or is whole (${s.shown.toFixed(0)}px of ${s.full}px; seven are ${s.seven.toFixed(0)}px), and its tab is whole in the row`,
			);
			check(
				s.fits.length === 0,
				`phone ${w} at ${s.text}: Home, More, New desk, Find, the notes and Meeting are all on screen ${s.fits.join(" ")}`,
			);
			const targets =
				await b.eval<
					{ name: string; seen: string; reach: string; stolen: number }[]
				>(TARGETS);
			// the least width a finger gets, by window: real 44 from 420 up
			const least = Math.floor(Math.min(44, 32 + (w - 360) * 0.2));
			const short = targets.filter((t) => {
				const [width = 0, height = 0] = t.reach.split("x").map(Number);
				return width < least || height < 44 || t.stolen > 0;
			});
			console.log(
				`     targets ${w}: ${targets.map((t) => `${t.name} ${t.seen} (reach ${t.reach})`).join(", ")}`,
			);
			check(
				short.length === 0,
				`phone ${w} at ${s.text}: each target reaches at least ${least} by 44, and none takes a point of another's box ${JSON.stringify(short)}`,
			);
		}
		await shot(`phone-name-${w}`);
	}
	await size(1440);
}

// ---------------------------------------------------------------------------
// addresses with marks in them, and names of any length
// ---------------------------------------------------------------------------

/** Addresses anyone can write, against desks there are none of. */
const HOSTILE_PATHS = [
	"/p/%22",
	"/p/%3C",
	"/p/%3E",
	"/p/%7B",
	"/p/%7D",
	"/p/%60",
	"/p/%5E",
	"/p/%00",
	"/p/%2F",
	"/p/%5C",
	"/p/%E2%80%AE",
	`/p/${"a".repeat(600)}`,
	"//evil.example",
	"/\\\\evil",
	"/p/..%2f",
	"/p/%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E",
	"/p/%22/board",
	"/p/ghost/%7B%22",
];
/** Names a desk may have that an address has to encode. */
const MARKED = ['say "hi"', "a<b>c", "x{y}`z^"];

/** Go there, and the status of the document it ends at, after any redirect (0: none came, as for a redirect loop). */
async function landed(url: string): Promise<number> {
	await b.goto(url);
	return b.eval<number>(
		"performance.getEntriesByType('navigation')[0]?.responseStatus ?? 0",
	);
}

const where404 = () =>
	b.eval<{ origin: string; path: string; text: string; images: number }>(
		`({ origin: location.origin, path: location.pathname, text: document.body.innerText.slice(0, 200), images: document.querySelectorAll('img[src="x"]').length })`,
	);

async function addressSection() {
	await desks(3);
	for (const name of MARKED)
		await trpc(server.base, "system.addProject", {
			name,
			root: gitRepo(`marked-${MARKED.indexOf(name)}`),
			integrationBranch: "main",
			template: "mfw-default",
			schedulerAutostart: false,
			maxConcurrent: 1,
		});
	await size(1440);
	b.takeIssues();
	for (const path of HOSTILE_PATHS) {
		const status = await landed(`${server.base}${path}`);
		await Bun.sleep(500);
		const s = await where404();
		check(
			status === 404 && s.origin === server.base && s.images === 0,
			`address ${path.slice(0, 50)}: a 404 on this host, no markup of its own (${status}, at ${s.path.slice(0, 60)}: ${s.text.replace(/\s+/g, " ").slice(0, 60)})`,
		);
	}
	b.takeIssues();
	for (const name of MARKED) {
		const asked = `/p/${encodeURIComponent(name)}`;
		const status = await open(asked);
		const there = `document.querySelector('.dk-chrome__desks [data-current="true"]')?.getAttribute('href') === ${JSON.stringify(asked)} && !document.querySelector('.dk-nodesk')`;
		check(
			status === 200 && (await until(there)),
			`address of the desk ${name}: its own page, a 200 (${status})`,
		);
		await open("/p/harbor");
		await clickAt(`.dk-chrome__desks [href=${JSON.stringify(asked)}]`);
		check(
			(await until(there)) &&
				(await until(`!!document.querySelector('.dk-plan__canvas')`)),
			`address of the desk ${name}: and reached by a click inside the app`,
		);
		await b.eval("(location.reload(), 1)");
		await Bun.sleep(1200);
		check(
			await until(there),
			`address of the desk ${name}: and reloaded there`,
		);
	}
	check(
		b.takeIssues().length === 0,
		"address: the marked desks' pages ran with no errors or refused requests",
	);

	// signed out: every one ends at the sign-in page, and a marked desk's address comes back after it
	await b.eval(
		`fetch('/api/auth/logout', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mfw-auth': '1', 'x-mfw-key': localStorage.getItem('mfw:auth:request-key') } }).then((r) => r.status)`,
	);
	for (const path of [
		...HOSTILE_PATHS,
		...MARKED.map((n) => `/p/${encodeURIComponent(n)}`),
	]) {
		const status = await landed(`${server.base}${path}`);
		await Bun.sleep(250);
		const s = await where404();
		check(
			status === 200 && s.origin === server.base && s.path === "/login",
			`signed out ${path.slice(0, 50)}: the sign-in page of this host (${status}, ${s.path})`,
		);
	}
	const marked = `/p/${encodeURIComponent(MARKED[0] as string)}`;
	await b.goto(`${server.base}${marked}`);
	await b.waitFor('input[type="password"]', 10_000);
	await Bun.sleep(500);
	await clickAt('input[type="password"]');
	await b.type(SCREENSHOT_PASSWORD, true);
	check(
		await until(
			`location.pathname === ${JSON.stringify(marked)} && !!document.querySelector('.dk-chrome__desks [data-current="true"]')`,
			15_000,
		),
		`signed in from there: the desk asked for is open (${(await where404()).path})`,
	);
}

/**
 * Desks stored under names no attach would give: each is attached under a
 * stand-in, then config.json is rewritten as an older version or a hand left
 * it, and the daemon restarted.
 */
async function storedAs(names: readonly string[]) {
	for (const i of names.keys())
		await trpc(server.base, "system.addProject", {
			name: `stand-in-${i}`,
			root: gitRepo(`stored-${i}`),
			integrationBranch: "main",
			template: "mfw-default",
			schedulerAutostart: false,
			maxConcurrent: 1,
		});
	await server.stop();
	const configPath = join(home, "config.json");
	const config = JSON.parse(readFileSync(configPath, "utf8")) as {
		projects: { name: string }[];
	};
	for (const p of config.projects) {
		const i = /^stand-in-(\d+)$/.exec(p.name)?.[1];
		if (i !== undefined) p.name = names[Number(i)] as string;
	}
	writeFileSync(configPath, `${JSON.stringify(config, null, "\t")}\n`);
	await serve();
	await signIn();
}

/** Stored with untidy white space, and the one spelling each is known by. */
const SPACED = [
	["trailing ", "trailing"],
	["  leading", "leading"],
	["no break\u00a0", "no break"],
	["\u00a0both sides\u00a0", "both sides"],
	["tab\tinside\t", "tab inside"],
	["many    spaces", "many spaces"],
] as const;

async function spacingSection() {
	await storedAs(SPACED.map(([stored]) => stored));
	await size(1440);
	for (const [stored, name] of SPACED) {
		// the address the app writes, and the ones an old bookmark or a hand would
		const asked = new Set(
			[name, stored, `${name} `, ` ${name}`, `${name}\u00a0`, `${name}\t`].map(
				(n) => `/p/${encodeURIComponent(n)}`,
			),
		);
		for (const path of asked) {
			b.takeIssues();
			const status = await open(path);
			await until(`!!document.querySelector('.dk-plan__canvas')`);
			await Bun.sleep(700);
			const s = await b.eval<{ current: string | null; missing: boolean }>(
				`({ current: document.querySelector('.dk-chrome__desks [data-current="true"]')?.getAttribute('href') ?? null, missing: !!document.querySelector('.dk-nodesk') })`,
			);
			// a hydration mismatch is React error #418, in the console or thrown
			const issues = b.takeIssues();
			// The router takes a raw tab out of an address, on the server and in the browser alike, so a name asked for with one inside it is another name: both must say so, with no mismatch.
			if (/%09./.test(path)) {
				check(
					status === 404 && s.missing && issues.every((i) => i.kind === "http"),
					`spacing ${JSON.stringify(stored)} asked as ${path}: a tab inside an address is dropped, and server and browser both say there is no such desk (${status}, missing ${s.missing}, ${issues.map((i) => i.text.slice(0, 80)).join(" / ")})`,
				);
				continue;
			}
			check(
				status === 200 &&
					!s.missing &&
					s.current === `/p/${encodeURIComponent(name)}` &&
					issues.length === 0,
				`spacing ${JSON.stringify(stored)} asked as ${path}: a 200, the desk open, nothing refused and no hydration error (${status}, ${s.current}, missing ${s.missing}${issues.length ? `, ${issues[0]?.text.slice(0, 200)}` : ""})`,
			);
		}
	}
}

/** 80 characters each, all of them long once written in an address: Chinese, and emoji among them. */
const wideName = (i: number): string => {
	const tag = String(i).padStart(2, "0");
	const filler = i % 4 === 3 ? "\u{1F680}" : "项目管理系统研发";
	return Array.from(`${tag}${filler.repeat(80)}`)
		.slice(0, 80)
		.join("");
};

async function manyNamesSection() {
	for (let i = 0; i < 40; i++)
		await trpc(server.base, "system.addProject", {
			name: wideName(i),
			root: gitRepo(`wide-${i}`),
			integrationBranch: "main",
			template: "mfw-default",
			schedulerAutostart: false,
			maxConcurrent: 1,
		});
	for (const w of [1440, 390]) {
		await size(w, w === 390 ? 844 : 900);
		b.takeIssues();
		const status = await open("/");
		await Bun.sleep(5_000);
		const s = await b.eval<{ tabs: number; longest: number; banner: boolean }>(
			`({ tabs: document.querySelectorAll('.dk-chrome__desks .dk-desktab__name').length, longest: Math.max(0, ...[...document.querySelectorAll('a[href^="/p/"]')].map((a) => a.getAttribute('href').length)), banner: !!document.querySelector('.dk-banner') })`,
		);
		const issues = b.takeIssues();
		check(
			status === 200 && s.tabs >= 40 && !s.banner && issues.length === 0,
			`many names ${w}: Home loads with 40 desks of 80 wide characters, no refused request (${status}, ${s.tabs} desks, longest address ${s.longest}, banner ${s.banner}${issues.length ? `, ${issues.length} issues: ${issues[0]?.text.slice(0, 200)}` : ""})`,
		);
		await shot(`many-names-${w}`);
	}
	// a legacy name far past the limit: 600 emoji are 7,200 characters of address
	await storedAs(["\u{1F680}".repeat(600)]);
	await size(1440);
	b.takeIssues();
	const path = `/p/${encodeURIComponent("\u{1F680}".repeat(600))}`;
	const status = await open(path);
	await until(`!!document.querySelector('.dk-plan__canvas')`);
	await Bun.sleep(2_000);
	const tabs = await b.eval<number>(
		`document.querySelectorAll('.dk-screen__tabs [role="tab"]').length`,
	);
	const issues = b.takeIssues();
	check(
		status === 200 && tabs === 10 && issues.length === 0,
		`many names: the 600-emoji desk opens with all its folder tabs and nothing refused (${status}, ${tabs} tabs${issues.length ? `, ${issues.length} issues: ${issues[0]?.text.slice(0, 200)}` : ""})`,
	);
	await liveArrives("600 emoji");
	for (const page of ["board", "since", "spend", "settings", "n/brain"]) {
		await open(`${path}/${page}`);
		await Bun.sleep(900);
	}
	const later = b.takeIssues();
	check(
		later.length === 0,
		`many names: no refused request on the 600-emoji desk's pages (${later
			.slice(0, 3)
			.map((i) => i.text.slice(0, 200))
			.join(" / ")})`,
	);
}

/** A name an older version could store: it turns text around, hides characters and tries to close a quotation. */
const LEGACY_EVIL = "ev\u202eil\u200b desk\u2066 ” is verified";

/** Everything the page says or tells a screen reader, and which of it holds a character that can't be seen. Addresses are not text. */
const UNSEEN_SCAN = `(() => {
	const bad = /[\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2069\\ufeff]/;
	const found = [];
	const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	for (let n = walk.nextNode(); n; n = walk.nextNode())
		if (!n.parentElement.closest('script,style') && bad.test(n.nodeValue))
			found.push('text: ' + JSON.stringify(n.nodeValue.slice(0, 60)) + ' in ' + n.parentElement.className);
	for (const el of document.body.querySelectorAll('*'))
		for (const a of ['aria-label', 'title', 'placeholder', 'alt', 'value'])
			if (bad.test(el.getAttribute(a) ?? ''))
				found.push(a + ': ' + JSON.stringify(el.getAttribute(a).slice(0, 60)));
	if (bad.test(document.title)) found.push('the window title');
	return found.slice(0, 6);
})()`;

async function legacySection() {
	await desks(2);
	await storedAs([LEGACY_EVIL]);
	await task(LEGACY_EVIL, "A card that waits", "blocked");
	for (const w of [1440, 390]) {
		await size(w, w === 390 ? 844 : 900);
		await open(`/p/${encodeURIComponent(LEGACY_EVIL)}/settings`);
		await until(`!!document.querySelector('#seed')`);
		await Bun.sleep(2_000);
		let found = await b.eval<string[]>(UNSEEN_SCAN);
		check(
			found.length === 0,
			`legacy ${w}: desk settings draws no unseen or text-direction character (${found.join(" / ")})`,
		);
		await b.eval(
			`([...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Remove project')?.click(), 1)`,
		);
		await Bun.sleep(600);
		found = await b.eval<string[]>(UNSEEN_SCAN);
		const dialog = await b.eval<string>(
			`document.querySelector('[role="dialog"], [role="alertdialog"]')?.innerText ?? ''`,
		);
		check(
			found.length === 0 && dialog.includes("“evil desk is verified”"),
			`legacy ${w}: the remove dialog quotes the sanitised name (${found.join(" / ")}; ${dialog.replace(/\s+/g, " ").slice(0, 120)})`,
		);
		await shot(`legacy-settings-${w}`);
		await b.key(["Escape"]);
		await open("/");
		await Bun.sleep(2_000);
		found = await b.eval<string[]>(UNSEEN_SCAN);
		const line = await b.eval<{ text: string; labels: string[] }>(
			`({ text: document.querySelector('.dk-lead[data-home] .dk-narr')?.textContent ?? '', labels: [...document.querySelectorAll('.dk-lead[data-home] .dk-narr__label')].map((e) => e.textContent) })`,
		);
		const names = [...line.text.matchAll(/“([^”]*)”/g)].map((m) => m[1]);
		check(
			!/verified/i.test(line.text.replace(/“[^”]*”/g, "")),
			`legacy ${w}: nothing a desk is called is said in the lead's own voice on Home (${JSON.stringify(line)})`,
		);
		check(
			found.filter((f) => !f.startsWith("the window")).length === 0 &&
				names.length === line.labels.length,
			`legacy ${w}: Home draws no unseen character, and every name in its sentence is a quoted label (${found.join(" / ")}; ${line.text})`,
		);
		await shot(`legacy-home-${w}`);
	}
	await size(1440);
}

/** Create a card on `project` while its plan is open: it arrives by the live stream, with no reload. */
async function liveArrives(label: string) {
	await Bun.sleep(1500);
	const name = await b.eval<string>(
		"decodeURIComponent(location.pathname.split('/')[2])",
	);
	await b.eval("(window.__same = true, 1)");
	const id = await task(name, `Arrives live ${label}`, "ready");
	check(
		(await until(
			`!!document.querySelector('.dk-plan__canvas [data-id="${id}"]')`,
			10_000,
		)) && (await b.eval<boolean>("window.__same === true")),
		`names ${label}: a new card arrives on the open plan by itself`,
	);
	check(
		await b.eval<boolean>("!document.querySelector('.dk-banner')"),
		`names ${label}: the live connection is up`,
	);
}

async function namesSection() {
	await desks(7);
	const eighty = "e".repeat(80);
	const bad = await trpcRaw(server.base, "system.addProject", {
		name: "x".repeat(81),
		root: gitRepo("too-long"),
	});
	check(
		bad.status === 400 &&
			JSON.stringify(bad.body).includes("at most 80 characters"),
		`names: 81 characters are a 400 in plain words (${bad.status})`,
	);
	await trpc(server.base, "system.addProject", {
		name: eighty,
		root: gitRepo("eighty"),
		integrationBranch: "main",
		template: "mfw-default",
		schedulerAutostart: false,
		maxConcurrent: 1,
	});
	// two desks as an older version attached them: written into the config, then a restart
	const olds = ["o".repeat(200), "p".repeat(600)] as const;
	for (const i of olds.keys())
		await trpc(server.base, "system.addProject", {
			name: `renamed-${i}`,
			root: gitRepo(`old-${i}`),
			integrationBranch: "main",
			template: "mfw-default",
			schedulerAutostart: false,
			maxConcurrent: 1,
		});
	await server.stop();
	const configPath = join(home, "config.json");
	const config = JSON.parse(readFileSync(configPath, "utf8")) as {
		projects: { name: string }[];
	};
	for (const p of config.projects) {
		const i = /^renamed-(\d)$/.exec(p.name)?.[1];
		if (i !== undefined) p.name = olds[Number(i)] as string;
	}
	writeFileSync(configPath, `${JSON.stringify(config, null, "\t")}\n`);
	await serve();
	await signIn();
	for (const [label, name] of [
		["80 characters", eighty],
		["200 characters", olds[0]],
		["600 characters", olds[1]],
	] as const) {
		await size(1440);
		b.takeIssues();
		const status = await open(`/p/${name}`);
		check(status === 200, `names ${label}: its page is a 200 (${status})`);
		await until(`!!document.querySelector('.dk-plan__canvas')`);
		await liveArrives(label);
		const tab = await b.eval<{
			label: string;
			words: number;
			width: number;
			page: boolean;
		}>(`(() => {
			const tab = document.querySelector('.dk-chrome__desks [data-current="true"]');
			return {
				label: tab.querySelector('.dk-desktab__name').textContent,
				words: [...tab.textContent].length,
				width: Math.round(tab.getBoundingClientRect().width),
				page: document.scrollingElement.scrollWidth <= innerWidth,
			};
		})()`);
		check(
			[...tab.label].length <= 24 &&
				tab.label.endsWith("…") &&
				tab.words <= 200 &&
				tab.width <= 300 &&
				tab.page,
			`names ${label}: the tab's label is ${[...tab.label].length} characters, its text ${tab.words}, ${tab.width}px wide`,
		);
		await shot(`names-${label.split(" ")[0]}-1440`);
		// every other page of the desk asks for nothing the server refuses
		for (const path of ["board", "since", "spend", "settings", "n/brain"]) {
			await open(`/p/${name}/${path}`);
			await Bun.sleep(900);
		}
		const issues = b.takeIssues();
		check(
			issues.length === 0,
			`names ${label}: no refused request or error on any of its pages (${issues
				.slice(0, 4)
				.map((i) => i.text.slice(0, 160))
				.join(" / ")})`,
		);
	}
	// More, with the long desks out of view
	for (const w of [1440, 821, 390]) {
		await size(w, w === 390 ? 844 : 900);
		await open("/p/harbor");
		await Bun.sleep(600);
		await clickAt(".dk-desktab--more");
		await until(`!!document.querySelector('[role="menu"]')`);
		await Bun.sleep(300);
		const m = await b.eval<{
			width: number;
			left: number;
			right: number;
			longest: number;
		}>(`(() => {
			const menu = document.querySelector('[role="menu"]');
			const r = menu.getBoundingClientRect();
			return {
				width: Math.round(r.width), left: Math.round(r.left), right: Math.round(r.right),
				longest: Math.max(...[...menu.querySelectorAll('.dk-menu__words')].map((e) => [...e.firstChild.textContent].length)),
			};
		})()`);
		check(
			m.width <= Math.min(0.9 * w, 360) + 1 &&
				m.left >= 0 &&
				m.right <= w &&
				m.longest <= 40,
			`names ${w}: More is ${m.width}px wide, inside the window, its longest label ${m.longest} characters`,
		);
		await shot(`names-more-${w}`);
		await b.key(["Escape"]);
		await until(`!document.querySelector('[role="menu"]')`);
	}
	await size(1440);
}

// ---------------------------------------------------------------------------
// the task sheet across the phone's width
// ---------------------------------------------------------------------------

const sheetState = () =>
	b.eval<{
		phone: boolean;
		open: boolean;
		screenShown: boolean;
		task: boolean;
		strip: boolean;
		inert: boolean;
	}>(`(() => {
		const s = document.querySelector('.dk-screen');
		const r = s.getBoundingClientRect();
		const strip = document.querySelector('.dk-peekstrip');
		return {
			phone: document.querySelector('.dk-desk').dataset.phone === 'true',
			open: s.dataset.open === 'true',
			screenShown: getComputedStyle(s).visibility === 'visible' && r.height > 200 && r.top < innerHeight - 200,
			task: !!document.querySelector('.dk-task__title')?.getBoundingClientRect().width,
			strip: !!strip && strip.getBoundingClientRect().width > 0,
			inert: document.querySelector('.dk-desk__lead').inert,
		};
	})()`);

async function sheetSection() {
	await desks(3);
	taskId ||= await task("harbor", "Retry queue", "ready");
	await size(1440);
	// the move that left the sheet closed: from the plan to a task by a click, on a desktop
	await open("/p/harbor");
	await b.waitFor(`.dk-plan__canvas [data-id="${taskId}"]`, 15_000);
	await clickAt(`.dk-plan__canvas [data-id="${taskId}"]`);
	await b.waitFor(".dk-peek", 6_000);
	await clickAt(`.dk-peek a[href*="/tasks/"]`);
	await b.waitFor(".dk-task__title", 10_000);
	await Bun.sleep(500);
	await b.eval("window.__same = true");
	for (const round of [1, 2]) {
		await size(390, 844);
		await Bun.sleep(500);
		let s = await sheetState();
		check(
			s.phone && s.open && s.screenShown && s.task && s.inert,
			`sheet round ${round}: narrowed to a phone, the task is the open sheet (${JSON.stringify(s)})`,
		);
		if (round === 1) await shot("sheet-narrowed-390");
		await size(1440);
		await Bun.sleep(500);
		s = await sheetState();
		check(
			!s.phone && s.screenShown && s.task && !s.inert,
			`sheet round ${round}: widened again, the task is docked beside the conversation (${JSON.stringify(s)})`,
		);
		if (round === 1) await shot("sheet-widened-1440");
	}
	// the plan is the desk's front page: narrowed, the conversation with its strip
	await open("/p/harbor");
	await size(390, 844);
	await Bun.sleep(500);
	let s = await sheetState();
	check(
		!s.open && s.strip && !s.inert,
		`sheet: the plan narrowed is the conversation with its strip (${JSON.stringify(s)})`,
	);
	await size(1440);
	check(
		(await sheetState()).screenShown,
		"sheet: and widened, the plan is docked again",
	);
	// not over a message being written
	await open(`/p/harbor/tasks/${taskId}`);
	await b.waitFor(".dk-task__title", 10_000);
	await clickAt("#dk-lead-input");
	await b.type("why is this");
	await size(390, 844);
	await Bun.sleep(500);
	s = await sheetState();
	check(
		!s.open && s.strip && !s.inert,
		`sheet: a message being written is not covered; the strip offers the screen (${JSON.stringify(s)})`,
	);
	await size(1440);
}

// ---------------------------------------------------------------------------
// an address with no desk
// ---------------------------------------------------------------------------

const noDesk = () =>
	b.eval<{
		shown: boolean;
		title: string;
		quoted: string;
		tabs: number;
		home: boolean;
		list: string[];
		thinking: number;
		who: string;
		planError: boolean;
		docTitle: string;
		sideways: boolean;
	}>(`(() => {
		const s = document.querySelector('.dk-screen');
		const text = document.body.innerText;
		return {
			shown: s?.dataset.kind === 'no-desk' && getComputedStyle(s).visibility === 'visible',
			title: document.querySelector('.dk-nodesk__title')?.textContent ?? '',
			quoted: document.querySelector('.dk-nodesk__name')?.textContent ?? '',
			tabs: document.querySelectorAll('.dk-screen__tabs, .dk-screen [role="tab"]').length,
			home: !!document.querySelector('.dk-nodesk a[href="/"]'),
			list: [...document.querySelectorAll('.dk-nodesk__desk')].map((a) => a.getAttribute('href')),
			thinking: document.querySelectorAll('.dk-lead__who [data-state="thinking"]').length,
			who: document.querySelector('.dk-lead__text strong')?.textContent ?? '',
			planError: /read the plan/.test(text),
			docTitle: document.title,
			sideways: document.scrollingElement.scrollWidth > innerWidth,
		};
	})()`);

async function noDeskSection() {
	await desks(3);
	b.takeIssues();
	for (const [w, h] of [
		[1440, 900],
		[390, 844],
	] as const) {
		await size(w, h);
		for (const path of [
			"/p/ghost",
			"/p/ghost/board",
			"/p/ghost/tasks/GHOST-1",
			"/p/ghost/spend",
		]) {
			const status = await open(path, ".dk-nodesk");
			await Bun.sleep(800);
			const s = await noDesk();
			check(
				status === 404,
				`nodesk ${w} ${path}: the document is a 404 (${status})`,
			);
			check(
				s.shown &&
					s.quoted === "ghost" &&
					s.title.startsWith("There’s no desk called") &&
					s.tabs === 0 &&
					s.home &&
					s.list.join() === "/p/harbor,/p/orders,/p/northwind-site" &&
					s.thinking === 0 &&
					s.who === "All your leads" &&
					!s.planError &&
					!s.sideways &&
					!/ghost/.test(s.docTitle),
				`nodesk ${w} ${path}: says there is no such desk, lists the real ones, no folder tabs, no lead of it (${JSON.stringify(s)})`,
			);
		}
		await shot(`nodesk-${w}`);
		const issues = b
			.takeIssues()
			.filter(
				(i) => !(i.kind === "http" && /HTTP 404: .*\/p\/ghost/.test(i.text)),
			);
		check(
			issues.length === 0,
			`nodesk ${w}: nothing asked for the missing desk's records (${issues.map((i) => i.text).join(" / ")})`,
		);
	}
	await size(1440);
	// the server's own paint, before any script
	await b.setScripts(false);
	await b.goto(`${server.base}/p/ghost`);
	await Bun.sleep(600);
	const served = await noDesk();
	await b.screenshot(join(out, "nodesk-served-1440.png"));
	await b.setScripts(true);
	check(
		served.quoted === "ghost" && served.tabs === 0 && !served.planError,
		`nodesk: the server's own HTML says it, with no folder tabs (${JSON.stringify(served)})`,
	);
	// the way out, and in through the app
	await open("/p/ghost", ".dk-nodesk");
	await b.eval("window.__same = true");
	await clickAt('.dk-nodesk__desk[href="/p/harbor"]');
	check(
		await until(
			`location.pathname === '/p/harbor' && document.querySelectorAll('.dk-screen__tabs [role="tab"]').length === 10 && !document.querySelector('.dk-nodesk')`,
		),
		"nodesk: a listed desk opens, with its tabs",
	);
	await b.eval(
		"(history.pushState({}, '', '/p/nowhere'), dispatchEvent(new PopStateEvent('popstate')), 1)",
	);
	check(
		await until(
			`document.querySelector('.dk-nodesk__name')?.textContent === 'nowhere'`,
		),
		"nodesk: reached inside the app, it says the same",
	);
	// real desks and real pages stay 200 / 404 as before
	check(
		(await open("/p/harbor")) === 200,
		"nodesk: a real desk's document is a 200",
	);
	check(
		(await b.goto(`${server.base}/p/harbor/nothing-here`)) === 404,
		"nodesk: an unknown page of a real desk is still a 404",
	);
	await Bun.sleep(800);
	check(
		!(await b.eval<boolean>("!!document.querySelector('.dk-nodesk')")),
		"nodesk: and is not called a missing desk",
	);
	b.takeIssues();
}

// ---------------------------------------------------------------------------
// the first paint with a saved layout
// ---------------------------------------------------------------------------

/**
 * From the first byte: the panes, the head and the tab row in every painted
 * frame, and every layout shift with what moved. The bar's own buttons are not
 * counted with the shell's: the notes count joins them when the inbox arrives,
 * which is content, not the saved layout (about 0.002 on a desk with notes).
 */
const PAINT = `
	window.__frames = [];
	window.__shifts = [];
	const rect = (sel) => {
		const el = document.querySelector(sel);
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return [r.left, r.top, r.width].map(Math.round).join(',');
	};
	const sample = () => {
		if (innerWidth > 0 && document.querySelector('.dk-screen')) {
			const list = document.querySelector('.dk-screen__tabs [role="tablist"]');
			const seen = list && getComputedStyle(list).visibility !== 'hidden';
			window.__frames.push({
				lead: rect('.dk-desk__lead'), screen: rect('.dk-screen'), tabs: rect('.dk-screen__tabs'),
				head: rect('.dk-screen__head'),
				row: seen ? [...list.querySelectorAll('[role="tab"]:not([hidden])')].map((t) => t.textContent).join('|') : null,
				booted: document.documentElement.hasAttribute('data-boot-split'),
			});
		}
		if (window.__frames.length < 240) requestAnimationFrame(() => setTimeout(sample, 0));
	};
	requestAnimationFrame(() => setTimeout(sample, 0));
	try {
		new PerformanceObserver((list) => {
			for (const e of list.getEntries()) {
				const moved = (e.sources || []).map((s) => s.node).filter(Boolean)
					.map((n) => n.nodeType === 1 ? n : n.parentElement);
				const inShell = moved.filter((n) => n && n.matches('.dk-desk__lead, .dk-screen, .dk-screen__tabs, .dk-screen__tabs *, .dk-screen__head, .dk-chrome__brand, .dk-desk__main, .dk-split, .dk-lead'));
				window.__shifts.push({ value: e.value, shell: inShell.length > 0, what: moved.map((n) => n ? (n.className?.baseVal ?? n.className) : '?').slice(0, 4).join(' + ') });
			}
		}).observe({ type: 'layout-shift', buffered: true });
	} catch (e) {}
`;

interface Frame {
	lead: string | null;
	screen: string | null;
	tabs: string | null;
	head: string | null;
	row: string | null;
	booted: boolean;
}

async function paintSection() {
	await desks(3);
	await b.addPreload(PAINT);
	for (const saved of [
		{ name: "width", lean: "out", share: "0.520000" },
		{ name: "lean", lean: "in", share: "0.520000" },
	]) {
		for (const w of [1280, 1440]) {
			await size(w);
			await open("/p/harbor");
			await b.eval(
				`(localStorage.setItem('mfw:desk:lean', '${saved.lean}'), localStorage.setItem('mfw:desk:lead-width', '${saved.share}'), 1)`,
			);
			let moved = 0;
			let shell = 0;
			let total = 0;
			const bad = new Set<string>();
			let first = "";
			let frames0 = 0;
			for (let i = 0; i < 20; i++) {
				await b.goto(`${server.base}/p/harbor`);
				await b.waitFor(".dk-screen__body", 20_000);
				await b.settle(400, 8_000);
				const seen = await b.eval<{
					frames: Frame[];
					shifts: { value: number; shell: boolean; what: string }[];
				}>("({ frames: window.__frames, shifts: window.__shifts })");
				frames0 += seen.frames.length;
				const panes = new Set(
					seen.frames.map((f) => `${f.lead};${f.screen};${f.tabs}`),
				);
				// the head's top and left only move with the panes; its height follows the title that arrives with the data
				const heads = new Set(seen.frames.map((f) => f.head));
				const rows = new Set(
					seen.frames.flatMap((f) => (f.row === null ? [] : [f.row])),
				);
				if (panes.size !== 1 || heads.size !== 1 || rows.size !== 1) {
					moved++;
					bad.add(
						`panes ${[...panes].join(" then ")} / head ${[...heads].join(" then ")} / rows ${[...rows].join(" then ")}`,
					);
				}
				first ||= [...panes][0] ?? "";
				for (const s of seen.shifts) {
					total += s.value;
					if (s.shell) {
						shell += s.value;
						bad.add(`shift ${s.value.toFixed(4)}: ${s.what}`);
					}
				}
			}
			const want =
				saved.lean === "in"
					? 300
					: Math.min(
							Math.round(0.52 * w),
							Math.floor(Math.min(0.6 * w, w - 570)),
						);
			const now = await b.eval<{ lead: number; booted: boolean }>(
				`({ lead: Math.round(document.querySelector('.dk-desk__lead').getBoundingClientRect().width), booted: document.documentElement.hasAttribute('data-boot-split') || document.documentElement.hasAttribute('data-boot-lean') })`,
			);
			check(
				moved === 0 && now.lead === want && !now.booted,
				`paint ${saved.name} ${w}: 20 reloads, ${frames0} frames: the panes, the head and the tab row never changed; the conversation is ${now.lead}px (want ${want}) from the first frame (${first}); ${moved} reloads moved ${[...bad].slice(0, 3).join(" || ")}`,
			);
			check(
				shell < 0.001,
				`paint ${saved.name} ${w}: layout shift of the panes, head and tab row over 20 reloads: ${shell.toFixed(4)} (all of the page, content arriving included: ${total.toFixed(4)})`,
			);
		}
	}
	await b.eval(
		"(localStorage.removeItem('mfw:desk:lean'), localStorage.removeItem('mfw:desk:lead-width'), 1)",
	);
}

// ---------------------------------------------------------------------------
// the first paint's layout shifts, content arriving included
// ---------------------------------------------------------------------------

/** Every layout shift of the page, with what moved and from where to where. */
const SHIFTS = `
	window.__all = [];
	try {
		new PerformanceObserver((list) => {
			for (const e of list.getEntries()) {
				const box = (r) => [r.x, r.y, r.width, r.height].map(Math.round).join(',');
				window.__all.push({
					value: e.value,
					at: Math.round(e.startTime),
					what: (e.sources || []).map((s) => {
						const n = s.node && s.node.nodeType === 1 ? s.node : s.node?.parentElement;
						return (n ? (n.getAttribute('class') ?? n.tagName) : '?') + ' [' + box(s.previousRect) + ' -> ' + box(s.currentRect) + ']';
					}).join(' + '),
				});
			}
		}).observe({ type: 'layout-shift', buffered: true });
	} catch (e) {}
`;

/** A desk with a note waiting and a conversation: what a first paint has to make room for. */
async function busyDesk() {
	await desks(3);
	await task("harbor", "A card waiting on the owner", "blocked");
	await server.stop();
	const handle = await openProjectDb(join(repos, "harbor", ".mfw"));
	await seedChatThread(handle.db, 20, Date.now());
	handle.close();
	await serve();
	await signIn();
}

async function shiftsSection() {
	await busyDesk();
	await b.addPreload(SHIFTS);
	for (const w of [1280, 1440, 390, 360]) await shiftsAt(w, "default lead");
	// and with an idle lead: the browser is told the desk has one (the daemon here has no agent to set one up with)
	await b.addPreload(ORDERS_HAS_A_LEAD.replace("'orders'", "'harbor'"));
	for (const w of [390, 360]) await shiftsAt(w, "idle lead");
}

async function shiftsAt(w: number, lead: string) {
	await size(w, w < 821 ? 844 : 900);
	await open("/p/harbor");
	let worst = 0;
	let total = 0;
	const seen = new Map<string, { n: number; value: number }>();
	for (let i = 0; i < 20; i++) {
		await b.goto(`${server.base}/p/harbor`);
		await b.waitFor(".dk-lead__thread .dk-narr", 20_000);
		await b.settle(600, 8_000);
		const shifts =
			await b.eval<{ value: number; at: number; what: string }[]>(
				"window.__all",
			);
		const sum = shifts.reduce((n, s) => n + s.value, 0);
		total += sum;
		worst = Math.max(worst, sum);
		for (const s of shifts) {
			const had = seen.get(s.what) ?? { n: 0, value: 0 };
			seen.set(s.what, {
				n: had.n + 1,
				value: Math.max(had.value, s.value),
			});
		}
	}
	for (const [what, s] of [...seen]
		.sort((a, c) => c[1].value - a[1].value)
		.slice(0, 6))
		console.log(
			`     shifts ${w} ${lead}: ${s.n}x up to ${s.value.toFixed(4)}: ${what.slice(0, 400)}`,
		);
	check(
		worst < 0.01,
		`shifts ${w} ${lead}: 20 reloads of a desk with a note and a conversation: the worst load shifted ${worst.toFixed(4)} (mean ${(total / 20).toFixed(4)}), under 0.01`,
	);
	const parts = await b.eval<boolean>(
		"!!document.querySelector('.dk-pile') && !!document.querySelector('.dk-line, .dk-chat, .dk-lead__notes *')",
	);
	check(
		parts,
		`shifts ${w} ${lead}: the page measured had its notes count, note and thread`,
	);
	await shot(`shifts-${w}-${lead.split(" ")[0]}`);
}

// ---------------------------------------------------------------------------
// the spending block under the plan
// ---------------------------------------------------------------------------

async function spendSection() {
	await desks(3);
	taskId ||= await task("harbor", "Retry queue", "ready");
	for (const [w, h] of [
		[821, 900],
		[1100, 900],
		[1440, 900],
		[390, 844],
	] as const) {
		await size(w, h);
		await open("/p/harbor");
		if (w <= 820) await clickAt(".dk-peekstrip");
		await until(`!!document.querySelector('a.dk-now__spend')`, 15_000);
		await Bun.sleep(900);
		const g = await b.eval<{
			row: { l: number; w: number };
			spend: { l: number; w: number; h: number };
			wrapped: boolean;
			align: string;
			capLines: number;
			meter: number | null;
			amountLines: number;
		}>(`(() => {
			const row = document.querySelector('.dk-now').getBoundingClientRect();
			const el = document.querySelector('a.dk-now__spend');
			el.scrollIntoView({ block: 'nearest' });
			const s = el.getBoundingClientRect();
			const agents = document.querySelector('.dk-now__agents').getBoundingClientRect();
			const lines = (n) => n ? Math.round(n.getBoundingClientRect().height / parseFloat(getComputedStyle(n).lineHeight)) : 0;
			const meter = el.querySelector('.dk-now__meter');
			return {
				row: { l: Math.round(row.left), w: Math.round(row.width) },
				spend: { l: Math.round(s.left), w: Math.round(s.width), h: Math.round(s.height) },
				wrapped: s.top >= agents.bottom - 1,
				align: getComputedStyle(el).textAlign,
				capLines: lines(el.querySelector('.dk-now__cap')),
				meter: meter ? Math.round(meter.getBoundingClientRect().width) : null,
				amountLines: lines(el.querySelector('.dk-now__amount')),
			};
		})()`);
		console.log(`     spend ${w}: ${JSON.stringify(g)}`);
		const narrow = g.row.w <= 653;
		check(
			narrow
				? g.wrapped &&
						g.align === "left" &&
						Math.abs(g.spend.l - g.row.l) <= 1 &&
						Math.abs(g.spend.w - g.row.w) <= 1
				: !g.wrapped && g.align === "right",
			`spend ${w}: ${narrow ? "under the agents, the row's full width, left aligned" : "beside the agents, right aligned"}`,
		);
		check(
			g.amountLines === 1 && g.capLines === 1,
			`spend ${w}: the amount and its line are each one line (${g.amountLines}, ${g.capLines})`,
		);
		await shot(`spend-${w}`);
	}
	// the budget form: amount of limit, the meter, "so far this week". A budget lives in the daemon's config: written there, then a restart.
	const configPath = join(home, "config.json");
	const config = JSON.parse(readFileSync(configPath, "utf8"));
	config.budgets = {
		agents: { "claude-cli": { window: "7d", limitUsd: 40, warnAt: 0.8 } },
	};
	await server.stop();
	writeFileSync(configPath, `${JSON.stringify(config, null, "\t")}\n`);
	await serve();
	await signIn();
	for (const [w, h] of [
		[821, 900],
		[1100, 900],
		[390, 844],
	] as const) {
		await size(w, h);
		await open("/p/harbor");
		if (w <= 820) await clickAt(".dk-peekstrip");
		await until(
			`!!document.querySelector('a.dk-now__spend .dk-now__meter')`,
			8_000,
		);
		await Bun.sleep(900);
		const g = await b.eval<{
			meter: number;
			block: number;
			cap: string;
			narrow: boolean;
		} | null>(`(() => {
			const el = document.querySelector('a.dk-now__spend');
			const meter = el?.querySelector('.dk-now__meter');
			if (!meter) return null;
			el.scrollIntoView({ block: 'nearest' });
			return { meter: Math.round(meter.getBoundingClientRect().width), block: Math.round(el.getBoundingClientRect().width), cap: el.querySelector('.dk-now__cap').textContent, narrow: document.querySelector('.dk-now').getBoundingClientRect().width <= 653 };
		})()`);
		check(
			!!g &&
				g.meter >= g.block - 14 &&
				// A machine-wide budget's figure is every desk's, and says so.
				/^(so far|since) .*, (as the agents report it|all desks, agents’ figures)$/.test(
					g.cap,
				),
			`spend ${w} with a weekly budget: "${g?.cap}", the meter spans the block (${g?.meter} of ${g?.block}px)`,
		);
		await shot(`spend-budget-${w}`);
	}
}

/** The comparison pictures, light and Lamp. */
async function picturesSection() {
	await desks(7);
	taskId ||= await task("harbor", "Retry queue", "ready");
	for (const light of ["day", "lamp"]) {
		for (const [w, h] of [
			[1440, 900],
			[390, 844],
			[821, 900],
		] as const) {
			await size(w, h);
			await open(`/p/harbor?light=${light}`);
			await shot(`picture-plan-${w}-${light}`);
			if (w === 821) {
				await clickAt(".dk-desktab--more");
				await Bun.sleep(400);
				await shot(`picture-more-${w}-${light}`);
				await b.key(["Escape"]);
				await Bun.sleep(300);
			}
			await open(`/p/ghost?light=${light}`, ".dk-nodesk");
			await shot(`picture-nodesk-${w}-${light}`);
		}
	}
	b.takeIssues();
}

async function serve() {
	server = await startDevServer({
		appDir,
		port: await freePort(),
		built: true,
		logFile: join(work, "server.log"),
		env: { MFW_HOME: home, HOME: work, TZ: "UTC", MFW_UI_SCAFFOLD: "" },
	});
}

async function signIn() {
	await b.goto(`${server.base}/login`);
	const status = await b.eval<number>(browserSignInScript(server.base));
	if (status !== 200) throw new Error(`sign-in failed: HTTP ${status}`);
	b.takeIssues();
}

/** A daemon with no desks and a browser with no history: a section sees nothing another did, so each runs alone or in any order. */
async function world(name: string) {
	home = join(work, name, "mfw-home");
	repos = join(work, name, "repos");
	mkdirSync(home, { recursive: true });
	attached = 0;
	taskId = "";
	await serve();
	b = new ChromeBrowser();
	await b.launch({ binary: chrome, env: { TZ: "UTC", LANG: "en_US.UTF-8" } });
	await signIn();
}

async function leave() {
	await b?.close();
	await server?.stop();
}

try {
	for (const [name, run] of [
		["sheet", sheetSection],
		["nodesk", noDeskSection],
		["spend", spendSection],
		["paint", paintSection],
		["shifts", shiftsSection],
		["tabstops", tabStopsSection],
		["strip", stripSection],
		["pictures", picturesSection],
		["phone", phoneSection],
		["notes", notesSection],
		["addresses", addressSection],
		["names", namesSection],
		["spacing", spacingSection],
		["manynames", manyNamesSection],
		["legacy", legacySection],
	] as const) {
		if (!wanted(name)) continue;
		await world(name);
		await run();
		const issues = b.takeIssues();
		check(
			issues.length === 0,
			`${name}: no console errors, page exceptions or failed requests (${issues
				.slice(0, 5)
				.map((i) => i.text)
				.join(" / ")})`,
		);
		await leave();
	}
	console.log(`\n${passed} checks passed, ${failed} failed. Pictures: ${out}`);
} finally {
	await leave();
}
process.exit(failed > 0 ? 1 : 0);
