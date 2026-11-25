import { createFileRoute, notFound } from "@tanstack/react-router";
import { placeOf } from "~/desk/shell/screen";

/**
 * Catches every path no other route owns. The desk shows its not-found screen
 * (the root derives it from the same `placeOf`); this only makes the response a
 * 404. `/_scaffold/...` lands here too: a real scaffold path (scaffolds on)
 * is a screen and passes, anything else, including every `/_scaffold` path in a
 * production build, is a 404, so no scaffold route exists there.
 */
export const Route = createFileRoute("/$")({
	beforeLoad: ({ location }) => {
		const place = placeOf(location.pathname, location.search);
		if (place.screen.kind === "not-found") throw notFound();
	},
});
