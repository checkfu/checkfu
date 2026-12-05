import type { Judgment } from "@checkfu/domain/Automation/Judgment.external"
import {
	CredentialDisplayName,
	CredentialSecret,
	ProviderCredential,
	ProviderCredentialId,
	ProviderCredentialProvider,
} from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export const PROVIDER_CREDENTIAL_REGISTRY = "model-provider-credentials"
export const MODEL_PROVIDER_HEADER = "x-checkfu-model-provider"
export const SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone"
export const SYSTEM_ONE_ATTEMPT_TIMEOUT_MS = 10_000

export const ProviderCredentialCalls = {
	listProviderCredentials: {
		args: Schema.Tuple([]),
		result: Schema.Array(ProviderCredential),
	},
	getProviderCredential: {
		args: Schema.Tuple([ProviderCredentialId]),
		result: Schema.NullOr(ProviderCredential),
	},
	createProviderCredential: {
		args: Schema.Tuple([
			ProviderCredentialId,
			ProviderCredentialProvider,
			CredentialDisplayName,
			CredentialSecret.value,
		]),
		result: Schema.NullOr(ProviderCredential),
	},
	revokeProviderCredential: { args: Schema.Tuple([ProviderCredentialId]), result: Schema.Void },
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

export type StoredJudgmentScope = Pick<
	Parameters<typeof Judgment.Service.askMany>[0],
	"automation_id" | "run"
>
export const ProviderCredentialRegistry = Context.Reference<ProviderCredentialAdminCalls | null>(
	"@checkfu/api/ProviderCredentialRegistry",
	{ defaultValue: () => null },
)

// Tenant hosts can authorize a workflow by its run. The deployment registry remains a two-argument RPC.
export const StoredJudgmentDispatch = Context.Reference<
	| ((
			...args: [...Calls["dispatchJudgment"]["args"]["Type"], scope: StoredJudgmentScope]
	  ) => ReturnType<ProviderCredentialAdminCalls["dispatchJudgment"]>)
	| null
>("@checkfu/api/StoredJudgmentDispatch", { defaultValue: () => null })
