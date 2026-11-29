/**
 * The plain sentence for a turn that failed because the agents' login no longer
 * works. A run cannot repair a login, so the only advice is the owner signing
 * in again. Bundled into the bridges: no imports.
 */

const AUTH_FAILURE =
	/refresh[ _-]?token|could not be refreshed|failed to refresh token|sign in again|log ?in again|please log ?in|not logged in|401 unauthorized/i;

/**
 * Claude refusing a login that is not of the pinned organisation, in the words
 * 2.1.332 uses (read in the binary, not seen from the real CLI).
 */
const OTHER_ACCOUNT =
	/belongs to organization|Unable to verify organization|forceLoginOrgUUID/i;

/** The sentence to show instead of the provider's, or null to keep its own. */
export function loginHint(
	cli: "claude" | "codex",
	said: string,
): string | null {
	if (cli === "claude" && OTHER_ACCOUNT.test(said)) {
		return "claude refused the agents' login: it is not of the organisation mfw is pinned to, or that could not be checked. If you did not change the login, a run may have replaced it. Log in again: run `mfw agents login claude`.";
	}
	return AUTH_FAILURE.test(said)
		? `${cli} could not use the agents' login. Log in again: run \`mfw agents login ${cli}\`.`
		: null;
}
