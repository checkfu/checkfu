import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { MachineCredentialBinding } from "./Workspace/MachineCredentials.ts"
import { SessionArtifactCalls } from "./Workspace/SessionArtifacts.ts"
import { SessionArtifactToolCalls } from "./Workspace/SessionArtifactTool.ts"
import { SessionMemoryCalls } from "./Workspace/SessionMemory.ts"
import {
	beginModelUsageInput,
	ModelUsageCalls,
	settleModelUsageInput,
} from "@checkfu/harnesses/usage"
import { ArtifactPublicationVisibility, SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import { OAuthApiCalls } from "./Connection/OAuthCalls.ts"
import { OAuthFailureReason } from "./Connection/OAuthRefreshOutcome.ts"
import { McpPreview, McpPreviewRequest } from "./Connection/McpPreview.ts"
import {
	CatalogCredentialPreview,
	CatalogCredentialRequest,
} from "./Connection/CatalogCredentialPreview.ts"
import { OpenApiPreview } from "./OpenApi/Preview.ts"
import { SessionAutomationMcpReply } from "./Workflow/SessionAutomationConnector.ts"

export class ArtifactVersionNotReady extends Schema.TaggedError<
	ArtifactVersionNotReady,
	{ readonly brand: unique symbol }
>()("ArtifactVersionNotReady", { artifactId: Schema.String, version: Schema.Int }) {}

export const ResolvedPublication = Schema.Struct({
	artifact_id: Schema.String,
	manifest: Schema.String,
	visibility: Schema.optionalKey(ArtifactPublicationVisibility),
	workspace_id: Schema.optionalKey(WorkspaceId),
})
export type ResolvedPublication = typeof ResolvedPublication.Type

export const DataAddress = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("link"), token: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("publication"), address: Schema.String }),
])
export type DataAddress = typeof DataAddress.Type

export const DataCall = Schema.Struct({
	operation: Schema.Literals(["list", "get", "add", "put", "delete"]),
	collection: Schema.String,
	id: Schema.String,
	body: Schema.String,
	page: Schema.String,
	limit: Schema.String,
	idempotency_key: Schema.String,
	caller: Schema.String,
})
export type DataCall = typeof DataCall.Type

export const DataReply = Schema.Struct({ status: Schema.Int, body: Schema.String })
export type DataReply = typeof DataReply.Type

export const CredentialAccess = Schema.Literals(["held", "empty", "ended"])
export type CredentialAccess = typeof CredentialAccess.Type

export const ApiCalls = {
	beginModelUsage: {
		...ModelUsageCalls.beginModelUsage,
		args: Schema.Tuple([Schema.Struct({ ...beginModelUsageInput, session_id: SessionId })]),
	},
	settleModelUsage: {
		...ModelUsageCalls.settleModelUsage,
		args: Schema.Tuple([Schema.Struct({ ...settleModelUsageInput, session_id: SessionId })]),
	},
	...OAuthApiCalls,
	previewMcpTools: { args: Schema.Tuple([McpPreviewRequest]), result: McpPreview },
	previewOpenApi: { args: Schema.Tuple([Schema.JsonObject]), result: OpenApiPreview },
	checkCatalogCredential: {
		args: Schema.Tuple([CatalogCredentialRequest]),
		result: CatalogCredentialPreview,
	},
	credentialAccess: {
		args: Schema.Tuple([Schema.String, Schema.String]),
		result: CredentialAccess,
	},
	credentialReconnectRequired: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.Int, OAuthFailureReason]),
		result: Schema.Boolean,
	},
	machineCredentials: {
		args: Schema.Tuple([Schema.String]),
		result: Schema.Array(MachineCredentialBinding),
	},
	resolveArtifactVersion: {
		args: Schema.Tuple([Schema.String, Schema.Int]),
		result: Schema.NullOr(Schema.String),
		error: ArtifactVersionNotReady,
	},
	resolvePublication: {
		args: Schema.Tuple([Schema.String]),
		result: Schema.NullOr(ResolvedPublication),
		error: ArtifactVersionNotReady,
	},
	authorizePublicationAccess: {
		args: Schema.Tuple([Schema.String, WorkspaceId]),
		result: Schema.Boolean,
	},
	artifactData: {
		args: Schema.Tuple([DataAddress, DataCall]),
		result: DataReply,
		error: ArtifactVersionNotReady,
	},
	storeWorkBody: {
		args: Schema.Tuple([Schema.Uint8Array]),
		result: Schema.NullOr(Schema.String),
	},
	takeWorkBody: {
		args: Schema.Tuple([Schema.String]),
		result: Schema.NullOr(Schema.Uint8Array),
	},
	dropWorkBody: { args: Schema.Tuple([Schema.String]), result: Schema.Void },
	sessionAutomationMcp: {
		args: Schema.Tuple([Schema.String, Schema.Int, Schema.String]),
		result: SessionAutomationMcpReply,
	},
	...SessionMemoryCalls,
	...SessionArtifactCalls,
	...SessionArtifactToolCalls,
} as const

type Calls = typeof ApiCalls

type ErrorOf<Call> = Call extends { readonly error: { readonly Type: infer Failure } }
	? Failure
	: never

export type ApiShape = {
	readonly [Method in keyof Calls]: (
		...args: Calls[Method]["args"]["Type"]
	) => Effect.Effect<Calls[Method]["result"]["Type"], ErrorOf<Calls[Method]>>
}

export class ApiWorker extends Cloudflare.Worker<ApiWorker, ApiShape>()("ApiWorker") {}

export type ApiCaller = "harness" | "content" | "app"

export const bindApiAs = <R>(caller: ApiCaller, api: Effect.Effect<Cloudflare.Worker, never, R>) =>
	Effect.gen(function* () {
		const self = yield* Cloudflare.Worker
		const worker = yield* api
		yield* self.bind`${worker}`({
			bindings: [
				{ type: "service", name: worker.LogicalId, service: worker.workerName, props: { caller } },
			],
		})
		return Cloudflare.Workers.makeRpcStub<ApiShape>(
			Effect.map(Cloudflare.Workers.WorkerEnvironment, Struct.get(worker.LogicalId)),
		)
	})

export const calledBy =
	(allowed: ApiCaller) =>
	<A, E, R>(call: Effect.Effect<A, E, R>) =>
		Effect.flatMap(Cloudflare.WorkerExecutionContext, (ctx) =>
			Effect.flatMap(ctx.props, ({ caller }) =>
				caller === allowed
					? call
					: Effect.die(new Error(`Only the ${allowed} Worker may make this call.`)),
			),
		)
