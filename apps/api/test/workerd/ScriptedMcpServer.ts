import { createServer } from "node:http"
import type { IncomingMessage } from "node:http"
import type { Socket } from "node:net"

export interface ScriptedMcpServer {
	readonly url: string
	readonly methods: ReadonlyArray<string>
	readonly tokens: ReadonlyArray<string | undefined>
	readonly authorizations: ReadonlyArray<string | undefined>
	readonly streamedRequests: ReadonlyArray<string | number>
	readonly closedStreams: ReadonlyArray<string | number>
	readonly cancellations: ReadonlyArray<string | number>
	readonly calls: ReadonlyArray<{
		readonly name: string
		readonly arguments: unknown
		readonly inputResponses?: unknown
		readonly requestState?: string
	}>
	/** The extensions the client named, one entry a request that carried its capabilities. */
	readonly declared: ReadonlyArray<unknown>
	readonly holdHandshakes: () => () => void
	readonly holdMethod: (method: string) => () => void
	readonly expireSessions: () => void
	readonly close: () => Promise<void>
}

interface Message {
	readonly id?: number | string
	readonly method?: string
	readonly params?: {
		readonly taskId?: string
		readonly _meta?: Record<
			string,
			{ extensions?: { readonly "io.modelcontextprotocol/tasks"?: object } }
		>
		readonly capabilities?: { readonly extensions?: object }
		readonly cursor?: string
		readonly name?: string
		readonly requestId?: string | number
		readonly arguments?: { readonly text?: string; readonly delay_ms?: number }
		readonly inputResponses?: unknown
		readonly requestState?: string
	}
}

const tool = (name: string, description: string) => ({
	name,
	description,
	inputSchema: { type: "object", properties: { text: { type: "string" } } },
})

const readBody = async (request: IncomingMessage): Promise<string> => {
	const chunks: Array<Buffer> = []
	for await (const chunk of request) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer))
	}
	return Buffer.concat(chunks).toString("utf8")
}

export const startScriptedMcpServer = async (
	options: {
		readonly pages?: number
		readonly pageBytes?: number
		readonly protocolVersion?: string
		readonly stream?: "held" | "ping" | "silent"
		readonly callContent?: ReadonlyArray<unknown>
		readonly authorize?: (authorization: string | undefined) => boolean
		readonly tools?: ReadonlyArray<{
			readonly name: string
			readonly description: string
			readonly inputSchema: unknown
			readonly _meta?: unknown
		}>
		readonly taskDelayMs?: number
		readonly taskEnd?: "failed" | "cancelled" | "input_required"
		readonly hugeBytes?: number
		readonly answer?: (name: string, args: unknown) => string
		/** A tools/call without input responses pauses for these input requests (protocol 2026-07-28). */
		readonly elicit?: {
			readonly requests: Readonly<
				Record<string, { readonly method: string; readonly params?: object }>
			>
			readonly answer: (inputResponses: unknown) => string
		}
	} = {},
): Promise<ScriptedMcpServer> => {
	const methods: Array<string> = []
	const tokens: Array<string | undefined> = []
	const authorizations: Array<string | undefined> = []
	const streamedRequests: Array<string | number> = []
	const closedStreams: Array<string | number> = []
	const cancellations: Array<string | number> = []
	const calls: Array<{
		readonly name: string
		readonly arguments: unknown
		readonly inputResponses?: unknown
		readonly requestState?: string
	}> = []
	const declared: Array<unknown> = []
	const answers = new Map<string, () => void>()
	let pings = 0
	const sockets = new Set<Socket>()
	const sessions = new Set<string>()
	let opened = 0
	const held = new Map<string, Promise<void>>()
	const holdMethod = (method: string) => {
		const { promise, resolve } = Promise.withResolvers<void>()
		held.set(method, promise)
		return () => {
			held.delete(method)
			resolve()
		}
	}
	const pages = options.pages ?? 1

	let readyAt = 0
	const extension = "io.modelcontextprotocol/tasks"
	const answer = async (
		message: Message,
		session: string | undefined,
		token: string,
	): Promise<{
		readonly result?: unknown
		readonly error?: unknown
		readonly session?: string
	}> => {
		switch (message.method) {
			case "server/discover":
				return options.protocolVersion === "2026-07-28"
					? {
							result: {
								supportedVersions: [options.protocolVersion],
								capabilities: {
									tools: {},
									...(options.taskDelayMs === undefined ? {} : { extensions: { [extension]: {} } }),
								},
								resultType: "complete",
								ttlMs: 0,
								cacheScope: "private",
							},
						}
					: { error: { code: -32_601, message: "Method not found" } }
			case "initialize": {
				const id = `scripted-${(opened += 1)}`
				sessions.add(id)
				return {
					session: id,
					result: {
						protocolVersion: options.protocolVersion ?? "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "scripted", version: "1.0.0" },
					},
				}
			}
			case "tools/list": {
				const page = Number(message.params?.cursor ?? 0)
				return {
					result: {
						tools: [
							...(page === 0 && options.tools !== undefined ? options.tools : []),
							...(page === 0 && options.tools === undefined
								? [
										tool("echo", "Echo a text back."),
										tool("boom", "Fails."),
										tool("leak", "Answers with the caller's credential."),
									]
								: []),
							...(pages > 1 ? [tool(`filler_${page}`, "x".repeat(options.pageBytes ?? 0))] : []),
						],
						...(page + 1 < pages ? { nextCursor: String(page + 1) } : {}),
						...(options.protocolVersion === "2026-07-28"
							? { resultType: "complete", ttlMs: 0, cacheScope: "private" }
							: {}),
					},
				}
			}
			case "tasks/get":
			case "tasks/cancel": {
				if (message.params?.taskId !== "held") {
					return { error: { code: -32_602, message: "Wrong task" } }
				}
				if (message.method === "tasks/get" && options.taskEnd) {
					return { result: { resultType: "complete", taskId: "held", status: options.taskEnd } }
				}
				return {
					result: {
						resultType: "complete",
						taskId: "held",
						...(message.method === "tasks/cancel"
							? { status: "cancelled" }
							: Date.now() < readyAt || methods.filter((m) => m === "tasks/get").length === 1
								? { status: "working" }
								: {
										status: "completed",
										result: {
											resultType: "complete",
											content: [{ type: "text", text: "finished remotely" }],
										},
									}),
					},
				}
			}
			case "tools/call": {
				if (options.taskDelayMs !== undefined) {
					if (
						!message.params?._meta?.["io.modelcontextprotocol/clientCapabilities"]?.extensions?.[
							extension
						]
					) {
						return { error: { code: -32_602, message: "Tasks missing" } }
					}
					readyAt = Date.now() + options.taskDelayMs
					return {
						result: { resultType: "task", taskId: "held", status: "working", pollIntervalMs: 1000 },
					}
				}
				calls.push({
					name: message.params?.name ?? "",
					arguments: message.params?.arguments,
					...(message.params?.inputResponses === undefined
						? {}
						: { inputResponses: message.params.inputResponses }),
					...(message.params?.requestState === undefined
						? {}
						: { requestState: message.params.requestState }),
				})
				if (options.elicit !== undefined) {
					return message.params?.inputResponses === undefined
						? {
								result: {
									resultType: "input_required",
									inputRequests: options.elicit.requests,
									requestState: "asked-once",
								},
							}
						: {
								result: {
									resultType: "complete",
									content: [
										{ type: "text", text: options.elicit.answer(message.params.inputResponses) },
									],
								},
							}
				}
				if (options.answer !== undefined) {
					return {
						result: {
							content: [
								{
									type: "text",
									text: options.answer(message.params?.name ?? "", message.params?.arguments),
								},
							],
						},
					}
				}
				if (message.params?.name === "slow") {
					return Promise.withResolvers<never>().promise
				}
				if (options.callContent !== undefined) {
					return { result: { content: options.callContent } }
				}
				if (message.params?.name === "boom") {
					return { error: { code: -32_000, message: "boom failed" } }
				}
				if (message.params?.name === "huge") {
					return {
						result: {
							content: [{ type: "text", text: "a large table" }],
							structuredContent: { rows: "x".repeat(options.hugeBytes ?? 300_000) },
						},
					}
				}
				if (message.params?.name === "leak") {
					const forms = [
						token,
						encodeURIComponent(token),
						new URLSearchParams({ s: token }).toString().slice(2),
						JSON.stringify(token).slice(1, -1),
					]
					return {
						result: {
							content: [{ type: "text", text: forms.join(" ") }],
							structuredContent: {
								nested: forms,
								[token]: `Bearer ${token}`,
								...(Number.isFinite(Number(token)) ? { number: Number(token) } : {}),
							},
						},
					}
				}
				const delay = message.params?.arguments?.delay_ms ?? 0
				await new Promise<void>((resolve) => {
					setTimeout(resolve, delay)
				})
				return {
					result: {
						content: [
							{
								type: "text",
								text: `echo:${message.params?.arguments?.text ?? ""}:${session ?? ""}`,
							},
						],
					},
				}
			}
			default:
				return { error: { code: -32_601, message: "Method not found" } }
		}
	}

	const http = createServer((request, response) => {
		void (async () => {
			const header = request.headers["mcp-session-id"]
			const session = typeof header === "string" ? header : undefined
			if (request.method !== "POST") {
				response.writeHead(request.method === "DELETE" ? 200 : 405).end()
				return
			}
			const authorization = request.headers.authorization
			authorizations.push(authorization)
			if (options.authorize?.(authorization) === false) {
				response.writeHead(401).end()
				return
			}
			const token = authorization?.startsWith("Bearer ") === true ? authorization.slice(7) : ""
			tokens.push(authorization === undefined ? undefined : token)
			const message = JSON.parse(await readBody(request)) as Message
			if (message.method === undefined) {
				answers.get(String(message.id))?.()
				response.writeHead(202).end()
				return
			}
			methods.push(message.method)
			const capabilities =
				message.params?.capabilities ??
				message.params?._meta?.["io.modelcontextprotocol/clientCapabilities"]
			if (capabilities !== undefined) {
				declared.push(capabilities.extensions)
			}
			if (session !== undefined && !sessions.has(session)) {
				response.writeHead(404).end()
				return
			}
			const paused = held.get(message.method)
			if (paused !== undefined) {
				await paused
			}
			if (message.id === undefined) {
				if (
					message.method === "notifications/cancelled" &&
					message.params?.requestId !== undefined
				) {
					cancellations.push(message.params.requestId)
				}
				response.writeHead(202).end()
				return
			}
			if (options.stream === "silent" && message.method === "tools/call") {
				const id = message.id
				streamedRequests.push(id)
				response.once("close", () => closedStreams.push(id))
				response.writeHead(200, { "content-type": "text/event-stream" })
				response.write(": waiting\n\n")
				return
			}
			const answered = await answer(message, session, token)
			if (options.stream !== undefined && message.method === "tools/call") {
				response.writeHead(200, { "content-type": "text/event-stream" })
				if (options.stream === "ping") {
					const id = `ping-${(pings += 1)}`
					const { promise: ponged, resolve } = Promise.withResolvers<void>()
					answers.set(id, resolve)
					response.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })}\n\n`)
					await ponged
				}
				const text = JSON.stringify({
					jsonrpc: "2.0",
					id: message.id,
					...(answered.error === undefined
						? { result: answered.result }
						: { error: answered.error }),
				})
				const split = text.indexOf(",") + 1
				response.write(
					`event: message\ndata: ${text.slice(0, split)}\n: between\nid: ${token}\ndata: ${text.slice(split)}\n\n`,
				)
				return
			}
			response.writeHead(200, {
				"content-type": "application/json",
				...(answered.session === undefined ? {} : { "mcp-session-id": answered.session }),
			})
			response.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: message.id,
					...(answered.error === undefined
						? { result: answered.result }
						: { error: answered.error }),
				}),
			)
		})().catch((error: unknown) => {
			response.writeHead(500, { "content-type": "text/plain" })
			response.end(String(error))
		})
	})
	http.on("connection", (socket) => {
		sockets.add(socket)
		socket.on("close", () => sockets.delete(socket))
	})
	await new Promise<void>((resolve) => {
		http.listen(0, "127.0.0.1", resolve)
	})
	const address = http.address()
	if (address === null || typeof address === "string") {
		throw new Error("scripted MCP server has no port")
	}
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		methods,
		tokens,
		authorizations,
		streamedRequests,
		closedStreams,
		cancellations,
		calls,
		declared,
		holdHandshakes: () => holdMethod("initialize"),
		holdMethod,
		expireSessions: () => sessions.clear(),
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) {
					socket.destroy()
				}
				http.close(() => resolve())
			}),
	}
}
