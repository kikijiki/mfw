import { linksToScaffold } from "./scaffold/surfaces";
import { scaffoldEnabled } from "./scaffold-flag";
import { hrefOf, placeOf, SCAFFOLD_PREFIX, type Screen } from "./screen";

/**
 * Where a link to `path` (an in-app path without the mount prefix, with its
 * search) should go. While scaffolds are on, a screen that has not been
 * rebuilt opens at its scaffold route, so an old page's own links keep the
 * owner inside the desk. In a production build, or for a screen that is
 * rebuilt (or never had an old page), the path is returned unchanged.
 */
export function scaffoldPath(path: string): string {
	if (!scaffoldEnabled() || path.startsWith(SCAFFOLD_PREFIX)) return path;
	const q = path.indexOf("?");
	const place = placeOf(
		q < 0 ? path : path.slice(0, q),
		q < 0 ? "" : path.slice(q),
	);
	return linksToScaffold(place.screen.kind)
		? `${SCAFFOLD_PREFIX}${path}`
		: path;
}

/** The URL a desk's own link to `screen` uses: the scaffold's, while the screen has no rebuilt page. */
export function linkTo(screen: Screen, project: string | null): string {
	return hrefOf(screen, project, {
		scaffold: scaffoldEnabled() && linksToScaffold(screen.kind),
	});
}
