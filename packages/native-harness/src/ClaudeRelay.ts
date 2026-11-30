import { timingSafeEqual } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

// The Claude binary can stall before its first request to a Cloudflare
// Containers intercept. Give it a loopback endpoint and let Node reach the
// same private relay. The Worker still owns model and tool admission.
export const withClaudeRelay = async <A>(
	relay: { readonly origin: string; readonly token: string },
	signal: AbortSignal,
	run: (origin: string) => Promise<A>,
): Promise<A> => {
	signal.throwIfAborted()
	const authorization = `Bearer ${relay.token}`
	const expected = Buffer.from(authorization)
	const server = createServer((request, response) => {
		const supplied = Buffer.from(request.headers.authorization ?? "")
		const path = request.url
		if (
			supplied.length !== expected.length ||
			!timingSafeEqual(supplied, expected) ||
			(path !== "/mcp" && path !== "/v1/messages" && path !== "/v1/messages?beta=true")
		) {
			response.writeHead(404).end()
			return
		}
		if (request.method !== "POST") {
			response.writeHead(405).end()
			return
		}
		const connection = new AbortController()
		response.once("close", () => connection.abort())
		const active = AbortSignal.any([signal, connection.signal])
		const headers = new Headers({ authorization })
		for (const name of ["accept", "content-type", "mcp-protocol-version"]) {
			const value = request.headers[name]
			if (typeof value === "string") {
				headers.set(name, value)
			}
		}
		void (async () => {
			const upstream = await fetch(new URL(path, relay.origin), {
				method: "POST",
				headers,
				body: Readable.toWeb(request),
				duplex: "half",
				redirect: "error",
				signal: active,
			})
			const type = upstream.headers.get("content-type")
			if (type !== null) {
				response.setHeader("content-type", type)
			}
			response.writeHead(upstream.status)
			if (upstream.body === null) {
				response.end()
			} else {
				await pipeline(Readable.fromWeb(upstream.body), response, { signal: active })
			}
		})().catch(() => {
			if (!response.headersSent && !response.destroyed) {
				response.writeHead(502).end()
			} else if (!response.destroyed) {
				response.destroy()
			}
		})
	})
	try {
		server.listen(0, "127.0.0.1")
		await once(server, "listening", { signal })
		const address = server.address()
		if (address === null || typeof address === "string") {
			throw new Error("The Claude relay needs a loopback port.")
		}
		return await run(`http://127.0.0.1:${address.port}`)
	} finally {
		const closed = new Promise<void>((resolve) => {
			server.close(() => resolve())
		})
		server.closeAllConnections()
		await closed
	}
}
