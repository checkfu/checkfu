import {
	Automation,
	AutomationSamplePin,
	AutomationSessionCursors,
	AutomationState,
	EraseAutomationDelivery,
	EraseAutomationSessionCursors,
	EraseAutomationState,
	SealAutomationSamplePin,
	SealAutomationSessionCursors,
	SealAutomationState,
	WorkflowOutputs,
	makeEraseAutomationDraft,
} from "@checkfu/domain/Automation"
import type { AutomationId } from "@checkfu/domain/Automation"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"

interface AutomationStorageErasure {
	readonly workspaceId: WorkspaceId
	readonly automationId: AutomationId
	readonly rewriteId: string
}

export const makeAutomationStorageErasure = Effect.gen(function* () {
	const automations = yield* Automation
	const states = yield* AutomationState
	const samplePins = yield* AutomationSamplePin
	const cursors = yield* AutomationSessionCursors
	const eraseDraft = yield* makeEraseAutomationDraft
	const outputs = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowOutputs))

	return Effect.fnUntraced(function* ({
		workspaceId,
		automationId,
		rewriteId,
	}: AutomationStorageErasure) {
		if (outputs !== undefined) {
			yield* outputs.eraseAutomation({ workspace_id: workspaceId, automation_id: automationId })
		}
		const { runs } = yield* automations.get(automationId)
		for (let run = 1; run <= runs; run += 1) {
			const delivery = yield* automations.rewrite(
				automationId,
				new EraseAutomationDelivery({ run }),
				{ rewriteId: `${rewriteId}/delivery/${run}` },
			)
			yield* automations.rewritten(delivery)
		}
		yield* states.send(new SealAutomationState({ automation_id: automationId }))
		const state = yield* states.rewrite(automationId, new EraseAutomationState(), { rewriteId })
		yield* states.rewritten(state)

		yield* cursors.send(new SealAutomationSessionCursors({ automation_id: automationId }))
		const cursor = yield* cursors.rewrite(automationId, new EraseAutomationSessionCursors(), {
			rewriteId,
		})
		yield* cursors.rewritten(cursor)
		yield* samplePins.send(new SealAutomationSamplePin({ automation_id: automationId }))

		yield* eraseDraft(automationId, rewriteId)
	})
})
