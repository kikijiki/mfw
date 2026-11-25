import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * A deterministic board of the size a real project reaches: epics holding
 * groups holding tasks, dependencies inside and across groups, a long tail of
 * finished work and a few dozen open cards, each with a body of realistic
 * weight. Generated from a seed, so the same call always yields the same
 * board. Nothing here is taken from a real project.
 */

export interface ScaleCard {
	n: number;
	id: string;
	title: string;
	type: "epic" | "implementation" | "spike" | "maintenance";
	status:
		| "draft"
		| "backlog"
		| "ready"
		| "in_progress"
		| "blocked"
		| "review"
		| "done"
		| "archived";
	parent: string | null;
	dependsOn: string[];
	priority: "critical" | "high" | "medium" | "low";
	owns: string[];
	criteria: { text: string; done: boolean }[];
	blockedReason: string | null;
	/** A card the generator marks as claimed by an agent right now. */
	live: boolean;
	body: string;
}

/** mulberry32: small, fast, stable across platforms. */
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const WORDS = [
	"scheduler",
	"cache",
	"index",
	"queue",
	"parser",
	"export",
	"retry",
	"merge",
	"budget",
	"router",
	"limit",
	"audit",
	"stream",
	"policy",
	"probe",
	"report",
];
const VERBS = ["add", "fix", "split", "tune", "drop", "wire", "cover", "move"];

export interface ScaleOptions {
	cards?: number;
	epics?: number;
	groups?: number;
	seed?: number;
	key?: string;
}

/** About 7 KB of body per card, as a real board's specs run. */
function bodyFor(title: string, rand: () => number): string {
	const para = (i: number) =>
		`Paragraph ${i} of the notes for "${title}". ` +
		Array.from(
			{ length: 28 },
			() => WORDS[Math.floor(rand() * WORDS.length)],
		).join(" ") +
		".\n";
	return `## Context\n\n${Array.from({ length: 24 }, (_, i) => para(i)).join("\n")}`;
}

export function buildScaleBoard(opts: ScaleOptions = {}): ScaleCard[] {
	const total = opts.cards ?? 1300;
	const epics = opts.epics ?? 6;
	const groups = opts.groups ?? 38;
	const key = opts.key ?? "MFW";
	const rand = rng(opts.seed ?? 20261125);
	const id = (n: number) => `${key}-${n}`;
	const cards: ScaleCard[] = [];
	const push = (
		card: Omit<ScaleCard, "id" | "body" | "live"> & { live?: boolean },
	) => {
		cards.push({
			...card,
			id: id(card.n),
			live: card.live ?? false,
			body: bodyFor(card.title, rand),
		});
	};

	for (let e = 1; e <= epics; e++) {
		push({
			n: e,
			title: `Epic ${e}: ${WORDS[e % WORDS.length]} programme`,
			type: "epic",
			status: e <= 4 ? "in_progress" : "ready",
			parent: null,
			dependsOn: [],
			priority: "high",
			owns: [],
			criteria: [],
			blockedReason: null,
		});
	}
	for (let g = 1; g <= groups; g++) {
		const n = epics + g;
		push({
			n,
			title: `Group ${g}: ${WORDS[(g * 3) % WORDS.length]} work`,
			type: "epic",
			status: "in_progress",
			parent: id(((g - 1) % epics) + 1),
			dependsOn: [],
			priority: "medium",
			owns: [],
			criteria: [],
			blockedReason: null,
		});
	}

	const first = epics + groups + 1;
	// Open cards, spread evenly through the id range so they sit in many groups.
	const openKinds: ScaleCard["status"][] = [
		"in_progress",
		"in_progress",
		"in_progress",
		"in_progress",
		"in_progress",
		"in_progress",
		"in_progress",
		"in_progress",
		"in_progress",
		"in_progress",
		"ready",
		"ready",
		"ready",
		"ready",
		"ready",
		"ready",
		"blocked",
		"blocked",
		"review",
		"review",
		"draft",
		"draft",
		"backlog",
	];
	const openAt = new Map<number, ScaleCard["status"]>();
	const span = total - first;
	openKinds.forEach((status, i) => {
		openAt.set(
			first + Math.floor(((i + 0.5) * span) / openKinds.length),
			status,
		);
	});

	for (let n = first; n <= total; n++) {
		const r = rand();
		const open = openAt.get(n);
		const status: ScaleCard["status"] =
			open ??
			(r < 0.93
				? "done"
				: r < 0.955
					? "archived"
					: r < 0.985
						? "backlog"
						: "done");
		const w = rand();
		// 10% of cards have no parent at all; a few hang straight off an epic.
		const parent =
			w < 0.1
				? null
				: w < 0.15
					? id(1 + Math.floor(rand() * epics))
					: id(epics + 1 + Math.floor(rand() * groups));
		const deps = new Set<string>();
		if (rand() < 0.32) {
			const count = 1 + Math.floor(rand() * 3);
			for (let i = 0; i < count; i++) {
				const back = 1 + Math.floor(rand() * 40);
				const dep = n - back;
				if (dep >= first) deps.add(id(dep));
			}
		}
		const verb = VERBS[Math.floor(rand() * VERBS.length)];
		const noun = WORDS[Math.floor(rand() * WORDS.length)];
		const crit = Math.floor(rand() * 4);
		push({
			n,
			title: `${verb} the ${noun} ${n}`,
			type:
				rand() < 0.04
					? "spike"
					: rand() < 0.04
						? "maintenance"
						: "implementation",
			status,
			parent,
			dependsOn: [...deps].sort(
				(a, b) =>
					Number(a.slice(key.length + 1)) - Number(b.slice(key.length + 1)),
			),
			priority: (["critical", "high", "medium", "low"] as const)[
				Math.floor(rand() * 4)
			] as ScaleCard["priority"],
			owns: rand() < 0.5 ? [`src/${noun}/${n}.ts`] : [],
			criteria: Array.from({ length: crit }, (_, i) => ({
				text: `criterion ${i + 1} holds`,
				done: status === "done" ? true : rand() < 0.4,
			})),
			blockedReason:
				status === "blocked"
					? `waiting on a decision about ${noun}\nsecond line`
					: null,
			live: status === "in_progress" && open !== undefined,
		});
	}

	// Make the open set interesting: a ready card behind an open one, and one
	// behind a finished one, so both "waiting" and "ready" occur.
	const inProgress = cards.filter(
		(c) => c.status === "in_progress" && c.n >= first,
	);
	const ready = cards.filter((c) => c.status === "ready" && c.n >= first);
	ready.forEach((card, i) => {
		const blocker = inProgress[i % inProgress.length];
		if (i % 2 === 0 && blocker && blocker.n < card.n) {
			card.dependsOn = [...new Set([...card.dependsOn, blocker.id])];
		} else if (i % 2 === 1) {
			card.dependsOn = card.dependsOn.filter((d) => {
				const target = cards[Number(d.slice(key.length + 1)) - 1];
				return target?.status === "done" || target?.status === "archived";
			});
		}
	});
	return cards;
}

const slug = (title: string) =>
	title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 40);

function render(card: ScaleCard): string {
	const lines = [
		"---",
		"mfw: 1",
		`id: ${card.id}`,
		"rev: 1",
		`title: ${JSON.stringify(card.title)}`,
		`status: ${card.status}`,
		`type: ${card.type}`,
		`priority: ${card.priority}`,
	];
	if (card.parent) lines.push(`parent: ${card.parent}`);
	if (card.dependsOn.length > 0)
		lines.push(`depends_on: [${card.dependsOn.join(", ")}]`);
	if (card.owns.length > 0) lines.push(`owns: [${card.owns.join(", ")}]`);
	if (card.blockedReason)
		lines.push(`blocked_reason: ${JSON.stringify(card.blockedReason)}`);
	lines.push("created: 2026-01-01T00:00:00.000Z");
	if (card.criteria.length > 0) {
		lines.push("acceptance:");
		card.criteria.forEach((c, i) => {
			lines.push(
				`  - id: c${i + 1}`,
				`    text: ${JSON.stringify(c.text)}`,
				`    done: ${c.done}`,
			);
		});
	}
	lines.push("---", "", card.body);
	return lines.join("\n");
}

/** Write the cards as the board's own task documents under `<boardDir>/tasks`. */
export async function writeScaleBoard(
	boardDir: string,
	cards: readonly ScaleCard[],
): Promise<void> {
	for (const card of cards) {
		const dir = join(boardDir, "tasks", `${card.id}-${slug(card.title)}`);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "task.md"), render(card));
	}
}
