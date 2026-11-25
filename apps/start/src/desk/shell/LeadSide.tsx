import { useQuery } from "@tanstack/react-query";
import { useTRPC } from "../../lib/trpc";
import { Input } from "../ui/Form";
import { type DeskStripView, type DeskTab, faceLabel } from "./deskStrip";
import { MiniFace } from "./MiniFace";

/**
 * The lead's side of the desk (left). In this step it is the frame: the lead's
 * face and one line of state, the host's own headline for the desk (the
 * sentence the server renders, with its claim words) and an input that does
 * not talk yet. The narration, the conversation, the one note and the quick
 * replies are the next step's.
 */
export function LeadSide({
	project,
	tab,
}: {
	project: string;
	tab: DeskTab | undefined;
}) {
	const trpc = useTRPC();
	const headlines = useQuery(trpc.inbox.headlines.queryOptions());
	const mine = headlines.data?.find((h) => h.project === project);
	const face = tab?.face ?? "resting";
	return (
		<div className="dk-lead">
			<div className="dk-lead__who">
				<MiniFace state={face} size="l" />
				<div>
					<strong>{project}'s lead</strong>
					<span aria-live="polite">
						{tab ? tab.label : "Looking at the desk"}
					</span>
				</div>
			</div>
			<div className="dk-lead__thread" role="log" aria-label="The conversation">
				{mine ? (
					<p className="dk-lead__now">{mine.text}</p>
				) : (
					<p className="dk-lead__now dk-lead__now--quiet">
						{headlines.isError
							? "I can't read the desk right now."
							: "Looking at the desk…"}
					</p>
				)}
			</div>
			<form
				className="dk-lead__talk"
				onSubmit={(e) => e.preventDefault()}
				aria-label="Talk to the lead"
			>
				<Input
					id="dk-lead-input"
					aria-label="Talk to the lead"
					placeholder="Talking to the lead is not switched on yet"
					disabled
				/>
			</form>
		</div>
	);
}

/** Home has no lead of its own: the left side says who is where. */
export function HomeSide({ view }: { view: DeskStripView }) {
	const waiting = view.tabs.filter((t) => t.needs > 0);
	return (
		<div className="dk-lead">
			<div className="dk-lead__who">
				<span className="dk-room dk-room--l" aria-hidden="true">
					{view.tabs.slice(0, 4).map((t) => (
						<MiniFace key={t.project} state={t.face} size="m" />
					))}
				</span>
				<div>
					<strong>Home</strong>
					<span aria-live="polite">
						{view.tabs.length === 0
							? "No desks yet"
							: waiting.length > 0
								? `${view.needsTotal} ${view.needsTotal === 1 ? "thing" : "things"} for you`
								: "Nothing waiting for you"}
					</span>
				</div>
			</div>
			<div className="dk-lead__thread">
				<ul className="dk-lead__rooms">
					{view.tabs.map((t) => (
						<li key={t.project}>
							<MiniFace state={t.face} size="s" />
							<span>
								{t.project}
								<small>
									{faceLabel(t.face, { needs: t.needs, runs: t.runs })}
								</small>
							</span>
						</li>
					))}
				</ul>
			</div>
		</div>
	);
}
