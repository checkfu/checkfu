import { apiRequest, checkfu, newIdempotencyKey } from "./api.ts"
import { settled } from "./mutation-receipt.ts"
import type { AutomationChange } from "./pages/Automation.ts"
import { automationWrites } from "./resource-writes-api.ts"

export const applyAutomationChange = async (
	{ action, id, revision, agentId, agentVersion, key }: AutomationChange,
	storageKey: string,
) => {
	switch (action) {
		case "run": {
			const runKey = key ?? newIdempotencyKey()
			try {
				sessionStorage.setItem(storageKey, runKey)
			} catch {
				/* The open page can still retry using its in-memory key. */
			}
			const result = await apiRequest("automations.run", {
				path: { automation_id: id },
				idempotencyKey: runKey,
			})
			try {
				if (sessionStorage.getItem(storageKey) === runKey) {
					sessionStorage.removeItem(storageKey)
				}
			} catch {
				/* The acknowledged run can still be shown. */
			}
			return result.run
		}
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
			await automationWrites.archive(id, revision)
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
