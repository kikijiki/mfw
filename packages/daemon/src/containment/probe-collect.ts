/**
 * The probe as the host runs it: a real sandbox, and the limits read from the
 * host's own cgroup tree. There is no argument for either, so nothing a caller
 * of `attestSandbox` sends can stand in for them: the options are copied field
 * by field and anything else on them is dropped.
 */

import type { CompiledSandbox } from "./compile-bwrap.ts";
import { launchSandbox } from "./launch-sandbox.ts";
import {
	type CollectOptions,
	judgeProbe,
	readHostCgroup,
} from "./probe-collect-core.ts";
import type { ProbeItemResult } from "./probe-evaluate.ts";
import type { ProbePlan } from "./probe-run.ts";

export {
	type CollectOptions,
	probeStderrReport,
	readHostCgroup,
} from "./probe-collect-core.ts";

/** Launch, speak the protocol, and judge. Never throws for a bad child. */
export function collectProbe(
	compiled: CompiledSandbox,
	plan: ProbePlan,
	{ scope, timeoutMs, tmpDir, observePins, sealed }: CollectOptions,
): Promise<ProbeItemResult[]> {
	return judgeProbe(
		{ launch: launchSandbox, readCgroup: readHostCgroup },
		compiled,
		plan,
		{ scope, timeoutMs, tmpDir, observePins, sealed },
	);
}
