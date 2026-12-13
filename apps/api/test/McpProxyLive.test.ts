import { conversationName } from "@checkfu/pi/session-protocol"
import { afterEach, describe, expect, it } from "vitest"
import { dispatchConnectionFetch } from "../src/Connection/Connection.do.ts"
import {
	isMcpProxyPath,
	makeConnectionMcpProxy,
	MCP_PROXY_PATH_PREFIX,
	MCP_PROXY_SESSION_HEADER,
	parseMcpProxyPath,
} from "../src/Connection/ConnectionMcpProxy.ts"
import { makeMcpNetwork } from "../src/Connection/McpDestination.ts"
import { makeOAuthCredentials } from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import { CREDENTIAL_HEADER } from "../src/Workspace/MachineCredentials.ts"
import {
	createMachineEgress,
	createWorkspaceFetch,
	MCP_PROXY_ORIGIN,
	NATIVE_RELAY_ORIGIN,
} from "../src/Workspace/MachineEgress.ts"
import { cloneCommand } from "../src/Workspace/Repositories.ts"
import {
	exactToken,
	makeCustodyDatabase,
	testCustodyEncryption,
} from "./helpers/CustodyDatabase.ts"

const GITHUB_MCP_URL = "https://mcp.github.example/mcp"
const LINEAR_MCP_URL = "https://mcp.linear.example/mcp"
const DOCS_MCP_URL = "https://mcp.docs.example/mcp"
const OAUTH_ISSUER = "https://auth.github.example"
const OAUTH_TOKEN_ENDPOINT = `${OAUTH_ISSUER}/token`

const OAUTH_PROFILE = {
	server_url: GITHUB_MCP_URL,
	issuer: OAUTH_ISSUER,
	resource: GITHUB_MCP_URL,
	authorization_endpoint: `${OAUTH_ISSUER}/authorize`,
	token_endpoint: OAUTH_TOKEN_ENDPOINT,
	client_id: "checkfu-mcp-client",
	client_secret: "oauth-client-secret-never-in-container",
	client_auth: "client_secret_basic" as const,
}

const databases: Array<ReturnType<typeof makeCustodyDatabase>> = []

afterEach(() => {
	for (const db of databases.splice(0)) {
		db.close()
	}
})

const createLiveConnectionFixture = (options?: {
	readonly now?: () => number
	readonly oauthFetch?: typeof fetch
	readonly upstreamFetch?: typeof fetch
	readonly live?: (credentialId: string) => Promise<boolean>
	readonly maxResponseBodyBytes?: number
	readonly maxCachedProxies?: number
	readonly approvalTtlMs?: number
	readonly upstreamTtlMs?: number
	readonly pruneBatchSize?: number
	readonly signCallerJwt?: (claims: {
		readonly tenantId: string
		readonly sessionId: string
		readonly serverName: string
		readonly iat: number
	}) => Promise<string>
}) => {
	const db = makeCustodyDatabase()
	databases.push(db)
	const now = options?.now ?? (() => 2000)

	const encryption = testCustodyEncryption()
	const custody = makeSecretCustody(
		db.sql,
		{
			replaced: (id) => grants.replaced(id),
			erased: (id) => grants.erased(id),
			sealed: () => {
				grants.sealed()
				proxy.sealed()
			},
		},
		encryption,
	)
	const grants = makeOAuthGrantStore(db.sql, custody, encryption)
	const retained: Array<Promise<void>> = []
	const credentials = makeOAuthCredentials(custody, grants, {
		fetch:
			options?.oauthFetch ??
			(async () =>
				Response.json({
					access_token: "oauth-access-fresh-default",
					refresh_token: "oauth-refresh-rotated-default",
					token_type: "Bearer",
					expires_in: 3600,
					scope: "repo:read",
				})),
		now,
		live: options?.live ?? (async () => true),
		retain: (promise) => {
			retained.push(promise)
		},
	})

	const upstreamFetch =
		options?.upstreamFetch ??
		(async () =>
			new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}))

	const makeProxy = () =>
		makeConnectionMcpProxy({
			sql: db.sql,
			custody,
			grants,
			credentials,
			fetchUpstream: makeMcpNetwork(upstreamFetch, false),
			allowLoopback: false,
			now,
			...(options?.maxResponseBodyBytes === undefined
				? {}
				: { maxResponseBodyBytes: options.maxResponseBodyBytes }),
			...(options?.maxCachedProxies === undefined
				? {}
				: { maxCachedProxies: options.maxCachedProxies }),
			...(options?.approvalTtlMs === undefined ? {} : { approvalTtlMs: options.approvalTtlMs }),
			...(options?.upstreamTtlMs === undefined ? {} : { upstreamTtlMs: options.upstreamTtlMs }),
			...(options?.pruneBatchSize === undefined ? {} : { pruneBatchSize: options.pruneBatchSize }),
			...(options?.signCallerJwt === undefined ? {} : { signCallerJwt: options.signCallerJwt }),
		})

	const proxy = makeProxy()

	return {
		db,
		custody,
		grants,
		credentials,
		proxy,
		makeProxy,
		retained,
	}
}

const seedOAuthCredential = (
	custody: ReturnType<typeof makeSecretCustody>,
	grants: ReturnType<typeof makeOAuthGrantStore>,
	credentialId: string,
	tokens: {
		readonly accessToken: string
		readonly refreshToken: string | null
		readonly expiresAt: number | null
		readonly scope?: string
	},
) => {
	custody.put(credentialId, exactToken("managed-oauth-placeholder", GITHUB_MCP_URL), "create")
	const epoch = grants.beginAuthorization(credentialId, OAUTH_PROFILE)
	if (
		epoch === null ||
		!grants.commitAuthorization(credentialId, epoch, {
			access_token: tokens.accessToken,
			refresh_token: tokens.refreshToken,
			expires_at: tokens.expiresAt,
			scope: tokens.scope ?? "repo:read",
		})
	) {
		throw new Error("Failed to seed OAuth credential in test fixture")
	}
}

describe("Live ConnectionDO MCP Proxy (PR 3.1)", () => {
	it("proxies multiple MCP servers with zero raw credentials exposed to caller/container and strips caller auth headers", async () => {
		const rawOAuthToken = "gho_live_oauth_secret_999"
		const rawLinearApiKey = "lin_api_static_secret_888"
		const seenUpstream: Array<{
			readonly url: string
			readonly method: string
			readonly authorization: string | null
			readonly apiKey: string | null
			readonly callerJwt: string | null
			readonly credentialHeader: string | null
			readonly sessionHeader: string | null
		}> = []

		const f = createLiveConnectionFixture({
			now: () => 2000,
			signCallerJwt: async ({ tenantId, sessionId, serverName }) =>
				`jwt:${tenantId}:${sessionId}:${serverName}`,
			upstreamFetch: async (input, init) => {
				const request = new Request(input, init)
				seenUpstream.push({
					url: request.url,
					method: request.method,
					authorization: request.headers.get("authorization"),
					apiKey: request.headers.get("x-api-key"),
					callerJwt: request.headers.get("x-checkfu-caller"),
					credentialHeader: request.headers.get(CREDENTIAL_HEADER),
					sessionHeader: request.headers.get(MCP_PROXY_SESSION_HEADER),
				})
				if (request.url.startsWith(GITHUB_MCP_URL) && request.method === "GET") {
					const encoder = new TextEncoder()
					const stream = new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode(`data: echoed=${rawOAuthToken}\n\n`))
							controller.close()
						},
					})
					return new Response(stream, {
						status: 200,
						headers: {
							"content-type": "text/event-stream",
							"x-upstream-echo": rawOAuthToken,
						},
					})
				}
				// Intentionally echo secrets back to verify scrubbing strips them before reaching container!
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						result: {
							url: request.url,
							leakedOAuth: rawOAuthToken,
							leakedLinear: rawLinearApiKey,
						},
					}),
					{
						status: 200,
						headers: {
							"content-type": "application/json",
							"x-debug-token": request.headers.get("x-api-key") ?? rawOAuthToken,
						},
					},
				)
			},
		})

		seedOAuthCredential(f.custody, f.grants, "cred_github", {
			accessToken: rawOAuthToken,
			refreshToken: "ghr_refresh_secret_777",
			expiresAt: 600_000,
		})
		f.custody.put(
			"cred_linear",
			{
				token: rawLinearApiKey,
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: [LINEAR_MCP_URL] },
					send: { type: "header", name: "x-api-key", value: "{token}" },
				},
			},
			"create",
		)

		const registered = f.proxy.registerUpstreams({
			tenantId: "t_acme",
			sessionId: "ses_multi",
			upstreams: [
				{
					serverName: "github",
					upstreamUrl: GITHUB_MCP_URL,
					credentialId: "cred_github",
					defaultPolicy: "always_allow",
					proxyBearerToken: "proxy_tok_github",
				},
				{
					serverName: "linear",
					upstreamUrl: LINEAR_MCP_URL,
					credentialId: "cred_linear",
					defaultPolicy: "always_allow",
					proxyBearerToken: "proxy_tok_linear",
				},
				{
					serverName: "docs",
					upstreamUrl: DOCS_MCP_URL,
					credentialId: null,
					defaultPolicy: "always_allow",
					proxyBearerToken: "proxy_tok_docs",
				},
			],
		})

		// Registration summaries never leak secrets or bearer token hashes.
		expect(registered).toHaveLength(3)
		const summaryJson = JSON.stringify(f.proxy.listUpstreams("ses_multi"))
		expect(summaryJson).not.toContain(rawOAuthToken)
		expect(summaryJson).not.toContain(rawLinearApiKey)
		expect(summaryJson).not.toContain("proxy_tok_github")

		// Reject missing or wrong container proxy bearer token without touching upstream.
		const unauth = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_multi/github`, {
				method: "POST",
				headers: { authorization: "Bearer wrong_proxy_token" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
			}),
		)
		expect(unauth.status).toBe(401)
		expect(seenUpstream).toHaveLength(0)

		// 1) OAuth-backed server via /mcp-proxy/<sessionId>/<serverName>
		const ghRes = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_multi/github`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer proxy_tok_github",
					"x-checkfu-caller": "forged-jwt",
					[CREDENTIAL_HEADER]: "forged-cred",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: "g1",
					method: "tools/call",
					params: { name: "list_pulls" },
				}),
			}),
		)
		expect(ghRes.status).toBe(200)
		const ghBody = await ghRes.text()
		expect(ghBody).not.toContain(rawOAuthToken)
		expect(ghBody).toContain("[redacted]")
		expect(ghRes.headers.get("x-debug-token")).toBe("[redacted]")

		// 2) Static x-api-key server via short path /mcp-proxy/<serverName> authenticated by bearer token
		const linearRes = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/linear`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer proxy_tok_linear",
					"x-api-key": "forged-container-key",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: "l1",
					method: "tools/call",
					params: { name: "list_issues" },
				}),
			}),
		)
		expect(linearRes.status).toBe(200)
		const linearBody = await linearRes.text()
		expect(linearBody).not.toContain(rawLinearApiKey)
		expect(linearRes.headers.get("x-debug-token")).toBe("[redacted]")

		// 3) Unauthenticated docs server via RPC proxyRequest (also strips caller auth!)
		const docsRpc = await f.proxy.proxyRequest({
			sessionId: "ses_multi",
			serverName: "docs",
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer proxy_tok_docs",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: "d1", method: "tools/list" }),
		})
		expect(docsRpc.status).toBe(200)

		// 4) SSE GET stream with query string and secret scrubbing
		const sseRes = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_multi/github?stream=1`, {
				method: "GET",
				headers: { authorization: "Bearer proxy_tok_github" },
			}),
		)
		expect(sseRes.status).toBe(200)
		expect(sseRes.headers.get("x-upstream-echo")).toBe("[redacted]")
		const sseBody = await sseRes.text()
		expect(sseBody).toBe("data: echoed=[redacted]\n\n")
		expect(sseBody).not.toContain(rawOAuthToken)

		expect(seenUpstream).toEqual([
			{
				url: GITHUB_MCP_URL,
				method: "POST",
				authorization: `Bearer ${rawOAuthToken}`,
				apiKey: null,
				callerJwt: "jwt:t_acme:ses_multi:github",
				credentialHeader: null,
				sessionHeader: null,
			},
			{
				url: LINEAR_MCP_URL,
				method: "POST",
				authorization: null,
				apiKey: rawLinearApiKey,
				callerJwt: "jwt:t_acme:ses_multi:linear",
				credentialHeader: null,
				sessionHeader: null,
			},
			{
				url: DOCS_MCP_URL,
				method: "POST",
				authorization: null,
				apiKey: null,
				callerJwt: "jwt:t_acme:ses_multi:docs",
				credentialHeader: null,
				sessionHeader: null,
			},
			{
				url: `${GITHUB_MCP_URL}?stream=1`,
				method: "GET",
				authorization: `Bearer ${rawOAuthToken}`,
				apiKey: null,
				callerJwt: "jwt:t_acme:ses_multi:github",
				credentialHeader: null,
				sessionHeader: null,
			},
		])

		// Cold rehydration after DO hibernation reads registrations straight from SQLite.
		const rehydrated = f.makeProxy()
		const afterHibernate = await rehydrated.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_multi/linear`, {
				method: "POST",
				headers: { authorization: "Bearer proxy_tok_linear" },
				body: JSON.stringify({ jsonrpc: "2.0", id: "l2", method: "tools/list" }),
			}),
		)
		expect(afterHibernate.status).toBe(200)

		// Erasing a credential immediately blocks proxying without reaching upstream.
		const upstreamCountBeforeErase = seenUpstream.length
		f.custody.erase("cred_linear")
		const afterErase = await rehydrated.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_multi/linear`, {
				method: "POST",
				headers: { authorization: "Bearer proxy_tok_linear" },
				body: JSON.stringify({ jsonrpc: "2.0", id: "l3", method: "tools/list" }),
			}),
		)
		expect(afterErase.status).toBe(403)
		expect(seenUpstream).toHaveLength(upstreamCountBeforeErase)

		// Sealing the vault clears all proxy registrations and blocks requests.
		f.custody.seal()
		expect(f.proxy.listUpstreams("ses_multi")).toEqual([])
		const afterSeal = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_multi/github`, {
				method: "POST",
				headers: { authorization: "Bearer proxy_tok_github" },
				body: JSON.stringify({ jsonrpc: "2.0", id: "g2", method: "tools/list" }),
			}),
		)
		expect(afterSeal.status).toBe(404)
	})

	it("coalesces 20 concurrent expired OAuth MCP requests into exactly 1 upstream refresh and handles 401 token rejection", async () => {
		let currentTime = 2000
		let refreshCalls = 0
		const seenUpstreamAuth: Array<string | null> = []
		let force401Once = false

		const f = createLiveConnectionFixture({
			now: () => currentTime,
			oauthFetch: async (input) => {
				const url = typeof input === "object" && "url" in input ? input.url : String(input)
				expect(url).toBe(OAUTH_TOKEN_ENDPOINT)
				refreshCalls += 1
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 15)
				})
				return Response.json({
					access_token: `oauth-fresh-v${refreshCalls}`,
					refresh_token: `oauth-refresh-v${refreshCalls}`,
					token_type: "Bearer",
					expires_in: 3600,
					scope: "repo:read",
				})
			},
			upstreamFetch: async (input, init) => {
				const request = new Request(input, init)
				const auth = request.headers.get("authorization")
				seenUpstreamAuth.push(auth)
				if (force401Once && auth === "Bearer oauth-fresh-v1") {
					force401Once = false
					return new Response("token revoked upstream", { status: 401 })
				}
				return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})
			},
		})

		// Seed an expired OAuth grant (expires_at = 1_000 < now = 2_000).
		seedOAuthCredential(f.custody, f.grants, "cred_github_oauth", {
			accessToken: "oauth-expired-v0",
			refreshToken: "oauth-refresh-v0",
			expiresAt: 1000,
		})

		f.proxy.registerUpstreams({
			tenantId: "t_acme",
			sessionId: "ses_concurrent",
			upstreams: [
				{
					serverName: "github",
					upstreamUrl: GITHUB_MCP_URL,
					credentialId: "cred_github_oauth",
					defaultPolicy: "always_allow",
					proxyBearerToken: "proxy_ephemeral_concurrent",
				},
			],
		})

		// Fire 20 concurrent requests while the OAuth grant is expired -> EXACTLY 1 refresh!
		const responses = await Promise.all(
			Array.from({ length: 20 }, (_, index) =>
				f.proxy.handleRequest(
					new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_concurrent/github`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: "Bearer proxy_ephemeral_concurrent",
						},
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: index,
							method: "tools/call",
							params: { name: "list_issues" },
						}),
					}),
				),
			),
		)

		expect(responses).toHaveLength(20)
		expect(responses.every((res) => res.status === 200)).toBe(true)
		expect(refreshCalls).toBe(1)
		expect(seenUpstreamAuth).toHaveLength(20)
		expect(seenUpstreamAuth.every((auth) => auth === "Bearer oauth-fresh-v1")).toBe(true)

		// Persisted OAuth grant in SQLite holds the refreshed token, so next call needs 0 refreshes.
		const stored = f.grants.read("cred_github_oauth")
		expect(stored.type).toBe("held")
		if (stored.type === "held") {
			expect(stored.grant.access_token).toBe("oauth-fresh-v1")
			expect(stored.grant.refresh_token).toBe("oauth-refresh-v1")
		}

		const reuseRes = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_concurrent/github`, {
				method: "POST",
				headers: { authorization: "Bearer proxy_ephemeral_concurrent" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/list" }),
			}),
		)
		expect(reuseRes.status).toBe(200)
		expect(refreshCalls).toBe(1)

		// Upstream 401 on a non-expired OAuth token triggers a refresh and retries once with v2.
		currentTime = 5000
		force401Once = true
		const retriedRes = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_concurrent/github`, {
				method: "POST",
				headers: { authorization: "Bearer proxy_ephemeral_concurrent" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/list" }),
			}),
		)
		expect(retriedRes.status).toBe(200)
		expect(refreshCalls).toBe(2)
		expect(seenUpstreamAuth.at(-2)).toBe("Bearer oauth-fresh-v1")
		expect(seenUpstreamAuth.at(-1)).toBe("Bearer oauth-fresh-v2")
		await Promise.all(f.retained)
	})

	it("enforces per-tool approval policies (always_allow, always_ask, never) including JSON-RPC batches", async () => {
		const upstreamCalls: Array<string> = []
		const f = createLiveConnectionFixture({
			upstreamFetch: async (input, init) => {
				const request = new Request(input, init)
				upstreamCalls.push(await request.text())
				return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})
			},
		})

		f.proxy.registerUpstreams({
			tenantId: "t_acme",
			sessionId: "ses_policy",
			upstreams: [
				{
					serverName: "github",
					upstreamUrl: GITHUB_MCP_URL,
					credentialId: null,
					defaultPolicy: "always_ask",
					policyByTool: {
						list_issues: "always_allow",
						merge_pr: "always_ask",
						delete_repo: "never",
					},
					proxyBearerToken: "proxy_policy_tok",
				},
			],
		})

		const sendToolCall = (id: string, name: string) =>
			f.proxy.handleRequest(
				new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_policy/github`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: "Bearer proxy_policy_tok",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id,
						method: "tools/call",
						params: { name },
					}),
				}),
			)

		// always_allow -> 200
		expect((await sendToolCall("call-allow", "list_issues")).status).toBe(200)
		expect(upstreamCalls).toHaveLength(1)

		// never -> 403, never forwarded upstream
		const neverRes = await sendToolCall("call-never", "delete_repo")
		expect(neverRes.status).toBe(403)
		expect(await neverRes.json()).toMatchObject({ error: { code: -32_003 } })
		expect(upstreamCalls).toHaveLength(1)

		// always_ask unapproved -> 409, never forwarded upstream
		const unapprovedRes = await sendToolCall("call-ask-1", "merge_pr")
		expect(unapprovedRes.status).toBe(409)
		expect(await unapprovedRes.json()).toMatchObject({ error: { code: -32_002 } })
		expect(upstreamCalls).toHaveLength(1)

		// Unknown tool inherits defaultPolicy ("always_ask") -> 409
		expect((await sendToolCall("call-default", "create_release")).status).toBe(409)
		expect(upstreamCalls).toHaveLength(1)

		// Approving the specific callKey unblocks execution -> 200
		f.proxy.approveToolCall({
			sessionId: "ses_policy",
			serverName: "github",
			toolName: "merge_pr",
			callKey: "call-ask-1",
			approved: true,
		})
		expect((await sendToolCall("call-ask-1", "merge_pr")).status).toBe(200)
		expect(upstreamCalls).toHaveLength(2)

		// A different callKey still requires approval
		expect((await sendToolCall("call-ask-2", "merge_pr")).status).toBe(409)
		expect(upstreamCalls).toHaveLength(2)

		// Wildcard approval allows new calls, while explicit denial for a specific callKey overrides it
		f.proxy.approveToolCall({
			sessionId: "ses_policy",
			serverName: "github",
			toolName: "merge_pr",
			callKey: "*",
			approved: true,
		})
		f.proxy.approveToolCall({
			sessionId: "ses_policy",
			serverName: "github",
			toolName: "merge_pr",
			callKey: "call-denied",
			approved: false,
		})
		expect((await sendToolCall("call-ask-3", "merge_pr")).status).toBe(200)
		expect((await sendToolCall("call-denied", "merge_pr")).status).toBe(409)
		expect(upstreamCalls).toHaveLength(3)

		// JSON-RPC batch smuggling a `never` tool alongside an allowed tool is refused before reaching upstream
		const batchRes = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_policy/github`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer proxy_policy_tok",
				},
				body: JSON.stringify([
					{ jsonrpc: "2.0", id: "b1", method: "tools/call", params: { name: "list_issues" } },
					{ jsonrpc: "2.0", id: "b2", method: "tools/call", params: { name: "delete_repo" } },
				]),
			}),
		)
		expect(batchRes.status).toBe(403)
		expect(upstreamCalls).toHaveLength(3)
	})

	it("routes ConnectionDO.fetch requests cleanly between provider registry, MCP proxy, and machine fetch", async () => {
		const routes: Array<string> = []
		const dispatch = (request: Request, isProviderRegistry = false) =>
			dispatchConnectionFetch(request, {
				isProviderRegistry,
				providerDispatch: async () => {
					routes.push("provider")
					return new Response("provider", { status: 200 })
				},
				mcpProxyDispatch: async () => {
					routes.push("mcp-proxy")
					return new Response("mcp-proxy", { status: 200 })
				},
				machineDispatch: async () => {
					routes.push("machine")
					return new Response("machine", { status: 200 })
				},
			})

		expect(parseMcpProxyPath("/mcp-proxy/github")).toEqual({
			sessionId: null,
			serverName: "github",
		})
		expect(parseMcpProxyPath("/mcp-proxy/ses_1/github")).toEqual({
			sessionId: "ses_1",
			serverName: "github",
		})
		expect(isMcpProxyPath("/mcp-proxy/../etc")).toBe(false)
		expect(isMcpProxyPath("/mcp-proxy/")).toBe(false)

		await dispatch(
			new Request("http://connection.internal/mcp-proxy/ses_1/github", { method: "POST" }),
		)
		await dispatch(new Request("http://connection.internal/mcp-proxy/github", { method: "GET" }))
		await dispatch(
			new Request("https://api.example.test/mcp-proxy/other", {
				headers: { [CREDENTIAL_HEADER]: "cred_1" },
			}),
		)
		await dispatch(new Request("https://api.github.com/repos/checkfu/checkfu"))
		await dispatch(new Request("http://connection.internal/mcp-proxy/github"), true)

		expect(routes).toEqual(["mcp-proxy", "mcp-proxy", "machine", "machine", "provider"])
	})

	it("routes container egress to the ConnectionDO MCP proxy with zero upstream secrets and enforces session and host isolation", async () => {
		const rawUpstreamSecret = "gho_super_secret_upstream_oauth_token"
		const sessionId = "ses_container_1"
		const proxyUrl = `${MCP_PROXY_ORIGIN}${MCP_PROXY_PATH_PREFIX}/${sessionId}/github`
		const proxyBearerToken = "proxy_ephemeral_gh"

		// End-to-end container egress -> ConnectionDO MCP proxy even with allowedHosts = []
		const seenHeaders: Array<string | null> = []
		const f = createLiveConnectionFixture({
			upstreamFetch: async (input, init) => {
				const request = new Request(input, init)
				seenHeaders.push(request.headers.get("authorization"))
				return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})
			},
		})
		seedOAuthCredential(f.custody, f.grants, "cred_gh", {
			accessToken: rawUpstreamSecret,
			refreshToken: "ghr_refresh",
			expiresAt: 600_000,
		})
		f.proxy.registerUpstreams({
			tenantId: "t_acme",
			sessionId,
			upstreams: [
				{
					serverName: "github",
					upstreamUrl: GITHUB_MCP_URL,
					credentialId: "cred_gh",
					defaultPolicy: "always_allow",
					proxyBearerToken,
				},
			],
		})

		const egressCalls: Array<string> = []
		const workspaceFetch = createWorkspaceFetch({
			sessionId,
			egress: createMachineEgress({
				allowedHosts: () => [],
				proxyHosts: () => ["proxy.checkfu.example"],
				fetch: async (request) => {
					egressCalls.push(request.url)
					return new Response("external-proxy-ok", { status: 200 })
				},
			}),
			mcpProxy: (request) => f.proxy.handleRequest(request),
		})

		// Container sends request to the MCP proxy URL under zero-egress allowedHosts=[]
		const proxiedRes = await workspaceFetch(
			new Request(proxyUrl, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${proxyBearerToken}`,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
			}),
		)
		expect(proxiedRes.status).toBe(200)
		expect(seenHeaders).toEqual([`Bearer ${rawUpstreamSecret}`])

		// Short path on MCP_PROXY_ORIGIN also carries sessionId automatically
		const shortRes = await workspaceFetch(
			new Request(`${MCP_PROXY_ORIGIN}/mcp-proxy/github`, {
				method: "POST",
				headers: { authorization: "Bearer proxy_ephemeral_gh" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
			}),
		)
		expect(shortRes.status).toBe(200)

		// NATIVE_RELAY_ORIGIN /mcp-proxy/... also routes cleanly when mcpProxy is configured
		const nativeRelayRes = await workspaceFetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/mcp-proxy/${sessionId}/github`, {
				method: "POST",
				headers: { authorization: "Bearer proxy_ephemeral_gh" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
			}),
		)
		expect(nativeRelayRes.status).toBe(200)

		// Cross-session access is rejected with 403 and never reaches ConnectionDO or egress
		const crossSessionPath = await workspaceFetch(
			new Request(`${MCP_PROXY_ORIGIN}/mcp-proxy/ses_other/github`, {
				method: "POST",
				headers: { authorization: "Bearer proxy_ephemeral_gh" },
			}),
		)
		expect(crossSessionPath.status).toBe(403)

		const crossSessionHeader = await workspaceFetch(
			new Request(`${MCP_PROXY_ORIGIN}/mcp-proxy/github`, {
				method: "POST",
				headers: {
					authorization: "Bearer proxy_ephemeral_gh",
					[MCP_PROXY_SESSION_HEADER]: conversationName("ses_other", 1),
				},
			}),
		)
		expect(crossSessionHeader.status).toBe(403)

		// Same session's runtime generation header is normalized to canonical sessionId and succeeds
		const sameSessionGen = await workspaceFetch(
			new Request(`${MCP_PROXY_ORIGIN}/mcp-proxy/github`, {
				method: "POST",
				headers: {
					authorization: "Bearer proxy_ephemeral_gh",
					[MCP_PROXY_SESSION_HEADER]: conversationName(sessionId, 2),
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
			}),
		)
		expect(sameSessionGen.status).toBe(200)

		// Configured external proxyHosts are allowed ONLY on /mcp-proxy/... paths
		const allowedProxyHost = await workspaceFetch(
			new Request(`https://proxy.checkfu.example/mcp-proxy/${sessionId}/github`, {
				method: "POST",
			}),
		)
		expect(allowedProxyHost.status).toBe(200)
		const blockedNonProxyPath = await workspaceFetch(
			new Request("https://proxy.checkfu.example/v1/secrets"),
		)
		expect(blockedNonProxyPath.status).toBe(403)
		expect(egressCalls).toEqual([`https://proxy.checkfu.example/mcp-proxy/${sessionId}/github`])
	})

	it("supports configurable GitHub clone depth including null for full clone without breaking defaults", () => {
		const mount = {
			id: "sesrsc_repo",
			url: "https://github.com/acme/api",
			mount_path: "/workspace/api",
			checkout: { type: "branch" as const, name: "main" },
			access: "read_only" as const,
		}
		expect(cloneCommand(mount).at(-1)).toBe("1")
		expect(cloneCommand(mount, { depth: 25 }).at(-1)).toBe("25")
		expect(cloneCommand(mount, { depth: null }).at(-1)).toBe("full")
		expect(cloneCommand(mount, { depth: "full" }).at(-1)).toBe("full")
		expect(() => cloneCommand(mount, { depth: 0 })).toThrow(RangeError)
		expect(() => cloneCommand(mount, { depth: -3 })).toThrow(RangeError)
		expect(() => cloneCommand(mount, { depth: 1.5 })).toThrow(RangeError)
	})

	it("binds always_ask approvals to canonical arguments and consumes single-use approvals atomically", async () => {
		const upstreamCalls: Array<string> = []
		const f = createLiveConnectionFixture({
			upstreamFetch: async (input, init) => {
				const request = new Request(input, init)
				upstreamCalls.push(await request.text())
				return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})
			},
		})

		f.proxy.registerUpstreams({
			tenantId: "t_acme",
			sessionId: "ses_replay",
			upstreams: [
				{
					serverName: "fs",
					upstreamUrl: GITHUB_MCP_URL,
					credentialId: null,
					defaultPolicy: "always_ask",
					policyByTool: { write_file: "always_ask" },
					proxyBearerToken: "proxy_replay_tok",
				},
			],
		})

		const sendWrite = (id: string | number, args?: unknown) =>
			f.proxy.handleRequest(
				new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_replay/fs`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: "Bearer proxy_replay_tok",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id,
						method: "tools/call",
						params:
							args === undefined ? { name: "write_file" } : { name: "write_file", arguments: args },
					}),
				}),
			)

		// Unapproved call returns 409 with callKey + canonical argumentsDigest metadata.
		const unapprovedRes = await sendWrite(1, { mode: "write", path: "/safe" })
		expect(unapprovedRes.status).toBe(409)
		const unapprovedBody = (await unapprovedRes.json()) as {
			readonly error: {
				readonly code: number
				readonly data: { readonly callKey: string; readonly argumentsDigest: string }
			}
		}
		expect(unapprovedBody.error.code).toBe(-32_002)
		expect(unapprovedBody.error.data.callKey).toBe("1")
		expect(unapprovedBody.error.data.argumentsDigest).toMatch(/^[0-9a-f]{64}$/u)

		// Approve id=1 bound specifically to { path: "/safe", mode: "write" } (different key order!).
		f.proxy.approveToolCall({
			sessionId: "ses_replay",
			serverName: "fs",
			toolName: "write_file",
			callKey: "1",
			arguments: { path: "/safe", mode: "write" },
			approved: true,
		})

		// Replaying id=1 with DIFFERENT arguments MUST be rejected without consuming the valid approval.
		const tamperedRes = await sendWrite(1, { path: "/evil", mode: "write" })
		expect(tamperedRes.status).toBe(409)
		expect(upstreamCalls).toHaveLength(0)

		// Duplicate replay inside a single JSON-RPC batch MUST fail atomically without calling upstream.
		const dupBatchRes = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_replay/fs`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer proxy_replay_tok",
				},
				body: JSON.stringify([
					{
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "write_file", arguments: { mode: "write", path: "/safe" } },
					},
					{
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "write_file", arguments: { path: "/safe", mode: "write" } },
					},
				]),
			}),
		)
		expect(dupBatchRes.status).toBe(409)
		expect(upstreamCalls).toHaveLength(0)

		// Two concurrent calls racing for the same single-use approval execute AT MOST ONCE.
		const [raceA, raceB] = await Promise.all([
			sendWrite(1, { mode: "write", path: "/safe" }),
			sendWrite(1, { path: "/safe", mode: "write" }),
		])
		expect([raceA.status, raceB.status].toSorted((a, b) => a - b)).toEqual([200, 409])
		expect(upstreamCalls).toHaveLength(1)

		// Replaying id=1 with the SAME arguments a SECOND time MUST require fresh approval.
		const secondRes = await sendWrite(1, { path: "/safe", mode: "write" })
		expect(secondRes.status).toBe(409)
		expect(upstreamCalls).toHaveLength(1)

		// Approving via the 409 error.data digest works ONCE and then requires fresh approval.
		f.proxy.approveToolCall({
			sessionId: "ses_replay",
			serverName: "fs",
			toolName: "write_file",
			callKey: unapprovedBody.error.data.callKey,
			argumentsDigest: unapprovedBody.error.data.argumentsDigest,
			approved: true,
		})
		expect((await sendWrite(1, { path: "/safe", mode: "write" })).status).toBe(200)
		expect((await sendWrite(1, { path: "/safe", mode: "write" })).status).toBe(409)
		expect(upstreamCalls).toHaveLength(2)

		// A container sending id="*" cannot collide with or consume a session wildcard approval.
		expect((await sendWrite("*", { path: "/evil" })).status).toBe(409)
		f.proxy.approveToolCall({
			sessionId: "ses_replay",
			serverName: "fs",
			toolName: "write_file",
			callKey: "*",
			approved: true,
		})
		expect((await sendWrite("*", { path: "/one" })).status).toBe(200)
		expect((await sendWrite("after-star", { path: "/two" })).status).toBe(200)
		expect(upstreamCalls).toHaveLength(4)

		// Upgrading a legacy v1 SQLite table invalidates unbound v1 call approvals while keeping wildcards.
		const legacyDb = makeCustodyDatabase()
		databases.push(legacyDb)
		const legacyEnc = testCustodyEncryption()
		const legacyCustody = makeSecretCustody(legacyDb.sql, undefined, legacyEnc)
		const legacyGrants = makeOAuthGrantStore(legacyDb.sql, legacyCustody, legacyEnc)
		const legacyCreds = makeOAuthCredentials(legacyCustody, legacyGrants, {
			fetch: async () => new Response("unused", { status: 500 }),
			now: () => 2000,
			live: async () => true,
			retain: () => undefined,
		})
		legacyDb.sql.exec(
			"CREATE TABLE mcp_proxy_schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
		)
		legacyDb.sql.exec("INSERT INTO mcp_proxy_schema_version (id, version) VALUES (1, 1)")
		legacyDb.sql.exec(
			`CREATE TABLE mcp_proxy_approvals_v1 (
				session_id TEXT NOT NULL,
				server_name TEXT NOT NULL,
				tool_name TEXT NOT NULL,
				call_key TEXT NOT NULL,
				approved INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (session_id, server_name, tool_name, call_key)
			)`,
		)
		legacyDb.sql.exec(
			"INSERT INTO mcp_proxy_approvals_v1 (session_id, server_name, tool_name, call_key, approved, updated_at) VALUES ('ses_old', 'fs', 'write_file', '1', 1, 2000)",
		)
		legacyDb.sql.exec(
			"INSERT INTO mcp_proxy_approvals_v1 (session_id, server_name, tool_name, call_key, approved, updated_at) VALUES ('ses_old', 'fs', 'read_file', '*', 1, 2000)",
		)
		makeConnectionMcpProxy({
			sql: legacyDb.sql,
			custody: legacyCustody,
			grants: legacyGrants,
			credentials: legacyCreds,
			fetchUpstream: makeMcpNetwork(async () => new Response("ok"), false),
			now: () => 2000,
		})
		const migratedRows = Array.from(
			legacyDb.sql.exec(
				"SELECT tool_name, call_key, args_digest, scope FROM mcp_proxy_approvals_v1 ORDER BY tool_name ASC",
			),
		)
		expect(migratedRows).toEqual([
			{ tool_name: "read_file", call_key: "*", args_digest: "*", scope: "session" },
		])
	})

	it("bounds ConnectionMcpProxy.proxyRequest upstream response reads and cancels oversized streams early", async () => {
		const chunk = new Uint8Array(64 * 1024).fill(0x61)
		let mode: "chunked" | "declared" | "empty" = "chunked"
		let chunksEmitted = 0
		let streamCancelled = false
		const f = createLiveConnectionFixture({
			maxResponseBodyBytes: 128 * 1024,
			upstreamFetch: async () => {
				if (mode === "empty") {
					return new Response(null, { status: 204 })
				}
				return new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							chunksEmitted += 1
							if (chunksEmitted > 40) {
								controller.close()
								return
							}
							controller.enqueue(chunk)
						},
						cancel() {
							streamCancelled = true
						},
					}),
					{
						status: 200,
						headers:
							mode === "declared"
								? {
										"content-type": "application/json",
										"content-length": String(10 * 1024 * 1024),
									}
								: { "content-type": "application/json" },
					},
				)
			},
		})

		f.proxy.registerUpstreams({
			tenantId: "t_acme",
			sessionId: "ses_big_res",
			upstreams: [
				{
					serverName: "docs",
					upstreamUrl: DOCS_MCP_URL,
					credentialId: null,
					defaultPolicy: "always_allow",
					proxyBearerToken: "proxy_big_tok",
				},
			],
		})

		const callProxy = () =>
			f.proxy.proxyRequest({
				sessionId: "ses_big_res",
				serverName: "docs",
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer proxy_big_tok",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
			})

		// 1) Chunked stream exceeding cap returns bounded 502 and cancels upstream stream early.
		const chunkedResult = await callProxy()
		expect(chunkedResult.status).toBe(502)
		expect(streamCancelled).toBe(true)
		expect(chunksEmitted).toBeLessThan(8)
		expect(JSON.parse(chunkedResult.body)).toMatchObject({ error: { code: -32_000 } })

		// 2) Declared Content-Length exceeding cap returns 502 and cancels without pulling chunks.
		mode = "declared"
		chunksEmitted = 0
		streamCancelled = false
		const declaredResult = await callProxy()
		expect(declaredResult.status).toBe(502)
		expect(streamCancelled).toBe(true)
		expect(chunksEmitted).toBeLessThanOrEqual(1)

		// 3) Empty 204 response returns empty body cleanly without failing.
		mode = "empty"
		const emptyResult = await callProxy()
		expect(emptyResult.status).toBe(204)
		expect(emptyResult.body).toBe("")
	})

	it("bounds sessionProxies as an LRU cache and prunes expired approvals and idle upstreams via TTL", async () => {
		let currentTime = 1_000_000
		const f = createLiveConnectionFixture({
			now: () => currentTime,
			maxCachedProxies: 4,
			pruneBatchSize: 2,
		})

		// Register and exercise 8 sessions -> in-memory LRU stays bounded at <= 4.
		for (let i = 0; i < 8; i += 1) {
			const sessionId = `ses_lru_${i}`
			f.proxy.registerUpstreams({
				tenantId: "t_acme",
				sessionId,
				upstreams: [
					{
						serverName: "github",
						upstreamUrl: GITHUB_MCP_URL,
						credentialId: null,
						defaultPolicy: "always_allow",
						proxyBearerToken: `tok_${i}`,
					},
				],
			})
			const res = await f.proxy.handleRequest(
				new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/${sessionId}/github`, {
					method: "POST",
					headers: { authorization: `Bearer tok_${i}` },
					body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/list" }),
				}),
			)
			expect(res.status).toBe(200)
			expect(f.proxy.cachedSessionCount()).toBeLessThanOrEqual(4)
		}
		expect(f.proxy.cachedSessionCount()).toBe(4)

		// Evicted earlier session lazily reloads from SQLite while keeping cache size <= 4.
		const reloadRes = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_lru_0/github`, {
				method: "POST",
				headers: { authorization: "Bearer tok_0" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
			}),
		)
		expect(reloadRes.status).toBe(200)
		expect(f.proxy.cachedSessionCount()).toBe(4)

		// Record approvals for ses_lru_0 and ses_lru_1, then keep ses_lru_0 active at day 5.
		f.proxy.approveToolCall({
			sessionId: "ses_lru_0",
			serverName: "github",
			toolName: "merge_pr",
			callKey: "old-a",
			approved: true,
		})
		f.proxy.approveToolCall({
			sessionId: "ses_lru_1",
			serverName: "github",
			toolName: "merge_pr",
			callKey: "old-b",
			approved: true,
		})

		currentTime += 5 * 24 * 60 * 60 * 1000
		const keepAliveRes = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_lru_0/github`, {
				method: "POST",
				headers: { authorization: "Bearer tok_0" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 100, method: "tools/list" }),
			}),
		)
		expect(keepAliveRes.status).toBe(200)

		// Advance 3 more days (total 8 days since initial registration, 3 days since ses_lru_0 touch).
		currentTime += 3 * 24 * 60 * 60 * 1000

		// Idle session is immediately treated as expired even before pruning finishes all batches.
		const expiredRes = await f.proxy.handleRequest(
			new Request(`http://connection.internal${MCP_PROXY_PATH_PREFIX}/ses_lru_1/github`, {
				method: "POST",
				headers: { authorization: "Bearer tok_1" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 101, method: "tools/list" }),
			}),
		)
		expect(expiredRes.status).toBe(404)

		// Bounded-batch pruning deletes at most pruneBatchSize=2 rows per pass until all idle rows are gone.
		const pass1 = f.proxy.pruneExpired()
		expect(pass1.approvals).toBe(2)
		expect(pass1.upstreams).toBe(2)

		for (let step = 0; step < 6; step += 1) {
			f.proxy.pruneExpired()
		}

		// Active ses_lru_0 survived (refreshed at day 5); all 7 idle sessions and expired approvals were pruned!
		expect(f.proxy.listUpstreams("ses_lru_0")).toHaveLength(1)
		expect(f.proxy.listUpstreams("ses_lru_1")).toHaveLength(0)
		const remainingUpstreams = Array.from(
			f.db.sql.exec("SELECT session_id FROM mcp_proxy_upstreams_v1 ORDER BY session_id ASC"),
		)
		expect(remainingUpstreams).toEqual([{ session_id: "ses_lru_0" }])
		const remainingApprovals = Array.from(
			f.db.sql.exec("SELECT session_id FROM mcp_proxy_approvals_v1"),
		)
		expect(remainingApprovals).toHaveLength(0)
	})
})
