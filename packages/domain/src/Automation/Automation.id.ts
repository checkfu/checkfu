import { MAX_AUTOMATION_ID_LENGTH } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { SessionId } from "../Session/Session.id.ts"

export const AutomationId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_AUTOMATION_ID_LENGTH),
).pipe(Schema.brand("AutomationId"))
export type AutomationId = typeof AutomationId.Type

export const automationRunId = (automationId: string, run: number): string =>
	`arun_${automationId}_${run}`

export const sessionIdOfNextRun = (automation_id: AutomationId, runs: number): SessionId =>
	SessionId.make(`sess_${automation_id}_${runs + 1}`)
