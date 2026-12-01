/**
 * The RunPod Pods mfw is keeping for a run's result, on the screens that are
 * there with or without a desk: Home and the RunPod page. What is said of each
 * is the account's own judgement (`runpod-held.ts`), the same a desk's note
 * gives; this only lays it out. Ids and names are data, each in its quotes.
 */
import { quoteData } from "@mfw/daemon/lead/quote-data";
import type { RunPodHeldPod } from "@mfw/daemon/runpod-account-service";
import { describeHeldCost, type HeldVerdict } from "@mfw/daemon/runpod-held";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useTRPC } from "../../lib/trpc";

const STATE: Record<HeldVerdict["state"], string> = {
	act: "Needs you",
	working: "mfw is on it",
	unsure: "mfw cannot tell just now",
	lost: "Gone at RunPod",
};

/** What needs the owner first. */
const ORDER: Record<HeldVerdict["state"], number> = {
	act: 0,
	lost: 1,
	unsure: 2,
	working: 3,
};

const ID_CHARS = 80;

const quoted = (text: string) => `“${quoteData(text, ID_CHARS, "repo")}”`;

export function HeldPodList({
	pods,
	children,
}: {
	pods: readonly RunPodHeldPod[];
	/** What follows the list, such as the way to the RunPod page. */
	children?: ReactNode;
}) {
	if (pods.length === 0) return null;
	const sorted = [...pods].sort(
		(a, b) =>
			ORDER[a.verdict.state] - ORDER[b.verdict.state] ||
			a.podId.localeCompare(b.podId),
	);
	return (
		<section className="held-pods" aria-label="RunPod Pods held for a result">
			<h2>RunPod Pods held for a run&rsquo;s result</h2>
			<ul>
				{sorted.map((pod) => (
					<li key={pod.podId} data-state={pod.verdict.state}>
						<p className="held-pods__state">{STATE[pod.verdict.state]}</p>
						<p>{pod.verdict.now}</p>
						<p>{pod.verdict.todo}</p>
						<dl>
							<dt>Pod</dt>
							<dd>{quoted(pod.podId)}</dd>
							<dt>Run</dt>
							<dd>{quoted(pod.runId)}</dd>
							{pod.projectName ? (
								<>
									<dt>Project</dt>
									<dd>{quoted(pod.projectName)}</dd>
								</>
							) : null}
							{pod.verdict.why.length > 0 ? (
								<>
									<dt>Past what it was allowed</dt>
									<dd>{pod.verdict.why.join("; ")}</dd>
								</>
							) : null}
							<dt>
								{pod.verdict.state === "lost"
									? "What it cost"
									: "What it costs"}
							</dt>
							<dd>{describeHeldCost(pod)}</dd>
						</dl>
					</li>
				))}
			</ul>
			{children}
		</section>
	);
}

/** The list as the account has it now, asked again while the screen is open. */
export function HeldPods({ children }: { children?: ReactNode }) {
	const trpc = useTRPC();
	const held = useQuery({
		...trpc.runpod.held.queryOptions(),
		refetchInterval: 15_000,
	});
	if (held.error)
		return (
			<p className="held-pods held-pods--unread" role="alert">
				mfw could not read which RunPod Pods it is holding. It asks again by
				itself.
			</p>
		);
	return <HeldPodList pods={held.data ?? []}>{children}</HeldPodList>;
}
