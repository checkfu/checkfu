import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Base64Url from "effect/encoding/Base64Url"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { allProviders, resolveModelSpecifier } from "@checkfu/pi/providers"
import { catalogModelFacts } from "@checkfu/pi/usage"
import {
	ProviderCredentialRegistry,
	listWorkspaceProviderCredentials,
} from "../Connection/ProviderCredentialRegistry.ts"
import {
	configuredApiCustomProviders,
	configuredProviderIds,
	replacementForRetired,
	resolveCatalogModel,
	retirementOf,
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

export const ModelsLive = HttpApiBuilder.group(CheckfuApi, "models", (handlers) =>
	Effect.gen(function* () {
		const providers = yield* configuredApiCustomProviders
		const suggested = suggestedCatalogModelIds(providers)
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
			const cataloged = allProviders(providers).filter(
				({ id, source }) => source === "catalog" && providerIds.has(id),
			)
			if (cataloged.length > 0) {
				const { loadModelTables, offeredModelIds } = yield* Effect.promise(
					() => import("@checkfu/pi/provider-runtime"),
				)
				yield* Effect.promise(() => loadModelTables(cataloged.map(({ id }) => id)))
				for (const spec of cataloged) {
					for (const modelId of offeredModelIds(spec)) {
						const id = `${spec.id}/${modelId}`
						if (resolveCatalogModel(id, providers) !== null) {
							listed.add(id)
						}
					}
				}
			}
			return { providerIds, listed }
		})
		const runnable = ({ providerIds, listed }: Effect.Success<typeof available>) => {
			const catalog = suggested.filter((id) => {
				const provider = providerOf(id)
				return provider !== undefined && providerIds.has(provider)
			})
			return listed.size === 0 ? catalog : [...new Set([...catalog, ...listed])].sort()
		}
		// A built-in catalog lists its models bare; anthropic/<id> names the same entry.
		const catalogId = (id: string) => {
			const resolved = resolveModelSpecifier(id, { customProviders: providers })
			return resolved !== null &&
				resolved.modelId !== id &&
				providerOf(resolved.modelId) === resolved.provider
				? resolved.modelId
				: id
		}
		const describe = Effect.fnUntraced(function* (id: string, runs: boolean) {
			const facts = catalogModelFacts(id, providers)
			const slash = id.indexOf("/")
			const retirement = yield* retirementOf(id)
			const retired = retirement?.retired === true
			return {
				type: "model" as const,
				id,
				...(facts === null
					? slash > 0
						? { provider: id.slice(0, slash) }
						: {}
					: { provider: facts.provider }),
				display_name: facts?.display_name ?? null,
				usable: runs && !retired,
				unusable_reason: retired
					? ("model_retired" as const)
					: runs
						? null
						: ("provider_not_configured" as const),
				...(retirement === undefined
					? {}
					: { retires_on: retirement.retires_on, replaced_by: retirement.replaced_by }),
				context_window: facts?.context_window ?? null,
				max_output_tokens: facts?.max_output_tokens ?? null,
				...(facts === null ? {} : { efforts: facts.efforts }),
				pricing: facts?.pricing ?? { type: "unknown" as const, reason: "custom_provider" as const },
			}
		})
		return handlers
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					const id = catalogId(params.model_id)
					const found = yield* available
					const runs = runnable(found).includes(id)
					const model = yield* describe(id, runs)
					return runs || suggested.includes(id) || model.unusable_reason === "model_retired"
						? model
						: yield* reject(404, `Model ${params.model_id} not found.`, {
								resource_id: params.model_id,
							})
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const found = yield* available
					const search = query.search?.trim().toLowerCase() ?? ""
					const key = JSON.stringify([
						search,
						[...found.providerIds].sort(),
						...(query.include_unusable === true ? ["include_unusable"] : []),
					])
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
					const usable = new Set(runnable(found))
					const listed =
						query.include_unusable === true
							? [...new Set([...usable, ...suggested])].sort()
							: yield* Effect.filter(usable, (id) =>
									Effect.map(replacementForRetired(id), (replacement) => replacement === undefined),
								)
					const matches = listed
						.filter(
							(id) =>
								id > after &&
								(id.toLowerCase().includes(search) ||
									`${providerOf(id) ?? ""}/${id}`.toLowerCase().includes(search)),
						)
						.slice(0, limit + 1)
					const data = yield* Effect.forEach(matches.slice(0, limit), (id) =>
						describe(id, usable.has(id)),
					)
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
