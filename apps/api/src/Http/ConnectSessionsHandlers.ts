import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as ByteSize from "effect/ByteSize"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { connectSigningSecret, readConnectToken } from "../Connection/ConnectToken.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { CheckfuApi, CreateCredentialBody, statusOf } from "./Api.ts"
import { CONNECT_PAGE_STYLE, formPage, messagePage, servicesPage } from "./ConnectPage.ts"
import { handled } from "./HttpHelpers.ts"
import { CredentialCreator } from "./VaultsHandlers.ts"

const loadCatalog = Effect.promise(() => import("../Connection/Catalog.ts"))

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
