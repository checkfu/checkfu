import {
	automationRunsCancel,
	automationRunsDelivery,
	automationRunsResolveApproval,
	automationRunsRetrieve,
	automationsResetState,
	automationsRetrieveState,
	automationsTest,
	automationsTestTools,
} from "@checkfu/sdk/fetch"
import type { FetchInput } from "@checkfu/sdk/fetch"
import { ApiError, apiRequest, withSignal } from "./api.ts"

const resolveApproval = async (
	automation_run_id: string,
	node: string,
	resolution: "approved" | "declined",
	visit?: number,
	branchId?: string,
): Promise<void> => {
	const path = { automation_run_id }
	const body = {
		node,
		resolution,
		...(visit === undefined ? {} : { visit }),
		...(branchId === undefined ? {} : { branch_id: branchId }),
	}
	const submit = (signal?: AbortSignal) =>
		apiRequest(automationRunsResolveApproval, { path, body, ...withSignal(signal) })
	try {
		await submit()
	} catch (error) {
		if (error instanceof ApiError && error.status < 500) {
			throw error
		}
		// The decision may have committed before the response was lost. Read the exact visit.
		const signal = AbortSignal.timeout(3000)
		let retried = false
		for (let attempt = 0; attempt < 3; attempt += 1) {
			if (attempt > 0) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 250)
				})
			}
			try {
				const run = await apiRequest(automationRunsRetrieve, {
					path,
					...(branchId === undefined ? {} : { query: { branch_id: branchId } }),
					signal,
				})
				const steps = branchId === undefined ? run.steps : (run.branch_steps?.steps ?? [])
				const step = steps.find((step) => step.node === node && (step.visit ?? 1) === (visit ?? 1))
				const outcome = (step?.type === "approve" ? step.exit : step?.guard?.approval) ?? null
				if (outcome === resolution) {
					return
				}
				if (outcome !== null || !["queued", "running", "waiting"].includes(run.status)) {
					break
				}
				if (!retried) {
					retried = true
					// A guarded action records its step when it finishes. Until then the same
					// node and visit can acknowledge the existing decision without applying it twice.
					const acknowledged = await submit(signal).then(
						() => true,
						() => false,
					)
					if (acknowledged) {
						return
					}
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

const cancelRun = (automation_run_id: string, node?: string, visit?: number) =>
	apiRequest(automationRunsCancel, { path: { automation_run_id }, query: { node, visit } })

const answerWait = async (
	runId: string,
	node: string | null,
	resolution: "approved" | "declined" | "cancelled",
	visit?: number,
): Promise<void> => {
	if (resolution === "cancelled") {
		await cancelRun(runId, node ?? undefined, visit)
		return
	}
	if (node === null) {
		throw new Error("Choose a waiting step before answering an approval.")
	}
	await resolveApproval(runId, node, resolution, visit)
}

export const workflowApi = {
	state: (automation_id: string, signal?: AbortSignal) =>
		apiRequest(automationsRetrieveState, { path: { automation_id }, ...withSignal(signal) }),
	resetState: (automation_id: string, signal?: AbortSignal) =>
		apiRequest(automationsResetState, { path: { automation_id }, ...withSignal(signal) }),
	test: (body: FetchInput<"automations.test">["body"], signal?: AbortSignal) =>
		apiRequest(automationsTest, { body, ...withSignal(signal) }),
	testTools: (body: FetchInput<"automations.testTools">["body"], signal?: AbortSignal) =>
		apiRequest(automationsTestTools, { body, ...withSignal(signal) }),
	delivery: (automation_run_id: string, signal?: AbortSignal) =>
		apiRequest(automationRunsDelivery, { path: { automation_run_id }, ...withSignal(signal) }),
	resolveApproval,
	cancelRun,
	answerWait,
}
