import * as Schema from "effect/Schema"
import * as Option from "effect/Option"
import {
	authenticateDashboardSession,
	randomOwnerId,
	sessionCommand,
	signOwnerMessage,
	verifyOwnerMessage,
} from "./sessions.ts"
import { readOAuthForm } from "./src/oauth-form.ts"

interface Env {
	readonly OWNER_API?: unknown
	readonly MCP?: { readonly fetch: typeof globalThis.fetch }
	readonly CHECKFU_DASHBOARD_SECRET?: string
	readonly CHECKFU_PUBLIC_API_URL?: string
}
const headers = {
	"cache-control": "no-store",
	"referrer-policy": "no-referrer",
	"x-frame-options": "DENY",
	"x-content-type-options": "nosniff",
}
const json = (value: unknown, status = 200) => Response.json(value, { status, headers })
const invalid = (error = "invalid_request") => json({ error }, 400)
const registered = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			redirect_uris: Schema.Array(Schema.String).check(Schema.isBetweenLength(1, 1)),
			token_endpoint_auth_method: Schema.optionalKey(Schema.Literal("none")),
		}),
	),
)
const loopback = (value: string) => {
	const url = URL.parse(value)
	return url?.protocol === "http:" &&
		["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
		url.port !== "" &&
		!url.username &&
		!url.password &&
		!url.hash &&
		!url.search &&
		url.href === value &&
		/^\/[a-zA-Z0-9_./~-]*$/u.test(url.pathname)
		? url
		: undefined
}
const challenge = async (value: string) =>
	btoa(
		String.fromCodePoint(
			...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
		),
	)
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/u, "")
const unique = (fields: URLSearchParams) => new Set(fields.keys()).size === fields.size
const html = (text: string) =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
const page = (content: string) =>
	new Response(
		`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect to Checkfu</title>
<style>body{max-width:30rem;padding:2rem;margin:8vh auto;font:1rem/1.55 system-ui;color:#20242a}h1{font-size:1.6rem}button,a{font:inherit}button{padding:.5rem 1rem;border:1px solid #ccc;border-radius:.5rem;cursor:pointer}button:last-child{background:#163d33;color:white}form{display:flex;gap:.7rem;margin-top:2rem}code{overflow-wrap:anywhere}</style>
<main><strong>Checkfu</strong><h1>Connect a local client</h1>${content}</main></html>`,
		{
			headers: {
				...headers,
				"referrer-policy": "origin",
				"content-type": "text/html; charset=utf-8",
				"content-security-policy":
					"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
			},
		},
	)
const scopes = (mode: string, api: boolean) => {
	const name = api ? "api" : "mcp"
	return name + ":read" + (mode === "w" ? " " + name + ":write" : "")
}
const tokenPattern = /^cf(code|refresh|access)_([am])([rw])_[A-Za-z0-9_-]{43}$/u
const internal = async (secret: string, origin: string, access: string) => {
	const parts = tokenPattern.exec(access)
	if (!parts || parts[1] !== "access" || parts[2] !== "m") {
		return undefined
	}
	return (
		"cfom_" +
		parts[3] +
		"_" +
		(await signOwnerMessage(secret, JSON.stringify(["mcp-access", origin, access])))
	)
}
export const clientAuthorization = async (
	request: Request,
	env: Env,
	now: number,
	read: (request: Request, limit: number) => Promise<string | undefined>,
) => {
	const url = new URL(request.url)
	const { pathname, origin } = url
	if (
		![
			"/.well-known/oauth-protected-resource/mcp",
			"/.well-known/oauth-protected-resource",
			"/.well-known/oauth-authorization-server",
			"/mcp",
			"/v1/oauth/register",
			"/v1/oauth/authorize",
			"/v1/oauth/token",
			"/v1/oauth/revoke",
		].includes(pathname)
	) {
		return undefined
	}
	const secret = env.CHECKFU_DASHBOARD_SECRET
	if (!secret || !env.OWNER_API || !env.MCP) {
		return new Response(null, { status: 503, headers })
	}
	const resource = origin + "/mcp"
	const issuer = origin + "/v1/oauth/"
	const metadata = origin + "/.well-known/oauth-protected-resource/mcp"
	const scopes_supported = ["mcp:read", "mcp:write"]
	if (pathname.startsWith("/.well-known/")) {
		if (request.method !== "GET") {
			return invalid()
		}
		return pathname.endsWith("authorization-server")
			? json({
					issuer: origin,
					authorization_endpoint: issuer + "authorize",
					token_endpoint: issuer + "token",
					registration_endpoint: issuer + "register",
					revocation_endpoint: issuer + "revoke",
					response_types_supported: ["code"],
					grant_types_supported: ["authorization_code", "refresh_token"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none"],
					scopes_supported: [...scopes_supported, "api:read", "api:write"],
				})
			: json({
					resource,
					authorization_servers: [origin],
					scopes_supported,
					bearer_methods_supported: ["header"],
				})
	}
	if (pathname === "/mcp") {
		const unauthenticated = () =>
			new Response(null, {
				status: 401,
				headers: {
					...headers,
					"www-authenticate": `Bearer resource_metadata="${metadata}", scope="mcp:read"`,
				},
			})
		const bearer = /^Bearer ([A-Za-z0-9_-]+)$/iu.exec(
			request.headers.get("authorization") ?? "",
		)?.[1]
		const token = bearer && (await internal(secret, origin, bearer))
		if (!token) {
			return unauthenticated()
		}
		const forwarded = new Request(request)
		forwarded.headers.delete("cookie")
		forwarded.headers.delete("x-api-key")
		forwarded.headers.set("authorization", "Bearer " + token)
		const result = await env.MCP.fetch(forwarded)
		if (result.status === 401) {
			await result.body?.cancel()
			return unauthenticated()
		}
		return result
	}
	const clientFor = (redirect: URL) =>
		signOwnerMessage(
			secret,
			JSON.stringify(["native-client", origin, redirect.hostname, redirect.pathname]),
		)
	if (pathname.endsWith("/register")) {
		if (
			request.method !== "POST" ||
			!request.headers.get("content-type")?.startsWith("application/json")
		) {
			return invalid()
		}
		const input = Option.getOrUndefined(registered((await read(request, 8192)) ?? ""))
		const redirect = loopback(input?.redirect_uris[0] ?? "")
		if (!redirect) {
			return invalid("invalid_redirect_uri")
		}
		return json(
			{
				client_id: await clientFor(redirect),
				redirect_uris: [redirect.href],
				token_endpoint_auth_method: "none",
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
			},
			201,
		)
	}
	const approve = pathname.endsWith("/authorize")
	const form = request.method === "POST" ? await readOAuthForm(request) : undefined
	const fields = approve ? url.searchParams : form
	if (!fields || !unique(fields) || fields.toString().length > 8192 || (form && !unique(form))) {
		return invalid()
	}
	if (pathname.endsWith("/revoke")) {
		const token = fields.get("token") ?? ""
		const credential = (await internal(secret, origin, token)) ?? token
		if (tokenPattern.test(token) || /^cfoa_[rw]_[A-Za-z0-9_-]{43}$/u.test(token)) {
			await sessionCommand(env, { type: "invalidate", token: credential })
		}
		return new Response(null, { headers })
	}
	const client = fields.get("client_id") ?? ""
	const cli = client === "checkfu-cli"
	const audience = cli ? env.CHECKFU_PUBLIC_API_URL : resource
	if (!audience || fields.get("resource") !== audience || !client) {
		return invalid("invalid_target")
	}
	const binding = (mode: string) => JSON.stringify([origin, audience, client, mode])
	const redirect = loopback(fields.get("redirect_uri") ?? "")
	const validRedirect =
		redirect &&
		(cli
			? redirect.hostname === "127.0.0.1" && redirect.pathname === "/callback"
			: (await clientFor(redirect)) === client)
	const requested = fields.get("scope")
	if (approve) {
		if (
			!validRedirect ||
			!redirect ||
			fields.get("response_type") !== "code" ||
			fields.get("code_challenge_method") !== "S256"
		) {
			return invalid()
		}
		const proof = fields.get("code_challenge") ?? ""
		const state = fields.get("state")
		if (!/^[A-Za-z0-9_-]{43}$/u.test(proof) || !state) {
			return invalid()
		}
		const mode = requested === scopes("w", cli) ? "w" : "r"
		if (requested !== null && requested !== scopes(mode, cli)) {
			return invalid("invalid_scope")
		}
		const current = await authenticateDashboardSession(request, env, now)
		if (request.method === "GET") {
			if (!current?.workspace) {
				return page(
					'<p>Sign in as a workspace member in the <a href="/" target="_blank" rel="noopener">dashboard</a>, then return here.</p><a href="' +
						html(url.href) +
						'">Continue</a>',
				)
			}
			const ticket = await signOwnerMessage(
				secret,
				JSON.stringify(["consent", current.browserBinding, url.href]),
			)
			return page(
				`<p>A local ${cli ? "CLI" : "MCP client"} wants access to <strong>${html(current.workspace)}</strong>.</p><p>It can read agents, sessions, files, artifacts, environments and models.${mode === "w" ? " It can also change agents and run sessions, which can incur charges." : ""}</p><p>Access ends when your sign-in ends. Only allow a connection you started. The code will go to <code>${html(redirect.href)}</code>.</p><form method="post"><input type="hidden" name="ticket" value="${ticket}"><button name="choice" value="deny">Deny</button><button name="choice" value="allow">Allow</button></form>`,
			)
		}
		if (
			request.headers.get("origin") !== origin ||
			!current?.workspace ||
			!form ||
			!(await verifyOwnerMessage(
				secret,
				JSON.stringify(["consent", current.browserBinding, url.href]),
				form.get("ticket") ?? "",
			))
		) {
			return invalid("access_denied")
		}
		const callback = redirect.href
		redirect.searchParams.set("state", state)
		redirect.searchParams.set("iss", origin)
		if (form.get("choice") === "allow") {
			const code = "cfcode_" + (cli ? "a" : "m") + mode + "_" + randomOwnerId()
			const grant = await sessionCommand(env, {
				type: "authorize",
				token: current.token,
				code,
				binding: binding(mode),
				proof: JSON.stringify([callback, proof]),
			})
			if (grant?.type !== "granted") {
				return invalid("access_denied")
			}
			redirect.searchParams.set("code", code)
		} else {
			redirect.searchParams.set("error", "access_denied")
		}
		return new Response(null, { status: 303, headers: { ...headers, location: redirect.href } })
	}
	const grant = fields.get("grant_type")
	const code = grant === "authorization_code"
	if (!code && grant !== "refresh_token") {
		return invalid("unsupported_grant_type")
	}
	const token = fields.get(code ? "code" : "refresh_token") ?? ""
	const parts = tokenPattern.exec(token)
	const mode = parts?.[3]
	if (!mode || parts?.[1] !== (code ? "code" : "refresh") || parts[2] !== (cli ? "a" : "m")) {
		return invalid("invalid_grant")
	}
	if (requested !== null && requested !== scopes(mode, cli)) {
		return invalid("invalid_scope")
	}
	const verifier = fields.get("code_verifier") ?? ""
	if (code && (!validRedirect || !redirect || !/^[-a-zA-Z0-9._~]{43,128}$/u.test(verifier))) {
		return invalid("invalid_grant")
	}
	const access = cli
		? "cfoa_" + mode + "_" + randomOwnerId()
		: "cfaccess_m" + mode + "_" + randomOwnerId()
	const refresh = "cfrefresh_" + parts[2] + mode + "_" + randomOwnerId()
	const upstream = cli ? access : await internal(secret, origin, access)
	if (!upstream) {
		return invalid("invalid_grant")
	}
	const result = await sessionCommand(env, {
		type: "exchange",
		token,
		access: upstream,
		refresh,
		binding: binding(mode),
		proof: code ? JSON.stringify([redirect?.href, await challenge(verifier)]) : null,
	})
	return result?.type === "granted"
		? json({
				access_token: access,
				token_type: "Bearer",
				expires_in: 300,
				refresh_token: refresh,
				scope: scopes(mode, cli),
			})
		: invalid("invalid_grant")
}
