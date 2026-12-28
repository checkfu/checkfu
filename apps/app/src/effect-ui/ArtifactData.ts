import { artifactsVersionsFile, artifactsVersionsRetrieve } from "@checkfu/sdk/fetch"
import { Command, Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { apiRequest, checkfu } from "../api.ts"
import { CollectionError, collectionError } from "./Collection.ts"

const Id = Schema.Struct({ id: Schema.String })
export const ArtifactVersionKey = Schema.Struct({ ...Id.fields, version: Schema.Finite })
export const ArtifactFileKey = Schema.Struct({ ...ArtifactVersionKey.fields, path: Schema.String })
export const ArtifactFile = Schema.Struct({
	path: Schema.String,
	sha256: Schema.String,
	size: Schema.Finite,
	content_type: Schema.String,
})
export const Artifact = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	version: Schema.Finite,
	file_count: Schema.Finite,
	total_bytes: Schema.Finite,
	files: Schema.Array(ArtifactFile),
	created_at: Schema.String,
	updated_at: Schema.String,
})

export class GetArtifact extends Query.Service<GetArtifact>()("dashboard/GetArtifact", {
	args: Id,
	success: Artifact,
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.artifacts.retrieve(id, signal),
			catch: collectionError,
		}),
	)
}

export class GetArtifactVersion extends Query.Service<GetArtifactVersion>()(
	"dashboard/GetArtifactVersion",
	{
		args: ArtifactVersionKey,
		success: Schema.Struct({
			files: Artifact.fields.files,
			file_count: Artifact.fields.file_count,
			total_bytes: Artifact.fields.total_bytes,
		}),
		error: CollectionError,
		staleTime: "1 minute",
		idleTimeToLive: 0,
	},
) {
	static readonly layer = this.toLayer(({ id, version }) =>
		Effect.tryPromise({
			try: (signal) =>
				apiRequest(artifactsVersionsRetrieve, { path: { artifact_id: id, version }, signal }),
			catch: collectionError,
		}),
	)
}

export class GetArtifactFile extends Query.Service<GetArtifactFile>()("dashboard/GetArtifactFile", {
	args: ArtifactFileKey,
	success: Schema.Struct({
		...ArtifactFile.fields,
		encoding: Schema.Literals(["utf8", "base64"]),
		content: Schema.String,
	}),
	error: CollectionError,
	staleTime: "1 minute",
	idleTimeToLive: 0,
}) {
	static readonly layer = this.toLayer(({ id, version, path }) =>
		Effect.tryPromise({
			try: (signal) =>
				apiRequest(artifactsVersionsFile, {
					path: { artifact_id: id, version },
					query: { file: path },
					signal,
				}),
			catch: collectionError,
		}),
	)
}

export class RefreshArtifact extends Command.Service<RefreshArtifact>()(
	"dashboard/RefreshArtifact",
	{
		args: Id,
		invalidates: (args) => [GetArtifact.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReadSource extends Query.Service<ReadSource>()("dashboard/Artifact/ReadSource", {
	args: Id.fields,
	success: Schema.Struct({ id: Schema.String, filename: Schema.String, size: Schema.Int }),
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.files.retrieve(id, signal),
			catch: collectionError,
		}),
	)
}
export class ReloadSource extends Command.Service<ReloadSource>()(
	"dashboard/Artifact/ReloadSource",
	{
		args: Id.fields,
		invalidates: (args) => [ReadSource.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
