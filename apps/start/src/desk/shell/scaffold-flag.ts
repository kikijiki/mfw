/**
 * Whether the temporary `/_scaffold/...` mount of unrebuilt pages exists.
 *
 * On in the dev server and when the server runs with `MFW_UI_SCAFFOLD=1`;
 * off in a built app by default. The server reads its environment, so the
 * flag is carried to the browser with the router's dehydrated state
 * (`router.tsx`) and set here before the first render. A browser never
 * decides this itself: it only repeats what the server said.
 */

let fromServer = false;

/** `import.meta.env` is Vite's; it is absent under `bun test`, which counts as a production build. */
function isDevServer(): boolean {
	return import.meta.env?.DEV === true;
}

export function scaffoldEnabled(): boolean {
	return isDevServer() || fromServer;
}

/** Called with the server's answer: server side from `MFW_UI_SCAFFOLD`, browser side from the dehydrated state. */
export function setScaffoldFromServer(enabled: boolean): void {
	fromServer = enabled;
}

/** The server's reading of its environment. Only ever called on the server. */
export function scaffoldRequestedByEnv(
	env: Record<string, string | undefined>,
): boolean {
	return env.MFW_UI_SCAFFOLD === "1";
}
