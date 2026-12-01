import { z } from "zod";

/** What an approval names of the change it was shown. */
export const CommitId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

/** The keys of the files that could not be shown, each acknowledged. */
export const UnshownKeys = z
	.array(
		z
			.string()
			.regex(/^[0-9a-f]+$/)
			.max(8192),
	)
	.max(20_000)
	.default([]);
