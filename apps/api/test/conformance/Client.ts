import { makeMcpCaller } from "@checkfu/pi/mcp-client"
import { mcpCallScope } from "@checkfu/pi/mcp"
import {
	exchangeOAuthCode,
	prepareOAuthAuthorization,
	startOAuthAuthorization,
} from "../../src/Connection/OAuthAuthorization.ts"

const LOCAL = /http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/gu
const STAND_IN = /https:\/\/conformance-(\d+)\.test/gu
const toStandIn = (text: string) => text.replaceAll(LOCAL, "https://conformance-$1.test")
const toLocal = (text: string) => text.replaceAll(STAND_IN, "http://localhost:$1")

const translatingFetch: typeof fetch = async (input, init) => {
	const request = new Request(input, init)
	const body = request.body === null ? null : toLocal(await request.text())
	const response = await fetch(toLocal(request.url), {
		method: request.method,
		headers: request.headers,
		body,
		redirect: "manual",
		signal: request.signal,
	})
	const headers = new Headers(response.headers)
	for (const name of ["location", "www-authenticate", "link"]) {
		const value = headers.get(name)
		if (value !== null) {
			headers.set(name, toStandIn(value))
		}
	}
	headers.delete("content-length")
	headers.delete("content-encoding")
	const type = headers.get("content-type") ?? ""
	const text = type.includes("event-stream") ? response.body : toStandIn(await response.text())
	return new Response(response.status === 204 ? null : text, {
		status: response.status,
		statusText: response.statusText,
		headers,
	})
}

const context = JSON.parse(process.env.MCP_CONFORMANCE_CONTEXT ?? "{}") as {
	readonly client_id?: string
	readonly client_secret?: string
}

const signIn = async (server: string) => {
	const origin = "https://dashboard.conformance.test"
	const prepared = await prepareOAuthAuthorization({
		server,
		origin,
		scope: "",
		...(context.client_id === undefined
			? {}
			: { client: { id: context.client_id, secret: context.client_secret ?? null } }),
		fetch: translatingFetch,
	})
	const state = crypto.randomUUID()
	const { authorizationUrl, codeVerifier } = await startOAuthAuthorization(
		prepared,
		state,
		prepared.redirect,
	)
	const consent = await translatingFetch(authorizationUrl, { redirect: "manual" })
	const callback = new URL(consent.headers.get("location") ?? "", prepared.redirect)
	if (
		callback.origin + callback.pathname !== prepared.redirect ||
		callback.searchParams.get("state") !== state
	) {
		throw new Error(`The authorization server answered ${consent.status} without a valid callback.`)
	}
	const issuer = callback.searchParams.get("iss") ?? undefined
	if (prepared.issParameterSupported && issuer !== prepared.profile.issuer) {
		throw new Error("The callback named a different issuer.")
	}
	const tokens = await exchangeOAuthCode(
		prepared,
		{
			code: callback.searchParams.get("code") ?? "",
			verifier: codeVerifier,
			redirect: prepared.redirect,
			issuer,
		},
		{
			fetch: translatingFetch,
			signal: AbortSignal.timeout(10_000),
			now: Date.now,
			mayDispatch: async () => true,
		},
	)
	return tokens.access_token
}

const scope = () => mcpCallScope(1, 1024 * 1024)

const run = async (target: string) => {
	const server = toStandIn(target)
	const token = (process.env.MCP_CONFORMANCE_SCENARIO ?? "").startsWith("auth/")
		? await signIn(server)
		: null
	const caller = makeMcpCaller({ capacity: 1, fetch: translatingFetch })
	const peer = {
		url: server,
		exit: () =>
			token === null
				? { headers: [], secrets: [] }
				: { headers: [["authorization", `Bearer ${token}`] as const], secrets: [token] },
	}
	const listed = await caller.list("conformance", peer, scope())
	if (!listed.ok) {
		throw new Error(`tools/list failed: ${listed.message}`)
	}
	const tool = listed.tools?.[0]
	if (tool !== undefined) {
		const called = await caller.call("conformance", peer, scope(), tool, {})
		if (!called.ok) {
			throw new Error(
				`tools/call failed: ${called.kind === "input_required" ? "the server asked for input" : called.message}`,
			)
		}
	}
	await caller.drop(() => true)
}

const target = process.argv.at(-1)
if (target === undefined) {
	throw new Error("Pass the conformance server URL.")
}
await run(target)
