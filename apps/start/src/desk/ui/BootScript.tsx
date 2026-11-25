import { lightBootScript } from "./appearance";

/**
 * The one inline script in the document <head>: it sets `data-light` before
 * first paint. It carries the response's CSP nonce, so the policy
 * (`script-src 'self' 'nonce-...'`, no `unsafe-inline`) lets it run and nothing
 * else inline.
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
			dangerouslySetInnerHTML={{ __html: lightBootScript() }}
		/>
	);
}
