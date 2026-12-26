import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { DEFAULT_WORKSPACE_ID, OAuthClientId } from "@checkfu/sdk/Schemas"
import type { OAuthClient, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Redacted from "effect/Redacted"
import { OAuthClientRegistry } from "../Connection/OAuthClientRegistry.ts"
import type {
	OAuthClientRegistryCalls,
	StoredOAuthClient,
} from "../Connection/OAuthClientRegistry.ts"
import { issuerKey } from "../Connection/OAuthHttp.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { CheckfuApi } from "./Api.ts"
import {
	canonicalJsonDigest,
	handled,
	idempotentId,
	reject,
	reusedKey,
	sha256Json,
} from "./HttpHelpers.ts"
import { tooMuchMetadata } from "./ResourceMetadata.ts"
import { publicOrigin } from "./PublicOrigin.ts"
import { CurrentWorkspace, keepOnlyInWorkspace } from "./WorkspaceContext.ts"

const PREFIX = "oac_"
const ID_HEX_LENGTH = 32
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100

type StoredOAuthClientPage = Effect.Success<
	ReturnType<OAuthClientRegistryCalls["listOAuthClients"]>
>

const registry = Effect.gen(function* () {
	const service = yield* OAuthClientRegistry
	if (service === null) {
		return yield* reject(503, "The OAuth client registry is unavailable.")
	}
	return service
})

const loadSignIn = Effect.promise(async () => {
	const [{ apiSignIn, signInNeeds }, { connectService, connectSettingProblem }] = await Promise.all(
		[import("../Connection/ApiOAuthSignIn.ts"), import("../Connection/Catalog.ts")],
	)
	return { apiSignIn, signInNeeds, connectService, connectSettingProblem }
})

/** The authorization endpoint of each sign-in the workspace's OAuth clients can run, by service. */
export const offeredSignIns = Effect.fnUntraced(function* (
	clients: OAuthClientRegistryCalls | null,
	workspaceId: WorkspaceId,
	services: ReadonlyArray<string> | null,
) {
	const offered = new Map<string, string>()
	let page: string | null = null
	while (clients !== null) {
		const listed: StoredOAuthClientPage = yield* clients.listOAuthClients(
			workspaceId,
			page,
			MAX_LIMIT,
			null,
		)
		for (const client of listed.data) {
			if (services === null || services.includes(client.service)) {
				const { apiSignIn } = yield* loadSignIn
				const signIn = apiSignIn(client.service, client.settings)
				if (signIn !== null) {
					offered.set(client.service, signIn.api.authorization_endpoint)
				}
			}
		}
		if (listed.next_page === null) {
			break
		}
		page = listed.next_page
	}
	return offered
})

const notFound = (id: string) => reject(404, `OAuth client ${id} not found.`, { resource_id: id })

/** The connect page callback a service sends end users back to for one OAuth client. */
export const connectCallbackUrl = (origin: string, authorizationEndpoint: string) =>
	Effect.map(
		Effect.promise(() => issuerKey(new URL(authorizationEndpoint).origin)),
		(key) => `${origin}/connect/callback/${key}`,
	)

const signInFor = (
	service: string,
	settings: Readonly<Record<string, string>>,
	clientSecret: string | null | undefined,
) =>
	Effect.gen(function* () {
		const { apiSignIn, signInNeeds, connectService, connectSettingProblem } = yield* loadSignIn
		const entry = connectService(service)
		if (entry === null) {
			return yield* reject(
				400,
				`Service ${service} is not a catalog service an end user can connect.`,
			)
		}
		const unknown = Object.keys(settings).find(
			(id) => !entry.settings.some((item) => item.id === id),
		)
		if (unknown !== undefined) {
			return yield* reject(400, `${entry.name} has no setting ${unknown}.`)
		}
		const hostProblem = connectSettingProblem(service, settings)
		if (hostProblem !== undefined) {
			return yield* reject(400, hostProblem)
		}
		const signIn = apiSignIn(service, settings)
		if (signIn === null) {
			const needs = signInNeeds(service, settings)
			return yield* reject(
				400,
				needs.length > 0
					? `${entry.name} needs these settings for its OAuth sign-in: ${needs.join(", ")}.`
					: `${entry.name} has no OAuth sign-in Checkfu can run${Object.keys(settings).length > 0 ? " with these settings" : ""}.`,
			)
		}
		if (clientSecret !== undefined) {
			const auth = signIn.api.client_auth
			if (auth === "none" && clientSecret !== null) {
				return yield* reject(400, `${entry.name} takes a public client. Leave out client_secret.`)
			}
			if (
				(auth === "client_secret_basic" || auth === "client_secret_post") &&
				clientSecret === null
			) {
				return yield* reject(400, `${entry.name} needs the client_secret it issued.`)
			}
		}
		return signIn
	})

const exposed = (client: StoredOAuthClient) =>
	Effect.gen(function* () {
		const origin = yield* publicOrigin
		const { apiSignIn } = yield* loadSignIn
		const signIn = apiSignIn(client.service, client.settings)
		const redirect_uri =
			origin === undefined || signIn === null
				? ""
				: yield* connectCallbackUrl(origin, signIn.api.authorization_endpoint)
		return {
			...client,
			redirect_uri,
			last_sign_in_failure: client.last_sign_in_failure ?? null,
		} satisfies OAuthClient
	})

export const OAuthClientsLive = HttpApiBuilder.group(CheckfuApi, "oauth_clients", (handlers) =>
	Effect.gen(function* () {
		const { directory } = yield* TenantClient
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const identity = (key: string | undefined, workspaceId: WorkspaceId, body: unknown) =>
			Effect.gen(function* () {
				if (key === undefined) {
					const bytes = yield* random.randomBytes(ID_HEX_LENGTH / 2)
					return { id: OAuthClientId.make(PREFIX + Hex.encode(bytes)), fingerprint: null }
				}
				const hash = yield* idempotentId(
					digest,
					"oac",
					workspaceId === DEFAULT_WORKSPACE_ID
						? ["create", "oauth_client", "id", key]
						: ["create", "oauth_client", "id", workspaceId, key],
				)
				return {
					id: OAuthClientId.make(hash.slice(0, PREFIX.length + ID_HEX_LENGTH)),
					fingerprint: yield* canonicalJsonDigest(digest, body),
				}
			})
		return handlers
			.handle("create", ({ payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const services = yield* registry
					const settings = payload.settings ?? {}
					const secret =
						payload.client_secret === undefined || payload.client_secret === null
							? null
							: Redacted.value(payload.client_secret)
					yield* signInFor(payload.service, settings, secret)
					const input = {
						service: payload.service,
						client_id: payload.client_id,
						client_secret: secret,
						settings,
						scopes: payload.scopes ?? null,
						display_name: payload.display_name ?? null,
						metadata: payload.metadata ?? {},
					}
					const { id, fingerprint } = yield* identity(headers["idempotency-key"], workspaceId, {
						...input,
						client_secret: yield* sha256Json(digest, ["oauth_client.client_secret", secret]),
					})
					const created = yield* services.createOAuthClient(workspaceId, id, input, fingerprint)
					yield* keepOnlyInWorkspace(directory, workspaceId, services.eraseOAuthClients)
					if (created.status === "service_taken") {
						return yield* reject(
							409,
							`The workspace already has OAuth client ${created.holder} for ${payload.service}. Update it, or delete it first.`,
						)
					}
					if (created.status === "reused_key") {
						return yield* reusedKey
					}
					if (created.status === "created") {
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "oauth_client.created",
							resource_id: created.client.id,
							detail: { service: created.client.service, client_id: created.client.client_id },
						})
					}
					return yield* exposed(created.client)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const services = yield* registry
					const page = yield* services.listOAuthClients(
						workspaceId,
						query.page ?? null,
						query.limit ?? DEFAULT_LIMIT,
						query.service ?? null,
					)
					return { data: yield* Effect.forEach(page.data, exposed), next_page: page.next_page }
				}).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const services = yield* registry
					const client = yield* services.getOAuthClient(workspaceId, params.oauth_client_id)
					return client === null ? yield* notFound(params.oauth_client_id) : yield* exposed(client)
				}).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const services = yield* registry
					const current = yield* services.getOAuthClient(workspaceId, params.oauth_client_id)
					if (current === null) {
						return yield* notFound(params.oauth_client_id)
					}
					const secret =
						payload.client_secret === undefined
							? undefined
							: payload.client_secret === null
								? null
								: Redacted.value(payload.client_secret)
					if (payload.settings !== undefined || secret !== undefined) {
						yield* signInFor(current.service, payload.settings ?? current.settings, secret)
					}
					const result = yield* services.updateOAuthClient(workspaceId, params.oauth_client_id, {
						...(payload.client_id === undefined ? {} : { client_id: payload.client_id }),
						...(secret === undefined ? {} : { client_secret: secret }),
						...(payload.settings === undefined ? {} : { settings: payload.settings }),
						...(payload.scopes === undefined ? {} : { scopes: payload.scopes }),
						...(payload.display_name === undefined ? {} : { display_name: payload.display_name }),
						...(payload.metadata === undefined ? {} : { metadata: payload.metadata }),
					})
					if (result.status === "updated") {
						return yield* exposed(result.client)
					}
					return yield* result.status === "missing"
						? notFound(params.oauth_client_id)
						: tooMuchMetadata
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const services = yield* registry
					const before = yield* services.getOAuthClient(workspaceId, params.oauth_client_id)
					if (!(yield* services.deleteOAuthClient(workspaceId, params.oauth_client_id))) {
						return yield* notFound(params.oauth_client_id)
					}
					if (before !== null) {
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "oauth_client.deleted",
							resource_id: params.oauth_client_id,
						})
					}
					return { id: params.oauth_client_id, type: "oauth_client_deleted" as const }
				}).pipe(handled),
			)
	}),
)
