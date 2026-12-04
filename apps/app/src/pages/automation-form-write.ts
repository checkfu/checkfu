import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import {
	attemptAutomationWrite,
	automationScopeChanged,
	scopedAutomationClient,
} from "../automation-write-scope.ts"
import { ApiError, checkfu, errorMessage, isAcceptedReceipt, isSignedOut } from "../api.ts"
import { changesOf, rebaseDraft, scheduledBody } from "../automation-draft.ts"
import { saveAutomationEdit } from "../automation-edit.ts"
import type { AutomationDraft } from "../automation-form-draft.ts"
import { draftOf } from "../automation-form-draft.ts"
import { showsChanges } from "../automation-receipt.ts"
import type { Automation, ScheduleSeed } from "../effect-ui/AutomationData.ts"
import { settled } from "../mutation-receipt.ts"
import type { Receipt } from "./automation-form-messages.ts"
import { Message } from "./automation-form-messages.ts"

export { AutomationRecovery } from "./AutomationRecovery.ts"

const writeFailed = (error: unknown, submitted: AutomationDraft, scope: string | null) =>
	isAcceptedReceipt(error)
		? Message.Accepted({
				receipt: {
					id: error.id,
					signedOut: isSignedOut(error.cause),
					scope,
					scopeChanged: automationScopeChanged(error.cause),
					submitted,
				},
			})
		: Message.Failed({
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
			const result = await client("automations.create", {
				body: eventDriven ? { ...body, schedule: null } : body,
				idempotencyKey: key,
				signal,
			})
			const saved = await settled(
				(automation_id) => client("automations.retrieve", { path: { automation_id }, signal }),
				result,
				(automation) => automation.id === result.id,
			)
			return Message.Saved({ id: saved.id })
		},
		{ keepScopeAfterSignOut: base !== null },
	)
	return outcome._tag === "Saved"
		? outcome.value
		: writeFailed(outcome.error, submitted, outcome.scope)
}

export const checkAutomationReceipt = async (
	receipt: typeof Receipt.Type,
	base: Automation | null,
	signal: AbortSignal,
) => {
	let visible = false
	let signedOut = false
	let scopeChanged = false
	try {
		const saved =
			receipt.scope === null
				? await checkfu.automations.retrieve(receipt.id, signal)
				: await scopedAutomationClient(receipt.scope)("automations.retrieve", {
						path: { automation_id: receipt.id },
						signal,
					})
		if (base === null) {
			visible = saved.id === receipt.id
		} else if (saved.revision > base.revision) {
			visible = showsChanges(saved, changesOf(draftOf(base), receipt.submitted))
		}
	} catch (error) {
		signedOut = isSignedOut(error)
		scopeChanged = automationScopeChanged(error)
	}
	return Message.Checked({ id: receipt.id, visible, signedOut, scopeChanged })
}
