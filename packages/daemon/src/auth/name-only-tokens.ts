import { existsSync } from "node:fs";
import { authDbPath, authServiceFor } from "./service.ts";

/**
 * Live API tokens bound to a project by its name only, as earlier versions
 * issued them: they reach nothing now, and their owner is told. Never a secret;
 * creates no database where there is none.
 */
export async function nameOnlyTokens(
	home: string,
): Promise<{ id: string; name: string; project: string }[]> {
	if (!existsSync(authDbPath(home))) return [];
	try {
		const tokens = await (await authServiceFor(home)).listTokens();
		return tokens.flatMap((t) =>
			t.status === "active" && t.project !== null && t.projectRef === null
				? [{ id: t.id, name: t.name, project: t.project }]
				: [],
		);
	} catch {
		// An unusable auth database is the server's to say, not this note's.
		return [];
	}
}
