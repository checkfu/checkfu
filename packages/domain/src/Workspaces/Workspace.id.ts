import { DEFAULT_WORKSPACE_ID, MAX_WORKSPACE_ID_LENGTH } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export { DEFAULT_WORKSPACE_ID }

export const WorkspaceId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_WORKSPACE_ID_LENGTH),
).pipe(Schema.brand("WorkspaceId"))
export type WorkspaceId = typeof WorkspaceId.Type
