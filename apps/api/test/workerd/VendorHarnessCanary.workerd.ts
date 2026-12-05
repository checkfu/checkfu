import Checkfu from "@checkfu/sdk"
import * as Schema from "effect/Schema"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { text } from "node:stream/consumers"
import { pipeline } from "node:stream/promises"
import { expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { startScriptedCustomHarnessServer } from "./ScriptedCustomHarnessServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY, TEST_OPENROUTER_KEY } from "./WorkerdStack.ts"

const harnesses = [
	{ harness: "claude-code", model: "openrouter/anthropic/claude-sonnet-5.5", path: "/messages" },
	{ harness: "pi", model: "openrouter/deepseek/deepseek-v4.1-flash", path: "/chat/completions" },
	{ harness: "opencode", model: "openrouter/anthropic/claude-sonnet-4.6", path: "/messages" },
	{ harness: "custom", model: "checkfu/openrouter/openai/gpt-4o-mini", path: "/chat/completions" },
	{
		harness: "antigravity",
		model: "openrouter/deepseek/deepseek-v4.1-flash",
		path: "/chat/completions",
	},
	{
		harness: "grok-build",
		model: "openrouter/deepseek/deepseek-v4.1-flash",
		path: "/chat/completions",
	},
	{ harness: "codex", model: "openrouter/openai/gpt-5.4", path: "/responses" },
	{
		harness: "deepseek",
		model: "openrouter/deepseek/deepseek-v4.1-flash",
		path: "/messages",
	},
] as const
const order = { order: "canary-42" }
const receipt = `receipt-${randomUUID().slice(0, 8)}`
const isObject = Schema.is(Schema.JsonObject)
const isArray = Schema.is(Schema.Array(Schema.Json))
const decodeObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))

const hasDeepSeekReceipt = (body: string) => {
	const { messages } = decodeObject(body)
	if (!isArray(messages)) {
		return false
	}
	const blocks = messages
		.filter(isObject)
		.flatMap(({ content }) => (isArray(content) ? content.filter(isObject) : []))
	return blocks.some(
		(block) =>
			block.type === "tool_result" &&
			(JSON.stringify(block.content) ?? "").includes(receipt) &&
			blocks.some(
				(call) =>
					call.type === "tool_use" &&
					call.name === "request_receipt" &&
					call.id === block.tool_use_id,
			),
	)
}

const requestTool = (id: string, name: string, args: Record<string, string>) => ({
	version: 1 as const,
	type: "tool_call" as const,
	id,
	name,
	arguments: args,
})

it.runIf(process.env["CHECKFU_VENDOR_HARNESS_CANARY"] === "1")(
	"resumes Checkfu harnesses against OpenRouter after a same-stage restart",
	{ timeout: 1_500_000 },
	async () => {
		const key = process.env["OPENROUTER_API_KEY"]
		if (key === undefined) {
			throw new Error("Set OPENROUTER_API_KEY for the live harness canary.")
		}
		const choice = process.env["CHECKFU_VENDOR_HARNESS"]
		const selected = harnesses.filter(({ harness }) => choice === undefined || choice === harness)
		if (selected.length === 0) {
			throw new Error(`Unknown live harness: ${choice}`)
		}
		let phase = "starting"
		const upstream: Array<{
			phase: string
			path: string
			status?: number
			elapsedMs?: number
			resumesDeepSeekCall?: boolean
		}> = []
		const gateway = createServer((request, reply) => {
			void (async () => {
				const path = harnesses.find(({ path }) => request.url?.endsWith(path))?.path
				if (
					request.method !== "POST" ||
					path === undefined ||
					request.headers.authorization !== `Bearer ${TEST_OPENROUTER_KEY}`
				) {
					reply.writeHead(404).end()
					return
				}
				const call: (typeof upstream)[number] = { phase, path }
				const startedAt = Date.now()
				upstream.push(call)
				const signal = new AbortController()
				reply.once("close", () => {
					call.elapsedMs = Date.now() - startedAt
					if (!reply.writableFinished) {
						signal.abort()
					}
				})
				const headers = new Headers({
					"content-type": "application/json",
					authorization: `Bearer ${key}`,
				})
				if (path === "/messages") {
					for (const name of ["anthropic-version", "anthropic-beta"]) {
						const value = request.headers[name]
						if (typeof value === "string") {
							headers.set(name, value)
						}
					}
				}
				const body = await text(request)
				if (phase === "deepseek after restart") {
					call.resumesDeepSeekCall = hasDeepSeekReceipt(body)
				}
				const result = await fetch(`https://openrouter.ai/api/v1${path}`, {
					method: "POST",
					headers,
					redirect: "error",
					body,
					signal: AbortSignal.any([signal.signal, AbortSignal.timeout(45_000)]),
				})
				call.status = result.status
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
		const custom = await startScriptedCustomHarnessServer((request) => {
			const result = (id: string) => request.tool_results.find((part) => part.id === id)
			const before = result("live-before")
			if (before === undefined) {
				return requestTool("live-before", "checkfu_generate_text", {
					prompt: "Reply exactly CHECKFU BYOH LIVE READY",
				})
			}
			if (before.is_error || !before.text.includes("CHECKFU BYOH LIVE READY")) {
				return { version: 1, type: "error" }
			}
			const operator = result("live-operator")
			if (operator === undefined) {
				return requestTool("live-operator", "request_receipt", order)
			}
			if (operator.is_error || operator.text !== receipt) {
				return { version: 1, type: "error" }
			}
			const after = result("live-after")
			if (after === undefined) {
				return requestTool("live-after", "checkfu_generate_text", {
					prompt:
						`This is a test order with made-up data. Its receipt is ${operator.text}. ` +
						"Confirm that the test receipt was recorded and include its identifier.",
				})
			}
			return after.is_error
				? { version: 1, type: "error" }
				: { version: 1, type: "reply", text: after.text.trim() }
		})
		const start = (stage?: string) =>
			startAlchemyDev(unrelated.baseUrl, github.baseUrl, stage, {
				openRouterBaseUrl: `http://127.0.0.1:${address.port}`,
				customHarness: custom.registration,
				oauthProviderUrl: unrelated.baseUrl,
				oauthProviderOrigin: "https://unused-oauth.checkfu.example",
				startupTimeoutMs: 540_000,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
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
				const client = new Checkfu({
					baseURL: worker?.baseUrl ?? "",
					apiKey: TEST_API_KEY,
					maxRetries: 0,
				})
				const firstPage = await client.sessions.usage.requests.list(session)
				const rows: Array<(typeof firstPage.data)[number]> = []
				for await (const row of firstPage) {
					rows.push(row)
				}
				return rows
			}
			const expectReceipts = async (
				harness: string,
				session: string,
				before: number,
				ids: ReadonlySet<string>,
			) => {
				await expect
					.poll(
						async () => {
							const rows = await receipts(session)
							const attempts = upstream.filter((call) => call.phase === phase).length
							return (
								rows.length === before + attempts &&
								rows.every(
									({ provider, status }) => provider === "openrouter" && status === "settled",
								) &&
								rows.some((row) => !ids.has(row.id) && row.usage !== null)
							)
						},
						{ timeout: 45_000, interval: 1000, message: `${harness} usage in ${phase}` },
					)
					.toBe(true)
				return receipts(session)
			}
			const environment = await helpers.createResource("/v1/environments", {
				name: "Vendor canary",
			})
			const pending = []
			for (const { harness, model } of selected) {
				phase = `${harness} before restart`
				const agent = await helpers.createResource("/v1/agents", {
					name: harness,
					harness,
					model,
					system:
						"Use request_receipt once to obtain the receipt for the order in the task. " +
						"If a completed result is present, use it. Include the receipt text verbatim in your final answer.",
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
				const beforeRestart = await expectReceipts(harness, session.id, 0, new Set())
				pending.push({ harness, session: session.id, id, events, beforeRestart })
				process.stdout.write(
					`${harness} parked one tool result with ${beforeRestart.length} persisted usage entries before restart.\n`,
				)
			}
			phase = "restarting Checkfu"
			const stage = worker.stage
			await worker.crash()
			worker = await start(stage)
			const failures: Array<Error> = []
			for (const entry of pending) {
				phase = `${entry.harness} after restart`
				try {
					const committed = () => helpers.listAllEvents(entry.session)
					expect(
						(await committed()).find((event) => event.type === "agent.custom_tool_use")
							?.tool_use_id,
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
								(await committed()).findLast((event) => event.type === "session.status_idle")
									?.stop_reason?.type,
							// Allow the container's two-minute step and durable event projection.
							{ timeout: 150_000, message: entry.harness },
						)
						.toBe("end_turn")
					const events = await committed()
					const replies = events.filter(({ type }) => type === "agent.message")
					expect(replies, entry.harness).toHaveLength(1)
					expect(replies[0]?.content?.map(({ text }) => text).join("\n"), entry.harness).toContain(
						receipt,
					)
					expect(
						events.filter(({ type }) => type === "user.custom_tool_result"),
						entry.harness,
					).toHaveLength(1)
					expect(
						events.filter((event) => event.type === "agent.custom_tool_use"),
						entry.harness,
					).toHaveLength(1)
					expect(
						events.filter((event) => event.type === "session.error"),
						entry.harness,
					).toEqual([])
					const originalIds = new Set(entry.beforeRestart.map(({ id }) => id))
					const afterResume = await expectReceipts(
						entry.harness,
						entry.session,
						entry.beforeRestart.length,
						originalIds,
					)
					for (const original of entry.beforeRestart.filter(({ status }) => status === "settled")) {
						expect(
							afterResume.find(({ id }) => id === original.id),
							entry.harness,
						).toEqual(original)
					}
					process.stdout.write(
						`${entry.harness} resumed with one reply containing the receipt and ${afterResume.length} persisted usage entries.\n`,
					)
				} catch (error) {
					failures.push(
						new Error(`${entry.harness} failed to resume its live turn.`, { cause: error }),
					)
				}
			}
			phase = "checking the completed harnesses"
			const resumedDeepSeek = upstream.filter(({ phase }) => phase === "deepseek after restart")
			if (resumedDeepSeek.length > 0) {
				expect(resumedDeepSeek[0]?.resumesDeepSeekCall).toBe(true)
			}
			if (failures.length > 0) {
				throw new AggregateError(failures, "One or more live harnesses did not resume.")
			}
			expect(unrelated.requests).toHaveLength(0)
			for (const { harness, path } of selected) {
				expect(upstream).toEqual(
					expect.arrayContaining([
						expect.objectContaining({ phase: `${harness} before restart`, path, status: 200 }),
						expect.objectContaining({ phase: `${harness} after restart`, path, status: 200 }),
					]),
				)
			}
		} catch (error) {
			throw new Error(
				`Live harness canary failed during ${phase}. OpenRouter requests: ${JSON.stringify(upstream)}`,
				{
					cause: error,
				},
			)
		} finally {
			await worker?.stop()
			await Promise.all([unrelated.close(), github.close(), custom.close()])
			gateway.closeAllConnections()
			await new Promise<void>((resolve) => {
				gateway.close(() => resolve())
			})
		}
	},
)
