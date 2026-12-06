import { deskForAddress } from "@mfw/daemon/lead/desk-name";
import { createIsomorphicFn } from "@tanstack/react-start";

/**
 * Is there a desk of this name? Answered by the server only, while it renders a
 * page (which only a signed-in owner reaches: the request guard runs first),
 * so that an address with no desk is a 404 document. In the browser the answer
 * is always "as far as I know": the desk list it reads decides there
 * (`DeskShell`). A server that cannot tell says yes, never a false 404.
 */
export const deskExists = createIsomorphicFn()
	.server(async (name: string): Promise<boolean> => {
		try {
			const { getOrchestrator, startingSeen } = await import(
				"../server/orchestrator"
			);
			// While starting, the desks cannot be told yet; the page shows that.
			if (await startingSeen()) return true;
			const orchestrator = await getOrchestrator();
			const names = orchestrator.list().map((desk) => desk.name);
			return deskForAddress(name, names) !== null;
		} catch {
			return true;
		}
	})
	.client(async (_name: string): Promise<boolean> => true);
