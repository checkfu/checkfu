import { AutomationId } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { SessionId } from "../Session/Session.id.ts"

export { AutomationId }

export const automationRunId = (automationId: string, run: number): string =>
	`arun_${automationId}_${run}`

export interface AutomationRunPosition {
	readonly id: AutomationId
	readonly run: number
}

export const automationRunPosition = (raw: string): AutomationRunPosition | undefined => {
	const separator = raw.lastIndexOf("_")
	const id = Schema.decodeOption(AutomationId)(raw.slice("arun_".length, separator))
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
