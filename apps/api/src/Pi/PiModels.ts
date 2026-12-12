import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	CLOUDFLARE_AI_API_KEY_ENV,
	CLOUDFLARE_GATEWAY_ID_ENV,
	DEFAULT_ANTHROPIC_BASE_URL,
	DEFAULT_OPENAI_BASE_URL,
	DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL,
	DEFAULT_OPENROUTER_BASE_URL,
	assertValidCustomProviderCredentials,
	shouldBindCloudflareAiGateway,
	PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
} from "@checkfu/pi/providers"
import type {
	CloudflareAiBindingLike,
	ProviderRuntimeConfig,
	ProviderSpec,
} from "@checkfu/pi/providers"
import {
	createNoRedirectProviderFetch,
	createProviderModels,
	parseLoopbackBaseUrl as parseProviderLoopbackBaseUrl,
} from "@checkfu/pi/provider-runtime"
import type { MutableModels } from "@earendil-works/pi-ai/models"
import { AlchemyContext } from "alchemy/AlchemyContext"
import * as Output from "alchemy/Output"
import { CurrentRuntimeContext, packEnvValue } from "alchemy/RuntimeContext"
import { Stage } from "alchemy/Stage"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { optionalSecret } from "../Secrets.ts"
import {
	LOCAL_DEV_SIGNAL_ENV,
	LOCAL_DEV_SIGNAL_VALUE,
	PROVIDER_API_KEY_ENV,
	allProviders,
	loadProviderEnv,
} from "./PiCatalog.ts"

export {
	DEFAULT_ANTHROPIC_BASE_URL,
	DEFAULT_OPENAI_BASE_URL,
	DEFAULT_OPENROUTER_ANTHROPIC_BASE_URL,
	DEFAULT_OPENROUTER_BASE_URL,
	LOCAL_DEV_SIGNAL_ENV,
	LOCAL_DEV_SIGNAL_VALUE,
	createNoRedirectProviderFetch,
}

/** Env var overriding the `openai` provider base URL during local development. */
export const OPENAI_BASE_URL_ENV = "CHECKFU_OPENAI_BASE_URL"
/** Env var overriding the `anthropic` provider base URL during local development. */
export const ANTHROPIC_BASE_URL_ENV = "CHECKFU_ANTHROPIC_BASE_URL"
/** Env var overriding the `openrouter` provider base URL during local development. */
export const OPENROUTER_BASE_URL_ENV = "CHECKFU_OPENROUTER_BASE_URL"
/** Env var overriding the `cloudflare-ai-gateway` provider base URL during local development. */
export const CLOUDFLARE_AI_GATEWAY_BASE_URL_ENV = "CHECKFU_CLOUDFLARE_AI_GATEWAY_BASE_URL"
/** Env var overriding the `cloudflare-workers-ai` provider base URL during local development. */
export const CLOUDFLARE_WORKERS_AI_BASE_URL_ENV = "CHECKFU_CLOUDFLARE_WORKERS_AI_BASE_URL"

/** Parses and validates a loopback HTTP base URL override for local development. */
export const parseLoopbackBaseUrl = (raw: string): string =>
	parseProviderLoopbackBaseUrl(raw, OPENAI_BASE_URL_ENV)

/** Optional loopback base URL overrides keyed by built-in model provider ID. */
export interface ProviderBaseUrlOverrides {
	readonly openai?: string | null
	readonly anthropic?: string | null
	readonly openrouter?: string | null
	readonly "cloudflare-ai-gateway"?: string | null
	readonly "cloudflare-workers-ai"?: string | null
}

const EMPTY_BASE_URLS: ProviderBaseUrlOverrides = {
	openai: null,
}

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

/** Loads and validates configured provider API keys and environment variables. */
export const loadProviderApiKeys = (customProviders?: ReadonlyArray<ProviderSpec>) =>
	Effect.gen(function* () {
		const env = yield* loadProviderEnv(allProviders(customProviders))
		if (customProviders !== undefined && customProviders.length > 0) {
			const alchemyContext = yield* Effect.serviceOption(AlchemyContext)
			if (Option.isSome(alchemyContext)) {
				assertValidCustomProviderCredentials(customProviders, env, (value) =>
					packEnvValue(Redacted.make(value)),
				)
			}
		}
		return {
			env,
			openai:
				env[PROVIDER_API_KEY_ENV.openai ?? "OPENAI_API_KEY"] === undefined
					? null
					: Redacted.make(env[PROVIDER_API_KEY_ENV.openai ?? "OPENAI_API_KEY"] ?? ""),
			anthropic:
				env[PROVIDER_API_KEY_ENV.anthropic ?? "ANTHROPIC_API_KEY"] === undefined
					? null
					: Redacted.make(env[PROVIDER_API_KEY_ENV.anthropic ?? "ANTHROPIC_API_KEY"] ?? ""),
		}
	}).pipe(Effect.orDie)

/** Conditionally attaches the Cloudflare `AI` binding when AI Gateway is configured. */
export const piHarnessAiBindingProps = Effect.gen(function* () {
	const alchemyContext = yield* Effect.serviceOption(AlchemyContext)
	if (Option.isNone(alchemyContext) || alchemyContext.value.dev) {
		return {}
	}
	const gatewayId = yield* optionalConfigString(CLOUDFLARE_GATEWAY_ID_ENV)
	const apiKey = yield* optionalSecret(CLOUDFLARE_AI_API_KEY_ENV)
	const env = Object.fromEntries([
		[CLOUDFLARE_GATEWAY_ID_ENV, gatewayId ?? undefined],
		[CLOUDFLARE_AI_API_KEY_ENV, apiKey === null ? undefined : Redacted.value(apiKey)],
	])
	return shouldBindCloudflareAiGateway(env) ? { env: { AI: Cloudflare.Workers.AI() } } : {}
}).pipe(Effect.orDie)

const isAiBindingLike = (value: unknown): value is CloudflareAiBindingLike =>
	typeof value === "object" &&
	value !== null &&
	"fetch" in value &&
	typeof value.fetch === "function"

/** Extracts a Cloudflare `AI` binding from a raw Worker environment object if present. */
export const extractAiBinding = (workerEnv: unknown): CloudflareAiBindingLike | null => {
	if (typeof workerEnv !== "object" || workerEnv === null || !("AI" in workerEnv)) {
		return null
	}
	return isAiBindingLike(workerEnv.AI) ? workerEnv.AI : null
}

const readLoopbackOverrides = Effect.gen(function* () {
	const rawOpenAI = yield* optionalConfigString(OPENAI_BASE_URL_ENV)
	const rawAnthropic = yield* optionalConfigString(ANTHROPIC_BASE_URL_ENV)
	const rawOpenRouter = yield* optionalConfigString(OPENROUTER_BASE_URL_ENV)
	const rawGateway = yield* optionalConfigString(CLOUDFLARE_AI_GATEWAY_BASE_URL_ENV)
	const rawWorkersAi = yield* optionalConfigString(CLOUDFLARE_WORKERS_AI_BASE_URL_ENV)
	const overrides: ProviderBaseUrlOverrides = {
		openai:
			rawOpenAI === null ? null : parseProviderLoopbackBaseUrl(rawOpenAI, OPENAI_BASE_URL_ENV),
		...(rawAnthropic === null
			? {}
			: { anthropic: parseProviderLoopbackBaseUrl(rawAnthropic, ANTHROPIC_BASE_URL_ENV) }),
		...(rawOpenRouter === null
			? {}
			: { openrouter: parseProviderLoopbackBaseUrl(rawOpenRouter, OPENROUTER_BASE_URL_ENV) }),
		...(rawGateway === null
			? {}
			: {
					"cloudflare-ai-gateway": parseProviderLoopbackBaseUrl(
						rawGateway,
						CLOUDFLARE_AI_GATEWAY_BASE_URL_ENV,
					),
				}),
		...(rawWorkersAi === null
			? {}
			: {
					"cloudflare-workers-ai": parseProviderLoopbackBaseUrl(
						rawWorkersAi,
						CLOUDFLARE_WORKERS_AI_BASE_URL_ENV,
					),
				}),
	}
	return overrides
})

const localDev = <A, E>(read: Effect.Effect<A, E>, present: (value: A) => boolean, none: A) =>
	Effect.gen(function* () {
		const alchemyContext = yield* Effect.serviceOption(AlchemyContext)
		if (Option.isSome(alchemyContext)) {
			if (!alchemyContext.value.dev) {
				return none
			}
			const stage = yield* Effect.serviceOption(Stage)
			if (Option.isSome(stage) && stage.value === "production") {
				return none
			}
			const value = yield* read
			if (!present(value)) {
				return none
			}
			const runtimeContext = yield* CurrentRuntimeContext
			yield* (
				runtimeContext?.set(LOCAL_DEV_SIGNAL_ENV, Output.literal(LOCAL_DEV_SIGNAL_VALUE)) ??
				Effect.void
			)
			return value
		}
		const runtimeStage = yield* optionalConfigString("ALCHEMY_STAGE")
		if (runtimeStage === "production") {
			return none
		}
		const localDevSignal = yield* optionalConfigString(LOCAL_DEV_SIGNAL_ENV)
		if (localDevSignal !== LOCAL_DEV_SIGNAL_VALUE) {
			return none
		}
		return yield* read
	}).pipe(Effect.orDie)

/** Loads local-dev loopback base URL overrides for built-in model providers. */
export const providerBaseUrls = localDev(
	readLoopbackOverrides,
	(overrides) =>
		overrides.openai !== null ||
		overrides.anthropic !== undefined ||
		overrides.openrouter !== undefined ||
		overrides["cloudflare-ai-gateway"] !== undefined ||
		overrides["cloudflare-workers-ai"] !== undefined,
	EMPTY_BASE_URLS,
)

/** Loads a single local-dev loopback base URL override from the given env var. */
export const localDevBaseUrl = (envName: string) =>
	localDev(
		Effect.map(optionalConfigString(envName), (raw) =>
			raw === null ? null : parseProviderLoopbackBaseUrl(raw, envName),
		),
		(baseUrl) => baseUrl !== null,
		null,
	)

/** Normalized provider credentials input accepted by `toProviderRuntimeConfig`. */
export interface ProviderApiKeysInput {
	readonly env?: Readonly<Record<string, string | undefined>>
	readonly openai?: Redacted.Redacted<string> | null
	readonly anthropic?: Redacted.Redacted<string> | null
}

/** Converts API keys, base URL overrides, and bindings into a `ProviderRuntimeConfig`. */
export const toProviderRuntimeConfig = (
	apiKeys: ProviderApiKeysInput,
	baseUrls?: ProviderBaseUrlOverrides,
	extra?: Pick<ProviderRuntimeConfig, "aiBinding" | "customProviders">,
): ProviderRuntimeConfig => {
	const entries: Array<readonly [string, string | undefined]> =
		apiKeys.env === undefined ? [] : Object.entries(apiKeys.env)
	if (apiKeys.openai !== undefined) {
		entries.push([
			"OPENAI_API_KEY",
			apiKeys.openai === null ? undefined : Redacted.value(apiKeys.openai),
		])
	}
	if (apiKeys.anthropic !== undefined) {
		entries.push([
			"ANTHROPIC_API_KEY",
			apiKeys.anthropic === null ? undefined : Redacted.value(apiKeys.anthropic),
		])
	}
	return {
		env: Object.fromEntries(entries),
		...(baseUrls === undefined
			? {}
			: {
					baseUrlOverrides: {
						openai: baseUrls.openai,
						anthropic: baseUrls.anthropic,
						openrouter: baseUrls.openrouter,
						"cloudflare-ai-gateway": baseUrls["cloudflare-ai-gateway"],
						"cloudflare-workers-ai": baseUrls["cloudflare-workers-ai"],
					},
				}),
		...(extra?.aiBinding === undefined ? {} : { aiBinding: extra.aiBinding }),
		...(extra?.customProviders === undefined ? {} : { customProviders: extra.customProviders }),
		minContextWindow: PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
	}
}

/** Creates a Pi `MutableModels` registry from deployment credentials and custom providers. */
export const createPiModels = (
	apiKeys: ProviderApiKeysInput,
	baseUrls?: ProviderBaseUrlOverrides,
	extra?: Pick<ProviderRuntimeConfig, "aiBinding" | "customProviders">,
): MutableModels => createProviderModels(toProviderRuntimeConfig(apiKeys, baseUrls, extra))
