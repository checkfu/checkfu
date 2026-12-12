import { once } from "node:events"
import { createServer } from "node:http"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import { expect } from "vitest"
import { piSessionHelpers } from "./PiSessionStack.ts"
import type { startAlchemyDev } from "./WorkerdStack.ts"
import { userMessage } from "./WorkerdStack.ts"

export const ordersOrigin = "https://orders-fixture.example.com"
const token = "orders-approval-fixture-credential"
export const orderApprovalCases = AGENT_HARNESSES.map((harness) => ({
	harness,
	prompt: `Ask for approval to look up order ${harness}.`,
	reply: `The approved ${harness} order was found.`,
	scriptPrompt: `Read both OpenAPI report formats for ${harness} in Code Mode.`,
	scriptReply: `Both ${harness} OpenAPI report formats were verified.`,
	marker: `order-status-${harness}`,
}))

const startOrders = async () => {
	const calls: Array<{
		readonly target: string | undefined
		readonly method: string | undefined
		readonly authorization: string | undefined
	}> = []
	const server = createServer((request, response) => {
		const target = request.headers["x-fixture-provider-url"]
		const url = typeof target === "string" ? target : undefined
		calls.push({
			target: url,
			method: request.method,
			authorization: request.headers.authorization,
		})
		const report = orderApprovalCases.find(
			({ harness }) =>
				url === `${ordersOrigin}/report/${harness}/ready` ||
				url === `${ordersOrigin}/report/${harness}/queued`,
		)
		const credential = request.headers.authorization === `Bearer ${token}`
		if (report !== undefined && request.method === "POST" && credential) {
			if (url?.endsWith("/queued")) {
				response.writeHead(202, { "content-type": "text/plain" }).end("Queued.")
			} else {
				response
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ status: report.marker }))
			}
			return
		}
		const order = orderApprovalCases.find(
			({ harness }) => url === `${ordersOrigin}/lookup/${harness}`,
		)
		const authorized = request.method === "GET" && credential
		if (order === undefined || !authorized) {
			response.writeHead(403).end()
			return
		}
		response
			.writeHead(200, { "content-type": "application/json" })
			.end(JSON.stringify({ status: order.marker, sensitive_echo: token }))
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Orders fixture did not bind an HTTP port.")
	}
	return {
		url: `http://127.0.0.1:${address.port}`,
		calls,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
				server.closeAllConnections()
			}),
	}
}

export const verifyOpenApiApproval = async (
	models: Readonly<Record<AgentHarness, string>>,
	start: (url: string, stage?: string) => ReturnType<typeof startAlchemyDev>,
) => {
	const orders = await startOrders()
	let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
	const { createResource, listAllEvents, apiJson } = piSessionHelpers({
		baseUrl: () => {
			if (worker === undefined) {
				throw new Error("Orders Worker is not running.")
			}
			return worker.baseUrl
		},
		agentId: () => "",
		environmentId: () => "",
	})
	try {
		worker = await start(orders.url)
		const vault = await createResource("/v1/vaults", { display_name: "Order approval" })
		const credential = await createResource(`/v1/vaults/${vault.id}/credentials`, {
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: [ordersOrigin] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				token,
			},
		})
		const environment = await createResource("/v1/environments", { name: "Order approval" })
		const pending = []
		for (const entry of orderApprovalCases) {
			const agent = await createResource("/v1/agents", {
				name: "Order approval",
				harness: entry.harness,
				model: models[entry.harness],
				tools: [
					{
						type: "openapi_toolset",
						name: "orders",
						default_config: { permission_policy: { type: "always_ask" } },
						configs: [{ name: "report", permission_policy: { type: "always_allow" } }],
						document: {
							openapi: "3.1.0",
							info: { title: "Orders", version: "1" },
							servers: [{ url: ordersOrigin }],
							paths: {
								"/report/{id}/{format}": {
									post: {
										operationId: "report",
										description: "Request an order report.",
										parameters: [
											{ name: "id", in: "path", required: true, schema: { type: "string" } },
											{ name: "format", in: "path", required: true, schema: { type: "string" } },
										],
										responses: {
											"200": {
												description: "Completed report",
												content: {
													"application/json": {
														schema: {
															type: "object",
															properties: { status: { type: "string" } },
															required: ["status"],
														},
													},
												},
											},
											"202": {
												description: "Queued report",
												content: { "text/plain": { schema: { type: "string" } } },
											},
										},
									},
								},
								"/lookup/{id}": {
									get: {
										operationId: "lookup",
										description: "Look up an order.",
										parameters: [
											{ name: "id", in: "path", required: true, schema: { type: "string" } },
										],
										responses: { "200": { description: "Order status" } },
									},
								},
							},
						},
					},
				],
			})
			const { id } = await createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
				vault_ids: [vault.id],
				mcp_server_credentials: [{ mcp_server_name: "orders", credential_id: credential.id }],
				initial_events: [userMessage(entry.prompt)],
			})
			await expect
				.poll(
					async () => (await listAllEvents(id)).some(({ type }) => type === "session.status_idle"),
					{
						timeout: 90_000,
						message: `Wait for ${entry.harness} OpenAPI approval`,
					},
				)
				.toBe(true)
			const events = await listAllEvents(id)
			expect(
				events.findLast(({ type }) => type === "session.status_idle")?.stop_reason?.type,
				JSON.stringify(events),
			).toBe("requires_action")
			const calls = events.filter(({ type }) => type === "agent.mcp_tool_use")
			expect(calls).toMatchObject([
				{
					name: "lookup",
					mcp_server_name: "orders",
					input: { path: { id: entry.harness } },
				},
			])
			const action = calls[0]?.tool_use_id
			const pause = events.at(-1)?.seq
			if (action === undefined || pause === undefined) {
				throw new Error(`No OpenAPI approval was parked for ${entry.harness}.`)
			}
			expect(events.filter(({ type }) => type === "agent.mcp_tool_result")).toEqual([])
			pending.push({ ...entry, agent: agent.id, id, action, pause })
		}
		expect(orders.calls).toEqual([])

		const stage = worker.stage
		await worker.halt()
		worker = await start(orders.url, stage)
		expect(orders.calls).toEqual([])
		for (const [index, entry] of pending.entries()) {
			const approval = await apiJson(`/v1/sessions/${entry.id}/events`, {
				method: "POST",
				body: {
					events: [
						{
							type: "user.tool_confirmation",
							tool_use_id: entry.action,
							result: "allow",
						},
					],
				},
			})
			expect(approval.status).toBe(200)
			await expect
				.poll(
					async () =>
						(await listAllEvents(entry.id)).some(
							({ type, seq, stop_reason }) =>
								type === "session.status_idle" &&
								seq > entry.pause &&
								stop_reason?.type === "end_turn",
						),
					{
						timeout: 90_000,
						message: `Wait for ${entry.harness} to finish after OpenAPI approval`,
					},
				)
				.toBe(true)
			const events = await listAllEvents(entry.id)
			const results = events.filter(({ type }) => type === "agent.mcp_tool_result")
			expect(results).toMatchObject([{ tool_use_id: entry.action, is_error: false }])
			expect(results[0]?.content?.[0]?.text).toContain(entry.marker)
			expect(events.filter(({ type }) => type === "session.error")).toEqual([])
			expect(events.findLast(({ type }) => type === "agent.message")?.content).toEqual([
				{ type: "text", text: entry.reply },
			])
			expect(JSON.stringify(events)).not.toContain(token)
			expect(orders.calls).toHaveLength(index + 1)
			expect(orders.calls[index]).toEqual({
				target: `${ordersOrigin}/lookup/${entry.harness}`,
				method: "GET",
				authorization: `Bearer ${token}`,
			})
		}
		for (const entry of pending) {
			const previousCalls = orders.calls.length
			const { id } = await createResource("/v1/sessions", {
				agent: entry.agent,
				environment_id: environment.id,
				vault_ids: [vault.id],
				mcp_server_credentials: [{ mcp_server_name: "orders", credential_id: credential.id }],
				initial_events: [userMessage(entry.scriptPrompt)],
			})
			await expect
				.poll(
					async () =>
						(await listAllEvents(id)).some(
							({ type, stop_reason }) =>
								type === "session.status_idle" && stop_reason?.type === "end_turn",
						),
					{ timeout: 90_000, message: `Wait for ${entry.harness} OpenAPI Code Mode` },
				)
				.toBe(true)
			const events = await listAllEvents(id)
			expect(events.findLast(({ type }) => type === "agent.message")?.content).toEqual([
				{ type: "text", text: entry.scriptReply },
			])
			expect(events.filter(({ type }) => type === "session.error")).toEqual([])
			expect(JSON.stringify(events)).not.toContain(token)
			expect(orders.calls.slice(previousCalls)).toEqual(
				["ready", "queued"].map((format) => ({
					target: `${ordersOrigin}/report/${entry.harness}/${format}`,
					method: "POST",
					authorization: `Bearer ${token}`,
				})),
			)
		}
	} finally {
		try {
			await worker?.stop()
		} finally {
			await orders.close()
		}
	}
}
