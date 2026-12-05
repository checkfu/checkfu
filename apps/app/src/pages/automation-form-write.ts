import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { attemptAutomationWrite, automationScopeChanged } from "../automation-write-scope.ts"
import { ApiError, errorMessage, isSignedOut } from "../api.ts"
import { rebaseDraft, scheduledBody } from "../automation-draft.ts"
import { saveAutomationEdit } from "../automation-edit.ts"
import type { AutomationDraft } from "../automation-form-draft.ts"
import { draftOf } from "../automation-form-draft.ts"
import type { Automation, ScheduleSeed } from "../effect-ui/AutomationData.ts"
import { Message } from "./automation-form-messages.ts"

export { AutomationRecovery } from "./AutomationRecovery.ts"

const writeFailed = (error: unknown, scope: string | null) =>
	Message.Failed({
		message: errorMessage(error),
		signedOut: isSignedOut(error),
		scope,
		scopeChanged: automationScopeChanged(error),
		missing:
			error instanceof ApiError &&
			(error.status === 404 || error.code === ERROR_CODES.automationMemoryStoreArchived),
	})

export const saveAutomation = async (
	{
		base,
		attempt: { submitted, key, scope, seed, eventDriven },
	}: {
		readonly base: Automation | null
		readonly attempt: {
			readonly submitted: AutomationDraft
			readonly key: string
			readonly scope: string | null
			readonly seed: typeof ScheduleSeed.Type | null
			readonly eventDriven: boolean
		}
	},
	signal: AbortSignal,
) => {
	const outcome = await attemptAutomationWrite(
		scope,
		signal,
		async (client) => {
			if (base !== null) {
				const review = await saveAutomationEdit(base, submitted, client, signal)
				return review === undefined
					? Message.Saved({ id: base.id })
					: Message.Review({
							latest: review.latest,
							draft: rebaseDraft(draftOf(base), submitted, draftOf(review.latest)),
							conflicts: review.conflicts,
						})
			}
			const body = scheduledBody(submitted, seed ?? undefined)
			const saved = await client("automations.create", {
				body: eventDriven ? { ...body, schedule: null } : body,
				idempotencyKey: key,
				signal,
			})
			return Message.Saved({ id: saved.id })
		},
		{ keepScopeAfterSignOut: base !== null },
	)
	return outcome._tag === "Saved" ? outcome.value : writeFailed(outcome.error, outcome.scope)
}
