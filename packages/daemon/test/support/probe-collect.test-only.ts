/**
 * `collectProbe` with a stand-in child or reading of its limits, for tests of
 * how a probe is judged. No production file may import this
 * (`probe-seams.test.ts`).
 */

import type { CompiledSandbox } from "../../src/containment/compile-bwrap.ts";
import { launchSandbox } from "../../src/containment/launch-sandbox.ts";
import {
	type CollectOptions,
	judgeProbe,
	type ProbeSeams,
	readHostCgroup,
} from "../../src/containment/probe-collect-core.ts";
import type { ProbeItemResult } from "../../src/containment/probe-evaluate.ts";
import type { ProbePlan } from "../../src/containment/probe-run.ts";

export function collectProbeWith(
	compiled: CompiledSandbox,
	plan: ProbePlan,
	{ launch, readCgroup, ...opts }: CollectOptions & Partial<ProbeSeams>,
): Promise<ProbeItemResult[]> {
	return judgeProbe(
		{
			launch: launch ?? launchSandbox,
			readCgroup: readCgroup ?? readHostCgroup,
		},
		compiled,
		plan,
		opts,
	);
}
