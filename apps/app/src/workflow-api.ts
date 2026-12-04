import type { FetchInput } from "@checkfu/sdk/fetch"
import { apiRequest, withSignal } from "./api.ts"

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
	resolveApproval: (
		automation_run_id: string,
		node: string,
		resolution: "approved" | "declined",
		visit?: number,
	) =>
		apiRequest("automationRuns.resolveApproval", {
			path: { automation_run_id },
			body: { node, resolution, ...(visit === undefined ? {} : { visit }) },
		}),
	cancelRun: (automation_run_id: string, node?: string, visit?: number) =>
		apiRequest("automationRuns.cancel", { path: { automation_run_id }, query: { node, visit } }),
}
