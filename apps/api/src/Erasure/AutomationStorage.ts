import { WorkflowOutputs, automationRunId } from "@checkfu/domain/Automation"
import type { AutomationId } from "@checkfu/domain/Automation"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { AutomationClient } from "../Workflow/AutomationClient.ts"

export interface AutomationStorageErasure {
	readonly workspaceId: WorkspaceId
	readonly automationId: AutomationId
	readonly runIds?: ReadonlyArray<string>
}

export const makeAutomationStorageErasure = Effect.gen(function* () {
	const automations = yield* AutomationClient
	const outputs = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowOutputs))

	return Effect.fnUntraced(function* ({
		workspaceId,
		automationId,
		runIds,
	}: AutomationStorageErasure) {
		const autoStub = automations.forAutomation(automationId)
		const config = yield* autoStub.getConfig()
		if (config !== null && config.tenantId !== workspaceId) {
			return []
		}
		if (outputs !== undefined) {
			yield* outputs.eraseAutomation({ workspace_id: workspaceId, automation_id: automationId })
		}
		const details = yield* autoStub.getDetails()
		const targetRuns = new Set<string>(runIds ?? [])
		for (let run = 1; run <= details.runs_count; run += 1) {
			targetRuns.add(automationRunId(automationId, run))
		}
		const firings = yield* autoStub.listMcpEventFirings(undefined, 500)
		for (const firing of firings) {
			if (firing.run_id !== null) {
				targetRuns.add(firing.run_id)
			}
			yield* autoStub.redactMcpEventFiring(firing.firing_id)
			yield* autoStub.eraseMcpEventFiring(firing.firing_id)
		}
		for (const runId of targetRuns) {
			const runStub = automations.forRun(runId)
			const runMeta = yield* runStub.getRun()
			if (runMeta !== null && runMeta.tenantId !== workspaceId) {
				continue
			}
			yield* runStub.patchDetails({
				delivery_body: null,
				delivery_sealed: true,
				delivery_erased: true,
			})
			yield* runStub.erase()
		}
		yield* autoStub.resetStateValues()
		yield* autoStub.setSamplePin(null)
		yield* autoStub.discardDraft()
		yield* autoStub.eraseDecisionFeedback()
		return [...targetRuns]
	})
})
