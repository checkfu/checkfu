import {
	MAX_MODEL_ID_LENGTH,
	resolveModelSpecifier,
	retiredModelMessage,
} from "@checkfu/pi/providers"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import type { AgentModelWithCredential, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import {
	ProviderCredentialRegistry,
	formatSavedProviderCredentials,
	listWorkspaceProviderCredentials,
} from "../Connection/ProviderCredentialRegistry.ts"
import { providersForModel } from "../Connection/WorkspaceProviders.ts"
import {
	configuredApiCustomProviders,
	configuredProviderIds,
	replacementForNewAgents,
	replacementForRetired,
	resolveCatalogModel,
} from "../Pi/PiCatalog.ts"
import { reject } from "./HttpHelpers.ts"

const defaultIsSupportedModel = (modelId: string) => resolveCatalogModel(modelId) !== null

export const IsSupportedAgentModel = Context.Reference<(modelId: string) => boolean>(
	"@checkfu/api/IsSupportedAgentModel",
	{ defaultValue: () => defaultIsSupportedModel },
)

export const LIST_MODELS = "GET /v1/models lists the models you can use."

const unsupportedModel = (
	model: AgentModelWithCredential,
	replacement: string | undefined,
	emptyCreate: boolean,
) =>
	Effect.gen(function* () {
		return replacement === undefined
			? yield* unavailableModel(model, emptyCreate)
			: yield* reject(400, retiredModelMessage(model.id, replacement), {
					code: ERROR_CODES.modelRetired,
				})
	})

const unavailableModel = (model: AgentModelWithCredential, emptyCreate: boolean) =>
	reject(
		400,
		model.id.length > MAX_MODEL_ID_LENGTH
			? `Model id must be at most ${MAX_MODEL_ID_LENGTH} characters.`
			: `Unsupported model "${model.id}". ${LIST_MODELS}`,
		emptyCreate ? { code: ERROR_CODES.agentModelUnavailable } : undefined,
	)

/** Checks that a model can run in a workspace, and finds the saved credential it runs on. */
export const makeModelCheck = Effect.gen(function* () {
	const customProviders = yield* configuredApiCustomProviders
	const configuredProviders = new Set(yield* configuredProviderIds)
	const providedIsSupportedModel = yield* IsSupportedAgentModel

	const providerForModel = (modelId: string, workspaceId: WorkspaceId) =>
		Effect.map(
			providersForModel(modelId, customProviders, workspaceId),
			(providers) => resolveModelSpecifier(modelId, { customProviders: providers })?.provider,
		)

	const validateExecution = (
		model: AgentModelWithCredential,
		workspaceId: WorkspaceId,
		options?: {
			readonly emptyCreate?: boolean
			readonly autoResolveCredential?: boolean
			/** The models the agent or workspace already names. It keeps one that only new agents are refused. */
			readonly named?: ReadonlyArray<string>
		},
	) =>
		Effect.gen(function* () {
			const providers =
				model.id.length > MAX_MODEL_ID_LENGTH
					? customProviders
					: yield* providersForModel(model.id, customProviders, workspaceId)
			const target = resolveModelSpecifier(model.id, { customProviders: providers })
			const supportsModel =
				providedIsSupportedModel === defaultIsSupportedModel
					? resolveCatalogModel(model.id, providers) !== null
					: providedIsSupportedModel(model.id)
			const replacement = yield* options?.named?.includes(model.id) === true
				? replacementForRetired(model.id)
				: replacementForNewAgents(model.id)
			if (model.id.length > MAX_MODEL_ID_LENGTH || !supportsModel || replacement !== undefined) {
				return yield* unsupportedModel(model, replacement, options?.emptyCreate === true)
			}
			const provider = target?.provider
			const credentialId = model.provider_credential_id
			if (credentialId !== undefined && credentialId !== null) {
				if (provider === undefined) {
					return yield* reject(
						400,
						"Select a Checkfu-managed model to use a saved model credential.",
					)
				}
				const registry = yield* ProviderCredentialRegistry
				const credential =
					registry === null
						? null
						: yield* registry.getProviderCredential(credentialId, workspaceId)
				if (credential === null || credential.provider !== provider) {
					return yield* reject(
						400,
						`Model credential ${credentialId} is gone or not for the provider of "${model.id}". Select an active credential for the model's provider.`,
					)
				}
				return model
			}
			if (
				options?.autoResolveCredential === true &&
				credentialId === undefined &&
				provider !== undefined &&
				!configuredProviders.has(provider)
			) {
				const registry = yield* ProviderCredentialRegistry
				if (registry !== null) {
					const matches = yield* listWorkspaceProviderCredentials(registry, workspaceId, provider)
					if (matches.length === 1 && matches[0] !== undefined) {
						return { ...model, provider_credential_id: matches[0].id }
					}
					if (matches.length > 1) {
						return yield* reject(
							400,
							`Multiple saved credentials exist for "${provider}" (${formatSavedProviderCredentials(matches)}). Pass model.provider_credential_id to select one, or set it to null to use deployment credentials.`,
						)
					}
				}
			}
			return model
		})

	return { customProviders, configuredProviders, providerForModel, validateExecution }
})
