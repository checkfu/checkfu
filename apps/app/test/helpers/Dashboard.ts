import { dashboardSecret, fixtureApi } from "./DashboardSession.ts"
import assert from "node:assert/strict"
import { access, readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { extname, resolve } from "node:path"
import { once } from "node:events"
import { inspect } from "node:util"
import dashboard from "../../worker.ts"
import type { McpPreview, McpPreviewRequest } from "../../../api/src/Connection/McpPreview.ts"
import { requestNotes } from "../../../api/test/workerd/FailureTail.ts"
import { pathWords } from "../../../api/test/workerd/RequestNotes.ts"
import type { OpenApiPreview } from "../../../api/src/OpenApi/Preview.ts"
import type { JsonObject } from "effect/Schema"
import { currentDashboardBinding, TEST_API_KEY } from "../../../mcp/test/helpers/McpHarness.ts"

interface DashboardOwnerApi {
	readonly previewMcpTools?: (request: McpPreviewRequest) => Promise<McpPreview>
	readonly previewOpenApi?: (request: JsonObject) => Promise<typeof OpenApiPreview.Type>
}

const dist = resolve(import.meta.dirname, "../../dist")
const assetTypes = new Map([
	[".html", "text/html"],
	[".js", "text/javascript"],
	[".css", "text/css"],
	[".svg", "image/svg+xml"],
	[".woff2", "font/woff2"],
])

const assets =
	(directory: string): typeof globalThis.fetch =>
	async (request) => {
		const { pathname } = new URL(
			typeof request === "object" && "url" in request ? request.url : String(request),
		)
		const path = /^\/assets\/[\w.-]+$/u.test(pathname) ? pathname.slice(1) : "index.html"
		const content = await readFile(resolve(directory, path))
		return new Response(new Uint8Array(content), {
			headers: { "content-type": assetTypes.get(extname(path)) ?? "application/octet-stream" },
		})
	}

/** Pages show a failed read at once; dashboard-fetch.test.ts covers the repeated one. */
const notRepeated =
	(apiFetch: typeof globalThis.fetch): typeof globalThis.fetch =>
	async (input, init) => {
		const answer = await apiFetch(input, init)
		if (answer.status < 500) {
			return answer
		}
		const headers = new Headers(answer.headers)
		headers.set("x-should-retry", "false")
		return new Response(answer.body, { status: answer.status, headers })
	}

export const withDashboard = async <A>(
	answers: typeof globalThis.fetch,
	run: (origin: string) => Promise<A>,
	apiKey = TEST_API_KEY,
	publicApiUrl = "https://api.test",
	assetDirectory = dist,
	ownerApi?: DashboardOwnerApi,
	mcp?: typeof globalThis.fetch,
): Promise<A> => {
	await access(resolve(assetDirectory, "index.html")).catch((error: unknown) => {
		throw new Error("Build the dashboard with bun run --cwd apps/app build before opening it.", {
			cause: error,
		})
	})
	const apiFetch = notRepeated(answers)
	const binding = currentDashboardBinding()
	const api =
		binding === undefined
			? fixtureApi(apiKey, apiFetch)
			: { dashboardSession: binding, fetch: apiFetch }
	let origin = ""
	const fixture = createServer((incoming, outgoing) => {
		void (async () => {
			const method = incoming.method ?? "GET"
			const headers = new Headers()
			for (const [key, value] of incoming.headersDistinct
				? Object.entries(incoming.headersDistinct)
				: []) {
				for (const field of value ?? []) {
					headers.append(key, field)
				}
			}
			const chunks: Array<Buffer> = []
			for await (const part of incoming) {
				const chunk: unknown = part
				assert.ok(Buffer.isBuffer(chunk))
				chunks.push(Buffer.from(chunk))
			}
			const request = new Request(new URL(incoming.url ?? "/", origin), {
				method,
				headers,
				...(chunks.length === 0 ? {} : { body: new Uint8Array(Buffer.concat(chunks)) }),
			})
			const response = await dashboard.fetch(request, {
				CHECKFU_DASHBOARD_SECRET: dashboardSecret,
				CHECKFU_PUBLIC_API_URL: publicApiUrl,
				OWNER_API: { ...ownerApi, dashboardSession: api.dashboardSession },
				API: { fetch: api.fetch },
				...(mcp ? { MCP: { fetch: mcp } } : {}),
				ASSETS: { fetch: assets(assetDirectory) },
			})
			if (response.status >= 500) {
				requestNotes.add({
					text: `the Dashboard answered ${response.status}: ${method} ${pathWords(incoming.url ?? "/")}`,
				})
			}
			outgoing.writeHead(response.status, Object.fromEntries(response.headers))
			if (response.body === null) {
				outgoing.end()
				return
			}
			const reader = response.body.getReader()
			const disconnect = () => {
				void reader.cancel().catch(() => undefined)
			}
			outgoing.once("close", disconnect)
			try {
				for (;;) {
					const chunk = await reader.read()
					if (chunk.done) {
						break
					}
					if (!outgoing.write(chunk.value)) {
						await once(outgoing, "drain")
					}
				}
				outgoing.end()
			} finally {
				outgoing.off("close", disconnect)
				reader.releaseLock()
			}
		})().catch((error: unknown) => {
			if (outgoing.headersSent) {
				outgoing.destroy()
				return
			}
			const failure = `Dashboard test server failed: ${inspect(error)}`
			process.stderr.write(`${incoming.method} ${incoming.url?.split("?")[0]}: ${failure}\n`)
			requestNotes.add({
				text: `the test's Dashboard server made a 500: ${incoming.method} ${pathWords(incoming.url ?? "/")}`,
			})
			outgoing.writeHead(500).end(failure)
		})
	})
	try {
		await new Promise<void>((listen, reject) => {
			fixture.once("error", reject)
			fixture.listen(0, "127.0.0.1", listen)
		})
		const address = fixture.address()
		assert.ok(address !== null && typeof address === "object")
		origin = "http://app-" + address.port + ".localhost:" + address.port
		return await run(origin)
	} finally {
		fixture.close()
		fixture.closeAllConnections()
	}
}
