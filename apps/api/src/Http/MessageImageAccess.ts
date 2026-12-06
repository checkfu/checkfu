import type { FileId } from "@checkfu/domain/File/File.id"
import type { SessionId } from "@checkfu/domain/Session/Session.id"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"

interface MessageImageAccessService {
	readonly canRead: (fileId: FileId) => Effect.Effect<boolean>
	readonly admitUpload: (sessionId: SessionId, fileId: FileId) => Effect.Effect<boolean>
}

/** Multi-tenant hosts scope existing files and claim new files before any bytes are written. */
export const MessageImageAccess = Context.Reference<MessageImageAccessService>(
	"@checkfu/api/MessageImageAccess",
	{
		defaultValue: () => ({
			canRead: () => Effect.succeed(true),
			admitUpload: () => Effect.succeed(true),
		}),
	},
)
