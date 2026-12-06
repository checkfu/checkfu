import { ApiKey } from "@checkfu/domain/ApiKeys/ApiKey.aggregate"
import type { ApiKeyState } from "@checkfu/domain/ApiKeys/ApiKey.aggregate"
import { ArchiveApiKey } from "@checkfu/domain/ApiKeys/ArchiveApiKey.command"
import { CreateApiKey } from "@checkfu/domain/ApiKeys/CreateApiKey.command"
import { ApiKeyId } from "@checkfu/sdk/Schemas"
import type { ApiKey as ApiKeyResource } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Base64Url from "effect/encoding/Base64Url"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { CheckfuApi } from "./Api.ts"
import { NAMED_KEY_PREFIX, apiKeyIdOf, hashApiKey, rootOnly } from "./ApiKeyAuth.ts"
import { reject } from "./HttpHelpers.ts"
import { ApiKeyListingQuery, hydrateListingPage } from "./Listing.ts"

const apiKeyResource = (id: ApiKeyId, state: ApiKeyState): ApiKeyResource => ({
	id,
	type: "api_key",
	name: state.name,
	hint: state.hint,
	status: state.status === "archived" ? "archived" : "active",
	created_at: DateTime.makeUnsafe(state.created_at),
	archived_at: state.status === "archived" ? DateTime.makeUnsafe(state.archived_at) : null,
})

export const ApiKeysLive = HttpApiBuilder.group(CheckfuApi, "api_keys", (handlers) =>
	Effect.gen(function* () {
		const apiKeys = yield* ApiKey
		const listing = yield* ApiKeyListingQuery
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom

		const waitForListing = (receipt: Parameters<typeof listing.waitFor>[0], id: ApiKeyId) =>
			listing.waitFor(receipt).pipe(
				Effect.catchTag("ApiKeyListingTimeout", () => Effect.void),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logError("API key listing wait failed after mutation committed", {
								api_key_id: id,
								cause: Cause.pretty(cause),
							}),
				),
			)

		const retrieve = (id: ApiKeyId) =>
			Effect.gen(function* () {
				const state = yield* apiKeys.get(id)
				if (state.status === "") {
					return yield* reject(404, `API key ${id} not found.`)
				}
				return apiKeyResource(id, state)
			})

		return handlers
			.handle("create", ({ payload }) =>
				rootOnly(
					Effect.gen(function* () {
						const name = payload.name.trim()
						if (name.length === 0) {
							return yield* reject(400, "API key name must not be blank.")
						}
						const secret = `${NAMED_KEY_PREFIX}${Base64Url.encode(yield* random.randomBytes(32))}`
						const hash = yield* hashApiKey(digest, secret)
						const id = apiKeyIdOf(hash)
						const receipt = yield* apiKeys.send(
							new CreateApiKey({
								api_key_id: id,
								name,
								hint: secret.slice(0, NAMED_KEY_PREFIX.length + 4),
								secret_hash: hash,
							}),
							{ commandId: `create-api-key:${id}` },
						)
						yield* waitForListing(receipt, id)
						return { ...(yield* retrieve(id)), secret }
					}),
				),
			)
			.handle("list", ({ query }) =>
				rootOnly(
					Effect.gen(function* () {
						const includeArchived = query.include_archived ?? false
						const page = yield* listing
							.page(
								{ order: query.order ?? "desc", include_archived: includeArchived },
								{
									take: query.limit ?? 50,
									...(query.page === undefined ? {} : { after: query.page }),
								},
							)
							.pipe(
								Effect.catchTag("ApiKeyListingTimeout", () =>
									reject(503, "API key listing is catching up; retry shortly."),
								),
							)
						return yield* hydrateListingPage(page, { include_archived: includeArchived }, (id) =>
							retrieve(ApiKeyId.make(id)),
						)
					}),
				),
			)
			.handle("get", ({ params }) => rootOnly(retrieve(params.api_key_id)))
			.handle("archive", ({ params }) =>
				rootOnly(
					Effect.gen(function* () {
						const receipt = yield* apiKeys.send(
							new ArchiveApiKey({ api_key_id: params.api_key_id }),
						)
						yield* waitForListing(receipt, params.api_key_id)
						return yield* retrieve(params.api_key_id)
					}),
				),
			)
	}),
)
