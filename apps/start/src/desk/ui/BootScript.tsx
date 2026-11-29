import { layoutBootScript } from "../shell/layoutBoot";
import { lightBootScript } from "./appearance";

/**
 * Every form here is the app's own to send. Until the app has the page, Enter
 * in a field would make the browser send one: the page reloads and what was
 * typed is gone. The window hears an event after the app's own handlers, so
 * this only ever stops a send that nothing took.
 */
const KEEP_FORMS = 'addEventListener("submit",function(e){e.preventDefault()})';

/** What the one inline script runs: constants, from no request, each part
 *  guarded on its own. The form guard comes first, so nothing after it can
 *  keep it from being in place. */
export const bootScript = (): string =>
	`${KEEP_FORMS};\n${lightBootScript()};\n${layoutBootScript()}`;

/**
 * The one inline script in the document <head>: before first paint it sets
 * `data-light` and the desk's saved layout (`layoutBoot.ts`), and it keeps the
 * browser from sending a form by itself. It carries the response's CSP nonce,
 * so the policy (`script-src 'self' 'nonce-...'`, no
 * `unsafe-inline`) lets it run and nothing else inline.
 *
 * The nonce is the server render's only: the browser hides the attribute from
 * script, so the client render differs from the server's by design.
 */
export function BootScript({ nonce }: { nonce: string | undefined }) {
	return (
		<script
			nonce={nonce}
			suppressHydrationWarning
			// biome-ignore lint/security/noDangerouslySetInnerHtml: a constant string, no interpolation
			dangerouslySetInnerHTML={{ __html: bootScript() }}
		/>
	);
}
