import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Base64Url from "effect/encoding/Base64Url"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import { allProviders, resolveModelSpecifier } from "@checkfu/pi/providers"
import {
	ProviderCredentialRegistry,
	listWorkspaceProviderCredentials,
} from "../Connection/ProviderCredentialRegistry.ts"
import {
	configuredApiCustomProviders,
	configuredProviderIds,
	suggestedCatalogModelIds,
} from "../Pi/PiCatalog.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, reject } from "./HttpHelpers.ts"
import { listPage } from "./Listing.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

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
		const allowsHarness = yield* ModelCatalogHarnessPolicy
		const ids = suggestedCatalogModelIds(providers)
		const byHarness: Record<AgentHarness, ReadonlyArray<string>> = { pi: ids }
		const providerOf = (id: string) =>
			resolveModelSpecifier(id, { customProviders: providers })?.provider
		const configured = yield* configuredProviderIds
		const known = new Set(allProviders(providers).map(({ id }) => id))
		const available = Effect.gen(function* () {
			const registry = yield* ProviderCredentialRegistry
			const workspaceId = yield* CurrentWorkspace
			const providerIds = new Set(configured)
			const listed = new Set<string>()
			if (registry !== null) {
				for (const credential of yield* listWorkspaceProviderCredentials(registry, workspaceId)) {
					providerIds.add(credential.provider)
				}
				for (const { provider, ids } of yield* registry.listProviderModels(workspaceId)) {
					if (!known.has(provider)) {
						for (const id of ids) {
							listed.add(`${provider}/${id}`)
						}
					}
				}
			}
			return { providerIds, listed }
		})
		const runnable = (
			harness: AgentHarness,
			{ providerIds, listed }: Effect.Success<typeof available>,
		) => {
			if (!allowsHarness(harness)) {
				return []
			}
			const catalog = byHarness[harness].filter((id) => {
				const provider = providerOf(id)
				return provider !== undefined && providerIds.has(provider)
			})
			return listed.size === 0 ? catalog : [...new Set([...catalog, ...listed])].sort()
		}
		return handlers
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					const found = yield* available
					const runs = AGENT_HARNESSES.some((harness) =>
						runnable(harness, found).includes(params.model_id),
					)
					return runs
						? { type: "model" as const, id: params.model_id }
						: yield* reject(404, `Model ${params.model_id} not found.`)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const found = yield* available
					const search = query.search?.trim().toLowerCase() ?? ""
					const key = JSON.stringify([query.harness ?? null, search, [...found.providerIds].sort()])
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
					const matches = runnable(query.harness ?? "pi", found)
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
