import { Server, createMcpHandler } from "@modelcontextprotocol/server"
import * as Schema from "effect/Schema"
import { timingSafeEqual } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import type { IncomingMessage } from "node:http"
import type { NativeTool } from "./Protocol.ts"

const MAX_REQUEST_BYTES = 64 * 1024
const argsSchema = Schema.decodeUnknownSync(Schema.JsonObject)

const readBody = async (request: IncomingMessage): Promise<string | null> => {
	const chunks: Array<Buffer> = []
	let total = 0
	for await (const chunk of request) {
		if (!Buffer.isBuffer(chunk)) {
			return null
		}
		total += chunk.length
		if (total > MAX_REQUEST_BYTES) {
			return null
		}
		chunks.push(chunk)
	}
	return Buffer.concat(chunks, total).toString("utf8")
}

export const openStepMcp = async (options: {
	readonly token: string
	readonly tools: ReadonlyArray<typeof NativeTool.Type>
	readonly call: (
		name: string,
		arguments_: Schema.JsonObject,
		signal: AbortSignal,
	) => Promise<{ readonly text: string; readonly isError: boolean }>
}) => {
	const expected = Buffer.from(`Bearer ${options.token}`)
	const mcp = createMcpHandler(
		() => {
			const server = new Server({ name: "checkfu", version: "1" }, { capabilities: { tools: {} } })
			server.setRequestHandler("tools/list", () => ({
				tools: options.tools.map(({ name, description, parameters }) => ({
					name,
					description,
					inputSchema: { ...parameters, type: "object" },
				})),
			}))
			server.setRequestHandler("tools/call", async ({ params }, context) => {
				if (!options.tools.some(({ name }) => name === params.name)) {
					return { content: [{ type: "text", text: "Tool unavailable." }], isError: true }
				}
				const returned = await options.call(
					params.name,
					argsSchema(params.arguments ?? {}),
					context.mcpReq.signal,
				)
				return { content: [{ type: "text", text: returned.text }], isError: returned.isError }
			})
			return server
		},
		{ maxRequestBodySize: MAX_REQUEST_BYTES },
	)
	const server = createServer((request, response) => {
		void (async () => {
			const supplied = Buffer.from(request.headers.authorization ?? "")
			if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
				response.writeHead(401).end()
				return
			}
			if (request.url !== "/mcp" || request.method !== "POST") {
				response.writeHead(405).end()
				return
			}
			const body = await readBody(request)
			if (body === null) {
				response.writeHead(413).end()
				return
			}
			const abort = new AbortController()
			response.once("close", () => abort.abort())
			const headers = new Headers()
			for (const [name, value] of Object.entries(request.headers)) {
				if (typeof value === "string") {
					headers.set(name, value)
				}
			}
			const answer = await mcp.fetch(
				new Request("http://127.0.0.1/mcp", {
					method: "POST",
					body,
					headers,
					signal: abort.signal,
				}),
			)
			response.writeHead(answer.status, Object.fromEntries(answer.headers))
			response.end(new Uint8Array(await answer.arrayBuffer()))
		})().catch(() => {
			if (!response.headersSent) {
				response.writeHead(502)
			}
			response.end()
		})
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (address === null || typeof address === "string") {
		server.close()
		await mcp.close()
		throw new Error("The Checkfu MCP listener did not bind a port.")
	}
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		close: async () => {
			await mcp.close()
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error === undefined ? resolve() : reject(error)))
				server.closeAllConnections()
			})
		},
	}
}
