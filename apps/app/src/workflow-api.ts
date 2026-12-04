import type { FetchInput } from "@checkfu/sdk/fetch"
import { ApiError, apiRequest, withSignal } from "./api.ts"

const resolveApproval = async (
	automation_run_id: string,
	node: string,
	resolution: "approved" | "declined",
	visit?: number,
): Promise<void> => {
	try {
		await apiRequest("automationRuns.resolveApproval", {
			path: { automation_run_id },
			body: { node, resolution, ...(visit === undefined ? {} : { visit }) },
		})
	} catch (error) {
		if (error instanceof ApiError && error.status < 500) {
			throw error
		}
		// The decision may have committed before the response was lost. Read the exact visit.
		const signal = AbortSignal.timeout(3000)
		for (let attempt = 0; attempt < 3; attempt += 1) {
			if (attempt > 0) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 250)
				})
			}
			try {
				const run = await apiRequest("automationRuns.retrieve", {
					path: { automation_run_id },
					signal,
				})
				const step = run.steps.find(
					(step) => step.node === node && (step.visit ?? 1) === (visit ?? 1),
				)
				const outcome = (step?.type === "approve" ? step.exit : step?.guard?.approval) ?? null
				if (outcome === resolution) {
					return
				}
				if (outcome !== null || !["queued", "running", "waiting"].includes(run.status)) {
					break
				}
			} catch (readError) {
				if (signal.aborted || (readError instanceof ApiError && readError.status < 500)) {
					break
				}
			}
		}
		throw error
	}
}

export const workflowApi = {
	test: (body: FetchInput<"automations.test">["body"], signal?: AbortSignal) =>
		apiRequest("automations.test", { body, ...withSignal(signal) }),
	testTools: (body: FetchInput<"automations.testTools">["body"], signal?: AbortSignal) =>
		apiRequest("automations.testTools", { body, ...withSignal(signal) }),
	delivery: (automation_run_id: string, signal?: AbortSignal) =>
		apiRequest("automationRuns.delivery", { path: { automation_run_id }, ...withSignal(signal) }),
	rerun: (automation_run_id: string, idempotencyKey: string, start?: string) =>
		apiRequest("automationRuns.rerun", {
			path: { automation_run_id },
			...(start === undefined ? {} : { query: { start } }),
			idempotencyKey,
		}),
	resolveApproval,
	cancelRun: (automation_run_id: string, node?: string, visit?: number) =>
		apiRequest("automationRuns.cancel", { path: { automation_run_id }, query: { node, visit } }),
}
