import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type { SessionId } from "../Session/Session.id.ts"
import type { AutomationId } from "./Automation.id.ts"

export interface SessionAutomationOwner {
	readonly automationId: AutomationId
	readonly sessionId: SessionId
	readonly workspaceId: string
	readonly name: string
}

export type ConfirmSessionAutomationOwner = (
	owner: SessionAutomationOwner,
) => Effect.Effect<"confirmed" | "ended" | "unavailable">

export interface SessionAutomationCustodyService {
	readonly confirm: ConfirmSessionAutomationOwner
	readonly close: (owner: Omit<SessionAutomationOwner, "name">) => Effect.Effect<void>
}

/** A host with an ownership index registers an admitted child and fences or releases an archived one. */
export const SessionAutomationCustody = Context.Reference<SessionAutomationCustodyService | null>(
	"@checkfu/domain/SessionAutomationCustody",
	{ defaultValue: () => null },
)
