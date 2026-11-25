/**
 * The names the app shows for the agent tools. This is the one list: a key
 * that is not in it is never printed (it is written by config or by an agent),
 * so a sentence says "a provider" and a card says "one of your agent accounts".
 */
const KNOWN: Readonly<Record<string, string>> = Object.freeze({
	"claude-cli": "Claude",
	claude: "Claude",
	"codex-cli": "Codex",
	codex: "Codex",
	"cursor-agent": "Cursor",
	"gemini-cli": "Gemini",
	opencode: "OpenCode",
	pi: "Pi",
});

/** The display name of a known provider key (`claude-cli`, `codex-cli@gateway`), or null. */
export function knownProviderName(key: unknown): string | null {
	if (typeof key !== "string") return null;
	const id = (key.split("@")[0] ?? "").trim().toLowerCase();
	return Object.hasOwn(KNOWN, id) ? (KNOWN[id] ?? null) : null;
}
