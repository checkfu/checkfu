import { ApiError, apiRequest, checkfu } from "./api.ts"
import { attemptAutomationWrite } from "./automation-write-scope.ts"
export { automationScopeChanged } from "./automation-write-scope.ts"
import { settled } from "./mutation-receipt.ts"
import type { AutomationChange, AutomationRunAttempt } from "./pages/Automation.ts"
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
			const result = await (pausing
				? apiRequest("automations.pause", input)
				: apiRequest("automations.unpause", input))
			await settled(
				checkfu.automations.retrieve,
				result,
				(saved) => saved.status !== (pausing ? "active" : "paused"),
			)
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

export const automationChangeVisible = async (
	{ id, action, agentId, agentVersion, revision }: AutomationChange,
	signal: AbortSignal,
) => {
	const saved = await checkfu.automations.retrieve(id, signal)
	switch (action) {
		case "repin":
			return (
				saved.revision > revision &&
				saved.agent.id === agentId &&
				saved.agent.version === agentVersion
			)
		case "archive":
			return saved.status === "archived"
		case "pause":
			return saved.status !== "active"
		default:
			return saved.status !== "paused"
	}
}

export const runAutomation = (
	{ id, key, replay, scope }: AutomationRunAttempt,
	signal: AbortSignal,
) =>
	attemptAutomationWrite(
		scope,
		signal,
		async (client) => {
			const result =
				replay === undefined
					? await client("automations.run", {
							path: { automation_id: id },
							idempotencyKey: key,
							signal,
						})
					: await client("automationRuns.rerun", {
							path: { automation_run_id: replay.runId },
							query: { start: replay.start },
							idempotencyKey: key,
							signal,
						})
			if (result.automation_id !== id || !Number.isSafeInteger(result.run) || result.run < 1) {
				throw new Error("The Dashboard could not confirm the run receipt.")
			}
			return result
		},
		{ keepScopeAfterSignOut: true },
	)
