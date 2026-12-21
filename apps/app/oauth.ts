import { makeRpcStub } from "@alchemy.run/cloudflare/Workers/Rpc"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { ApiShape } from "../api/src/Api.ts"
import { McpPreviewRequest } from "../api/src/Connection/McpPreview.ts"
import { readOAuthForm } from "./src/oauth-form.ts"
import {
	authenticateDashboardSession,
	randomOwnerId,
	signOwnerMessage,
	verifyOwnerMessage,
} from "./sessions.ts"

type OwnerApi = Pick<
	ApiShape,
	| "startMcpAuthorization"
	| "stageMcpAuthorization"
	| "confirmMcpAuthorization"
	| "mcpAuthorizationStatus"
	| "previewMcpTools"
>
interface Env {
	readonly OWNER_API?: unknown
	readonly CHECKFU_DASHBOARD_SECRET?: string
}
const TTL = 300
const ID = /^[A-Za-z0-9_-]{1,128}$/u
const RANDOM = /^[A-Za-z0-9_-]{43}$/u
const SERVICE = /^[a-z][a-z0-9_-]{0,79}$/u
const CALLBACK = /^\/connections\/callback(?:\/[a-f0-9]{64})?$/u
const CLIENT = /^\/\.well-known\/oauth-client(?:\/[a-f0-9]{64})?$/u
const HEADERS = {
	"cache-control": "no-store",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"content-security-policy":
		"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
}
const response = (status: number, message = "The connection could not be completed.") =>
	new Response(message, { status, headers: HEADERS })
const redirect = (url: string, cookie?: string) =>
	new Response(null, {
		status: 303,
		headers: {
			...HEADERS,
			location: url,
			...(cookie === undefined ? {} : { "set-cookie": cookie }),
		},
	})
const attemptCookie = (attempt: string, value: string, age = TTL) =>
	`__Host-checkfu_oauth_${attempt}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`
const cookieValue = (request: Request, attempt: string) => {
	const name = `__Host-checkfu_oauth_${attempt}=`
	const values = (request.headers.get("cookie") ?? "").split(";").map((part) => part.trim())
	const matches = values.filter((part) => part.startsWith(name))
	return matches.length === 1 ? matches[0]?.slice(name.length) : undefined
}
const one = (params: URLSearchParams, key: string) => {
	const values = params.getAll(key)
	return values.length === 1 ? values[0] : undefined
}
const routing = (params: URLSearchParams) => {
	const vault = one(params, "vault")
	const attempt = one(params, "attempt")
	return vault !== undefined && ID.test(vault) && attempt !== undefined && RANDOM.test(attempt)
		? { vault, attempt }
		: undefined
}
const message = (origin: string, vault: string, attempt: string, value: string) =>
	`${origin}:${vault}:${attempt}:${value}`
const readAttempt = async (
	request: Request,
	key: string,
	now: number,
	vault: string,
	attempt: string,
) => {
	const value = cookieValue(request, attempt)
	if (value === undefined) {
		return undefined
	}
	const [version, expiry, nonce, state, path, signature, excess] = value.split(".")
	const expires = Number(expiry)
	if (
		version !== "1" ||
		!Number.isSafeInteger(expires) ||
		expires <= now ||
		expires > now + TTL * 1000 ||
		nonce === undefined ||
		!RANDOM.test(nonce) ||
		state === undefined ||
		!RANDOM.test(state) ||
		path === undefined ||
		!(path === "root" || /^[a-f0-9]{64}$/u.test(path)) ||
		signature === undefined ||
		excess !== undefined
	) {
		return undefined
	}
	const unsigned = `${version}.${expiry}.${nonce}.${state}.${path}`
	if (
		!(await verifyOwnerMessage(
			key,
			message(new URL(request.url).origin, vault, attempt, unsigned),
			signature,
		))
	) {
		return undefined
	}
	return {
		nonce,
		state: `${vault}.${attempt}.${state}`,
		path: `/connections/callback${path === "root" ? "" : `/${path}`}`,
	}
}

export const ownerOAuthRoutes = async (
	request: Request,
	env: Env,
	now: number,
): Promise<Response | undefined> => {
	const url = new URL(request.url)
	if (CLIENT.test(url.pathname) && request.method === "GET") {
		const suffix = url.pathname.slice("/.well-known/oauth-client".length)
		return Response.json(
			{
				client_id: `${url.origin}${url.pathname}`,
				client_name: "Agent workspace",
				redirect_uris: [`${url.origin}/connections/callback${suffix}`],
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
				application_type: "web",
			},
			{ headers: HEADERS },
		)
	}
	if (url.pathname === "/connections/finish.js" && request.method === "GET") {
		return new Response('document.querySelector("form")?.requestSubmit()', {
			headers: { ...HEADERS, "content-type": "text/javascript; charset=utf-8" },
		})
	}
	if (!url.pathname.startsWith("/connections/")) {
		return undefined
	}
	const key = env.CHECKFU_DASHBOARD_SECRET
	if (key === undefined || key === "" || env.OWNER_API === undefined) {
		return response(503)
	}
	const api = makeRpcStub<OwnerApi>(env.OWNER_API)
	try {
		if (CALLBACK.test(url.pathname) && request.method === "GET") {
			const state = one(url.searchParams, "state")
			const [vault, attempt, random, excess] = (state ?? "").split(".")
			if (
				vault === undefined ||
				!ID.test(vault) ||
				attempt === undefined ||
				!RANDOM.test(attempt) ||
				random === undefined ||
				!RANDOM.test(random) ||
				excess !== undefined
			) {
				return response(400)
			}
			const held = await readAttempt(request, key, now, vault, attempt)
			if (held === undefined || held.state !== state || held.path !== url.pathname) {
				return response(400)
			}
			const code = one(url.searchParams, "code")
			const error = one(url.searchParams, "error")
			const issuer = one(url.searchParams, "iss")
			if (
				url.searchParams.getAll("iss").length > 1 ||
				(code === undefined) === (error === undefined) ||
				code === "" ||
				(code?.length ?? 0) > 65_536 ||
				(issuer?.length ?? 0) > 65_536 ||
				url.searchParams.getAll("code").length > 1 ||
				url.searchParams.getAll("error").length > 1
			) {
				return response(400)
			}
			const staged = await Effect.runPromise(
				api.stageMcpAuthorization(
					vault,
					attempt,
					held.nonce,
					held.state,
					code ?? null,
					issuer ?? null,
					`${url.origin}${url.pathname}`,
				),
			)
			if (!staged) {
				return response(400)
			}
			return redirect(`/connections/confirm?vault=${vault}&attempt=${attempt}`)
		}
		const session = await authenticateDashboardSession(request, env, now)
		if (url.pathname === "/connections/confirm" && request.method === "GET") {
			const route = routing(url.searchParams)
			if (
				route === undefined ||
				(await readAttempt(request, key, now, route.vault, route.attempt)) === undefined
			) {
				return response(400)
			}
			// The callback is cross-site. A POST from the landed dashboard document
			// carries the original Strict session; the callback GET never exchanges a code.
			return new Response(
				`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Finishing sign-in</title><style>html{color-scheme:light dark;font:16px system-ui}body{max-width:34rem;margin:12vh auto;padding:2rem}h1{font-size:1.5rem}p{line-height:1.6}button{font:inherit;padding:.6rem 1rem;cursor:pointer}a{color:inherit}</style><script src="/connections/finish.js" defer></script><main><h1>Finishing sign-in</h1><p>You’ll return to your vault shortly. If this page doesn’t continue, select Finish connection.</p><form method="post" action="/connections/confirm"><input type="hidden" name="vault" value="${route.vault}"><input type="hidden" name="attempt" value="${route.attempt}"><button type="submit">Finish connection</button></form><p><a href="/vaults/${route.vault}">Cancel</a></p></main></html>`,
				{
					status: 200,
					headers: {
						...HEADERS,
						"referrer-policy": "same-origin",
						"content-type": "text/html; charset=utf-8",
					},
				},
			)
		}
		if (session !== undefined && session.workspace !== null) {
			return response(403)
		}
		if (session === undefined) {
			return response(401, "Sign in to the dashboard to complete this connection.")
		}
		if (request.method !== "GET" && request.headers.get("origin") !== url.origin) {
			return response(403)
		}
		if (url.pathname === "/connections/tools" && request.method === "POST") {
			const fields = await readOAuthForm(request)
			if (fields === undefined) {
				return response(400)
			}
			const keys = [...fields.keys()]
			if (new Set(keys).size !== keys.length) {
				return response(400)
			}
			const access = one(fields, "access")
			const vault = one(fields, "vault_id")
			const credential = one(fields, "credential_id")
			if (
				access !== undefined &&
				(access !== "public" || vault !== undefined || credential !== undefined)
			) {
				return response(400)
			}
			const tool = one(fields, "tool_name")
			const input = Schema.decodeUnknownOption(McpPreviewRequest)({
				server_url: one(fields, "server_url"),
				...(tool === undefined ? {} : { tool_name: tool }),
				...(access === "public" ? { access } : { vault_id: vault, credential_id: credential }),
			})
			if (input._tag === "None") {
				return response(400)
			}
			return Response.json(await Effect.runPromise(api.previewMcpTools(input.value)), {
				headers: HEADERS,
			})
		}
		if (url.pathname === "/connections/start" && request.method === "POST") {
			const fields = await readOAuthForm(request)
			if (
				fields === undefined ||
				[...fields.keys()].some((name) => fields.getAll(name).length !== 1)
			) {
				return response(400)
			}
			const vault = one(fields, "vault_id")
			const credential = one(fields, "credential_id")
			const server = one(fields, "server_url")
			const service = one(fields, "service")
			const settings = [...fields.keys()].flatMap((name) =>
				name.startsWith("setting.") ? [[name.slice(8), fields.get(name) ?? ""] as const] : [],
			)
			const scope = one(fields, "scope") ?? ""
			const clientId = one(fields, "client_id") ?? ""
			const secret = one(fields, "client_secret") ?? ""
			const name = one(fields, "display_name") ?? ""
			if (
				vault === undefined ||
				!ID.test(vault) ||
				(server === undefined) === (service === undefined) ||
				(server?.length ?? 0) > 65_536 ||
				(service !== undefined && !SERVICE.test(service)) ||
				(service === undefined && settings.length > 0) ||
				settings.some(([name, value]) => !SERVICE.test(name) || value.length > 512) ||
				(credential !== undefined && credential !== "" && !ID.test(credential)) ||
				[scope, clientId, secret, name].some((value) => value.length > 65_536) ||
				(clientId === "" && secret !== "")
			) {
				return response(400)
			}
			const attempt = randomOwnerId()
			const nonce = randomOwnerId()
			const state = randomOwnerId()
			const result = await Effect.runPromise(
				api.startMcpAuthorization({
					attempt,
					nonce,
					state: `${vault}.${attempt}.${state}`,
					browser: session.browserBinding,
					origin: url.origin,
					scope,
					vault_id: vault,
					credential_id: credential || null,
					...(service === undefined
						? { server_url: server ?? "" }
						: { service, settings: Object.fromEntries(settings) }),
					display_name: name || null,
					...(clientId === "" ? {} : { client: { id: clientId, secret: secret || null } }),
				}),
			)
			if (result.type !== "redirect") {
				return Response.json(result, { status: 409, headers: HEADERS })
			}
			const target = new URL(result.url)
			const callback = new URL(target.searchParams.get("redirect_uri") ?? "")
			if (
				target.protocol !== "https:" ||
				target.username !== "" ||
				target.password !== "" ||
				callback.origin !== url.origin ||
				!CALLBACK.test(callback.pathname) ||
				callback.search !== "" ||
				callback.hash !== ""
			) {
				return response(502)
			}
			const path = callback.pathname.slice("/connections/callback/".length) || "root"
			const unsigned = `1.${now + TTL * 1000}.${nonce}.${state}.${path}`
			const signature = await signOwnerMessage(key, message(url.origin, vault, attempt, unsigned))
			return Response.json(result, {
				headers: {
					...HEADERS,
					"set-cookie": attemptCookie(attempt, `${unsigned}.${signature}`),
				},
			})
		}
		if (url.pathname === "/connections/confirm" && request.method === "POST") {
			const fields = await readOAuthForm(request)
			const route = fields === undefined ? undefined : routing(fields)
			if (route === undefined) {
				return response(400)
			}
			const held = await readAttempt(request, key, now, route.vault, route.attempt)
			if (held === undefined) {
				return response(400)
			}
			const result = await Effect.runPromise(
				api.confirmMcpAuthorization(route.vault, route.attempt, held.nonce, session.browserBinding),
			)
			if (result.type !== "connected") {
				return new Response(
					`<!doctype html><html lang="en"><meta charset="utf-8"><title>Connection setup</title><main><h1>Could not finish signing in</h1><p><a href="/vaults/${route.vault}#vault-credentials">Return to Vault</a></p></main></html>`,
					{ status: 409, headers: { ...HEADERS, "content-type": "text/html; charset=utf-8" } },
				)
			}
			return redirect(`/vaults/${route.vault}`, attemptCookie(route.attempt, "", 0))
		}
		if (url.pathname === "/connections/status" && request.method === "GET") {
			const vault = one(url.searchParams, "vault")
			const credential = one(url.searchParams, "credential")
			if (
				vault === undefined ||
				!ID.test(vault) ||
				credential === undefined ||
				!ID.test(credential)
			) {
				return response(400)
			}
			return Response.json(await Effect.runPromise(api.mcpAuthorizationStatus(vault, credential)), {
				headers: HEADERS,
			})
		}
		return response(404)
	} catch {
		// RPC and provider errors can contain private exchange material.
		return response(502)
	}
}
