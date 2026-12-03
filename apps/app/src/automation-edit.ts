import { automationWrites, requireAutomationRevision } from "./resource-writes-api.ts"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { ApiError, checkfu } from "./api.ts"
import { changesOf, conflictsOf, draftOf, rebaseDraft } from "./automation-draft.ts"
import type { AutomationDraft } from "./automation-draft.ts"

const pause = () =>
	new Promise((resolve) => {
		setTimeout(resolve, 250)
	})

export interface AutomationEditReview {
	readonly latest: JsonAutomation
	readonly conflicts: ReadonlyArray<ReturnType<typeof conflictsOf>[number]>
}

const refreshAutomationAfterConflict = async (current: JsonAutomation, error: ApiError) => {
	for (let attempt = 0; attempt <= 2; attempt++) {
		const latest = await checkfu.automations.retrieve(current.id)
		if (latest.status === "archived") {
			break
		}
		if (requireAutomationRevision(latest.revision) > current.revision) {
			return latest
		}
		if (attempt < 2) {
			await pause()
		}
	}
	throw error
}

export const saveAutomationEdit = async (
	base: JsonAutomation,
	draft: AutomationDraft,
): Promise<AutomationEditReview | undefined> => {
	const opened = draftOf(base)
	let changes = changesOf(opened, draft)
	if (Object.keys(changes).length === 0) {
		return undefined
	}
	let current = base
	for (let attempt = 0; ; attempt++) {
		try {
			await automationWrites.update(base.id, { ...changes, revision: current.revision })
			return undefined
		} catch (error) {
			if (!(error instanceof ApiError) || error.status !== 409) {
				throw error
			}
			const latest = await refreshAutomationAfterConflict(current, error)
			const saved = draftOf(latest)
			changes = changesOf(saved, rebaseDraft(opened, draft, saved))
			if (Object.keys(changes).length === 0) {
				return undefined
			}
			const conflicts = conflictsOf(base, latest, changes)
			if (conflicts.length > 0 || attempt === 1) {
				return { latest, conflicts }
			}
			current = latest
		}
	}
}
