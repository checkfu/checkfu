import { automationWrites } from "../resource-writes-api.ts"
import { ApiError, checkfu, errorMessage, isAcceptedReceipt, isSignedOut } from "../api.ts"
import { changesOf, rebaseDraft, scheduledBody } from "../automation-draft.ts"
import { saveAutomationEdit } from "../automation-edit.ts"
import type { AutomationDraft } from "../automation-form-draft.ts"
import { draftOf } from "../automation-form-draft.ts"
import { showsChanges } from "../automation-receipt.ts"
import type { Automation, ScheduleSeed } from "../effect-ui/AutomationData.ts"
import type { Receipt } from "./automation-form-messages.ts"
import { Message } from "./automation-form-messages.ts"

export const saveAutomation = async ({
	base,
	seed,
	attempt: { submitted, key },
	eventDriven,
}: {
	readonly base: Automation | null
	readonly seed: typeof ScheduleSeed.Type | null
	readonly attempt: { readonly submitted: AutomationDraft; readonly key: string }
	readonly eventDriven: boolean
}) => {
	try {
		if (base === null) {
			const body = scheduledBody(submitted, seed ?? undefined)
			const automation = await automationWrites.create(
				eventDriven ? { ...body, schedule: null } : body,
				key,
			)
			return Message.Saved({ id: automation.id })
		}
		const review = await saveAutomationEdit(base, submitted)
		return review === undefined
			? Message.Saved({ id: base.id })
			: Message.Review({
					latest: review.latest,
					draft: rebaseDraft(draftOf(base), submitted, draftOf(review.latest)),
					conflicts: review.conflicts,
				})
	} catch (error) {
		if (isAcceptedReceipt(error)) {
			return Message.Accepted({
				receipt: { id: error.id, signedOut: isSignedOut(error.cause), submitted },
			})
		}
		return Message.Failed({
			message: errorMessage(error),
			signedOut: isSignedOut(error),
			code: error instanceof ApiError ? (error.code ?? null) : null,
			missing: error instanceof ApiError && error.status === 404,
		})
	}
}

export const checkAutomationReceipt = async (
	receipt: typeof Receipt.Type,
	base: Automation | null,
	signal: AbortSignal,
) => {
	let visible = false
	let signedOut = false
	try {
		const saved = await checkfu.automations.retrieve(receipt.id, signal)
		if (base === null) {
			visible = true
		} else if (saved.revision > base.revision) {
			visible = showsChanges(saved, changesOf(draftOf(base), receipt.submitted))
		}
	} catch (error) {
		signedOut = isSignedOut(error)
	}
	return Message.Checked({ id: receipt.id, visible, signedOut })
}
