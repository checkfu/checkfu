import { VaultId } from "@checkfu/domain/Vault"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as ByteSize from "effect/ByteSize"
import * as Clock from "effect/Clock"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { mintConnectToken, readConnectToken } from "../Connection/ConnectToken.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { deriveWebhookSigningSecret, WebhookSigningMasterKey } from "../Webhooks/WebhookSigning.ts"
import { CheckfuApi, CreateCredentialBody, statusOf } from "./Api.ts"
import { CONNECT_PAGE_STYLE, formPage, messagePage, servicesPage } from "./ConnectPage.ts"
import { upsertEndUserVault } from "./EndUserVaults.ts"
import { handled, reject } from "./HttpHelpers.ts"
import { CredentialCreator } from "./VaultsHandlers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const loadCatalog = Effect.promise(() => import("../Connection/Catalog.ts"))

export const connectSigningSecret = Effect.gen(function* () {
	const mac = yield* Mac.Mac
	const { key } = yield* WebhookSigningMasterKey
	return () =>
		Effect.flatMap(key, (master) =>
			deriveWebhookSigningSecret(mac, master, {
				webhookId: "connect-session",
				secretRevision: 1,
				secretSalt: "connect-session-token",
			}),
		)
})

export const ConnectSessionsLive = HttpApiBuilder.group(
	CheckfuApi,
	"connect_sessions",
	(handlers) =>
		Effect.gen(function* () {
			const tenants = yield* TenantClient
			const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
			const random = yield* SecureRandom.SecureRandom
			const signingSecret = yield* connectSigningSecret
			return handlers.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					if ((payload.end_user === undefined) === (payload.vault_id === undefined)) {
						return yield* reject(400, "Send exactly one of end_user and vault_id.")
					}
					const returnUrl =
						payload.return_url === undefined ? null : parsePublicHttpsWebhookUrl(payload.return_url)
					if (payload.return_url !== undefined && returnUrl === null) {
						return yield* reject(400, "return_url must be an HTTPS URL on a public host.")
					}
					const services = payload.services === undefined ? null : [...new Set(payload.services)]
					if (services !== null) {
						const { connectableService } = yield* loadCatalog
						const refused = services.find((id) => connectableService(id) === null)
						if (refused !== undefined) {
							return yield* reject(400, `Service ${refused} has no key an end user can connect.`)
						}
					}
					const vault =
						payload.vault_id === undefined
							? (yield* upsertEndUserVault(
									{ tenants, webhookEvents, random },
									{ workspace_id: workspaceId, end_user: payload.end_user ?? "" },
								)).vault
							: yield* tenants.forTenant(workspaceId).getVault(payload.vault_id)
					if (vault === null || vault.status === "deleted" || vault.workspace_id !== workspaceId) {
						return yield* reject(404, `Vault ${payload.vault_id} not found.`)
					}
					if (vault.status === "archived") {
						return yield* reject(409, "Vault is archived and cannot be modified.")
					}
					const request = yield* HttpServerRequest.HttpServerRequest
					const url =
						URL.parse(request.originalUrl) ?? Option.getOrNull(HttpServerRequest.toURL(request))
					if (url === null) {
						return yield* reject(400, "Invalid request URL.")
					}
					const exp =
						Math.floor((yield* Clock.currentTimeMillis) / 1000) + (payload.expires_in ?? 900)
					const secret = yield* signingSecret()
					const vault_id = VaultId.make(vault.id)
					const token = yield* Effect.promise(() =>
						mintConnectToken(
							{
								workspace_id: workspaceId,
								vault_id,
								services,
								return_url: returnUrl,
								exp,
							},
							secret,
						),
					)
					return {
						type: "connect_session" as const,
						token,
						url: `${url.origin}/v1/connect/${token}`,
						vault_id,
						end_user: vault.end_user,
						expires_at: DateTime.makeUnsafe(exp * 1000),
					}
				}).pipe(handled),
			)
		}),
)

const MAX_CONNECT_FORM_BYTES = 16 * 1024
const decodeCredentialBody = Schema.decodeUnknownOption(Schema.toCodecJson(CreateCredentialBody))
const unavailable = messagePage("Link not available", "This link is not valid or has expired.")
const notAccepted = messagePage("Form not accepted", "Send the form from this page.")
const noService = messagePage("Service not available", "This link cannot connect that service.")

export const ConnectPagesLive = HttpApiBuilder.group(CheckfuApi, "connect_pages", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const signingSecret = yield* connectSigningSecret
		const createCredential = yield* CredentialCreator
		const styleHash = Base64.encode(
			new Uint8Array(
				yield* Effect.promise(() =>
					crypto.subtle.digest("SHA-256", new TextEncoder().encode(CONNECT_PAGE_STYLE)),
				),
			),
		)
		const page = (status: number, body: string, returnUrl: string | null = null) =>
			HttpServerResponse.text(body, {
				status,
				contentType: "text/html; charset=utf-8",
				headers: {
					"content-security-policy": `default-src 'none'; style-src 'sha256-${styleHash}'; form-action 'self'${
						returnUrl === null ? "" : ` ${new URL(returnUrl).origin}`
					}; frame-ancestors 'none'; base-uri 'none'`,
					"referrer-policy": "no-referrer",
					"cache-control": "no-store",
					"x-content-type-options": "nosniff",
				},
			})

		const opened = Effect.fnUntraced(function* (token: string) {
			const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
			const secret = yield* signingSecret()
			const claims = yield* Effect.promise(() => readConnectToken(token, secret, now))
			if (claims === null || claims === "expired") {
				return page(claims === null ? 401 : 410, unavailable)
			}
			const workspace =
				claims.workspace_id === DEFAULT_WORKSPACE_ID
					? "active"
					: (yield* tenants.directory.getWorkspace(claims.workspace_id))?.status
			const vault = yield* tenants.forTenant(claims.workspace_id).getVault(claims.vault_id)
			if (
				workspace !== "active" ||
				vault?.status !== "active" ||
				vault.workspace_id !== claims.workspace_id
			) {
				return page(410, unavailable)
			}
			const { connectableServices } = yield* loadCatalog
			const { services } = claims
			const offered =
				services === null
					? connectableServices()
					: connectableServices().filter(({ id }) => services.includes(id))
			return { ...claims, offered, service: (id: string) => offered.find((s) => s.id === id) }
		})

		return handlers
			.handleRaw("show", ({ params, query }) =>
				Effect.gen(function* () {
					const session = yield* opened(params.token)
					if (HttpServerResponse.isHttpServerResponse(session)) {
						return session
					}
					const [only, ...others] = session.offered
					const id = query.service ?? (others.length === 0 ? only?.id : undefined)
					if (id === undefined) {
						return page(200, servicesPage(session.offered))
					}
					const service = session.service(id)
					return service === undefined
						? page(404, noService)
						: page(200, formPage(service, {}), session.return_url)
				}),
			)
			.handleRaw("submit", ({ params, request }) =>
				Effect.gen(function* () {
					const session = yield* opened(params.token)
					if (HttpServerResponse.isHttpServerResponse(session)) {
						return session
					}
					if (
						!(request.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")
					) {
						return page(415, notAccepted)
					}
					const text = yield* request.text.pipe(
						Effect.provideService(
							HttpIncomingMessage.MaxBodySize,
							ByteSize.bytes(MAX_CONNECT_FORM_BYTES),
						),
						Effect.option,
					)
					if (Option.isNone(text)) {
						return page(413, notAccepted)
					}
					const form = new URLSearchParams(text.value)
					const service = session.service(form.get("service") ?? "")
					if (service === undefined) {
						return page(404, noService)
					}
					const values = Object.fromEntries(
						service.settings.flatMap(({ id }) => {
							const value = form.get(`setting.${id}`)?.trim() ?? ""
							return value === "" ? [] : [[id, value] as const]
						}),
					)
					const again = (status: number, message: string) =>
						page(status, formPage(service, values, message), session.return_url)
					const credential = form.get("credential") ?? ""
					const body = decodeCredentialBody({
						auth: {
							type: "catalog",
							service: service.id,
							credential,
							settings: values,
							token: form.get("token") ?? "",
						},
					})
					if (Option.isNone(body) || !service.credentials.some(({ id }) => id === credential)) {
						return again(400, "Check the values and try again.")
					}
					const failure = yield* createCredential(
						session.workspace_id,
						session.vault_id,
						body.value,
					).pipe(
						handled,
						Effect.as(null),
						Effect.catch((error) => Effect.succeed(error)),
					)
					if (failure !== null) {
						const status = statusOf(failure)
						return again(
							status,
							status === 400 ? failure.error.message : "The key could not be saved. Try again.",
						)
					}
					if (session.return_url === null) {
						return page(
							200,
							messagePage("Connected", `${service.name} is connected. You can close this page.`),
						)
					}
					const target = new URL(session.return_url)
					target.searchParams.set("status", "connected")
					target.searchParams.set("service", service.id)
					return HttpServerResponse.empty({
						status: 303,
						headers: {
							location: target.href,
							"referrer-policy": "no-referrer",
							"cache-control": "no-store",
						},
					})
				}),
			)
	}),
)
