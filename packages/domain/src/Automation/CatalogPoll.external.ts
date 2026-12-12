import type { AutomationCatalogPolling, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type { AutomationPollCursor, CatalogPollPage } from "./Polling.ts"

export const CatalogPollFailed = Schema.TaggedStruct("CatalogPollFailed", {})
export type CatalogPollFailed = typeof CatalogPollFailed.Type

export interface CatalogPollService {
	readonly read: (args: {
		readonly call_id: string
		readonly workspace_id: WorkspaceId
		readonly polling: typeof AutomationCatalogPolling.Type
		readonly cursor: typeof AutomationPollCursor.Type | null
		readonly at: number
	}) => Effect.Effect<{ readonly page: typeof CatalogPollPage.Type }, CatalogPollFailed>
}

export class CatalogPoll extends Context.Service<CatalogPoll, CatalogPollService>()(
	"@checkfu/domain/CatalogPoll",
) {
	static readonly toLayer = <E, R>(impl: Effect.Effect<CatalogPollService, E, R>) =>
		Layer.effect(CatalogPoll, impl)
}
