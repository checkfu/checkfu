import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { DEFAULT_WORKSPACE_ID, WorkspaceId } from "./Workspace.id.ts"

export { DEFAULT_WORKSPACE_ID, WorkspaceId }

export {
	MAX_WORKSPACE_DESCRIPTION_LENGTH,
	MAX_WORKSPACE_ID_LENGTH,
	MAX_WORKSPACE_NAME_LENGTH,
	NonNegativeInt,
	WorkspaceDescription,
	WorkspaceName,
} from "@checkfu/sdk/Schemas"

export const DEFAULT_WORKSPACE_ID_VALUE = "ws_default" as const
export const DEFAULT_WORKSPACE_NAME = "Default" as const

export const StoredWorkspaceId = WorkspaceId.pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_WORKSPACE_ID)),
	Schema.withConstructorDefault(Effect.succeed(DEFAULT_WORKSPACE_ID)),
)
