import { describe, expect, test } from "bun:test";
import { HELD_GONE, HELD_KEPT } from "@mfw/daemon/runpod-held";
import {
	runPodBurnText,
	runPodComputeText,
	runPodDispatchStatus,
	runPodErrorText,
	runPodLastListedText,
	runPodPhaseText,
	runPodResumeDisabledReason,
	runPodTerminationDisabledReason,
} from "./runpodPresentation";

describe("RunPod operator language", () => {
	test("translates machine failures and phases into action-oriented text", () => {
		expect(runPodErrorText("network_error")).toBe(
			"RunPod could not be reached",
		);
		expect(runPodErrorText("future_provider_code")).toBe(
			"future provider code",
		);
		expect(runPodPhaseText("collecting")).toBe("Downloading results");
		expect(runPodPhaseText("provider_new_phase")).toBe(
			"Provider state needs review",
		);
	});

	test("explains every disabled termination boundary", () => {
		expect(
			runPodTerminationDisabledReason({
				inventoryFresh: false,
				live: true,
				owned: true,
				hasFingerprint: true,
			}),
		).toBe("Check live inventory before terminating.");
		expect(
			runPodTerminationDisabledReason({
				inventoryFresh: true,
				live: true,
				owned: true,
				hasFingerprint: true,
			}),
		).toBeNull();
	});

	// The provider calls it ready; mfw is keeping it, and will not delete it.
	test("a Pod held for a result is not called ready for work, nor offered for deletion", () => {
		expect(runPodPhaseText("ready", true)).toBe("Kept for a run's result");
		expect(
			runPodTerminationDisabledReason({
				inventoryFresh: true,
				live: true,
				owned: true,
				hasFingerprint: true,
				held: true,
				listed: true,
			}),
		).toBe(`${HELD_KEPT} What to do is said above.`);
	});

	// A healthy run's Pod is held too, and is in no list of what needs saying.
	test("a held Pod nothing is said of is not offered for deletion either", () => {
		const reason = runPodTerminationDisabledReason({
			inventoryFresh: true,
			live: true,
			owned: true,
			hasFingerprint: true,
			held: true,
			listed: false,
		});
		expect(reason).toBe(HELD_KEPT);
		expect(reason).not.toMatch(/above|at RunPod|then delete/);
		// It stays what the provider says it is doing.
		expect(runPodPhaseText("executing", false)).toBe("Running task");
	});

	// The list above says it is gone: its row must not say mfw is keeping it.
	test("a held Pod recorded as gone is not said to be kept", () => {
		expect(runPodPhaseText("absent", true, true)).toBe("Gone at RunPod");
		for (const listed of [true, false]) {
			const reason = runPodTerminationDisabledReason({
				inventoryFresh: true,
				live: false,
				owned: true,
				hasFingerprint: true,
				held: true,
				listed,
				gone: true,
			});
			expect(reason).toBe(
				listed ? `${HELD_GONE} What to do is said above.` : HELD_GONE,
			);
			expect(reason).not.toMatch(/keeps this Pod|will not delete/);
		}
		// One RunPod merely left out of a listing is still kept.
		expect(runPodPhaseText("executing", true, false)).toBe(
			"Kept for a run's result",
		);
	});

	// A Pod a listing left out may be billing: nothing may read as free.
	test("a price that is not the latest listing's says what it is", () => {
		const row = { hourlyBurn: 0.5, estimatedInfrastructureCost: 2.5 };
		expect(runPodBurnText({ ...row, priceBasis: "listing" })).toEqual({
			burn: "$0.5000/hr",
			estimate: "$2.5000 est.",
		});
		expect(runPodBurnText({ ...row, priceBasis: "last_listed" })).toEqual({
			burn: "$0.5000/hr, the last listed price",
			estimate: "$2.5000 est. at that price",
		});
		expect(runPodBurnText({ ...row, priceBasis: "gone" })).toEqual({
			burn: "$0.5000/hr when last listed",
			estimate: "$2.5000 est. until mfw took it as gone",
		});
		for (const priceBasis of ["last_listed", "gone"] as const)
			expect(
				runPodBurnText({
					priceBasis,
					hourlyBurn: null,
					estimatedInfrastructureCost: null,
				}),
			).toEqual({ burn: "price unknown", estimate: "cost unknown" });
	});

	test("says when the hourly sums hold a price that is not current", () => {
		expect(runPodLastListedText(0)).toBeNull();
		expect(runPodLastListedText(1)).toBe(
			"The hourly sums count 1 Pod that RunPod's latest listing left out, at its last listed price.",
		);
		expect(runPodLastListedText(2)).toBe(
			"The hourly sums count 2 Pods that RunPod's latest listing left out, at their last listed prices.",
		);
	});

	test("reports the effective dispatch gate and explains blocked resume", () => {
		expect(
			runPodDispatchStatus({
				gateOpen: false,
				requestedPaused: false,
				gateReason: "RunPod full inventory failed",
			}),
		).toBe("Blocked: RunPod full inventory failed");
		expect(
			runPodResumeDisabledReason({
				enabled: true,
				credentialReady: true,
				credentialValidated: true,
				inventoryFresh: false,
				reconcileError: null,
			}),
		).toBe("Check the live RunPod account before resuming.");
	});

	test("uses vCPU count for CPU Pods and GPU count for GPU Pods", () => {
		expect(
			runPodComputeText({
				computeType: "CPU",
				vcpuCount: 16,
				gpuCount: 0,
			}),
		).toBe("16 vCPU");
		expect(
			runPodComputeText({
				computeType: "GPU",
				vcpuCount: null,
				gpuCount: 2,
			}),
		).toBe("2 GPU");
	});
});
