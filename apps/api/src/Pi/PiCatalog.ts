import {
	CUSTOM_PROVIDERS_ENV,
	CUSTOM_PROVIDER_CATALOG_ENV,
	assertCloudflareWorkerEnvByteLimit,
	parseCustomProviderCatalog,
	parseCustomProvidersManifest,
	serializeCustomProviderCatalog,
	usesLoopbackHttpBaseUrl,
	PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
	allProviders,
	checkProviderCredentials,
	providerRequiredConfigEnvs,
	providerRequiredSecretEnvs,
	shouldBindCloudflareAiGateway,
	MODEL_RETIREMENTS,
	modelRetirement,
	modelRetirementForNewAgents,
} from "@checkfu/pi/providers"
import type { ModelRetirement, ProviderSpec } from "@checkfu/pi/providers"
import { AlchemyContext } from "alchemy/AlchemyContext"
import * as Output from "alchemy/Output"
import { CurrentRuntimeContext, packEnvValue } from "alchemy/RuntimeContext"
import { Stage } from "alchemy/Stage"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as ConfigProvider from "effect/ConfigProvider"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { optionalSecret } from "../Secrets.ts"
export {
	CUSTOM_PROVIDERS_ENV,
	CUSTOM_PROVIDER_CATALOG_ENV,
	PROVIDER_API_KEY_ENV,
	allProviders,
	checkCatalogProviderCredentials,
	parseCustomProviderCatalog,
	parseCustomProvidersManifest,
	resolveCatalogModel,
	serializeCustomProviderCatalog,
	suggestedCatalogModelIds,
	supportedProvidersDescription,
} from "@checkfu/pi/providers"

/** Environment variable flagging local-dev mode for loopback provider URLs. */
export const LOCAL_DEV_SIGNAL_ENV = "CHECKFU_LOCAL_DEV"
/** Sentinel value written to `LOCAL_DEV_SIGNAL_ENV` during local development. */
export const LOCAL_DEV_SIGNAL_VALUE = "local-dev"

const optionalConfigString = (name: string): Config.Config<string | null> =>
	Config.option(Config.String(name)).pipe(
		Config.map((value) =>
			value.pipe(
				Option.map((raw) => raw.trim()),
				Option.filter((trimmed) => trimmed.length > 0),
				Option.getOrNull,
			),
		),
	)

const optionalRawConfigString = (name: string): Config.Config<string | null> =>
	Config.option(Config.String(name)).pipe(
		Config.map((value) =>
			value.pipe(
				Option.filter((raw) => raw.trim().length > 0),
				Option.getOrNull,
			),
		),
	)

/** Parses and validates the configured `CHECKFU_PROVIDERS` custom provider manifest. */
export const configuredCustomProviders = Effect.gen(function* () {
	const raw = yield* optionalRawConfigString(CUSTOM_PROVIDERS_ENV)
	if (raw === null) {
		return [] as ReadonlyArray<ProviderSpec>
	}
	const alchemyContext = yield* Effect.serviceOption(AlchemyContext)
	if (Option.isSome(alchemyContext)) {
		const stage = yield* Effect.serviceOption(Stage)
		const allowLoopbackHttp =
			alchemyContext.value.dev && !(Option.isSome(stage) && stage.value === "production")
		const providers = parseCustomProvidersManifest(raw, {
			allowLoopbackHttp,
			minContextWindow: PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
		})
		assertCloudflareWorkerEnvByteLimit(CUSTOM_PROVIDERS_ENV, packEnvValue(Redacted.make(raw)), {
			alreadyEncoded: true,
		})
		if (providers.length > 0) {
			assertCloudflareWorkerEnvByteLimit(
				CUSTOM_PROVIDER_CATALOG_ENV,
				serializeCustomProviderCatalog(providers),
			)
		}
		if (allowLoopbackHttp && providers.some(usesLoopbackHttpBaseUrl)) {
			const runtimeContext = yield* CurrentRuntimeContext
			yield* (
				runtimeContext?.set(LOCAL_DEV_SIGNAL_ENV, Output.literal(LOCAL_DEV_SIGNAL_VALUE)) ??
				Effect.void
			)
		}
		return providers
	}
	const runtimeStage = yield* optionalConfigString("ALCHEMY_STAGE")
	const localDevSignal = yield* optionalConfigString(LOCAL_DEV_SIGNAL_ENV)
	const allowLoopbackHttp =
		runtimeStage !== "production" && localDevSignal === LOCAL_DEV_SIGNAL_VALUE
	return parseCustomProvidersManifest(raw, {
		allowLoopbackHttp,
		minContextWindow: PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
	})
}).pipe(Effect.orDie)

/** Builds the stripped custom provider catalog env props attached to `ApiWorker`. */
export const apiWorkerCustomProvidersProps = Effect.gen(function* () {
	const alchemyContext = yield* Effect.serviceOption(AlchemyContext)
	if (Option.isNone(alchemyContext)) {
		return {}
	}
	const raw = yield* optionalRawConfigString(CUSTOM_PROVIDERS_ENV)
	if (raw === null) {
		return {}
	}
	const stage = yield* Effect.serviceOption(Stage)
	const allowLoopbackHttp =
		alchemyContext.value.dev && !(Option.isSome(stage) && stage.value === "production")
	const providers = parseCustomProvidersManifest(raw, {
		allowLoopbackHttp,
		minContextWindow: PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
	})
	assertCloudflareWorkerEnvByteLimit(CUSTOM_PROVIDERS_ENV, packEnvValue(Redacted.make(raw)), {
		alreadyEncoded: true,
	})
	return { env: customProviderCatalogEnv(providers) }
}).pipe(Effect.orDie)

/** Serializes custom providers into the `CHECKFU_CUSTOM_PROVIDER_CATALOG` env binding. */
export const customProviderCatalogEnv = (providers: ReadonlyArray<ProviderSpec>) => {
	if (providers.length === 0) {
		return {}
	}
	const catalog = serializeCustomProviderCatalog(providers)
	assertCloudflareWorkerEnvByteLimit(CUSTOM_PROVIDER_CATALOG_ENV, catalog)
	return { [CUSTOM_PROVIDER_CATALOG_ENV]: catalog }
}

/**
 * Loads the stripped validation-only view of custom providers for `ApiWorker`.
 * During Alchemy plan phase it avoids reading `CHECKFU_PROVIDERS` so the raw
 * manifest is never captured into `ApiWorker`'s bindings.
 */
export const configuredApiCustomProviders = Effect.gen(function* () {
	const alchemyContext = yield* Effect.serviceOption(AlchemyContext)
	if (Option.isSome(alchemyContext)) {
		return [] as ReadonlyArray<ProviderSpec>
	}
	const catalogRaw = yield* optionalConfigString(CUSTOM_PROVIDER_CATALOG_ENV)
	if (catalogRaw !== null) {
		return parseCustomProviderCatalog(catalogRaw, {
			minContextWindow: PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
		})
	}
	const providers = yield* configuredCustomProviders
	return providers.length === 0
		? ([] as ReadonlyArray<ProviderSpec>)
		: parseCustomProviderCatalog(serializeCustomProviderCatalog(providers), {
				minContextWindow: PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
			})
}).pipe(Effect.orDie)

/** Env var holding the JSON list of provider IDs with configured deployment credentials. */
export const CONFIGURED_PROVIDERS_ENV = "CHECKFU_CONFIGURED_PROVIDERS"

/** Catalog providers run with saved credentials, so a deployment binds no key for them. */
export const deploymentKeyedProviders = (
	providers: ReadonlyArray<ProviderSpec>,
): ReadonlyArray<ProviderSpec> => providers.filter(({ source }) => source !== "catalog")

/** Reads all required secret and config environment values for deployment-keyed providers. */
export const loadProviderEnv = (
	providers: ReadonlyArray<ProviderSpec>,
): Effect.Effect<Readonly<Record<string, string | undefined>>> =>
	Effect.gen(function* () {
		const entries: Array<readonly [string, string | undefined]> = []
		const deployed = deploymentKeyedProviders(providers)
		for (const secretEnv of providerRequiredSecretEnvs(deployed)) {
			const secret = yield* optionalSecret(secretEnv)
			entries.push([secretEnv, secret === null ? undefined : Redacted.value(secret)])
		}
		for (const configEnv of providerRequiredConfigEnvs(deployed)) {
			const value = yield* optionalConfigString(configEnv)
			entries.push([configEnv, value ?? undefined])
		}
		return Object.fromEntries(entries)
	}).pipe(Effect.orDie)

/** Returns sorted provider IDs whose required credentials are satisfied by `env`. */
export const configuredProviderIdsFromEnv = (
	env: Readonly<Record<string, string | undefined>>,
	customProviders: ReadonlyArray<ProviderSpec>,
	allowsAiBinding: boolean,
): ReadonlyArray<string> => {
	const aiBinding =
		allowsAiBinding && shouldBindCloudflareAiGateway(env) ? { fetch: globalThis.fetch } : null
	return allProviders(customProviders)
		.filter((provider) => checkProviderCredentials(provider, { env, aiBinding }).ok)
		.map(({ id }) => id)
		.sort()
}

const providersWithCredentials = (customProviders: ReadonlyArray<ProviderSpec>, bound: boolean) =>
	Effect.map(loadProviderEnv(allProviders(customProviders)), (env) =>
		configuredProviderIdsFromEnv(env, customProviders, bound),
	)

/**
 * The stage env file a deploy was told to use (`--env-file`). Named, a deploy plans its providers
 * from that file alone: keys in the deploying shell never add or remove one.
 */
export const DEPLOY_ENV_FILE = "CHECKFU_DEPLOY_ENV_FILE"

/** Builds the `CHECKFU_CONFIGURED_PROVIDERS` env binding for `ApiWorker` during deploy. */
export const apiWorkerConfiguredProvidersEnv = Effect.gen(function* () {
	const named = yield* optionalRawConfigString(DEPLOY_ENV_FILE)
	if (named === null) {
		return yield* plannedProvidersEnv
	}
	const fileOnly = yield* ConfigProvider.fromDotEnv({ path: named })
	return yield* plannedProvidersEnv.pipe(
		Effect.provideService(ConfigProvider.ConfigProvider, fileOnly),
	)
}).pipe(Effect.orDie)

const plannedProvidersEnv = Effect.gen(function* () {
	const alchemyContext = yield* Effect.serviceOption(AlchemyContext)
	if (Option.isNone(alchemyContext)) {
		return {}
	}
	const raw = yield* optionalRawConfigString(CUSTOM_PROVIDERS_ENV)
	const stage = yield* Effect.serviceOption(Stage)
	const customProviders =
		raw === null
			? []
			: parseCustomProvidersManifest(raw, {
					allowLoopbackHttp:
						alchemyContext.value.dev && !(Option.isSome(stage) && stage.value === "production"),
					minContextWindow: PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
				})
	const ids = yield* providersWithCredentials(customProviders, !alchemyContext.value.dev)
	return { [CONFIGURED_PROVIDERS_ENV]: JSON.stringify(ids) }
}).pipe(Effect.orDie)

const decodeProviderIds = Schema.decodeUnknownEffect(
	Schema.fromJsonString(Schema.Array(Schema.String)),
)

/** Resolves the sorted list of model provider IDs configured on the current deployment. */
export const configuredProviderIds = Effect.gen(function* () {
	if (Option.isSome(yield* Effect.serviceOption(AlchemyContext))) {
		// Alchemy captures configuration read during Worker initialization as bindings.
		return [] as ReadonlyArray<string>
	}
	const listed = yield* optionalConfigString(CONFIGURED_PROVIDERS_ENV)
	if (listed !== null) {
		return yield* decodeProviderIds(listed)
	}
	return yield* providersWithCredentials(yield* configuredApiCustomProviders, false)
}).pipe(Effect.orDie)

/** The models their providers retire, each with its day and the model to move to. */
export const ModelRetirements = Context.Reference<ReadonlyArray<ModelRetirement>>(
	"@checkfu/api/ModelRetirements",
	{ defaultValue: () => MODEL_RETIREMENTS },
)

const retirementIn = (find: typeof modelRetirement) => (modelId: string) =>
	Effect.gen(function* () {
		const found = find(modelId, yield* ModelRetirements)
		if (found === undefined) {
			return undefined
		}
		// The provider names a day and no hour or time zone. Twelve hours past midnight UTC the day has ended everywhere.
		const day = DateTime.makeUnsafe(`${found.retiresOn}T00:00:00Z`)
		return {
			replaced_by: found.replacedBy,
			retires_on: found.retiresOn,
			retired: DateTime.isLessThanOrEqualTo(
				DateTime.add(day, { days: 1, hours: 12 }),
				yield* DateTime.now,
			),
		}
	})

/** When a new agent can no longer name the model and what to use instead, or undefined when no day is published. */
export const retirementOf = retirementIn(modelRetirementForNewAgents)

/** The model a new agent takes instead of a retired one, or undefined when it can still name the model. */
export const replacementForNewAgents = (modelId: string) =>
	Effect.map(retirementOf(modelId), (found) =>
		found?.retired === true ? found.replaced_by : undefined,
	)

/** The model to use instead of a retired one, or undefined when its provider still serves the model. */
export const replacementForRetired = (modelId: string) =>
	Effect.map(retirementIn(modelRetirement)(modelId), (found) =>
		found?.retired === true ? found.replaced_by : undefined,
	)
