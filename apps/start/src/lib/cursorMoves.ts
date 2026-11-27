/**
 * What the page has already done about each desk's seen cursor, so one move is
 * acted on once: by whichever part of the page sees it first, or by the live
 * signal. Held per query client.
 */

/** Per query client and desk: the last cursor the page acted on, and the highest one the live signal had everything re-read for. */
const ACTED = new WeakMap<
	object,
	Map<string, { seq: number | null; heard: number }>
>();
function actedOn(queryClient: object, project: string) {
	let byProject = ACTED.get(queryClient);
	if (!byProject) {
		byProject = new Map();
		ACTED.set(queryClient, byProject);
	}
	let cell = byProject.get(project);
	if (!cell) {
		cell = { seq: null, heard: 0 };
		byProject.set(project, cell);
	}
	return cell;
}

/** The live signal had the cursor, the glance and (unless the mark was ours) the story read again, up to `seq`. */
export function readOnSignal(
	queryClient: object,
	project: string,
	seq: number,
): void {
	const cell = actedOn(queryClient, project);
	cell.heard = Math.max(cell.heard, seq);
}

/** This tab's own mark was taken at `seq`: that move needs nothing more. */
export function movedHere(
	queryClient: object,
	project: string,
	seq: number,
): void {
	actedOn(queryClient, project).seq = seq;
}

/**
 * A read of the cursor gave `seq`. True when what follows from the cursor must
 * be read again: it moved, this is the first part of the page to see it (the
 * lead's side and the since screen both hold the cursor), and the live signal
 * has not had it read already.
 */
export function cursorMoved(
	queryClient: object,
	project: string,
	seq: number,
): boolean {
	const cell = actedOn(queryClient, project);
	const previous = cell.seq;
	cell.seq = seq;
	return previous !== null && previous !== seq && seq > cell.heard;
}
