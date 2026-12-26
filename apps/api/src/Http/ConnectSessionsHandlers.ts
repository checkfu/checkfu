import type { VaultId } from "@checkfu/domain/Vault"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as ByteSize from "effect/ByteSize"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Base64 from "effect/encoding/Base64"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { readConnectToken } from "../Connection/ConnectToken.ts"
import { retainInWorkerContext } from "../CloudflareWaitUntil.ts"
import { OAuthClientRegistry } from "../Connection/OAuthClientRegistry.ts"
import type { ConnectSignInOutcome } from "../Connection/OAuthClientRegistry.ts"
import { TokenSigning } from "../Session/TokenSigning.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { CheckfuApi, CreateCatalogCredentialBody, CreateCredentialBody, statusOf } from "./Api.ts"
import { CONNECT_PAGE_STYLE, formPage, messagePage, servicesPage } from "./ConnectPage.ts"
import { handled } from "./HttpHelpers.ts"
import { connectCallbackUrl, offeredSignIns } from "./OAuthClientsHandlers.ts"
import { publicOrigin } from "./PublicOrigin.ts"
import { CatalogCredentialNetwork, CredentialCreator } from "./VaultsHandlers.ts"
import type { ConnectRefused } from "./VaultsHandlers.ts"

const loadCatalog = Effect.promise(() => import("../Connection/Catalog.ts"))
const loadSignIn = Effect.promise(async () => {
	const [{ apiSignIn, sharesTarget }, connect] = await Promise.all([
		import("../Connection/ApiOAuthSignIn.ts"),
		import("../Connection/ConnectSignIn.ts"),
	])
	return { apiSignIn, sharesTarget, connect }
})

const MAX_CONNECT_FORM_BYTES = 16 * 1024
const MAX_CALLBACK_VALUE_LENGTH = 8192
const decodeCredentialBody = Schema.decodeUnknownOption(
	Schema.toCodecJson(CreateCatalogCredentialBody),
)
const decodeOAuthCredentialBody = Schema.decodeUnknownOption(
	Schema.toCodecJson(CreateCredentialBody),
)
const unavailable = messagePage("Link not available", "This link is not valid or has expired.")
const notAccepted = messagePage("Form not accepted", "Send the form from this page.")
const paused = messagePage(
	"Workspace paused",
	`This workspace is not accepting new connections right now (${ERROR_CODES.workspacePaused}). Try again later.`,
)
const noService = messagePage("Service not available", "This link cannot connect that service.")
const noSignIn = messagePage("Sign-in not available", "This link cannot sign in to that service.")
const signInRefused = messagePage(
	"Sign-in not accepted",
	"This sign-in is not valid, was already used, or has expired. Start again from the link.",
)
const signInChanged = messagePage(
	"Sign-in not available",
	"This sign-in can no longer finish. Start again from the link.",
)
const signInDenied = messagePage(
	"Not connected",
	"The service did not finish the sign-in. Start again from the link.",
)

const refusal = ({ message }: ConnectRefused) => Effect.succeed({ refused: message })

const noStore = { "referrer-policy": "no-referrer", "cache-control": "no-store" }
const seeOther = (location: string) =>
	HttpServerResponse.empty({ status: 303, headers: { location, ...noStore } })

// Each sign-in has its own cookie, so several can be open at once. Only an https page can hold a Secure one.
const browserCookie = ({ protocol }: URL, attempt: string) =>
	`${protocol === "https:" ? "__Host-" : ""}checkfu_connect_${attempt}`

type SavedConnection = {
	readonly service: string
	readonly vault_id: string
	readonly credential_id: string
}
type IncompleteStatus = "cancelled" | "expired" | "failed"
const returnTarget = (
	returnUrl: string,
	result:
		| ({ readonly status: "connected" } & SavedConnection)
		| { readonly status: IncompleteStatus; readonly service?: string; readonly vault_id?: string },
) => {
	const target = new URL(returnUrl)
	for (const name of ["status", "service", "vault_id", "credential_id"]) {
		target.searchParams.delete(name)
	}
	for (const [name, value] of Object.entries(result)) {
		target.searchParams.set(name, value)
	}
	return target.href
}

const returnToApp = (
	returnUrl: string | null,
	status: IncompleteStatus,
	fields: { readonly service?: string; readonly vault_id?: string } = {},
) => (returnUrl === null ? null : returnTarget(returnUrl, { status, ...fields }))

const connected = (returnUrl: string, saved: SavedConnection) =>
	seeOther(returnTarget(returnUrl, { status: "connected", ...saved }))

// One value of a callback parameter: null when absent, undefined when repeated or too long.
const single = (params: URLSearchParams, name: string) => {
	const values = params.getAll(name)
	if (values.length === 0) {
		return null
	}
	const [value] = values
	return values.length === 1 && value !== undefined && value.length <= MAX_CALLBACK_VALUE_LENGTH
		? value
		: undefined
}

export const ConnectPagesLive = HttpApiBuilder.group(CheckfuApi, "connect_pages", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const connectKeys = (yield* TokenSigning)("connect")
		const credentials = yield* CredentialCreator
		const registry = yield* OAuthClientRegistry
		const network = yield* CatalogCredentialNetwork
		const styleHash = Base64.encode(
			new Uint8Array(
				yield* Effect.promise(() =>
					crypto.subtle.digest("SHA-256", new TextEncoder().encode(CONNECT_PAGE_STYLE)),
				),
			),
		)
		const page = (
			status: number,
			body: ReturnType<typeof messagePage>,
			back: string | null = null,
			formTargets: ReadonlyArray<string | null> = [],
		) => {
			const origins = new Set(
				formTargets.flatMap((url) => (url === null ? [] : [new URL(url).origin])),
			)
			return HttpServerResponse.text(body(back), {
				status,
				contentType: "text/html; charset=utf-8",
				headers: {
					"content-security-policy": `default-src 'none'; style-src 'sha256-${styleHash}'; form-action 'self'${[
						...origins,
					]
						.map((origin) => ` ${origin}`)
						.join("")}; frame-ancestors 'none'; base-uri 'none'`,
					"x-content-type-options": "nosniff",
					...noStore,
				},
			})
		}

		// A link into a paused workspace saves nothing, like any other new work there.
		const vaultRefusal = Effect.fnUntraced(function* (
			workspaceId: WorkspaceId,
			vaultId: string,
			back: string | null,
		) {
			const workspace = yield* tenants.directory.getWorkspace(workspaceId)
			const vault = yield* tenants.forTenant(workspaceId).getVault(vaultId)
			const active =
				(workspaceId === DEFAULT_WORKSPACE_ID || workspace?.status === "active") &&
				vault?.status === "active" &&
				vault.workspace_id === workspaceId
			if (!active) {
				return page(410, unavailable, back)
			}
			return workspace?.paused === true ? page(409, paused, back) : null
		})

		const opened = Effect.fnUntraced(function* (token: string) {
			const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
			const keys = yield* connectKeys
			const claims = yield* Effect.promise(() => readConnectToken(token, keys, now))
			if (claims === null) {
				return page(401, unavailable)
			}
			if ("expired" in claims) {
				return page(410, unavailable, returnToApp(claims.return_url, "expired"))
			}
			const refused = yield* vaultRefusal(
				claims.workspace_id,
				claims.vault_id,
				returnToApp(claims.return_url, "failed"),
			)
			if (refused !== null) {
				return refused
			}
			const { connectServices } = yield* loadCatalog
			const { services } = claims
			const signIns = yield* offeredSignIns(registry, claims.workspace_id, services)
			const offered = connectServices().filter(
				({ id, credentials }) =>
					(services === null || services.includes(id)) &&
					(credentials.length > 0 || signIns.has(id)),
			)
			return {
				...claims,
				offered,
				service: (id: string) => offered.find((s) => s.id === id),
				signIn: (id: string) => signIns.get(id) ?? null,
			}
		})

		const requestUrl = Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			const origin = yield* publicOrigin
			const url =
				URL.parse(request.originalUrl) ?? Option.getOrNull(HttpServerRequest.toURL(request))
			return origin === undefined || url === null
				? null
				: new URL(url.pathname + url.search, origin)
		})

		const startSignIn = Effect.fnUntraced(function* (
			token: string,
			session: {
				readonly workspace_id: WorkspaceId
				readonly vault_id: VaultId
				readonly return_url: string | null
				readonly exp: number
			},
			service: string,
		) {
			const found =
				registry === null
					? null
					: yield* registry.oauthClientForService(session.workspace_id, service)
			const { apiSignIn, connect } = yield* loadSignIn
			const signIn = found === null ? null : apiSignIn(service, found.client.settings)
			const url = yield* requestUrl
			if (registry === null || found === null || signIn === null || url === null) {
				return page(404, noSignIn, returnToApp(session.return_url, "failed", { service }))
			}
			const now = yield* Clock.currentTimeMillis
			const redirect_uri = yield* connectCallbackUrl(url.origin, signIn.api.authorization_endpoint)
			const fresh = yield* Effect.promise(() => connect.newConnectSignIn())
			const tokenHash = yield* Effect.promise(() => connect.connectTokenHash(token))
			const browserHash = yield* Effect.promise(() => connect.connectBrowserHash(fresh.browser))
			const connectExpiresAt = session.exp * 1000
			const begun = yield* registry.beginConnectSignIn(session.vault_id, {
				id: fresh.attempt,
				nonce: fresh.nonce,
				verifier: fresh.verifier,
				workspace_id: session.workspace_id,
				service,
				oauth_client_id: found.client.id,
				token_hash: tokenHash,
				return_url: session.return_url,
				redirect_uri,
				connect_expires_at: connectExpiresAt,
				expires_at: Math.min(now + connect.CONNECT_SIGN_IN_TTL_MS, connectExpiresAt),
			})
			if (!begun) {
				return page(429, signInChanged, returnToApp(session.return_url, "failed", { service }))
			}
			const keys = yield* connectKeys
			const state = yield* Effect.promise(() =>
				connect.signConnectState(
					{
						attempt: fresh.attempt,
						vault_id: session.vault_id,
						service,
						nonce: fresh.nonce,
						token: tokenHash,
						browser: browserHash,
						exp: session.exp,
					},
					keys,
				),
			)
			return seeOther(
				connect.connectAuthorizationUrl(signIn, {
					client_id: found.client.client_id,
					scopes: found.client.scopes,
					redirect_uri,
					state,
					challenge: fresh.challenge,
				}).href,
			).pipe(
				HttpServerResponse.setCookieUnsafe(browserCookie(url, fresh.attempt), fresh.browser, {
					path: "/",
					httpOnly: true,
					secure: url.protocol === "https:",
					sameSite: "lax",
					maxAge: connect.CONNECT_SIGN_IN_TTL_MS,
				}),
			)
		})

		const finishSignIn = Effect.fnUntraced(function* (url: URL) {
			const query = url.searchParams
			const stateText = single(query, "state")
			const code = single(query, "code")
			const denial = single(query, "error")
			if (
				typeof stateText !== "string" ||
				code === undefined ||
				denial === undefined ||
				(code === null) === (denial === null)
			) {
				return page(400, signInRefused)
			}
			const { apiSignIn, sharesTarget, connect } = yield* loadSignIn
			const keys = yield* connectKeys
			const state = yield* Effect.promise(() => connect.readConnectState(stateText, keys))
			if (state === null || registry === null) {
				return page(400, signInRefused)
			}
			const now = yield* Clock.currentTimeMillis
			if (state.exp * 1000 <= now) {
				return page(410, unavailable)
			}
			const { cookies } = yield* HttpServerRequest.HttpServerRequest
			const held = cookies[browserCookie(url, state.attempt)] ?? ""
			if ((yield* Effect.promise(() => connect.connectBrowserHash(held))) !== state.browser) {
				return page(400, signInRefused)
			}
			const attempt = yield* registry.takeConnectSignIn(state.vault_id, state.attempt, state.nonce)
			if (
				attempt === null ||
				attempt.token_hash !== state.token ||
				attempt.service !== state.service ||
				attempt.redirect_uri !== `${url.origin}${url.pathname}`
			) {
				return page(400, signInRefused)
			}
			const destination = { service: attempt.service, vault_id: state.vault_id }
			const failed = returnToApp(attempt.return_url, "failed", destination)
			// The page's answer never waits for this record or fails with it.
			const record = (outcome: ConnectSignInOutcome) =>
				Effect.gen(function* () {
					const written = yield* registry
						.recordConnectSignIn(attempt.workspace_id, attempt.oauth_client_id, outcome)
						.pipe(Effect.ignoreCause, Effect.forkDetach({ startImmediately: true }))
					yield* retainInWorkerContext(Effect.asVoid(Fiber.await(written)))
				})
			if (denial !== null) {
				if (denial !== "access_denied") {
					yield* record({ failure: "authorization_refused", updated_at: null })
				}
				const target =
					denial === "access_denied"
						? returnToApp(attempt.return_url, "cancelled", destination)
						: failed
				return target === null ? page(400, signInDenied) : seeOther(target)
			}
			const refused = yield* vaultRefusal(attempt.workspace_id, state.vault_id, failed)
			if (refused !== null) {
				return refused
			}
			const found = yield* registry.oauthClientForService(attempt.workspace_id, attempt.service)
			const signIn = found === null ? null : apiSignIn(attempt.service, found.client.settings)
			if (
				found === null ||
				signIn === null ||
				found.client.id !== attempt.oauth_client_id ||
				(yield* connectCallbackUrl(url.origin, signIn.api.authorization_endpoint)) !==
					attempt.redirect_uri
			) {
				return page(410, signInChanged, failed)
			}
			const tokens = yield* Effect.tryPromise({
				try: () =>
					connect.exchangeConnectCode(
						signIn,
						{
							client_id: found.client.client_id,
							client_secret: found.client_secret,
							code: code ?? "",
							verifier: attempt.verifier,
							redirect_uri: attempt.redirect_uri,
						},
						{ fetch: network, now: () => now },
					),
				catch: (error) =>
					connect.isExchangeFailed(error) ? error.reason : ("unusable_answer" as const),
			}).pipe(Effect.result)
			const { updated_at } = found.client
			if (Result.isFailure(tokens)) {
				yield* record({ failure: tokens.failure, updated_at })
				return page(502, signInDenied, failed)
			}
			const { access_token, refresh_token, expires_at } = tokens.success
			const auth = connect.connectClientAuth(signIn, found.client_secret)
			const body = decodeOAuthCredentialBody({
				display_name: signIn.name,
				auth: {
					type: "api_oauth",
					scope: signIn.auth.scope,
					send: signIn.auth.send,
					access_token,
					expires_at:
						expires_at === null ? null : DateTime.formatIso(DateTime.makeUnsafe(expires_at)),
					refresh:
						refresh_token === null
							? null
							: {
									refresh_token,
									token_endpoint: signIn.api.token_endpoint,
									client_id: found.client.client_id,
									client_secret: auth === "none" ? null : found.client_secret,
									token_endpoint_auth: auth,
								},
				},
			})
			if (Option.isNone(body)) {
				yield* record({ failure: "unusable_answer", updated_at })
				return page(502, signInDenied, failed)
			}
			yield* record({ failure: null, updated_at })
			const saved = yield* credentials
				.connect(attempt.workspace_id, state.vault_id, body.value, {
					service: attempt.service,
					sharesTarget: sharesTarget(
						attempt.service,
						found.client.settings,
						signIn.auth.scope.targets[0],
					),
					refreshRedirectUri:
						signIn.api.refresh_redirect === true ? attempt.redirect_uri : undefined,
				})
				.pipe(Effect.catchTag("ConnectRefused", refusal), handled, Effect.result)
			if (Result.isFailure(saved)) {
				return page(
					statusOf(saved.failure),
					messagePage(
						"Not connected",
						"The sign-in could not be saved. Start again from the link.",
					),
					failed,
				)
			}
			if (typeof saved.success !== "string") {
				return page(409, messagePage("Not connected", saved.success.refused), failed)
			}
			const name = signIn.name
			return attempt.return_url === null
				? page(200, messagePage("Connected", `${name} is connected. You can close this page.`))
				: connected(attempt.return_url, {
						service: attempt.service,
						vault_id: state.vault_id,
						credential_id: saved.success,
					})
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
					if (only === undefined) {
						return page(404, noService, returnToApp(session.return_url, "failed"))
					}
					if (id === undefined) {
						return page(
							200,
							servicesPage(session.offered),
							returnToApp(session.return_url, "cancelled"),
						)
					}
					const service = session.service(id)
					if (service === undefined) {
						return page(404, noService, returnToApp(session.return_url, "failed"))
					}
					const authorization = session.signIn(service.id)
					return page(
						200,
						formPage(service, {}, undefined, authorization !== null),
						returnToApp(session.return_url, "cancelled", { service: service.id }),
						[session.return_url, authorization],
					)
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
						return page(415, notAccepted, returnToApp(session.return_url, "failed"))
					}
					const text = yield* request.text.pipe(
						Effect.provideService(
							HttpIncomingMessage.MaxBodySize,
							ByteSize.bytes(MAX_CONNECT_FORM_BYTES),
						),
						Effect.option,
					)
					if (Option.isNone(text)) {
						return page(413, notAccepted, returnToApp(session.return_url, "failed"))
					}
					const form = new URLSearchParams(text.value)
					const service = session.service(form.get("service") ?? "")
					if (service === undefined) {
						return page(404, noService, returnToApp(session.return_url, "failed"))
					}
					if (form.get("intent") === "sign_in") {
						return yield* startSignIn(params.token, session, service.id)
					}
					const values = Object.fromEntries(
						service.settings.flatMap(({ id }) => {
							const value = form.get(`setting.${id}`)?.trim() ?? ""
							return value === "" ? [] : [[id, value] as const]
						}),
					)
					const authorization = session.signIn(service.id)
					const again = (status: number, message: string) =>
						page(
							status,
							formPage(service, values, message, authorization !== null),
							returnToApp(session.return_url, "cancelled", { service: service.id }),
							[session.return_url, authorization],
						)
					const credential = form.get("credential") ?? ""
					const body = decodeCredentialBody({
						service: service.id,
						credential,
						settings: values,
						token: form.get("token") ?? "",
					})
					if (Option.isNone(body) || !service.credentials.some(({ id }) => id === credential)) {
						return again(400, "Check the values and try again.")
					}
					const saved = yield* credentials
						.connectFromCatalog(session.workspace_id, session.vault_id, body.value)
						.pipe(Effect.catchTag("ConnectRefused", refusal), handled, Effect.result)
					if (Result.isFailure(saved)) {
						const status = statusOf(saved.failure)
						return again(
							status,
							status === 400
								? saved.failure.error.message
								: "The key could not be saved. Try again.",
						)
					}
					if (typeof saved.success !== "string") {
						return again(409, saved.success.refused)
					}
					if (session.return_url === null) {
						return page(
							200,
							messagePage("Connected", `${service.name} is connected. You can close this page.`),
						)
					}
					return connected(session.return_url, {
						service: service.id,
						vault_id: session.vault_id,
						credential_id: saved.success,
					})
				}),
			)
			.handleRaw("callback", () =>
				Effect.gen(function* () {
					const url = yield* requestUrl
					return url === null ? page(400, signInRefused) : yield* finishSignIn(url)
				}),
			)
	}),
)
