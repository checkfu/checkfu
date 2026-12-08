import { readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { text as requestText } from "node:stream/consumers"
import { setTimeout as sleep } from "node:timers/promises"
import {
	DEFAULT_ANTHROPIC_BASE_URL,
	DEFAULT_OPENROUTER_BASE_URL,
} from "@checkfu/harnesses/providers"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { answer, approvalTool, tasks, toolsOf } from "../../../../tools/scorecard/Tasks.ts"
import type { Task } from "../../../../tools/scorecard/Tasks.ts"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startScriptedMcpServer } from "./ScriptedMcpServer.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

const Config = Schema.Struct({
	harnesses: Schema.Array(Schema.Struct({ harness: Schema.String, model: Schema.String })),
	trials: Schema.Int,
	blank: Schema.Boolean,
	maxSessions: Schema.Int,
	concurrency: Schema.Int,
	out: Schema.String,
})
const configPath = process.env["CHECKFU_SCORECARD"]
const config =
	configPath === undefined
		? undefined
		: Schema.decodeSync(Schema.fromJsonString(Config))(readFileSync(configPath, "utf8"))

const upstreams = {
	openai: { base: "https://api.openai.com", key: "OPENAI_API_KEY" },
	anthropic: { base: DEFAULT_ANTHROPIC_BASE_URL, key: "ANTHROPIC_API_KEY" },
	deepseek: { base: "https://api.deepseek.com/anthropic", key: "DEEPSEEK_API_KEY" },
	openrouter: { base: DEFAULT_OPENROUTER_BASE_URL, key: "OPENROUTER_API_KEY" },
} as const
type Recorded = { readonly body: string; readonly declarationBytes: number }
const recorded: Array<Recorded> = []
const declarationBytes = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ tools: Schema.optionalKey(Schema.Array(Schema.Unknown)) })),
)

const startProxy = async ({ base, key }: (typeof upstreams)[keyof typeof upstreams]) => {
	const server = createServer((request, response) => {
		void (async () => {
			const body = await requestText(request)
			const bytes = Option.match(declarationBytes(body), {
				onNone: () => 0,
				onSome: ({ tools }) => Buffer.byteLength(JSON.stringify(tools ?? [])),
			})
			recorded.push({ body, declarationBytes: bytes })
			const headers = new Headers()
			for (const [name, value] of Object.entries(request.headers)) {
				if (typeof value === "string" && !["host", "content-length", "connection"].includes(name)) {
					headers.set(name, value)
				}
			}
			const secret = process.env[key] ?? ""
			if (headers.has("x-api-key")) {
				headers.set("x-api-key", secret)
			}
			if (headers.has("authorization")) {
				headers.set("authorization", `Bearer ${secret}`)
			}
			const upstream = await fetch(`${base}${request.url ?? ""}`, {
				method: request.method ?? "POST",
				headers,
				body: request.method === "GET" ? null : body,
			})
			response.writeHead(upstream.status, Object.fromEntries(upstream.headers))
			if (upstream.body !== null) {
				for await (const chunk of upstream.body) {
					response.write(chunk)
				}
			}
			response.end()
		})().catch((error: unknown) => {
			response.writeHead(502).end(String(error))
		})
	})
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve)
	})
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve())
			}),
	}
}

export type SessionResult = {
	readonly harness: string
	readonly model: string
	readonly task: string
	readonly trial: number
	readonly passed: boolean
	readonly turns: number
	readonly inputTokens: number
	readonly declarationBytes: number
	readonly costMicroUsd?: number
	readonly durationMs?: number
	readonly error?: string
}

describe.runIf(config !== undefined)("scorecard", () => {
	const proxies: Array<Awaited<ReturnType<typeof startProxy>>> = []
	let worker: Awaited<ReturnType<typeof startAlchemyDev>>
	const stages = new Set<string>()
	beforeAll(async () => {
		const [openai, anthropic, deepseek, openrouter] = await Promise.all([
			startProxy(upstreams.openai),
			startProxy(upstreams.anthropic),
			startProxy(upstreams.deepseek),
			startProxy(upstreams.openrouter),
		])
		proxies.push(openai, anthropic, deepseek, openrouter)
		worker = await startAlchemyDev(`${openai.url}/v1`, `${openai.url}/v1`, undefined, {
			anthropicBaseUrl: anthropic.url,
			deepSeekBaseUrl: deepseek.url,
			openRouterBaseUrl: openrouter.url,
		})
		stages.add(worker.stage)
	}, 480_000)
	afterAll(async () => {
		await worker?.stop()
		await removeCrashedRuntimes(stages)
		await Promise.all(proxies.map((proxy) => proxy.close()))
	}, 120_000)

	const runSession = async (
		harness: string,
		model: string,
		task: Task,
		trial: number,
	): Promise<SessionResult> => {
		const { createResource, apiJson, listAllEvents } = piSessionHelpers({
			baseUrl: () => worker.baseUrl,
			agentId: () => "",
			environmentId: () => "",
		})
		const nonce = `scorecard-${harness}-${task.name}-${trial}-${crypto.randomUUID()}`
		const mcp = await startScriptedMcpServer({
			tools: toolsOf(task.fixture, config?.blank === true),
			answer,
		})
		const base = { harness, model, task: task.name, trial }
		const startedAt = Date.now()
		try {
			const agent = await createResource("/v1/agents", {
				name: "Scorecard",
				harness: harness as AgentHarness,
				model,
				mcp_servers: [{ type: "url", name: "office", url: mcp.url }],
				tools: [
					{
						type: "mcp_toolset",
						mcp_server_name: "office",
						default_config: { permission_policy: { type: "always_allow" } },
						configs: [{ name: approvalTool, permission_policy: { type: "always_ask" } }],
					},
				],
			})
			const environment = await createResource("/v1/environments", { name: "Scorecard" })
			const session = await createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			const path = `/v1/sessions/${session.id}/events`
			await apiJson(path, {
				method: "POST",
				body: { events: [userMessage(`${task.prompt}\n\n(${nonce})`)] },
			})
			const deadline = Date.now() + 240_000
			let answered = new Set<string>()
			for (;;) {
				if (Date.now() > deadline) {
					throw new Error("The session did not finish in time.")
				}
				const events = await listAllEvents(session.id)
				const idle = events.findLast(({ type }) => type === "session.status_idle")
				const last = events.at(-1)
				if (idle !== undefined && last?.type === "session.status_idle") {
					if (idle.stop_reason?.type !== "requires_action") {
						break
					}
					const pending = events.filter(
						({ id, tool_use_id }) =>
							idle.stop_reason?.event_ids?.includes(id ?? "") === true && tool_use_id !== undefined,
					)
					for (const call of pending) {
						if (call.tool_use_id === undefined || answered.has(call.tool_use_id)) {
							continue
						}
						answered = new Set([...answered, call.tool_use_id])
						await apiJson(path, {
							method: "POST",
							body: {
								events: [
									{
										type: "user.tool_confirmation",
										tool_use_id: call.tool_use_id,
										result: task.approve === true ? "allow" : "deny",
									},
								],
							},
						})
					}
				}
				await sleep(500)
			}
			const events = await listAllEvents(session.id)
			const reply =
				events.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text ?? ""
			const usage = await apiJson<{
				readonly requests_started: number
				readonly known_cost_micro_usd: number | null
				readonly recorded_usage: { readonly input_tokens: number }
			}>(`/v1/sessions/${session.id}/usage`)
			const mine = recorded.filter(({ body }) => body.includes(nonce))
			const failure = events.find(({ type }) => type === "session.error")
			return {
				...base,
				...(failure === undefined ? {} : { error: JSON.stringify(failure).slice(0, 500) }),
				passed: task.verify(mcp.calls, reply),
				turns: usage.body.requests_started,
				inputTokens: usage.body.recorded_usage.input_tokens,
				declarationBytes: mine[0]?.declarationBytes ?? 0,
				...(usage.body.known_cost_micro_usd === null
					? {}
					: { costMicroUsd: usage.body.known_cost_micro_usd }),
				durationMs: Date.now() - startedAt,
			}
		} catch (error) {
			return {
				...base,
				passed: false,
				turns: 0,
				inputTokens: 0,
				declarationBytes: 0,
				durationMs: Date.now() - startedAt,
				error: String(error).slice(0, 500),
			}
		} finally {
			await mcp.close()
		}
	}

	it("runs every task on every harness", { timeout: 24 * 3_600_000 }, async () => {
		if (config === undefined) {
			return
		}
		const plan = config.harnesses.flatMap(({ harness, model }) =>
			tasks.flatMap((task) =>
				Array.from({ length: config.trials }, (_, trial) => ({ harness, model, task, trial })),
			),
		)
		const queue = plan.slice(0, config.maxSessions)
		const results: Array<SessionResult> = []
		await Promise.all(
			Array.from({ length: config.concurrency }, async () => {
				for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
					results.push(await runSession(next.harness, next.model, next.task, next.trial))
					writeFileSync(
						config.out,
						JSON.stringify({ complete: false, planned: plan.length, results }, null, 1),
					)
				}
			}),
		)
		writeFileSync(
			config.out,
			JSON.stringify(
				{ complete: plan.length <= config.maxSessions, planned: plan.length, results },
				null,
				1,
			),
		)
		expect(results.length).toBe(Math.min(plan.length, config.maxSessions))
	})
})
