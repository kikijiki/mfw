/**
 * A server answers `/api/health` before its engine is there, and every call made
 * then is told the projects are still being checked. A tool that has just
 * started a server with projects waits here before it asks anything of them.
 */
export async function untilStarted(
	base: string,
	headers: Record<string, string>,
	timeoutMs = 120_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const res = await fetch(`${base}/api/starting`, { headers });
		if (!res.ok)
			throw new Error(`asking about the start failed: HTTP ${res.status}`);
		if (((await res.json()) as { starting: unknown }).starting === null) return;
		await Bun.sleep(200);
	}
	throw new Error(`the server was still starting after ${timeoutMs / 1000}s`);
}
