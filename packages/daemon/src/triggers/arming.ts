import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "@mfw/core/fsatomic";
import { z } from "zod";
import { type ExecPin, ExecPinSchema } from "../containment/exec-pin.ts";
import {
	type ProjectBinding,
	projectBinding,
	projectRef,
} from "../project-binding.ts";

/**
 * The arming store, `$MFW_HOME/triggers/by-project/<projectRef>.json`, one file
 * per project binding (`project-binding.ts`). The file also states the id and
 * repository path it belongs to; one that says anything else is not trusted, and
 * every trigger reads as unarmed. Arming carries secret grants, so a file is
 * never shared and its owner is never guessed.
 *
 * Earlier versions kept `triggers/<project name>.json`. Those files are never
 * read as arming: two names could share one, and a renamed project lost or
 * gained another's. They only tell the owner what may need arming again
 * ({@link ArmingStore.untrustedIds}).
 *
 * A trigger definition in the repository is inert until an operator arms it
 * here, in the daemon's home outside every repository. Arming pins the
 * definition's sha256, so a later edit breaks the pin and disarms the trigger
 * loudly. Same shape as `notify.ts`'s `command` sink: a shell string read from
 * the daemon home, never from the project.
 *
 * Limit: an agent with host RCE runs as the daemon's uid and can write this
 * file too. This raises the cost from "edit a merged file" to "escape the
 * workspace and forge a pin", and makes the latter visible.
 *
 * An auto-disarmed record is kept, not deleted; otherwise hash drift would read
 * as "present, not armed" on the next refresh and the inbox item would vanish
 * before anyone saw it.
 */

const DisarmSchema = z.object({
	at: z.number(),
	reason: z.enum([
		"hash-drift",
		"definition-removed",
		"unloadable",
		/** A file the trigger executes no longer matches its pin. */
		"exec-pin-drift",
		/** A merge touched an armed file, or the record predates exec pins. */
		"re-arm-needed",
		/** The pin was made before mfw read commands as now, and holds less. */
		"pin-covers-less",
	]),
	/** The hash found on disk when the pin broke; absent if the file is gone. */
	foundHash: z.string().optional(),
});

/**
 * "This trigger's last delivery died" stamp. Kept here, not only in
 * `trigger_deliveries`, so the inbox item renders from one small JSON read.
 */
const FailingSchema = z.object({
	at: z.number(),
	detail: z.string(),
	/** The definition's `on_failure: hold_dispatch` when it died; bumps the
	 *  inbox item to `critical` since dispatch is stopped. */
	holdDispatch: z.boolean(),
});

const RecordSchema = z.object({
	hash: z.string(),
	/** Exact bytes approved for this hash. Absent only on older records;
	 * reconcile backfills it when the hash still matches. */
	definition: z.string().optional(),
	armedAt: z.number(),
	armedBy: z.string(),
	/** Secret names granted. Requesting an ungranted secret refuses dispatch. */
	secrets: z.array(z.string()).default([]),
	/** What a script action executes. A script without one never runs. */
	execPin: ExecPinSchema.optional(),
	disarmed: DisarmSchema.optional(),
	failing: FailingSchema.optional(),
});

const FileSchema = z.record(z.string(), RecordSchema);

const EnvelopeSchema = z.object({
	version: z.literal(2),
	projectId: z.string().min(1),
	root: z.string().min(1),
	triggers: FileSchema,
	/** Ids the owner has armed here, so a later disarm raises no "arm again" note. */
	settled: z.array(z.string()).default([]),
});
type Envelope = z.infer<typeof EnvelopeSchema>;

export type ArmingRecord = z.infer<typeof RecordSchema>;
export type DisarmReason = z.infer<typeof DisarmSchema>["reason"];
export type ArmingFile = Record<string, ArmingRecord>;

/** Store path: fixed-length hex, so it cannot escape the directory and no two bindings share it. */
export function armingPath(mfwHome: string, binding: ProjectBinding): string {
	return join(mfwHome, "triggers", "by-project", `${projectRef(binding)}.json`);
}

/** The ids an untrusted file names. Nothing else in it is ever read. */
async function namedIds(path: string, key?: "triggers"): Promise<string[]> {
	try {
		const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
		const map = key ? (parsed as Record<string, unknown>)?.[key] : parsed;
		return map && typeof map === "object" ? Object.keys(map) : [];
	} catch {
		return [];
	}
}

/**
 * One writer at a time per store file: every mutation is a load, change and
 * save, so two overlapping ones would lose the first one's change, and a lost
 * disarm stamp silently re-enables a trigger. Only the daemon process writes
 * this store, so an in-process queue is enough.
 */
const writers = new Map<string, Promise<unknown>>();

function serialized<T>(path: string, fn: () => Promise<T>): Promise<T> {
	const previous = writers.get(path) ?? Promise.resolve();
	const next = previous.then(fn, fn);
	const settled = next.catch(() => {});
	writers.set(path, settled);
	void settled.then(() => {
		if (writers.get(path) === settled) writers.delete(path);
	});
	return next;
}

export class ArmingStore {
	private readonly path: string;
	private readonly binding: ProjectBinding;

	constructor(
		private readonly mfwHome: string,
		given: ProjectBinding,
	) {
		this.binding = projectBinding(given.projectId, given.root);
		this.path = armingPath(mfwHome, this.binding);
	}

	static at(mfwHome: string, binding: ProjectBinding): ArmingStore {
		return new ArmingStore(mfwHome, binding);
	}

	/** The file as it stands: this project's, someone else's, or absent. */
	private async read(): Promise<
		{ own: Envelope; foreign: false } | { own: null; foreign: boolean }
	> {
		let raw: string;
		try {
			raw = await readFile(this.path, "utf8");
		} catch {
			return { own: null, foreign: false }; // nothing armed in this project yet
		}
		let envelope: Envelope;
		try {
			envelope = EnvelopeSchema.parse(JSON.parse(raw));
		} catch (e) {
			// Fail loudly like credentials.json; treating it as empty would
			// silently disarm every trigger.
			throw new Error(
				`trigger arming file ${this.path} is malformed: ${
					e instanceof Error ? e.message : e
				}`,
			);
		}
		return envelope.projectId === this.binding.projectId &&
			envelope.root === this.binding.root
			? { own: envelope, foreign: false }
			: { own: null, foreign: true };
	}

	async load(): Promise<ArmingFile> {
		return (await this.read()).own?.triggers ?? {};
	}

	/**
	 * Trigger ids named by arming data this project does not trust (a file at
	 * its path that says it is another's, or a name-keyed file of an earlier
	 * version) that the owner has not armed here since. Whose they were is not
	 * known: it says what to look at, and grants nothing.
	 */
	async untrustedIds(): Promise<string[]> {
		return (await this.untrusted()).ids;
	}

	/** {@link untrustedIds}, with when the newest of those files was last written. */
	async untrusted(): Promise<{ ids: string[]; at: number }> {
		const { own, foreign } = await this.read();
		const sources: { path: string; key?: "triggers" }[] = foreign
			? [{ path: this.path, key: "triggers" }]
			: [];
		const dir = join(this.mfwHome, "triggers");
		for (const entry of await readdir(dir, { withFileTypes: true }).catch(
			() => [],
		)) {
			if (entry.isFile() && entry.name.endsWith(".json"))
				sources.push({ path: join(dir, entry.name) });
		}
		const named = new Set<string>();
		let at = 0;
		for (const source of sources) {
			for (const id of await namedIds(source.path, source.key)) named.add(id);
			at = Math.max(
				at,
				(await stat(source.path).catch(() => null))?.mtimeMs ?? 0,
			);
		}
		const settled = new Set(own?.settled ?? []);
		return {
			ids: [...named]
				.filter((id) => !settled.has(id) && !own?.triggers[id])
				.sort(),
			at: Math.floor(at),
		};
	}

	/** This project's file to change, or an empty one. Saving replaces a file that is not ours. */
	private async open(): Promise<Envelope> {
		return (
			(await this.read()).own ?? {
				version: 2,
				projectId: this.binding.projectId,
				root: this.binding.root,
				triggers: {},
				settled: [],
			}
		);
	}

	private async save(envelope: Envelope): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
		await writeFileAtomic(
			this.path,
			`${JSON.stringify(envelope, null, "\t")}\n`,
			{ mode: 0o600 },
		);
	}

	/** Pin `hash` and grant `secrets`. Re-arming clears any disarm stamp. */
	async arm(
		defId: string,
		hash: string,
		opts: {
			by?: string;
			secrets?: string[];
			definition?: string;
			execPin?: ExecPin;
		} = {},
	): Promise<ArmingRecord> {
		return serialized(this.path, async () => {
			const envelope = await this.open();
			const record: ArmingRecord = {
				hash,
				...(opts.definition === undefined
					? {}
					: { definition: opts.definition }),
				armedAt: Date.now(),
				armedBy: opts.by ?? "operator",
				secrets: opts.secrets ?? [],
				...(opts.execPin ? { execPin: opts.execPin } : {}),
			};
			envelope.triggers[defId] = record;
			if (!envelope.settled.includes(defId)) envelope.settled.push(defId);
			await this.save(envelope);
			return record;
		});
	}

	/** Backfill `definition` on an older record. Caller must already have
	 * established that the pinned hash equals the current definition's. */
	async rememberDefinition(defId: string, definition: string): Promise<void> {
		return serialized(this.path, async () => {
			const envelope = await this.open();
			const record = envelope.triggers[defId];
			if (!record || record.definition !== undefined) return;
			record.definition = definition;
			await this.save(envelope);
		});
	}

	/** Operator disarm: the record goes entirely, so the trigger reads as
	 *  "present, not armed" rather than "something changed under you". */
	async disarm(defId: string): Promise<void> {
		return serialized(this.path, async () => {
			const envelope = await this.open();
			if (!(defId in envelope.triggers)) return;
			delete envelope.triggers[defId];
			await this.save(envelope);
		});
	}

	/** Automatic disarm: keep the record, stamp why. Idempotent for the same
	 *  reason and hash, so the event and inbox item fire once per drift. */
	async autoDisarm(
		defId: string,
		reason: DisarmReason,
		foundHash?: string,
	): Promise<{ changed: boolean; record: ArmingRecord | null }> {
		return serialized(this.path, async () => {
			const envelope = await this.open();
			const record = envelope.triggers[defId];
			if (!record) return { changed: false, record: null };
			if (
				record.disarmed?.reason === reason &&
				record.disarmed.foundHash === foundHash
			) {
				return { changed: false, record };
			}
			record.disarmed = { at: Date.now(), reason, foundHash };
			await this.save(envelope);
			return { changed: true, record };
		});
	}

	/** A delivery reached terminal failure (dead-lettered or no retries left).
	 *  No-op if not armed. */
	async markFailing(
		defId: string,
		detail: string,
		holdDispatch: boolean,
	): Promise<void> {
		return serialized(this.path, async () => {
			const envelope = await this.open();
			const record = envelope.triggers[defId];
			if (!record) return;
			record.failing = { at: Date.now(), detail, holdDispatch };
			await this.save(envelope);
		});
	}

	/** A delivery succeeded: clear the failing stamp. Unlike `disarmed`, this
	 *  one is not sticky. */
	async clearFailing(defId: string): Promise<void> {
		return serialized(this.path, async () => {
			const envelope = await this.open();
			const record = envelope.triggers[defId];
			if (!record?.failing) return;
			record.failing = undefined;
			await this.save(envelope);
		});
	}
}
