import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Base64Url from "effect/encoding/Base64Url"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import {
	CUSTOM_MANAGED_MODEL_PREFIX,
	DEEPSEEK_HARNESS_MODELS,
	resolveCustomManagedModel,
	resolveHarnessModel,
	supportsHarnessModel,
} from "@checkfu/harnesses/providers"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import { customHarnessEnabled } from "../Harness/CustomHarnessDeployment.ts"
import {
	configuredApiCustomProviders,
	configuredProviderIds,
	resolveCatalogModel,
	suggestedCatalogModelIds,
} from "../Pi/PiCatalog.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, reject } from "./HttpHelpers.ts"
import { listPage } from "./Listing.ts"

const utf8 = new TextEncoder()

const decodeCursor = Schema.decodeUnknownResult(
	Schema.fromJsonString(Schema.Struct({ search: Schema.String, after: Schema.String })),
)

export const ModelCatalogHarnessPolicy = Context.Reference<(harness: AgentHarness) => boolean>(
	"@checkfu/api/ModelCatalogHarnessPolicy",
	{ defaultValue: () => () => true },
)

export const ModelsLive = HttpApiBuilder.group(CheckfuApi, "models", (handlers) =>
	Effect.gen(function* () {
		const providers = yield* configuredApiCustomProviders
		const customHarness = yield* customHarnessEnabled
		const allowsHarness = yield* ModelCatalogHarnessPolicy
		const ids = suggestedCatalogModelIds(providers)
		const modelsFor = (harness: AgentHarness) =>
			ids.filter((id) =>
				supportsHarnessModel(
					harness,
					resolveHarnessModel(harness, id, resolveCatalogModel(id, providers), providers),
					providers,
				),
			)
		const anthropic = modelsFor("opencode")
		const byHarness = {
			pi: ids,
			deepseek: [...new Set([...DEEPSEEK_HARNESS_MODELS, ...modelsFor("deepseek")])].sort(),
			opencode: anthropic,
			custom: customHarness
				? Array.from(
						new Set(
							ids.flatMap((id) => {
								const model = resolveCatalogModel(id, providers)
								if (model === null) {
									return []
								}
								const managed = `${CUSTOM_MANAGED_MODEL_PREFIX}${model.provider}/${model.modelId}`
								return resolveCustomManagedModel(managed, providers) === null ? [] : [managed]
							}),
						),
					).sort()
				: [],
			codex: modelsFor("codex"),
			"claude-code": anthropic,
			antigravity: modelsFor("antigravity"),
			"grok-build": modelsFor("grok-build"),
		}
		const providerOf = (harness: AgentHarness, id: string) =>
			harness === "custom"
				? resolveCustomManagedModel(id, providers)?.provider
				: resolveHarnessModel(harness, id, resolveCatalogModel(id, providers), providers)?.provider
		const configured = yield* configuredProviderIds
		const available = Effect.gen(function* () {
			const registry = yield* ProviderCredentialRegistry
			const found = new Set(configured)
			let page: string | null = null
			while (registry !== null) {
				const credentials: {
					readonly data: ReadonlyArray<{ readonly provider: string }>
					readonly next_page: string | null
				} = yield* registry.listProviderCredentials(page, 100)
				for (const credential of credentials.data) {
					found.add(credential.provider)
				}
				if (credentials.next_page === null) {
					break
				}
				page = credentials.next_page
			}
			return found
		})
		const runnable = (harness: AgentHarness, ids: ReadonlySet<string>) => {
			if (!allowsHarness(harness)) {
				return []
			}
			return byHarness[harness].filter((id) => {
				const provider = providerOf(harness, id)
				return provider !== undefined && ids.has(provider)
			})
		}
		return handlers
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					const providerIds = yield* available
					const known = AGENT_HARNESSES.some((harness) =>
						runnable(harness, providerIds).includes(params.model_id),
					)
					return known
						? { type: "model" as const, id: params.model_id }
						: yield* reject(404, `Model ${params.model_id} not found.`)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const providerIds = yield* available
					const search = query.search?.trim().toLowerCase() ?? ""
					const key = JSON.stringify([query.harness ?? null, search, [...providerIds].sort()])
					const fingerprint = Base64Url.encode(
						new Uint8Array(
							yield* Effect.promise(() => crypto.subtle.digest("SHA-256", utf8.encode(key))),
						),
					)
					const limit = query.limit ?? 50
					let after = ""
					if (query.page !== undefined) {
						const text = Base64Url.decodeString(query.page)
						const cursor = Result.isSuccess(text) ? decodeCursor(text.success) : undefined
						if (
							cursor === undefined ||
							Result.isFailure(cursor) ||
							cursor.success.search !== fingerprint
						) {
							return yield* reject(400, "Invalid page token for the model search.")
						}
						after = cursor.success.after
					}
					const matches = runnable(query.harness ?? "pi", providerIds)
						.filter((id) => id > after && id.toLowerCase().includes(search))
						.slice(0, limit + 1)
					const data = matches.slice(0, limit).map((id) => ({ type: "model" as const, id }))
					const last = data.at(-1)
					return listPage(
						data,
						matches.length > limit && last !== undefined
							? Base64Url.encode(JSON.stringify({ search: fingerprint, after: last.id }))
							: null,
					)
				}).pipe(handled),
			)
	}),
)
