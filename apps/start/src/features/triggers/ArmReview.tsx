import { Mono } from "../../components/Cost";
import { Stored } from "../../components/Raw";
import type { RouterOutputs } from "../../lib/trpc";
import { diffLines } from "../review/diff";

/**
 * What arming a trigger approves: its definition, or how that differs from the
 * one approved before, and the files it will run. An agent can have written
 * any of it, so a hidden or reordering character is written out where it
 * stands.
 */

type TriggerPinPreview = NonNullable<RouterOutputs["triggers"]["pinPreview"]>;

const muted = { color: "var(--mfw-fg-muted)" } as const;

export function DefinitionReview({
	approved,
	current,
}: {
	/** The definition approved before; absent on a first approval. */
	approved?: string;
	current: string;
}) {
	if (approved === undefined) {
		return (
			<div className="flex flex-col gap-1">
				<span style={muted}>
					First approval: review the complete definition.
				</span>
				<pre className="overflow-auto border p-3 text-xs">
					<Stored text={current} />
				</pre>
			</div>
		);
	}
	const rows = diffLines(approved, current);
	if (rows.every((row) => row.kind === "context")) {
		return <p>No definition changes. Review any secret grants below.</p>;
	}
	return (
		<div className="overflow-auto border font-mono text-xs">
			{rows.flatMap((row) => {
				const key = `${row.kind}:${row.oldLine ?? 0}:${row.newLine ?? 0}`;
				if (row.kind === "change") {
					return [
						<DiffLine
							key={`${key}:old`}
							kind="del"
							text={row.oldText ?? ""}
							open={row.oldOpen}
						/>,
						<DiffLine
							key={`${key}:new`}
							kind="add"
							text={row.newText ?? ""}
							open={row.newOpen}
						/>,
					];
				}
				return [
					<DiffLine
						key={key}
						kind={row.kind}
						text={row.newText ?? row.oldText ?? ""}
						open={row.kind === "del" ? row.oldOpen : row.newOpen}
					/>,
				];
			})}
		</div>
	);
}

function DiffLine({
	kind,
	text,
	open = false,
}: {
	kind: "context" | "add" | "del";
	text: string;
	/** The definition's last line, with no line break after it. */
	open?: boolean;
}) {
	const prefix = kind === "add" ? "+" : kind === "del" ? "−" : " ";
	return (
		<div
			className="whitespace-pre px-2 py-0.5"
			style={{
				background:
					kind === "add"
						? "var(--mfw-diff-add-bg)"
						: kind === "del"
							? "var(--mfw-diff-del-bg)"
							: undefined,
			}}
		>
			{prefix} <Stored text={text} />
			{open ? <span style={muted}> (no line break at the end)</span> : null}
		</div>
	);
}

export function PinReview({ pin }: { pin: TriggerPinPreview }) {
	if (!pin.ok) {
		return (
			<p style={{ color: "var(--mfw-critical)" }}>
				This trigger cannot be armed: <Stored text={pin.reason} />.{" "}
				<Stored text={pin.fix} />
			</p>
		);
	}
	return (
		<div className="flex flex-col gap-2 border p-3">
			<span>
				Approving runs this exact commit. Any change outside the list below
				disarms it.
			</span>
			<Mono value={pin.digest} truncate={24} />
			{pin.commit ? <Mono value={pin.commit} truncate={12} /> : null}
			<ul className="font-mono text-xs">
				{pin.files.map((file) => (
					<li key={file.path} className="break-all">
						{file.role} <Stored text={file.path} /> {file.sha256.slice(0, 12)}
					</li>
				))}
				{pin.external.map((file) => (
					<li key={file.path} className="break-all">
						interpreter <Stored text={file.real} />
					</li>
				))}
				{pin.tools.map((tool) => (
					<li key={tool} className="break-all">
						tool <Stored text={tool} />
					</li>
				))}
			</ul>
			<span>
				May change without re-arming:{" "}
				{pin.mayChange.length > 0 ? (
					<Stored text={pin.mayChange.join(", ")} />
				) : (
					"nothing"
				)}
			</span>
		</div>
	);
}
