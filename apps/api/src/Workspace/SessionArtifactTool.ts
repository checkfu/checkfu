import { ArtifactPath } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { SESSION_OUTPUTS_PATH } from "./SessionOutputs.ts"

export const MAX_TOOL_ARTIFACT_FILES = 256
export const MAX_TOOL_ARTIFACT_FILE_BYTES = 8 * 1024 * 1024
export const MAX_TOOL_ARTIFACT_TOTAL_BYTES = 64 * 1024 * 1024

const Session = Schema.String
const Turn = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

const Refused = Schema.Struct({ ok: Schema.Literal(false), message: Schema.String })

export const SavedSessionFile = Schema.Union([
	Schema.Struct({ ok: Schema.Literal(true), file_id: Schema.String }),
	Refused,
])
export type SavedSessionFile = typeof SavedSessionFile.Type

const CheckedSessionArtifactSource = Schema.Union([
	Schema.Struct({ ok: Schema.Literal(true) }),
	Refused,
])
export type CheckedSessionArtifactSource = typeof CheckedSessionArtifactSource.Type

const CheckedSessionArtifactUpdate = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		changed: Schema.Array(Schema.String),
		outdated: Schema.Array(Schema.String),
	}),
	Refused,
])
export type CheckedSessionArtifactUpdate = typeof CheckedSessionArtifactUpdate.Type

const isArtifactPath = Schema.is(ArtifactPath)

export const isArtifactCaptureDirectory = (directory: string): boolean =>
	isArtifactPath(directory.slice(1)) &&
	["/workspace", SESSION_OUTPUTS_PATH].some(
		(root) => directory === root || directory.startsWith(`${root}/`),
	)

const ArtifactCapturePath = Schema.Struct({ directory: Schema.String, path: Schema.String })
export type ArtifactCapturePath = typeof ArtifactCapturePath.Type

const SessionArtifactEntry = Schema.Struct({ path: Schema.String, file_id: Schema.String })

const SessionArtifactContent = Schema.Struct({
	path: Schema.String,
	sha256: Schema.String,
	size: Schema.Int,
})
export type SessionArtifactContent = typeof SessionArtifactContent.Type

const RemovedPaths = Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_TOOL_ARTIFACT_FILES))

export const SavedSessionArtifact = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		artifact_id: Schema.String,
		version: Schema.Int,
		file_count: Schema.Int,
		changed: Schema.Boolean,
	}),
	Refused,
])
export type SavedSessionArtifact = typeof SavedSessionArtifact.Type

export const SessionArtifactToolCalls = {
	sessionArtifactSourceCheck: {
		args: Schema.Tuple([
			Session,
			Turn,
			Schema.String,
			Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_TOOL_ARTIFACT_FILES)),
		]),
		result: CheckedSessionArtifactSource,
	},
	sessionFileSave: {
		args: Schema.Tuple([Session, Turn, ArtifactCapturePath, Schema.Uint8Array]),
		result: SavedSessionFile,
	},
	sessionArtifactSave: {
		args: Schema.Tuple([
			Session,
			Turn,
			Schema.String,
			Schema.Array(SessionArtifactEntry),
			Schema.String,
		]),
		result: SavedSessionArtifact,
	},
	sessionArtifactUpdateCheck: {
		args: Schema.Tuple([
			Session,
			Turn,
			Schema.String,
			Schema.Array(SessionArtifactContent).check(Schema.isMaxLength(MAX_TOOL_ARTIFACT_FILES)),
			RemovedPaths,
		]),
		result: CheckedSessionArtifactUpdate,
	},
	sessionArtifactUpdate: {
		args: Schema.Tuple([
			Session,
			Turn,
			Schema.String,
			Schema.Array(SessionArtifactEntry).check(Schema.isMaxLength(MAX_TOOL_ARTIFACT_FILES)),
			RemovedPaths,
		]),
		result: SavedSessionArtifact,
	},
}
