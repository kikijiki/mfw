import { createIsomorphicFn } from "@tanstack/react-start";

/**
 * Whether the server rendered this page while still starting: a yes or no, so
 * the page's own HTML names no project. In the browser the answer is no: a page
 * already open learns of a start from the answers it gets (`lib/starting.ts`).
 */
export const pageServedWhileStarting = createIsomorphicFn()
	.server(async (): Promise<boolean> => {
		try {
			const { startingSeen } = await import("../server/orchestrator");
			return (await startingSeen()) !== null;
		} catch {
			return false;
		}
	})
	.client(async (): Promise<boolean> => false);
