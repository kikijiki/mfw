/**
 * What the run page's clock counts. A run that is not over is not always
 * running: it may be starting, being wrapped up or waiting for its review.
 */
export function elapsedWords(run: {
	state: string;
	finishedAt: unknown;
}): string {
	if (run.finishedAt) return "ran for";
	return run.state === "running" ? "running for" : "open for";
}
