import { useState } from "react";
import { Button } from "../ui";
import { Chalk, Paper } from "../ui/Surface";
import { AgentMark } from "./AgentMark";
import { Face } from "./Face";
import {
	AGENT_CUE,
	AGENT_STATES,
	AGENT_WORD,
	FACE_LOOK,
	FACE_STATES,
} from "./faces";
import { Halo, LandRing, Ripple } from "./Ripple";
import { Sketch } from "./Sketch";
import { useBeat } from "./useBeat";
import { Waveform } from "./Waveform";

const grid = {
	display: "grid",
	gridTemplateColumns: "repeat(auto-fill, minmax(340px, 1fr))",
	gap: 16,
} as const;

/**
 * Every face state at 1x (58 px) and 3x (174 px), the room, the agents' marks,
 * the waveform and the plan marks (ripple, halo, landing, sketch), on paper and
 * on chalk. The page follows the page's light, so photograph it under Daylight
 * and under Lamp. The two buttons stand in for real events and say so.
 */
export function MotionCatalog() {
	const { beats, emit } = useBeat();
	const [point, setPoint] = useState(0);
	const [land, setLand] = useState(0);
	return (
		<section aria-label="Motion" style={{ display: "grid", gap: 16 }}>
			<h2 style={{ margin: 0, fontWeight: 400, fontStyle: "italic" }}>Faces</h2>
			<p style={{ margin: 0, color: "var(--ink2)", fontSize: "var(--fs-s)" }}>
				Each state has a shape and a word, never colour alone. The faces below
				really breathe and blink; under reduced motion they hold still.
			</p>
			<div style={grid}>
				{FACE_STATES.map((s) => (
					<figure
						key={s}
						data-face-state={s}
						style={{ margin: 0, display: "grid", gap: 8 }}
					>
						<div
							style={{
								display: "flex",
								alignItems: "center",
								gap: 24,
								minHeight: 190,
							}}
						>
							<Face state={s} size={58} />
							<Face
								state={s}
								size={174}
								style={s === "thinking" ? { marginRight: 60 } : undefined}
							/>
						</div>
						<figcaption
							style={{ fontSize: "var(--fs-s)", color: "var(--ink2)" }}
						>
							<b style={{ fontWeight: 400, color: "var(--ink)" }}>{s}</b>:{" "}
							{FACE_LOOK[s].word}
							<br />
							<i>{FACE_LOOK[s].cue}</i>
						</figcaption>
					</figure>
				))}
				<figure
					data-face-state="room"
					style={{ margin: 0, display: "grid", gap: 8 }}
				>
					<div
						style={{
							display: "flex",
							alignItems: "center",
							gap: 24,
							minHeight: 190,
						}}
					>
						<Face state="working" variant="room" size={58} />
						<Face state="waiting" variant="room" size={174} />
					</div>
					<figcaption style={{ fontSize: "var(--fs-s)", color: "var(--ink2)" }}>
						<b style={{ fontWeight: 400, color: "var(--ink)" }}>room</b>: all
						your leads, three at once
					</figcaption>
				</figure>
			</div>

			<Chalk
				className="dk-board"
				style={{
					padding: 16,
					borderRadius: "var(--r-l)",
					display: "grid",
					gap: 16,
				}}
			>
				<div style={{ display: "flex", flexWrap: "wrap", gap: 24 }}>
					{AGENT_STATES.map((s) => (
						<div
							key={s}
							data-agent-state={s}
							style={{ display: "grid", gap: 6, justifyItems: "start" }}
						>
							<AgentMark
								harness="claude"
								name="Claude"
								state={s}
								size={18}
								showName
							/>
							<AgentMark harness="codex" name="Codex" state={s} size={36} />
							<span
								style={{ fontSize: "var(--fs-xs)", color: "var(--chalk3)" }}
							>
								{AGENT_WORD[s]}: {AGENT_CUE[s]}
							</span>
						</div>
					))}
				</div>
				<div
					style={{
						display: "flex",
						flexWrap: "wrap",
						gap: 32,
						alignItems: "end",
					}}
				>
					<div>
						<Waveform
							counts={[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]}
							unit="in the last hour"
							height={34}
							bar={3}
						/>
						<div style={{ fontSize: "var(--fs-xs)", color: "var(--chalk3)" }}>
							quiet: flat
						</div>
					</div>
					<div>
						<Waveform
							counts={[0, 1, 3, 2, 0, 0, 5, 9, 4, 0, 2, 7]}
							unit="in the last hour"
							height={34}
							bar={3}
						/>
						<div style={{ fontSize: "var(--fs-xs)", color: "var(--chalk3)" }}>
							12 buckets, real counts
						</div>
					</div>
				</div>
				<div
					style={{
						display: "flex",
						gap: 24,
						alignItems: "center",
						flexWrap: "wrap",
					}}
				>
					<svg
						width="190"
						height="90"
						viewBox="-95 -45 190 90"
						role="img"
						aria-label="A plan node with a ripple, a halo, a landing ring and a pointing circle"
					>
						<Halo r={20} />
						<circle r="11" fill="var(--sun)" />
						<Ripple beat={beats.node ?? 0} r={11} />
						<LandRing play={land} r={12} />
						<Sketch play={point} radius={26} />
					</svg>
					<Button size="sm" onClick={() => emit("node")}>
						Simulate one agent event
					</Button>
					<Button size="sm" onClick={() => setPoint((n) => n + 1)}>
						Point at it
					</Button>
					<Button size="sm" onClick={() => setLand((n) => n + 1)}>
						Simulate a landing
					</Button>
				</div>
			</Chalk>
			<Paper style={{ fontSize: "var(--fs-xs)", color: "var(--ink3)" }}>
				The buttons stand in for real events; in the app a ripple only plays for
				a recorded one.
			</Paper>
		</section>
	);
}
