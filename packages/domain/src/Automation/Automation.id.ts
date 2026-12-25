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

/** Every message a workflow's step sends has an id that starts so. */
export const WORKFLOW_MESSAGE_PREFIX = "workflow-"

/** The run whose step sent this message: a step's message names its run, or the Session of its run. */
export const runOfWorkflowMessage = (eventId: string): string | undefined => {
	const found =
		/^workflow-(?:message|revision)\/(?:sess_|arun_)?(?:(auto_[^/_]+_\d+)|(wfbranch_[^/_]+))/u.exec(
			eventId,
		)
	return found?.[2] ?? (found?.[1] === undefined ? undefined : `arun_${found[1]}`)
}

export const sessionIdOfNextRun = (automation_id: AutomationId, runs: number): SessionId =>
	SessionId.make(`sess_${automation_id}_${runs + 1}`)
