import { quoteName } from "@mfw/daemon/lead/quote-data";
import { DeskLink } from "./DeskLink";
import { DESK_LIST_CHARS, deskLabel } from "./deskLabel";
import type { DeskStripView } from "./deskStrip";
import { MiniFace } from "./MiniFace";
import { linkTo } from "./scaffold-links";

/** A name from the URL is cut here: anyone can write an address. */
const NAME_CHARS = 60;

/**
 * The lead's screen at an address whose desk does not exist: it says so, with
 * the name from the address as data inside quotation marks, and offers the way
 * to Home and every desk there is. No folder tabs: there are no pages here.
 * On a phone it is the sheet, open, with nothing to close it onto.
 */
export function NoDeskScreen({
	project,
	view,
	navigate,
}: {
	/** The name in the address: anyone's words. */
	project: string;
	view: DeskStripView;
	navigate: (to: string) => void;
}) {
	const name = quoteName(project, NAME_CHARS);
	const names = view.tabs.map((t) => t.project);
	return (
		<section
			className="dk-screen dk-chalk"
			aria-label="The lead's screen"
			data-open="true"
			data-kind="no-desk"
		>
			<div className="dk-nodesk">
				<h1 className="dk-nodesk__title">
					{name ? (
						<>
							There’s no desk called <q className="dk-nodesk__name">{name}</q>
						</>
					) : (
						"There’s no desk by that name"
					)}
				</h1>
				<p>
					<DeskLink to={linkTo({ kind: "home" }, null)} navigate={navigate}>
						Go to Home
					</DeskLink>
				</p>
				{view.tabs.length > 0 ? (
					<>
						<h2 className="dk-nodesk__sub">The desks there are</h2>
						<ul className="dk-nodesk__list">
							{view.tabs.map((t) => (
								<li key={t.project}>
									<DeskLink
										to={linkTo({ kind: "plan" }, t.project)}
										navigate={navigate}
										className="dk-nodesk__desk"
									>
										<MiniFace state={t.face} ring={t.needs > 0} size="m" />
										<span>{deskLabel(t.project, names, DESK_LIST_CHARS)}</span>
										<span className="dk-sr">{`, ${t.label}`}</span>
									</DeskLink>
								</li>
							))}
						</ul>
					</>
				) : view.listed ? (
					<p>There are no desks yet.</p>
				) : null}
			</div>
		</section>
	);
}
