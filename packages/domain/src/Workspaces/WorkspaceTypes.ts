import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { DEFAULT_WORKSPACE_ID, WorkspaceId } from "./Workspace.id.ts"

export const StoredWorkspaceId = WorkspaceId.pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_WORKSPACE_ID)),
	Schema.withConstructorDefault(Effect.succeed(DEFAULT_WORKSPACE_ID)),
)
