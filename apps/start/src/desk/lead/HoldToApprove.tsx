import { useEffect, useId, useRef, useState } from "react";
import { useReducedMotion } from "../motion/useReducedMotion";
import { Button } from "../ui/Button";
import { createHold, HOLD_MS, type Hold, type HoldState } from "./hold";

/**
 * "Yes, go ahead" for an answer that spends, reaches out or runs something: a
 * button you press and keep pressing, with a ring that fills as you hold. The
 * prototype's meeting-mode gesture.
 *
 * It works with a mouse, a finger or a pen (pointer events), and with the
 * keyboard (Enter or Space held down). It is never the only way in: let go
 * early and a plain "Confirm" button appears, and a screen reader's click
 * (which is neither a press nor a held key) offers it too. With reduced
 * motion the ring does not move; the words say it is holding.
 */
export function HoldToApprove({
	label,
	onApprove,
	disabled,
	pending,
	describedBy,
}: {
	label: string;
	onApprove: () => void;
	disabled?: boolean;
	pending?: boolean;
	describedBy?: string;
}) {
	const reduced = useReducedMotion();
	const helpId = useId();
	const [state, setState] = useState<HoldState>({ phase: "idle", by: null });
	const approve = useRef(onApprove);
	approve.current = onApprove;
	const hold = useRef<Hold | null>(null);
	const captured = useRef(false);
	if (hold.current === null) {
		hold.current = createHold({
			onChange: setState,
			onComplete: () => approve.current(),
			schedule: (ms, fn) => {
				const t = setTimeout(fn, ms);
				return () => clearTimeout(t);
			},
		});
	}
	const h = hold.current;
	useEffect(() => () => h.dispose(), [h]);
	// A finished hold re-arms once the answer settles (it failed, or the note is still there).
	useEffect(() => {
		if (state.phase === "done" && !pending) h.reset();
	}, [state.phase, pending, h]);

	const holding = state.phase === "holding";
	const off = disabled || pending;
	return (
		<span className="dk-hold" data-phase={state.phase} data-reduced={reduced}>
			<button
				type="button"
				className="dk-btn dk-hold__btn"
				data-variant="primary"
				disabled={off}
				aria-describedby={[helpId, describedBy].filter(Boolean).join(" ")}
				aria-busy={pending ? true : undefined}
				onPointerDown={(e) => {
					if (off || e.button > 0) return;
					// The finger or the mouse may wander off the button while it holds: the hold follows the press, not the pointer's position.
					try {
						e.currentTarget.setPointerCapture(e.pointerId);
						captured.current = true;
					} catch {
						captured.current = false;
					}
					h.pointerDown();
				}}
				onPointerUp={(e) => {
					if (e.currentTarget.hasPointerCapture?.(e.pointerId))
						e.currentTarget.releasePointerCapture(e.pointerId);
					h.pointerEnd();
				}}
				// Without capture (an engine that refuses it) leaving the button is the only sign the press moved away.
				onPointerLeave={() => {
					if (!captured.current) h.pointerEnd();
				}}
				onPointerCancel={() => h.pointerEnd()}
				onLostPointerCapture={() => h.pointerEnd()}
				onContextMenu={(e) => e.preventDefault()}
				onKeyDown={(e) => {
					if (off) return;
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						h.keyDown(e.key, e.repeat);
					}
				}}
				onKeyUp={(e) => h.keyUp(e.key)}
				onClick={(e) => {
					// A click with no press and no key behind it is a screen reader's.
					if (e.detail === 0 && !off) h.hint();
				}}
				onBlur={() => {
					h.pointerEnd();
					h.keyUp("Enter");
				}}
			>
				<svg
					className="dk-hold__ring"
					viewBox="0 0 24 24"
					aria-hidden="true"
					focusable="false"
				>
					<circle className="dk-hold__track" cx="12" cy="12" r="9" />
					<circle
						className="dk-hold__arc"
						cx="12"
						cy="12"
						r="9"
						pathLength="100"
						style={{ transitionDuration: holding ? `${HOLD_MS}ms` : "120ms" }}
					/>
				</svg>
				{/* Both wordings share one cell, so the button is as wide as the wider one whichever shows. */}
				<span className="dk-hold__words">
					<span>{holding && reduced ? "Holding…" : label}</span>
					<span
						className="dk-hold__ghost"
						aria-hidden="true"
						data-ghost={holding && reduced ? label : "Holding…"}
					/>
				</span>
			</button>
			<span id={helpId} className="dk-sr">
				Press and hold, or hold Enter, to approve. Or tap once and use Confirm.
			</span>
			{/*
			 * The hint is laid OVER the note, just above the button (lead.css): it
			 * takes no room, so it cannot move the button under a finger that is
			 * still down, leaves no gap while it is not there, and covers no control.
			 */}
			<span
				className="dk-hold__hint"
				role="status"
				data-shown={state.phase === "hint"}
				aria-hidden={state.phase === "hint" ? undefined : true}
			>
				{state.phase === "hint" ? (
					<>
						Keep holding to approve, or{" "}
						<Button
							variant="link"
							size="sm"
							onClick={() => h.confirm()}
							disabled={off}
						>
							Confirm
						</Button>
					</>
				) : null}
			</span>
		</span>
	);
}
