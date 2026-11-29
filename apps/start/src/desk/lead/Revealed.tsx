import { shownPieces } from "@mfw/daemon/landing-checks";

/**
 * A command or a path whole, as data: plain ASCII as it is, and every other
 * character named by its code, so none is unseen and no letter passes for
 * another.
 */
export function Revealed({ value }: { value: string }) {
	return (
		<>
			{shownPieces(value).map((piece, i) =>
				piece.code === null ? (
					piece.text
				) : (
					// The pieces of one value, read whole and never reordered.
					// biome-ignore lint/suspicious/noArrayIndexKey: two may read alike
					<mark key={i} data-code={piece.code}>
						{piece.text}[{piece.code}]
					</mark>
				),
			)}
		</>
	);
}
