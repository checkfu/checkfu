import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, X509Certificate } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer as httpServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer as httpsServer } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { promisify } from "node:util"
import { makeOAuthProvider } from "../../../api/test/helpers/OAuthProvider.ts"
import { startFakeMcpServer } from "../../../api/test/workerd/FakeMcpServer.ts"
import type { McpFixtureTool } from "../../../api/test/workerd/FakeMcpServer.ts"

const execute = promisify(execFile)
const headersOf = (request: IncomingMessage) => {
	const headers = new Headers()
	for (const [key, values] of Object.entries(request.headersDistinct)) {
		for (const value of values ?? []) {
			headers.append(key, value)
		}
	}
	return headers
}
const webRequest = async (request: IncomingMessage, url: string): Promise<Request> => {
	const body = await text(request)
	return new Request(url, {
		method: request.method ?? "GET",
		redirect: "manual",
		headers: headersOf(request),
		...(body === "" ? {} : { body }),
	})
}
const reply = async (response: ServerResponse, value: Response) => {
	response.writeHead(value.status, Object.fromEntries(value.headers))
	if (value.body !== null) {
		for await (const chunk of value.body) {
			if (!response.write(chunk)) {
				await once(response, "drain")
			}
		}
	}
	response.end()
}
const failedReply = (response: ServerResponse, message: string) => {
	if (response.headersSent) {
		response.destroy()
		return
	}
	response.writeHead(500).end(message)
}
const portOf = (server: ReturnType<typeof httpServer>): number => {
	const address = server.address()
	assert.ok(address !== null && typeof address !== "string")
	return address.port
}

export const withOAuthBrowser = async <A>(
	run: (fixture: {
		readonly origin: string
		readonly providerUrl: string
		readonly browserArguments: ReadonlyArray<string>
		readonly provider: ReturnType<typeof makeOAuthProvider>
		readonly mcp: Awaited<ReturnType<typeof startFakeMcpServer>>
		readonly callbacks: ReadonlyArray<{ readonly session: boolean; readonly attempt: boolean }>
		readonly confirmations: ReadonlyArray<{
			readonly session: boolean
			readonly origin: string | null
		}>
		readonly starts: ReadonlyArray<{
			readonly status: number
			readonly reason: unknown
			readonly credential: unknown
		}>
		readonly attach: (gateway: string) => void
		readonly attachModel: (baseUrl: string) => void
	}) => Promise<A>,
	options: {
		readonly issue?: { readonly id: string; readonly title: string }
		readonly readIssue?: (id: string) => Promise<string | undefined>
		readonly readIssueTool?: string
		readonly resource?: string
		readonly toolScope?: string
		readonly createIssue?: (title: string) => Promise<number>
		readonly staticAccounts?: { readonly withTools: string; readonly withoutTools: string }
		readonly allowPublicMcp?: true
		readonly alternateCatalog?: {
			readonly token: string
			readonly tools: ReadonlyArray<McpFixtureTool>
		}
	} = {},
): Promise<A> => {
	const directory = await mkdtemp(join(tmpdir(), "oauth-browser-"))
	const issue = options.issue
	const readIssue =
		options.readIssue ??
		(issue === undefined ? undefined : (id: string) => (id === issue.id ? issue.title : undefined))
	const alternate = options.alternateCatalog
	const mcp = await startFakeMcpServer(null, {
		modern: true,
		...(alternate === undefined
			? {}
			: {
					paginatedTools: (token) => (token === alternate.token ? alternate.tools : undefined),
				}),
		...(readIssue === undefined ? {} : { readIssue }),
		...(options.readIssueTool === undefined ? {} : { readIssueTool: options.readIssueTool }),
		...(options.createIssue === undefined ? {} : { createIssue: options.createIssue }),
		...(options.staticAccounts === undefined
			? {}
			: { emptyCatalogFor: options.staticAccounts.withoutTools }),
	})
	let secure: ReturnType<typeof httpsServer> | undefined
	let network: ReturnType<typeof httpServer> | undefined
	try {
		const key = join(directory, "key.pem")
		const cert = join(directory, "cert.pem")
		await execute("openssl", [
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			key,
			"-out",
			cert,
			"-days",
			"1",
			"-subj",
			"/CN=dashboard.workspace.test",
			"-addext",
			"subjectAltName=DNS:dashboard.workspace.test,DNS:auth.provider.test,DNS:tools.resource.test",
		])
		let gateway: string | undefined
		let modelUrl: string | undefined
		const approvals = new Map<string, URL>()
		const callbacks: Array<{ readonly session: boolean; readonly attempt: boolean }> = []
		const confirmations: Array<{ readonly session: boolean; readonly origin: string | null }> = []
		const starts: Array<{
			readonly status: number
			readonly reason: unknown
			readonly credential: unknown
		}> = []
		const handleProvider = async (request: Request): Promise<Response> => {
			assert.ok(provider)
			const authorization = request.headers.get("authorization")
			if (
				request.url === provider.server &&
				(provider.accepts(authorization) ||
					(options.allowPublicMcp === true && authorization === null) ||
					(alternate !== undefined && authorization === `Bearer ${alternate.token}`) ||
					(options.staticAccounts !== undefined &&
						[
							`Bearer ${options.staticAccounts.withTools}`,
							`Bearer ${options.staticAccounts.withoutTools}`,
						].includes(authorization ?? "")))
			) {
				return fetch(new Request(mcp.url, request))
			}
			return provider.fetch(request)
		}
		secure = httpsServer(
			{ key: await readFile(key), cert: await readFile(cert) },
			(incoming, outgoing) => {
				void (async () => {
					assert.ok(provider)
					const url = new URL(incoming.url ?? "/", `https://${incoming.headers.host ?? "invalid"}`)
					if (url.hostname === "dashboard.workspace.test") {
						assert.ok(gateway)
						const request = await webRequest(incoming, gateway + url.pathname + url.search)
						const headers = new Headers(request.headers)
						headers.set("x-fixture-dashboard-origin", url.origin)
						const cookie = request.headers.get("cookie") ?? ""
						if (url.pathname.startsWith("/connections/callback")) {
							callbacks.push({
								session: cookie.includes("__Host-checkfu_session="),
								attempt: cookie.includes("__Host-checkfu_oauth_"),
							})
						}
						if (url.pathname === "/connections/confirm" && request.method === "POST") {
							confirmations.push({
								session: cookie.includes("__Host-checkfu_session="),
								origin: request.headers.get("origin"),
							})
						}
						const response = await fetch(new Request(request, { headers }))
						if (
							url.pathname === "/connections/start" &&
							request.method === "POST" &&
							response.headers.get("content-type")?.includes("application/json")
						) {
							const body: unknown = await response.clone().json()
							starts.push({
								status: response.status,
								reason:
									typeof body === "object" && body !== null && "reason" in body
										? body.reason
										: null,
								credential:
									typeof body === "object" && body !== null && "credential_id" in body
										? body.credential_id
										: null,
							})
						}
						return reply(outgoing, response)
					}
					if (url.origin === provider.issuer && url.pathname === "/authorize") {
						assert.ok(gateway)
						const client = new URL(url.searchParams.get("client_id") ?? "")
						assert.equal(client.hostname, "dashboard.workspace.test")
						const document = await fetch(gateway + client.pathname, {
							headers: { "x-fixture-dashboard-origin": client.origin },
							redirect: "manual",
						})
						assert.equal(document.status, 200)
						const metadata: unknown = await document.json()
						assert.ok(
							typeof metadata === "object" &&
								metadata !== null &&
								"client_id" in metadata &&
								metadata.client_id === client.href &&
								"redirect_uris" in metadata &&
								Array.isArray(metadata.redirect_uris) &&
								metadata.redirect_uris.includes(url.searchParams.get("redirect_uri")),
						)
						const ticket = crypto.randomUUID()
						approvals.set(ticket, url)
						return reply(
							outgoing,
							new Response(
								`<!doctype html><html lang="en"><title>Authorize tools</title><h1>Allow access to tools</h1><p>Allow reading tools and keeping the connection signed in.</p><form method="post" action="/approve"><input type="hidden" name="ticket" value="${ticket}"><button>Allow access</button><button name="decision" value="deny">Deny access</button></form></html>`,
								{ headers: { "content-type": "text/html", "cache-control": "no-store" } },
							),
						)
					}
					if (
						url.origin === provider.issuer &&
						url.pathname === "/approve" &&
						incoming.method === "POST"
					) {
						const fields = new URLSearchParams(await text(incoming))
						const ticket = fields.get("ticket") ?? ""
						const authorization = approvals.get(ticket)
						assert.ok(authorization)
						approvals.delete(ticket)
						const callback = provider.authorize(authorization)
						if (fields.get("decision") === "deny") {
							callback.searchParams.delete("code")
							callback.searchParams.set("error", "access_denied")
						}
						return reply(
							outgoing,
							new Response(null, {
								status: 303,
								headers: {
									location: callback.href,
									"cache-control": "no-store",
									"referrer-policy": "no-referrer",
								},
							}),
						)
					}
					return reply(outgoing, await handleProvider(await webRequest(incoming, url.href)))
				})().catch(() => {
					failedReply(outgoing, "The browser fixture failed.")
				})
			},
		)
		await new Promise<void>((resolve, reject) => {
			secure?.once("error", reject)
			secure?.listen(0, "127.0.0.1", resolve)
		})
		const port = portOf(secure)
		const provider = makeOAuthProvider({
			now: Date.now,
			server: options.resource ?? `https://tools.resource.test:${port}/mcp`,
			issuer: `https://auth.provider.test:${port}`,
			lifetimeSeconds: 30,
			...(options.toolScope === undefined ? {} : { toolScope: options.toolScope }),
		})
		network = httpServer((incoming, outgoing) => {
			void (async () => {
				const target = incoming.headers["x-fixture-provider-url"]
				assert.equal(typeof target, "string")
				const url = new URL(String(target))
				if (url.href === "https://api.openai.com/v1/responses" && modelUrl !== undefined) {
					return reply(outgoing, await fetch(await webRequest(incoming, modelUrl)))
				}
				assert.ok(
					[new URL(provider.server).origin, new URL(provider.issuer).origin].includes(url.origin),
				)
				return reply(outgoing, await handleProvider(await webRequest(incoming, url.href)))
			})().catch(() => {
				failedReply(outgoing, "The provider fixture failed.")
			})
		})
		await new Promise<void>((resolve, reject) => {
			network?.once("error", reject)
			network?.listen(0, "127.0.0.1", resolve)
		})
		const certificate = new X509Certificate(await readFile(cert))
		const spki = createHash("sha256")
			.update(certificate.publicKey.export({ type: "spki", format: "der" }))
			.digest("base64")
		return await run({
			origin: `https://dashboard.workspace.test:${port}`,
			providerUrl: `http://127.0.0.1:${portOf(network)}`,
			provider,
			mcp,
			callbacks,
			confirmations,
			starts,
			attach: (url) => {
				gateway = url
			},
			attachModel: (baseUrl) => {
				modelUrl = `${baseUrl}/responses`
			},
			browserArguments: [
				"--ignore-certificate-errors-spki-list=" + spki,
				"--host-resolver-rules=MAP dashboard.workspace.test 127.0.0.1,MAP auth.provider.test 127.0.0.1,MAP tools.resource.test 127.0.0.1",
				"--no-proxy-server",
			],
		})
	} finally {
		secure?.closeAllConnections()
		secure?.close()
		network?.closeAllConnections()
		network?.close()
		await mcp.close()
		await rm(directory, { recursive: true, force: true })
	}
}
