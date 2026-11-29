/**
 * What `integ/desk` itself stores about its checks for a project with one
 * landed task, taken from a daemon of that branch (at 73afc2e1) run on a real
 * project: its sweep, once with the branch green and once after a commit broke
 * one project check. It keeps no accepted checks, no record of which passed,
 * and its regressions by task, each naming what failed as the verifier calls
 * it. Its approval of a waiting merge names no checks. Only the ids and the
 * commit are replaced here, with the ones of the project the test builds.
 */

export const integDeskGreen = (greenSha: string) => ({
	sweep_last_green_sha: { sha: greenSha, at: 1_795_957_835_601 },
	sweep_regressions: {},
	sweep_infra: {
		active: false,
		since: 0,
		attempts: 0,
		taskIds: [],
		detail: "",
	},
});

export const integDeskRed = (
	greenSha: string,
	landedTask: string,
	failed: string,
) => ({
	...integDeskGreen(greenSha),
	sweep_regressions: {
		[landedTask]: {
			since: 1_795_957_836_559,
			attempts: 1,
			lastCheckedAt: 1_795_957_836_559,
			detail: `run: ${failed}`,
		},
	},
	main_red: {
		red: true,
		since: 1_795_957_836_563,
		escalated: false,
		incidentId: "regression-1795957836563",
	},
});
