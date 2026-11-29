/**
 * The server answers a page request with a redirect when the address is not the
 * one the router would write itself. The router (TanStack 1.171) decodes `"`,
 * `<`, `>`, `^`, `` ` ``, `{` and `}` out of a path and then leaves them bare in
 * the address it writes, while every browser and `new URL()` encode them again
 * on the way back: the two never agree, and such an address (a desk with `"` in
 * its name, or anyone's invention) redirected for ever. So every address the
 * router builds has those marks encoded in its path, as `new URL()` would.
 */

const LEFT_BARE = /["<>^`{}]/g;

/** `href` (path, search, hash) with the marks above encoded in its path only: the router writes its own search, and a hash is never sent. */
function encodePathMarks(href: string): string {
	const end = href.search(/[?#]/);
	const path = end < 0 ? href : href.slice(0, end);
	const rest = end < 0 ? "" : href.slice(end);
	return `${path.replace(LEFT_BARE, (c) => encodeURIComponent(c))}${rest}`;
}

interface Built {
	href: string;
	publicHref: string;
	external?: boolean;
}

/** Make every location `router` builds one a browser sends back unchanged. */
export function keepUrlEncoding(router: object): void {
	const target = router as { buildLocation: (...args: unknown[]) => Built };
	const build = target.buildLocation;
	target.buildLocation = (...args) => {
		const location = build(...args);
		if (location.external) return location;
		return {
			...location,
			href: encodePathMarks(location.href),
			publicHref: encodePathMarks(location.publicHref),
		};
	};
}
