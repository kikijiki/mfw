import type { LifecycleFixture } from "./merge-lifecycle-fixture.ts";

/**
 * Failure and barrier points around the moment the branch moves. They wrap the
 * running queue's own steps; git, the queue, the board and the services under
 * them are the real ones.
 */
export type Point =
	/** The final check has passed; the branch has not moved. */
	| "before_ref"
	/** The branch moved; the job is not recorded as merged. */
	| "after_ref"
	/** The job is recorded; the task is not closed. */
	| "after_record"
	/** The task is closed; the landing has not finished. */
	| "after_close";

type Step = (...args: unknown[]) => Promise<unknown>;

/** Run `before` / `after` around the step that marks `point`. */
function wrap(
	f: LifecycleFixture,
	point: Point | "before_check",
	hook: () => Promise<void>,
): void {
	const queue = f.svc.mergeQueue as unknown as Record<string, Step> & {
		deps: Record<string, Step>;
	};
	let armed = true;
	const around = (
		target: Record<string, Step>,
		name: string,
		when: "before" | "after",
	) => {
		const original = target[name] as Step;
		if (!original) throw new Error(`no step '${name}' to wrap`);
		target[name] = async function (this: unknown, ...args: unknown[]) {
			const fire = armed;
			armed = false;
			if (fire && when === "before") await hook();
			const out = await original.apply(target, args);
			if (fire && when === "after") await hook();
			return out;
		};
	};
	if (point === "before_check") around(queue, "refusalAtLanding", "before");
	else if (point === "before_ref")
		around(queue, "primaryHasCheckedOut", "before");
	else if (point === "after_ref") around(queue, "recordLanded", "before");
	else if (point === "after_record") around(queue.deps, "onMerged", "before");
	else around(queue.deps, "onMerged", "after");
}

/** The step at `point` throws, once. */
export function failAt(f: LifecycleFixture, point: Point): void {
	wrap(f, point, async () => {
		throw new Error(`injected failure at ${point}`);
	});
}

/** The queue stops at `point` until released. */
export function pauseAt(
	f: LifecycleFixture,
	point: Point | "before_check",
): { reached: Promise<void>; release: () => void } {
	let arrive!: () => void;
	let release!: () => void;
	const reached = new Promise<void>((resolve) => {
		arrive = resolve;
	});
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	wrap(f, point, async () => {
		arrive();
		await held;
	});
	return { reached, release };
}

/** Run the queue up to `point` and leave it there for good: a killed daemon. */
export async function killAt(f: LifecycleFixture, point: Point): Promise<void> {
	const { reached } = pauseAt(f, point);
	void f.svc.mergeQueue.tick().catch(() => {});
	await reached;
}
