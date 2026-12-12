import { CATALOG_PROVIDERS } from "@checkfu/pi/catalog-providers"
import {
	DEFAULT_WORKSPACE_ID,
	HOST_CREDENTIAL_PROVIDER,
	ProviderCredentialId,
} from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as Redacted from "effect/Redacted"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import { CheckfuApi } from "./Api.ts"
import { canonicalJsonDigest, idempotentId, reject, reusedKey } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const PREFIX = "pcrd_"
const ID_HEX_LENGTH = 32
const DEFAULT_LIMIT = 50

const registry = Effect.gen(function* () {
	const service = yield* ProviderCredentialRegistry
	if (service === null) {
		return yield* reject(503, "The provider credential registry is unavailable.")
	}
	return service
})

const notFound = (id: string) => reject(404, `Provider credential ${id} not found.`)

export const ProviderCredentialsLive = HttpApiBuilder.group(
	CheckfuApi,
	"provider_credentials",
	(handlers) =>
		Effect.gen(function* () {
			const digest = yield* Digest.Digest
			const random = yield* SecureRandom.SecureRandom
			const identity = (key: string | undefined, workspaceId: WorkspaceId, body: unknown) =>
				Effect.gen(function* () {
					if (key === undefined) {
						const bytes = yield* random.randomBytes(ID_HEX_LENGTH / 2)
						return { id: ProviderCredentialId.make(PREFIX + Hex.encode(bytes)), fingerprint: null }
					}
					const hash = yield* idempotentId(
						digest,
						"pcrd",
						workspaceId === DEFAULT_WORKSPACE_ID
							? ["create", "provider_credential", "id", key]
							: ["create", "provider_credential", "id", workspaceId, key],
					)
					return {
						id: ProviderCredentialId.make(hash.slice(0, PREFIX.length + ID_HEX_LENGTH)),
						fingerprint: yield* canonicalJsonDigest(digest, body),
					}
				})
			return handlers
				.handle("create", ({ payload, headers }) =>
					Effect.gen(function* () {
						if (
							payload.provider !== HOST_CREDENTIAL_PROVIDER &&
							!CATALOG_PROVIDERS.has(payload.provider)
						) {
							return yield* reject(
								400,
								`Provider "${payload.provider}" cannot run with a saved key. Supported providers: ${[...CATALOG_PROVIDERS.keys()].sort().join(", ")}.`,
							)
						}
						const workspaceId = yield* CurrentWorkspace
						const services = yield* registry
						const metadata = payload.metadata ?? {}
						const { id, fingerprint } = yield* identity(headers["idempotency-key"], workspaceId, {
							provider: payload.provider,
							display_name: payload.display_name,
							metadata,
						})
						const credential = yield* services.createProviderCredential(
							id,
							payload.provider,
							payload.display_name,
							metadata,
							Redacted.value(payload.key),
							fingerprint,
							null,
							workspaceId,
						)
						return credential ?? (yield* reusedKey)
					}),
				)
				.handle("list", ({ query }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const services = yield* registry
						return yield* services.listProviderCredentials(
							query.page ?? null,
							query.limit ?? DEFAULT_LIMIT,
							workspaceId,
						)
					}),
				)
				.handle("get", ({ params }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const services = yield* registry
						return (
							(yield* services.getProviderCredential(params.credential_id, workspaceId)) ??
							(yield* notFound(params.credential_id))
						)
					}),
				)
				.handle("update", ({ params, payload }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const services = yield* registry
						const result = yield* services.updateProviderCredential(
							params.credential_id,
							{
								...(payload.display_name === undefined
									? {}
									: { display_name: payload.display_name }),
								...(payload.metadata === undefined ? {} : { metadata: payload.metadata }),
								...(payload.key === undefined ? {} : { secret: Redacted.value(payload.key) }),
							},
							workspaceId,
						)
						if (result.status === "updated") {
							return result.credential
						}
						return yield* result.status === "missing"
							? notFound(params.credential_id)
							: reject(400, "Metadata may contain up to 16 key/value pairs.")
					}),
				)
				.handle("delete", ({ params }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const services = yield* registry
						if (!(yield* services.deleteProviderCredential(params.credential_id, workspaceId))) {
							return yield* notFound(params.credential_id)
						}
						return { id: params.credential_id, type: "provider_credential_deleted" as const }
					}),
				)
		}),
)
