import { Command, Query, UiSchema } from "effect/ui"
import { Effect, Schema } from "effect"
import { artifactDetails, describeArtifactDatabase } from "../artifact-details-api.ts"
import { ApiError, apiRequest, checkfu, errorMessage } from "../api.ts"
import { ListCatalog } from "../pages/Catalog.ts"
import { CollectionError, collectionError } from "./Collection.ts"

export const ArtifactAccessLevel = Schema.Literals(["view", "read", "write"])
export const ArtifactPublicationVisibility = Schema.Literals(["public", "private"])
const ArtifactDataGrant = Schema.Record(Schema.String, Schema.Literals(["read", "add", "write"]))
const ArtifactCapabilities = Schema.Struct({
	database: Schema.optionalKey(
		Schema.Struct({
			collections: Schema.Record(
				Schema.String,
				Schema.Struct({ visitors: Schema.Literals(["none", "read", "add", "write"]) }),
			),
		}),
	),
})
const Id = Schema.Struct({ id: Schema.String })
export const ArtifactVersionKey = Schema.Struct({ ...Id.fields, version: Schema.Finite })
export const ArtifactFileKey = Schema.Struct({ ...ArtifactVersionKey.fields, path: Schema.String })
export const ArtifactFile = Schema.Struct({
	path: Schema.String,
	sha256: Schema.String,
	size: Schema.Finite,
	content_type: Schema.String,
})
const Publication = Schema.Struct({
	address: Schema.String,
	url: Schema.String,
	version: Schema.NullOr(Schema.Finite),
	access: ArtifactAccessLevel,
	grants: ArtifactDataGrant,
	visibility: Schema.optionalKey(ArtifactPublicationVisibility),
	published_at: Schema.String,
})
export const Artifact = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	version: Schema.Finite,
	capabilities: ArtifactCapabilities,
	file_count: Schema.Finite,
	total_bytes: Schema.Finite,
	files: Schema.Array(ArtifactFile),
	publication: Schema.NullOr(Publication),
	created_at: Schema.String,
	updated_at: Schema.String,
})
export type Artifact = typeof Artifact.Type
export const LinkReceipt = Schema.Struct({
	version: Schema.Finite,
	url: Schema.String,
	access: ArtifactAccessLevel,
	expires_at: Schema.String,
})
export const publicationCondition = ({ version, publication }: Artifact) => ({
	version,
	publication:
		publication === null
			? null
			: {
					address: publication.address,
					version: publication.version,
					access: publication.access,
					grants: publication.grants,
				},
})
const Condition = Schema.Struct({
	version: Schema.Finite,
	publication: Schema.NullOr(
		Publication.mapFields(({ url: _url, published_at: _at, ...fields }) => fields),
	),
})

export const PublicationRequest = UiSchema.TaggedEnum({
	Publish: {
		version: Schema.Union([Schema.Finite, Schema.Literal("latest")]),
		access: Schema.optionalKey(ArtifactAccessLevel),
		visibility: Schema.optionalKey(ArtifactPublicationVisibility),
		condition: Condition,
	},
	Unpublish: { address: Schema.String },
})
export type PublicationRequest = typeof PublicationRequest.Type
export const PublicationArgs = Schema.Struct({
	...Id.fields,
	request: PublicationRequest,
	key: Schema.String,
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
			capabilities: ArtifactCapabilities,
		}),
		error: CollectionError,
		staleTime: "1 minute",
		idleTimeToLive: 0,
	},
) {
	static readonly layer = this.toLayer(({ id, version }) =>
		Effect.tryPromise({
			try: (signal) =>
				apiRequest("artifacts.versions.retrieve", { path: { artifact_id: id, version }, signal }),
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
				apiRequest("artifacts.versions.file", {
					path: { artifact_id: id, version },
					query: { file: path },
					signal,
				}),
			catch: collectionError,
		}),
	)
}

export class GetArtifactDatabase extends Query.Service<GetArtifactDatabase>()(
	"dashboard/GetArtifactDatabase",
	{
		args: Id,
		success: Schema.Struct({ bytes: Schema.Finite, documents: Schema.Finite }),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: (signal) => describeArtifactDatabase(id, signal),
			catch: collectionError,
		}),
	)
}

const PublicationReport = Schema.Struct({
	error: Schema.NullOr(Schema.String),
	notice: Schema.String,
	conflict: Schema.Boolean,
})

export class GetPublicationReport extends Query.Service<GetPublicationReport>()(
	"dashboard/GetPublicationReport",
	{
		args: Id,
		success: PublicationReport,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(() =>
		Effect.succeed({ error: null, notice: "", conflict: false }),
	)
}

export class ChangePublication extends Command.Service<ChangePublication>()(
	"dashboard/ChangePublication",
	{
		args: PublicationArgs,
		success: Schema.Struct({
			id: Schema.String,
			report: PublicationReport,
			artifact: Schema.NullOr(Artifact),
		}),
		invalidates: ({ id }) => [GetArtifact.entry({ id }), ListCatalog],
		writes: ({ report, artifact }, { id }) => [
			GetPublicationReport.set({ id }, report),
			...(artifact === null ? [] : [GetArtifact.set({ id }, artifact)]),
		],
	},
) {
	static readonly layer = this.toLayer(({ id, request, key }) =>
		Effect.promise(async () => {
			try {
				const artifact =
					request._tag === "Unpublish"
						? await artifactDetails.unpublish(id, request.address, key)
						: await artifactDetails.publish(
								id,
								{
									version: request.version,
									...(request.access === undefined ? {} : { access: request.access }),
									...(request.visibility === undefined ? {} : { visibility: request.visibility }),
									if_current: request.condition,
								},
								key,
							)
				const notice =
					request._tag === "Publish" &&
					request.access !== undefined &&
					artifact.publication !== null &&
					(request.condition.publication === null ||
						request.condition.publication.address === artifact.publication.address)
						? request.condition.publication === null
							? "Artifact published."
							: "Public data access updated."
						: ""
				return { id, artifact, report: { error: null, notice, conflict: false } }
			} catch (error) {
				return {
					id,
					artifact: null,
					report: {
						error: errorMessage(error),
						notice: "",
						conflict: error instanceof ApiError && error.status === 409,
					},
				}
			}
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
