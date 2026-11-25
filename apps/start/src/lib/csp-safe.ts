import { config } from "zod";

/**
 * Keep zod from probing for `eval` in the browser.
 *
 * zod 4 compiles object schemas into functions when it can, and finds out
 * whether it can by constructing an empty function from a string inside a try/catch. Under our
 * Content-Security-Policy (no `unsafe-eval`, which we never add) that throw is
 * swallowed and zod falls back to its plain interpreter, but the browser still
 * reports a `securitypolicyviolation` ("blocked eval") for the probe. The
 * policy held (it failed closed); the report was noise that hid real ones.
 *
 * `jitless` makes zod skip the probe and use the interpreter, so nothing asks
 * the browser to evaluate a string at all. Applied in the browser only: the
 * server has no such policy to answer to and keeps the compiled path. The
 * setting is zod's own shared global (`globalThis.__zod_globalConfig`), so it
 * reaches every copy of zod in the bundle.
 */
export function applyCspSafeZod(isBrowser: boolean): void {
	if (isBrowser) config({ jitless: true });
}

applyCspSafeZod(typeof window !== "undefined");
