import { canonicalJson } from "@checkfu/sdk/Security"
import { CATALOG_PROVIDERS, deriveStoredProvider } from "@checkfu/pi/catalog-providers"
import { findProvider } from "@checkfu/pi/providers"
import {
	DEFAULT_WORKSPACE_ID,
	HOST_CREDENTIAL_PROVIDER,
	ProviderCredentialId,
	isWorkspaceModelAlias,
} from "@checkfu/sdk/Schemas"
import type { CreateProviderCredentialBody } from "@checkfu/sdk/Api"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import { isPublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as Redacted from "effect/Redacted"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import type { StoredProviderDefinition } from "../Connection/ProviderCredentialRegistry.ts"
import { configuredApiCustomProviders } from "../Pi/PiCatalog.ts"
import { CheckfuApi } from "./Api.ts"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { canonicalJsonDigest, idempotentId, reject, reusedKey } from "./HttpHelpers.ts"
import { tooMuchMetadata } from "./ResourceMetadata.ts"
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

const loadSource = Effect.promise(() => import("../Connection/StoredProviderSource.ts"))

const notFound = (id: string) =>
	reject(404, `Provider credential ${id} not found.`, { resource_id: id })

const keyRefused = reject(
	400,
	"The provider refused this key (401) when Checkfu listed its models. Check the key and send it again.",
)

export const ProviderCredentialsLive = HttpApiBuilder.group(
	CheckfuApi,
	"provider_credentials",
	(handlers) =>
		Effect.gen(function* () {
			const digest = yield* Digest.Digest
			const random = yield* SecureRandom.SecureRandom
			const customProviders = yield* configuredApiCustomProviders
			const storedDefinition = (payload: CreateProviderCredentialBody) =>
				Effect.gen(function* () {
					const { provider, definition } = payload
					const curated = provider === HOST_CREDENTIAL_PROVIDER || CATALOG_PROVIDERS.has(provider)
					if (definition === undefined && curated) {
						return null
					}
					const supported = `Supported providers: ${[...CATALOG_PROVIDERS.keys()].sort().join(", ")}, an active provider in the provider index, or one described with definition.`
					const known =
						curated ||
						isWorkspaceModelAlias(provider) ||
						findProvider(provider, customProviders) !== undefined
					if (definition === undefined && known) {
						return yield* reject(
							400,
							`Provider "${provider}" cannot run with a saved key. ${supported}`,
						)
					}
					const source = yield* loadSource
					if (definition !== undefined && (known || source.isIndexedProvider(provider))) {
						return yield* reject(
							400,
							`Provider "${provider}" is already defined. Describe a provider under an ID of the workspace's own.`,
						)
					}
					const found =
						definition === undefined
							? source.indexedProviderRoute(provider)
							: source.describedProviderRoute(provider, definition)
					if (found === undefined) {
						return yield* reject(
							400,
							`Provider "${provider}" cannot run with a saved key. ${supported}`,
						)
					}
					if (typeof found === "string") {
						return yield* reject(400, `The provider definition is not valid: ${found}`)
					}
					const address = URL.parse(found.base_url)
					if (
						address === null ||
						address.search !== "" ||
						!isPublicHttpsWebhookUrl(found.base_url)
					) {
						return yield* reject(
							400,
							"A provider's base URL must be a public HTTPS address without credentials, a query or a fragment.",
						)
					}
					const { format } = found
					const derived =
						format === "openai-completions" ||
						format === "openai-responses" ||
						format === "anthropic-messages"
							? deriveStoredProvider(provider, { ...found, format })
							: undefined
					if (derived === undefined || format !== derived.spec.defaultFormat) {
						return yield* reject(
							400,
							`Provider "${provider}" cannot run with a saved key: Checkfu sends a key as a bearer token or as the bare value of one header, in the Chat Completions, Responses or Messages format.`,
						)
					}
					const stored: StoredProviderDefinition = {
						source: definition === undefined ? "indexed" : "custom",
						base_url: found.base_url,
						format: derived.spec.defaultFormat,
						header: found.header,
						value: found.value,
					}
					return stored
				})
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
						const definition = yield* storedDefinition(payload)
						const workspaceId = yield* CurrentWorkspace
						const services = yield* registry
						const metadata = payload.metadata ?? {}
						const { id, fingerprint } = yield* identity(headers["idempotency-key"], workspaceId, {
							provider: payload.provider,
							display_name: payload.display_name,
							metadata,
							...(payload.definition === undefined ? {} : { definition: payload.definition }),
						})
						const before =
							fingerprint === null ? null : yield* services.getProviderCredential(id, workspaceId)
						const credential = yield* services.createProviderCredential(
							id,
							payload.provider,
							payload.display_name,
							metadata,
							Redacted.value(payload.key),
							fingerprint,
							definition,
							workspaceId,
						)
						if (credential === "key_refused") {
							return yield* keyRefused
						}
						if (credential === null) {
							return yield* reusedKey
						}
						if (before === null) {
							yield* appendWorkspaceAudit({
								workspace_id: workspaceId,
								action: "provider_credential.created",
								resource_id: id,
								detail: { provider: payload.provider },
							})
						}
						return credential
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
						const before =
							payload.key === undefined
								? yield* services.getProviderCredential(params.credential_id, workspaceId)
								: null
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
							if (
								before?.display_name !== result.credential.display_name ||
								canonicalJson(before.metadata) !== canonicalJson(result.credential.metadata)
							) {
								yield* appendWorkspaceAudit({
									workspace_id: workspaceId,
									action: "provider_credential.updated",
									resource_id: params.credential_id,
									detail: { key_replaced: payload.key !== undefined },
								})
							}
							return result.credential
						}
						if (result.status === "key_refused") {
							return yield* keyRefused
						}
						return yield* result.status === "missing"
							? notFound(params.credential_id)
							: tooMuchMetadata
					}),
				)
				.handle("delete", ({ params }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const services = yield* registry
						const before = yield* services.getProviderCredential(params.credential_id, workspaceId)
						if (!(yield* services.deleteProviderCredential(params.credential_id, workspaceId))) {
							return yield* notFound(params.credential_id)
						}
						if (before !== null) {
							yield* appendWorkspaceAudit({
								workspace_id: workspaceId,
								action: "provider_credential.deleted",
								resource_id: params.credential_id,
							})
						}
						return { id: params.credential_id, type: "provider_credential_deleted" as const }
					}),
				)
		}),
)
