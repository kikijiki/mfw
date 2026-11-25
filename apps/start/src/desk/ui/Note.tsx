import { type ReactNode, useId } from "react";
import { cx } from "./cx";

export type NoteKind = "decide" | "clarify" | "env" | "review";

/**
 * A note on the desk: one object for everything that is yours to decide,
 * whoever asks. The kind changes the top rule and the buttons, never the shape
 * (a plain decision is warm, an agent's question and an environment are sun, a
 * review is moss). Notes are paper, so the eye learns that paper means "yours",
 * even when one sits on the screen.
 *
 * It is an `article` named by its title, so a screen reader finds it by name.
 * Announcing a NEW note is the shell's live region, not this component's.
 */
export function Note({
	kind = "decide",
	title,
	from,
	children,
	details,
	facts,
	actions,
	className,
}: {
	kind?: NoteKind;
	title: string;
	/** Who is asking: a face and a name, one small italic line. */
	from?: ReactNode;
	/** The reason, in one or two sentences. */
	children?: ReactNode;
	/** What sits between the reason and the buttons: quoted text, facts, "what happens". */
	details?: ReactNode;
	/** Claim chips: what the host saw, what an agent said. */
	facts?: ReactNode;
	/** Buttons. The first primary one is the yes. */
	actions?: ReactNode;
	className?: string;
}) {
	const titleId = useId();
	return (
		<article
			className={cx("dk-note dk-paper", className)}
			data-kind={kind}
			aria-labelledby={titleId}
		>
			{from ? <div className="dk-note__from">{from}</div> : null}
			<h3 id={titleId} className="dk-note__title">
				{title}
			</h3>
			{children ? <p className="dk-note__body">{children}</p> : null}
			{details}
			{facts ? (
				<div className="dk-note__actions" style={{ marginBottom: 12 }}>
					{facts}
				</div>
			) : null}
			{actions ? <div className="dk-note__actions">{actions}</div> : null}
		</article>
	);
}

/** A note folded to one line, so several never push the lead's sentence away. */
export function NoteSlip({
	kind = "decide",
	title,
	from,
	openLabel = "Open",
	onOpen,
}: {
	kind?: NoteKind;
	title: string;
	from?: ReactNode;
	openLabel?: string;
	onOpen: () => void;
}) {
	return (
		<button
			type="button"
			className="dk-note dk-slip dk-paper"
			data-kind={kind}
			onClick={onOpen}
		>
			{from ? (
				<span className="dk-note__from" style={{ margin: 0 }}>
					{from}
				</span>
			) : null}
			<span className="dk-slip__title">{title}</span>
			<span className="dk-slip__go">{openLabel}</span>
		</button>
	);
}

/**
 * A resolved note: one line saying what happened, with Undo only when an
 * inverse exists (pass `onUndo` then, and not otherwise).
 */
export function Receipt({
	children,
	onUndo,
	undoLabel = "Undo",
}: {
	children: ReactNode;
	onUndo?: () => void;
	undoLabel?: string;
}) {
	return (
		<div className="dk-receipt" role="status">
			{children}
			{onUndo ? (
				<>
					{" "}
					<button type="button" onClick={onUndo}>
						{undoLabel}
					</button>
				</>
			) : null}
		</div>
	);
}
