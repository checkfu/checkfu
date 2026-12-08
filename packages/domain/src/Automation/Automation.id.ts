import {
	AutomationId as PublicAutomationId,
	MAX_AUTOMATION_ID_LENGTH,
	WorkflowSessionLink as PublicWorkflowSessionLink,
} from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { SessionId } from "../Session/Session.id.ts"

export const AutomationId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_AUTOMATION_ID_LENGTH),
).pipe(Schema.brand("AutomationId"))
export type AutomationId = typeof AutomationId.Type

export const WorkflowSessionLink = Schema.Struct({
	...PublicWorkflowSessionLink.fields,
	automation_id: AutomationId,
})

export const automationRunId = (automationId: string, run: number): string =>
	`arun_${automationId}_${run}`

export const inlineWorkflowRunId = (sha256: string) => `wfbranch_${sha256}`

export const isInlineWorkflowRunId = (runId: string) => /^wfbranch_[0-9a-f]{64}$/u.test(runId)

export interface AutomationRunPosition {
	readonly id: AutomationId
	readonly run: number
}

export const automationRunPosition = (raw: string): AutomationRunPosition | undefined => {
	const separator = raw.lastIndexOf("_")
	const id = Schema.decodeOption(PublicAutomationId)(raw.slice("arun_".length, separator))
	const run = Number(raw.slice(separator + 1))
	return Option.isSome(id) &&
		Number.isSafeInteger(run) &&
		run > 0 &&
		automationRunId(id.value, run) === raw
		? { id: id.value, run }
		: undefined
}

export const sessionIdOfNextRun = (automation_id: AutomationId, runs: number): SessionId =>
	SessionId.make(`sess_${automation_id}_${runs + 1}`)
