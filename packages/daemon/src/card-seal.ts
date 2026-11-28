/**
 * A task card's file exactly as it stood: its content, and which writing of it
 * this was.
 *
 * An approval keeps the seal of the card it was given on. Content alone (and
 * the card's `rev:`, which is part of it) cannot show an edit that was undone
 * byte for byte, and a card has no field of the host's that a hand edit would
 * clear. The file's identity does show it: every rewrite moves the change
 * time, which no ordinary tool can set back, and an atomic replace also gives
 * a new inode. So any rewrite breaks the seal, the daemon running or not.
 *
 * The daemon rewrites cards too. Those writes carry the seal forward
 * (`CardLedger`), but only from a card that still matched it: a daemon write
 * on top of a hand edit blesses nothing. Everything unexplained, a `chmod` or
 * a `git checkout` that rewrote the file included, reads as changed.
 */
export interface CardSeal {
	hash: string;
	ino: string;
	size: number;
	mtimeNs: string;
	ctimeNs: string;
}

export function readStoredSeal(value: unknown): CardSeal | null {
	const v = value as Partial<CardSeal> | null | undefined;
	return v &&
		typeof v.hash === "string" &&
		typeof v.ino === "string" &&
		typeof v.size === "number" &&
		typeof v.mtimeNs === "string" &&
		typeof v.ctimeNs === "string"
		? {
				hash: v.hash,
				ino: v.ino,
				size: v.size,
				mtimeNs: v.mtimeNs,
				ctimeNs: v.ctimeNs,
			}
		: null;
}

/** False when either side is missing: an unknown card is a changed one. */
export const sameCard = (a: CardSeal | null, b: CardSeal | null): boolean =>
	a !== null &&
	b !== null &&
	a.hash === b.hash &&
	a.ino === b.ino &&
	a.size === b.size &&
	a.mtimeNs === b.mtimeNs &&
	a.ctimeNs === b.ctimeNs;
