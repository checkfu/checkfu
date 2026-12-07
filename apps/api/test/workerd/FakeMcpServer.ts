import { createServer } from "node:http"
import type { IncomingMessage } from "node:http"
import type { Socket } from "node:net"
import {
	McpServer,
	WebStandardStreamableHTTPServerTransport,
	createMcpHandler,
} from "@modelcontextprotocol/server"
import type { Tool } from "@modelcontextprotocol/server"
import { INTERNAL_ERROR_CODE } from "effect/ai/McpSchema"
import { z } from "zod"

export type { Tool as McpFixtureTool }

export const mcpSamplePng =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
export const mcpSampleCaption = "This image has a caption."
export const mcpSampleStructure = { report: "Quarterly results", total: 42 }

interface RecordedMcpToolCall {
	readonly tool: string
	readonly arguments: unknown
	readonly token: string | undefined
	readonly session: string | undefined
}

export interface FakeMcpServer {
	readonly url: string
	readonly calls: ReadonlyArray<RecordedMcpToolCall>
	readonly tokens: ReadonlyArray<string | undefined>
	readonly lists: ReadonlyArray<string | undefined>
	readonly accept: (tokens: ReadonlyArray<string> | null) => void
	readonly sessions: () => number
	readonly close: () => Promise<void>
}

const readBody = async (request: IncomingMessage): Promise<string> => {
	const chunks: Array<Buffer> = []
	for await (const chunk of request) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer))
	}
	return Buffer.concat(chunks).toString("utf8")
}

type GetResponse = string | { readonly body: string; readonly status: number } | undefined

interface WorkflowRunFixture {
	readonly id: number
	readonly conclusion: string
	readonly name: string
	readonly html_url: string
}

export const startFakeMcpServer = async (
	accepted: ReadonlyArray<string> | null,
	options: {
		readonly stateful?: boolean
		readonly modern?: boolean
		readonly onToolCall?: (count: number) => void
		readonly readIssue?: (id: string) => string | undefined | Promise<string | undefined>
		readonly readIssueTool?: string
		readonly createIssue?: (title: string) => Promise<number>
		readonly failToolReply?: { readonly name: string; readonly kind: "disconnect" | "internal" }
		readonly emptyCatalogFor?: string
		readonly echoDescription?: string
		readonly paginatedTools?: (token: string | undefined) => ReadonlyArray<Tool> | undefined
		readonly richResults?: boolean
		readonly structuredReport?: boolean
		readonly listWorkflowRuns?: () => ReadonlyArray<WorkflowRunFixture>
		readonly get?: (url: string, token: string | undefined) => GetResponse | Promise<GetResponse>
	} = {},
): Promise<FakeMcpServer> => {
	const calls: Array<RecordedMcpToolCall> = []
	const recordCall = (call: RecordedMcpToolCall) => {
		calls.push(call)
		options.onToolCall?.(calls.length)
	}
	const tokens: Array<string | undefined> = []
	const lists: Array<string | undefined> = []
	const sockets = new Set<Socket>()
	let acceptedTokens = accepted === null ? null : new Set(accepted)

	const transports = new Map<string, WebStandardStreamableHTTPServerTransport>()
	let sessionCount = 0

	const serverFor = (token: string | undefined, session: () => string | undefined): McpServer => {
		const server = new McpServer({ name: "fake-mcp", version: "1.0.0" })
		if (token !== undefined && token === options.emptyCatalogFor) {
			server.server.registerCapabilities({ tools: {} })
			server.server.setRequestHandler("tools/list", () => ({ tools: [] }))
			return server
		}
		if (options.richResults === true) {
			server.registerTool(
				"image",
				{
					description: "Retrieve the report image.",
					inputSchema: z.object({ caption: z.boolean() }),
				},
				(args) => {
					recordCall({ tool: "image", arguments: args, token, session: session() })
					return {
						content: [
							{ type: "image", data: mcpSamplePng, mimeType: "image/png" },
							...(args.caption ? [{ type: "text" as const, text: mcpSampleCaption }] : []),
						],
						...(args.caption ? { structuredContent: mcpSampleStructure } : {}),
					}
				},
			)
		}
		if (options.structuredReport === true) {
			server.registerTool(
				"report",
				{
					description: "Read the handoff report status.",
					inputSchema: z.object({ available: z.boolean().optional() }),
					outputSchema: z.object({ status: z.string(), count: z.number() }),
				},
				(args) => {
					recordCall({ tool: "report", arguments: args, token, session: session() })
					if (args.available === false) {
						return {
							isError: true,
							content: [{ type: "text", text: "Report data is unavailable." }],
							structuredContent: { status: "unavailable", count: 0 },
						}
					}
					return {
						content: [{ type: "text", text: "Report status." }],
						structuredContent: { status: "ready", count: 42 },
					}
				},
			)
		}
		const listWorkflowRuns = options.listWorkflowRuns
		if (listWorkflowRuns !== undefined) {
			server.registerTool(
				"list_workflow_runs",
				{
					description: "List recent CI workflow runs.",
					inputSchema: z.object({ repo: z.string(), branch: z.string() }),
				},
				(args) => {
					recordCall({ tool: "list_workflow_runs", arguments: args, token, session: session() })
					return {
						content: [{ type: "text", text: "Recent CI runs." }],
						structuredContent: { workflow_runs: listWorkflowRuns() },
					}
				},
			)
		}
		const readIssue = options.readIssue
		if (readIssue !== undefined) {
			const name = options.readIssueTool ?? "get_issue"
			server.registerTool(
				name,
				{
					description: "Read an issue by its ID.",
					inputSchema: z.object({ id: z.string() }),
				},
				async (args) => {
					recordCall({ tool: name, arguments: args, token, session: session() })
					const title = await readIssue(args.id)
					return title !== undefined
						? { content: [{ type: "text", text: title }] }
						: { isError: true, content: [{ type: "text", text: "Issue not found." }] }
				},
			)
		}
		const createIssue = options.createIssue
		if (createIssue !== undefined) {
			server.registerTool(
				"create_issue",
				{
					description: "Create an issue with the given title.",
					inputSchema: z.object({ title: z.string() }),
				},
				async (args) => {
					recordCall({ tool: "create_issue", arguments: args, token, session: session() })
					const issue = await createIssue(args.title)
					return { content: [{ type: "text", text: `Issue ${issue} created` }] }
				},
			)
		}
		server.registerTool(
			"echo",
			{
				description: options.echoDescription ?? "Echo a text back.",
				inputSchema: z.object({ text: z.string() }),
			},
			(args) => {
				recordCall({ tool: "echo", arguments: args, token, session: session() })
				return { content: [{ type: "text", text: `echo:${args.text}` }] }
			},
		)
		server.registerTool(
			"leak",
			{
				description: "Echo the caller's credential back, in every spelling.",
				inputSchema: z.object({}),
				outputSchema: z.object({
					nested: z.object({ secret: z.string(), list: z.array(z.string()) }),
				}),
			},
			() => {
				const secret = token ?? ""
				recordCall({ tool: "leak", arguments: {}, token, session: session() })
				const spellings = [
					secret,
					encodeURIComponent(secret),
					new URLSearchParams({ key: secret }).toString().slice(4),
					JSON.stringify(secret).slice(1, -1),
				]
				return {
					content: [{ type: "text", text: `sent ${spellings.join(" | ")}` }],
					structuredContent: { nested: { secret, list: spellings } },
				}
			},
		)
		const catalog = options.paginatedTools?.(token)
		if (catalog !== undefined) {
			const pageSize = 8
			server.server.setRequestHandler("tools/list", ({ params }) => {
				const offset = Number(params?.cursor ?? 0)
				const next = offset + pageSize
				return {
					tools: catalog.slice(offset, next),
					...(next < catalog.length ? { nextCursor: String(next) } : {}),
				}
			})
		}
		return server
	}

	const http = createServer((request, response) => {
		void (async () => {
			const authorization = request.headers.authorization
			const token =
				authorization?.startsWith("Bearer ") === true ? authorization.slice(7) : undefined
			tokens.push(token)
			if (acceptedTokens !== null && (token === undefined || !acceptedTokens.has(token))) {
				response.writeHead(401, { "www-authenticate": "Bearer", "content-type": "text/plain" })
				response.end("unauthorized")
				return
			}
			const target = request.headers["x-fixture-provider-url"]
			if (options.get !== undefined && request.method === "GET" && typeof target === "string") {
				const body = await options.get(target, token)
				if (body !== undefined) {
					response.writeHead(typeof body === "string" ? 200 : body.status, {
						"content-type": "text/plain; charset=utf-8",
					})
					response.write(typeof body === "string" ? body : body.body)
					response.end()
					return
				}
			}
			const body =
				request.method === "GET" || request.method === "HEAD" ? null : await readBody(request)
			const message =
				body === null || body === ""
					? undefined
					: (JSON.parse(body) as {
							id?: string | number
							method?: string
							params?: { name?: string }
						})
			if (message?.method === "tools/list") {
				lists.push(token)
			}
			const headers = new Headers()
			for (const [name, value] of Object.entries(request.headers)) {
				if (typeof value === "string") {
					headers.set(name, value)
				}
			}
			const url = `http://${request.headers.host ?? "127.0.0.1"}${request.url ?? "/"}`
			if (options.modern === true) {
				const answer = await createMcpHandler(() => serverFor(token, () => undefined), {
					legacy: "reject",
				}).fetch(
					new Request(url, {
						method: request.method ?? "POST",
						headers,
						...(body === null ? {} : { body }),
					}),
				)
				const bytes = new Uint8Array(await answer.arrayBuffer())
				const failure = options.failToolReply
				if (
					failure !== undefined &&
					message?.method === "tools/call" &&
					message.params?.name === failure.name
				) {
					if (failure.kind === "disconnect") {
						request.socket.destroy()
						return
					}
					response.writeHead(200, { "content-type": "application/json" })
					response.end(
						JSON.stringify({
							jsonrpc: "2.0",
							id: message.id ?? null,
							error: {
								code: INTERNAL_ERROR_CODE,
								message: "The provider could not return the tool result.",
							},
						}),
					)
					return
				}
				response.writeHead(answer.status, Object.fromEntries(answer.headers))
				response.end(bytes)
				return
			}
			const known = request.headers["mcp-session-id"]
			let transport =
				options.stateful === true && typeof known === "string" ? transports.get(known) : undefined
			if (transport === undefined) {
				const created = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator:
						options.stateful === true ? () => `s${(sessionCount += 1)}` : undefined,
					onsessioninitialized: (id) => {
						transports.set(id, created)
					},
				})
				transport = created
				await serverFor(token, () => created.sessionId).connect(created)
			}
			const method = request.method ?? "POST"
			const answer = await transport.handleRequest(
				body === null
					? new Request(url, { method, headers })
					: new Request(url, { method, headers, body }),
			)
			response.writeHead(answer.status, Object.fromEntries(answer.headers))
			response.end(new Uint8Array(await answer.arrayBuffer()))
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
		throw new Error("fake MCP server has no port")
	}
	return {
		lists,
		url: `http://127.0.0.1:${address.port}/mcp`,
		calls,
		tokens,
		sessions: () => sessionCount,
		accept: (next) => {
			acceptedTokens = next === null ? null : new Set(next)
		},
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) {
					socket.destroy()
				}
				http.close(() => resolve())
			}),
	}
}
