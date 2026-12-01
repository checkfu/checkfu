import type { ModelRequestUsage } from "@checkfu/sdk/ModelUsageLedger"
import { once } from "node:events"
import { createServer } from "node:http"
import { text } from "node:stream/consumers"
import { pipeline } from "node:stream/promises"
import { expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, TEST_OPENROUTER_KEY } from "./WorkerdStack.ts"

const engines = ["antigravity", "grok-build"] as const
const model = "openrouter/deepseek/deepseek-v4.1-flash"
const order = { order: "canary-42" }
const receipt = "CHECKFU_VENDOR_CANARY_RECEIPT"

function isSettledOpenRouterReceipt(row: typeof ModelRequestUsage.Encoded) {
	return row.provider === "openrouter" && row.status === "settled" && row.usage !== null
}

it.runIf(process.env["CHECKFU_VENDOR_HARNESS_CANARY"] === "1")(
	"runs Antigravity and unified Grok Build against OpenRouter and resumes after a same-stage restart",
	{ timeout: 660_000 },
	async () => {
		const key = process.env["OPENROUTER_API_KEY"]
		if (key === undefined) {
			throw new Error("Set OPENROUTER_API_KEY for the live harness canary.")
		}
		const gateway = createServer((request, reply) => {
			void (async () => {
				if (
					request.method !== "POST" ||
					!request.url?.endsWith("/chat/completions") ||
					request.headers.authorization !== `Bearer ${TEST_OPENROUTER_KEY}`
				) {
					reply.writeHead(404).end()
					return
				}
				const signal = new AbortController()
				reply.once("close", () => {
					if (!reply.writableFinished) {
						signal.abort()
					}
				})
				const result = await fetch("https://openrouter.ai/api/v1/chat/completions", {
					method: "POST",
					headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
					redirect: "error",
					body: await text(request),
					signal: AbortSignal.any([signal.signal, AbortSignal.timeout(45_000)]),
				})
				reply.writeHead(result.status, {
					"content-type": result.headers.get("content-type") ?? "application/json",
				})
				if (result.body === null) {
					reply.end()
				} else {
					await pipeline(result.body, reply)
				}
			})().catch(() => {
				if (!reply.headersSent) {
					reply.writeHead(502)
				}
				reply.end()
			})
		})
		gateway.listen(0, "127.0.0.1")
		await once(gateway, "listening")
		const address = gateway.address()
		if (address === null || typeof address === "string") {
			throw new Error("The canary provider did not bind a port.")
		}
		const unrelated = await startFakeOpenAIResponsesServer(() => ({
			kind: "http_error",
			status: 503,
			message: "Unexpected provider request.",
		}))
		const github = await startFakeGitHubServer([])
		const start = (stage?: string) =>
			startAlchemyDev(unrelated.baseUrl, github.baseUrl, stage, {
				openRouterBaseUrl: `http://127.0.0.1:${address.port}`,
			})
		let worker: Awaited<ReturnType<typeof start>> | undefined
		try {
			worker = await start()
			const helpers = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const receipts = async (session: string) => {
				const response = await helpers.apiJson<{
					readonly data: ReadonlyArray<typeof ModelRequestUsage.Encoded>
				}>(`/v1/sessions/${session}/usage/requests`)
				expect(response.status).toBe(200)
				return response.body.data
			}
			const environment = await helpers.createResource("/v1/environments", {
				name: "Vendor canary",
			})
			const pending = []
			for (const harness of engines) {
				const agent = await helpers.createResource("/v1/agents", {
					name: harness,
					harness,
					model,
					system:
						"Use request_receipt to obtain the receipt for the order in the task. " +
						"If a completed result is present, use it. Return the exact receipt text as the whole answer.",
					tools: [
						{
							type: "custom",
							name: "request_receipt",
							description: "Ask the operator for the receipt for the supplied order.",
							input_schema: {
								type: "object",
								properties: { order: { type: "string" } },
								required: ["order"],
								additionalProperties: false,
							},
						},
					],
				})
				const session = await helpers.createResource("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				const events = `/v1/sessions/${session.id}/events`
				const result = await helpers.apiJson(events, {
					method: "POST",
					body: {
						events: [
							{
								type: "user.message",
								content: [{ type: "text", text: "Get the receipt for canary-42." }],
							},
						],
					},
				})
				expect(result.status, harness).toBe(200)
				const tool = async () =>
					(await helpers.listAllEvents(session.id)).find(
						(event) => event.type === "agent.custom_tool_use",
					)
				await expect
					.poll(async () => (await tool())?.input, { timeout: 100_000, message: harness })
					.toEqual(order)
				const id = (await tool())?.tool_use_id
				expect(id, harness).toBeDefined()
				await expect
					.poll(async () => (await receipts(session.id)).some(isSettledOpenRouterReceipt), {
						timeout: 45_000,
						interval: 1000,
						message: `${harness} usage before restart`,
					})
					.toBe(true)
				const beforeRestart = await receipts(session.id)
				pending.push({ harness, session: session.id, id, events, beforeRestart })
			}
			const stage = worker.stage
			await worker.crash()
			worker = await start(stage)
			for (const entry of pending) {
				const committed = () => helpers.listAllEvents(entry.session)
				expect(
					(await committed()).find((event) => event.type === "agent.custom_tool_use")?.tool_use_id,
				).toBe(entry.id)
				const result = await helpers.apiJson(entry.events, {
					method: "POST",
					body: {
						events: [
							{
								type: "user.custom_tool_result",
								custom_tool_use_id: entry.id,
								content: [{ type: "text", text: receipt }],
							},
						],
					},
				})
				expect(result.status, entry.harness).toBe(200)
				await expect
					.poll(
						async () =>
							(await committed()).findLast((event) => event.type === "agent.message")?.content?.[0]
								?.text,
						{ timeout: 100_000, message: entry.harness },
					)
					.toBe(receipt)
				const events = await committed()
				expect(
					events.filter((event) => event.type === "agent.custom_tool_use"),
					entry.harness,
				).toHaveLength(1)
				expect(
					events.filter((event) => event.type === "session.error"),
					entry.harness,
				).toEqual([])
				const originalIds = new Set(entry.beforeRestart.map(({ id }) => id))
				await expect
					.poll(
						async () =>
							(await receipts(entry.session)).some(
								(row) => !originalIds.has(row.id) && isSettledOpenRouterReceipt(row),
							),
						{
							timeout: 45_000,
							interval: 1000,
							message: `${entry.harness} usage after resume`,
						},
					)
					.toBe(true)
				const afterResume = await receipts(entry.session)
				for (const original of entry.beforeRestart.filter(({ status }) => status === "settled")) {
					expect(
						afterResume.find(({ id }) => id === original.id),
						entry.harness,
					).toEqual(original)
				}
			}
			expect(unrelated.requests).toHaveLength(0)
		} finally {
			await worker?.stop()
			await Promise.all([unrelated.close(), github.close()])
			gateway.closeAllConnections()
			await new Promise<void>((resolve) => {
				gateway.close(() => resolve())
			})
		}
	},
)
