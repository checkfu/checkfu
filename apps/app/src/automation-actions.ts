import {
	automationRunsRerun,
	automationsPause,
	automationsRun,
	automationsRunWithInput,
	automationsUnpause,
} from "@checkfu/sdk/fetch"
import { ApiError, apiRequest } from "./api.ts"
import { attemptAutomationWrite } from "./automation-write-scope.ts"
export { automationScopeChanged } from "./automation-write-scope.ts"
import type { AutomationChange } from "./pages/Automation.ts"
import type { AutomationRunAttempt } from "./pages/AutomationRunAttempt.ts"
import { automationWrites } from "./resource-writes-api.ts"

export const applyAutomationChange = async ({
	action,
	id,
	revision,
	agentId,
	agentVersion,
}: AutomationChange) => {
	switch (action) {
		case "pause":
		case "resume": {
			const pausing = action === "pause"
			const input = { path: { automation_id: id } }
			await (pausing ? apiRequest(automationsPause, input) : apiRequest(automationsUnpause, input))
			break
		}
		case "archive":
			try {
				await automationWrites.archive(id, revision)
			} catch (error) {
				if (error instanceof ApiError && error.status === 409) {
					throw new Error("This Automation changed. Review the latest revision before archiving.", {
						cause: error,
					})
				}
				throw error
			}
			break
		case "repin":
			if (agentVersion !== null) {
				await automationWrites.update(id, {
					revision,
					agent: { type: "agent", id: agentId, version: agentVersion },
				})
			}
			break
	}
}

export const runAutomation = (
	{ id, input, key, replay, scope }: AutomationRunAttempt,
	signal: AbortSignal,
) =>
	attemptAutomationWrite(
		scope,
		signal,
		async (client) => {
			const request = { path: { automation_id: id }, idempotencyKey: key, signal }
			const result =
				replay !== undefined
					? await client(automationRunsRerun, {
							path: { automation_run_id: replay.runId },
							query: { start: replay.start },
							idempotencyKey: key,
							signal,
						})
					: input === undefined
						? await client(automationsRun, request)
						: await client(automationsRunWithInput, { ...request, body: { input } })
			if (result.automation_id !== id || !Number.isSafeInteger(result.run) || result.run < 1) {
				throw new Error("The Dashboard could not confirm the run receipt.")
			}
			return result
		},
		{ keepScopeAfterSignOut: true },
	)
