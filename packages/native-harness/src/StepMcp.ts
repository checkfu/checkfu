import { toNodeHandler } from "@modelcontextprotocol/node"
import { Server, createMcpHandler } from "@modelcontextprotocol/server"
import * as Schema from "effect/Schema"
import { timingSafeEqual } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import type { NativeTool } from "./Protocol.ts"

const MAX_REQUEST_BYTES = 64 * 1024
const argsSchema = Schema.decodeUnknownSync(Schema.JsonObject)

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
	const serveMcp = toNodeHandler(mcp, { maxRequestBodySize: MAX_REQUEST_BYTES })
	const server = createServer((request, response) => {
		const supplied = Buffer.from(request.headers.authorization ?? "")
		if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
			response.writeHead(401).end()
			return
		}
		if (request.url !== "/mcp" || request.method !== "POST") {
			response.writeHead(405).end()
			return
		}
		void serveMcp(
			{
				method: request.method,
				url: request.url,
				headers: request.headers,
				[Symbol.asyncIterator]: () => request[Symbol.asyncIterator](),
			},
			response,
		).catch(() => response.destroy())
	})
	let port: number
	try {
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		if (address === null || typeof address === "string") {
			throw new Error("The Checkfu MCP listener did not bind a port.")
		}
		port = address.port
	} catch (error) {
		server.close()
		await mcp.close()
		throw error
	}
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		close: async () => {
			try {
				await mcp.close()
			} finally {
				await new Promise<void>((resolve, reject) => {
					server.close((error) => (error === undefined ? resolve() : reject(error)))
					server.closeAllConnections()
				})
			}
		},
	}
}
