import * as Domain from "@alchemy.run/domain"
import { AutomationCatalogPolling, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { AutomationPollCursor, CatalogPollPage } from "./Polling.ts"

export const CatalogPollFailed = Schema.TaggedStruct("CatalogPollFailed", {})

export class CatalogPoll extends Domain.ExternalSystem("CatalogPoll", {
	read: {
		args: {
			call_id: Schema.String,
			workspace_id: WorkspaceId,
			polling: AutomationCatalogPolling,
			cursor: Schema.NullOr(AutomationPollCursor),
			at: Schema.Int,
		},
		success: { page: CatalogPollPage },
		error: [CatalogPollFailed],
	},
}) {}
