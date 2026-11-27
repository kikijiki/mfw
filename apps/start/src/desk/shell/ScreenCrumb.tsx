import { withBase } from "~/routes";
import { type Crumb, crumbLabel } from "./crumb";
import { linkTo } from "./scaffold-links";

/**
 * "← Board", above a detail screen's title: one click back to where the owner
 * came from. A real link to that screen, so a new tab and the status bar work;
 * a plain click is `onBack` (the history's back, or a navigation).
 */
export function ScreenCrumb({
	crumb,
	project,
	onBack,
}: {
	crumb: Crumb;
	project: string;
	onBack: () => void;
}) {
	return (
		<a
			className="dk-screen__crumb"
			href={withBase(linkTo(crumb.to, project))}
			aria-label={crumbLabel(crumb.name)}
			onClick={(e) => {
				if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0)
					return;
				e.preventDefault();
				onBack();
			}}
		>
			<span aria-hidden="true">{"← "}</span>
			{crumb.name}
		</a>
	);
}
