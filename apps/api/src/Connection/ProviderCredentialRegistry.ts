import { CATALOG_PROVIDERS, chatCompletionsRoute } from "@checkfu/pi/catalog-providers"
import type { Judgment } from "@checkfu/domain/Automation"
import {
	CredentialDisplayName,
	CredentialSecret,
	ProviderCredential,
	ProviderCredentialId,
	ProviderCredentialProvider,
	ProviderWireFormat,
	ResourceMetadata,
	ResourceMetadataPatch,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { runtimeCall } from "../RuntimeCall.ts"

export const PROVIDER_CREDENTIAL_REGISTRY = "model-provider-credentials"
export const MODEL_PROVIDER_HEADER = "x-checkfu-model-provider"
export const SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone"
export const SYSTEM_ONE_ATTEMPT_TIMEOUT_MS = 10_000

/** The one address a workspace's key for a provider outside the deployment's own may be sent to. */
export const StoredProviderDefinition = Schema.Struct({
	source: Schema.Literals(["indexed", "custom"]),
	base_url: Schema.String,
	format: ProviderWireFormat,
	header: Schema.String,
	value: Schema.String,
})
export type StoredProviderDefinition = typeof StoredProviderDefinition.Type

/** The model IDs a saved provider's own model list returned when its key was checked, and when. */
export const StoredModelList = Schema.Struct({
	ids: Schema.Array(Schema.String),
	read_at: Schema.String,
})
export type StoredModelList = typeof StoredModelList.Type

export const ProviderCredentialCalls = {
	listProviderCredentials: {
		args: Schema.Tuple([Schema.NullOr(Schema.String), Schema.Int, Schema.optionalKey(WorkspaceId)]),
		result: Schema.Struct({
			data: Schema.Array(ProviderCredential),
			next_page: Schema.NullOr(Schema.String),
		}),
	},
	getProviderCredential: {
		args: Schema.Tuple([ProviderCredentialId, Schema.optionalKey(WorkspaceId)]),
		result: Schema.NullOr(ProviderCredential),
	},
	createProviderCredential: {
		args: Schema.Tuple([
			ProviderCredentialId,
			ProviderCredentialProvider,
			CredentialDisplayName,
			ResourceMetadata,
			CredentialSecret.value,
			Schema.NullOr(Schema.String),
			Schema.NullOr(StoredProviderDefinition),
			Schema.optionalKey(WorkspaceId),
		]),
		result: Schema.Union([Schema.NullOr(ProviderCredential), Schema.Literal("key_refused")]),
	},
	updateProviderCredential: {
		args: Schema.Tuple([
			ProviderCredentialId,
			Schema.Struct({
				display_name: Schema.optionalKey(CredentialDisplayName),
				metadata: Schema.optionalKey(Schema.NullOr(ResourceMetadataPatch)),
				secret: Schema.optionalKey(CredentialSecret.value),
			}),
			Schema.optionalKey(WorkspaceId),
		]),
		result: Schema.Union([
			Schema.Struct({ status: Schema.Literal("updated"), credential: ProviderCredential }),
			Schema.Struct({ status: Schema.Literals(["missing", "metadata_limit", "key_refused"]) }),
		]),
	},
	listProviderModels: {
		args: Schema.Tuple([Schema.optionalKey(WorkspaceId)]),
		result: Schema.Array(
			Schema.Struct({ provider: ProviderCredentialProvider, ids: Schema.Array(Schema.String) }),
		),
	},
	deleteProviderCredential: {
		args: Schema.Tuple([ProviderCredentialId, Schema.optionalKey(WorkspaceId)]),
		result: Schema.Boolean,
	},
	/** Erases up to so many of a workspace's credentials, deleted ones too, and answers how many went. */
	eraseProviderCredentials: {
		args: Schema.Tuple([WorkspaceId, Schema.Int]),
		result: Schema.Int,
	},
	dispatchJudgment: {
		args: Schema.Tuple([ProviderCredentialId, Schema.String]),
		result: Schema.Struct({ status: Schema.Int, text: Schema.String }),
	},
} as const
type Calls = typeof ProviderCredentialCalls
export type ProviderCredentialAdminCalls = {
	readonly [Method in keyof Calls]: (
		...args: Calls[Method]["args"]["Type"]
	) => Effect.Effect<Calls[Method]["result"]["Type"]>
}

/**
 * Whether a workflow model step can run on a credential. The step sends one Chat Completions
 * request, so its provider must serve that format at the address the key is sent to.
 */
export const runsWorkflowModel = ({
	provider,
	format,
}: Pick<ProviderCredential, "provider" | "format">): boolean =>
	format === null
		? chatCompletionsRoute(CATALOG_PROVIDERS.get(provider)) !== undefined
		: format === "openai-completions"

export type StoredJudgmentScope = Pick<
	Parameters<typeof Judgment.Service.askMany>[0],
	"automation_id" | "run"
>
/** The registry as the API calls it: a call that does not reach the agent runtime answers 503. */
export const reachRegistry = (
	calls: ProviderCredentialAdminCalls,
): ProviderCredentialAdminCalls => ({
	listProviderCredentials: (...args) =>
		runtimeCall("listProviderCredentials", calls.listProviderCredentials(...args)),
	getProviderCredential: (...args) =>
		runtimeCall("getProviderCredential", calls.getProviderCredential(...args)),
	createProviderCredential: (...args) =>
		runtimeCall("createProviderCredential", calls.createProviderCredential(...args)),
	updateProviderCredential: (...args) =>
		runtimeCall("updateProviderCredential", calls.updateProviderCredential(...args)),
	listProviderModels: (...args) =>
		runtimeCall("listProviderModels", calls.listProviderModels(...args)),
	deleteProviderCredential: (...args) =>
		runtimeCall("deleteProviderCredential", calls.deleteProviderCredential(...args)),
	eraseProviderCredentials: (...args) =>
		runtimeCall("eraseProviderCredentials", calls.eraseProviderCredentials(...args)),
	dispatchJudgment: (...args) => runtimeCall("dispatchJudgment", calls.dispatchJudgment(...args)),
})

export const ProviderCredentialRegistry = Context.Reference<ProviderCredentialAdminCalls | null>(
	"@checkfu/api/ProviderCredentialRegistry",
	{ defaultValue: () => null },
)

export const listWorkspaceProviderCredentials = (
	registry: ProviderCredentialAdminCalls,
	workspaceId: WorkspaceId,
	provider?: string,
) =>
	Effect.gen(function* () {
		const matched: Array<ProviderCredential> = []
		let page: string | null = null
		while (true) {
			const result: {
				readonly data: ReadonlyArray<ProviderCredential>
				readonly next_page: string | null
			} = yield* registry.listProviderCredentials(page, 100, workspaceId)
			for (const credential of result.data) {
				if (provider === undefined || credential.provider === provider) {
					matched.push(credential)
				}
			}
			if (result.next_page === null) {
				break
			}
			page = result.next_page
		}
		return matched
	})

export const formatSavedProviderCredentials = (
	credentials: ReadonlyArray<Pick<ProviderCredential, "id" | "display_name">>,
): string => {
	const limit = 5
	const shown = credentials
		.slice(0, limit)
		.map(({ id, display_name }) => (display_name === "" ? id : `${id} (${display_name})`))
		.join(", ")
	return credentials.length > limit ? `${shown}, +${credentials.length - limit} more` : shown
}

// Embedding hosts can authorize a workflow by its run. The deployment registry remains a two-argument RPC.
export const StoredJudgmentDispatch = Context.Reference<
	| ((
			...args: [...Calls["dispatchJudgment"]["args"]["Type"], scope: StoredJudgmentScope]
	  ) => ReturnType<ProviderCredentialAdminCalls["dispatchJudgment"]>)
	| null
>("@checkfu/api/StoredJudgmentDispatch", { defaultValue: () => null })
