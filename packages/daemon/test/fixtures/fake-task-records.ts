import type { TaskStatus } from "@mfw/core/types";
import type { TaskRecord } from "../../src/tasks/index.ts";

/** Records with only what the index reads; no body anywhere. */
export interface Spec {
	n: number;
	status?: TaskStatus;
	parent?: string | null;
	deps?: number[];
	type?: "implementation" | "epic" | "spike" | "maintenance";
	title?: string;
	changed?: number;
}
const K = "T";
export const id = (n: number) => `${K}-${n}`;

export function rec(s: Spec): TaskRecord {
	const status = s.status ?? "ready";
	return {
		id: id(s.n),
		num: s.n,
		status,
		path: `${id(s.n)}.md`,
		hash: "h",
		file: {
			frontmatter: {
				title: s.title ?? `Task ${s.n}`,
				type: s.type ?? "implementation",
				parent: s.parent ?? null,
				depends_on: (s.deps ?? []).map((d) => (d > 0 ? id(d) : "T-ghost")),
				priority: "medium",
				owns: [],
				labels: [],
				created: "2026-01-01T00:00:00.000Z",
				size: null,
				blocked_reason: null,
				superseded_by: null,
				after_expansion: "backlog",
			},
			criteria: [],
		},
		state: {
			statusChangedAt: s.changed ?? 1_000 + s.n,
			updatedAt: 1_000 + s.n,
			claimedByGroupId: null,
			leadRunId: null,
			draftAttempts: 0,
			draftExhausted: false,
		},
	} as unknown as TaskRecord;
}
