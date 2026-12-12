import type { FileId } from "@checkfu/domain/File"
import { SessionId } from "@checkfu/domain/Session"
import * as DateTime from "effect/DateTime"

export interface FileResourceState {
	readonly filename: string
	readonly content_type: string
	readonly size: number
	readonly sha256: string
	readonly origin_session_id: string
	readonly origin_turn: number
	readonly origin_path: string
	readonly created_at: number
	readonly expires_in_seconds: number
}

export const fileResource = (id: FileId, state: FileResourceState) => ({
	id,
	type: "file" as const,
	filename: state.filename,
	content_type: state.content_type,
	mime_type: state.content_type,
	size: state.size,
	size_bytes: state.size,
	sha256: state.sha256,
	origin:
		state.origin_turn === 0
			? { type: "upload" as const }
			: {
					type: "session" as const,
					session_id: SessionId.make(state.origin_session_id),
					turn: state.origin_turn,
					path: state.origin_path,
				},
	created_at: DateTime.makeUnsafe(state.created_at),
	expires_at:
		state.expires_in_seconds === 0
			? null
			: DateTime.makeUnsafe(state.created_at + state.expires_in_seconds * 1000),
})
