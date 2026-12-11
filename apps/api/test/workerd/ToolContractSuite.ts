import type { JsonModelRequestUsage } from "@checkfu/sdk"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { addJourneys, productModels } from "./HarnessProductJourney.ts"
import { startProductProviders } from "./HarnessProductProviders.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startScriptedMcpServer } from "./ScriptedMcpServer.ts"
import type { ScriptedMcpServer } from "./ScriptedMcpServer.ts"
import {
	askTools,
	contractJourneys,
	HUGE_RESULT_BYTES,
	harnessTable,
	huge,
	largeTargets,
	largeTools,
	MANAGED_TOOL_CALL_LIMIT,
	managedCallFollowupPrompt,
	managedCallFollowupReply,
	managedCallFollowupText,
	managedToolCallText,
	managedToolDiscoveryTool,
	managedToolExpectedEchoCount,
	managedToolExpectedModelRequests,
	MODEL_REQUEST_LIMIT,
	promptOf,
	replyOf,
	serverName,
	slow,
	smallTools,
	unavailableServers,
	wideArgument,
} from "./ToolContract.ts"
import type { CaseName, ContractShard } from "./ToolContract.ts"
import { assertManagedToolBoundary, collectPagedSessionEvents } from "./ToolContractBoundary.ts"
import type { SessionEventPage } from "./ToolContractBoundary.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"
import type { SessionEventItem } from "./WorkerdStack.ts"

const declaredTools = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ tools: Schema.optionalKey(Schema.Array(Schema.Unknown)) })),
)

const checksRecoveryReceipts = (harness: AgentHarness) =>
	harness === "deepseek" || harness === "opencode"

const contractTest = (
	harness: AgentHarness,
	name: CaseName,
	timeout: number,
	check: () => Promise<void>,
) => {
	it(`${name} on ${harness}`, { tags: ["acceptance"], timeout }, check)
}

const managedEchoCalls = (harness: AgentHarness) =>
	Array.from({ length: managedToolExpectedEchoCount(harness) }, (_, index) => ({
		name: "echo",
		arguments: { text: managedToolCallText(index + 1) },
	}))

export const contractSuite = (shard: ContractShard) => {
	const harnesses = AGENT_HARNESSES.filter((harness) => harnessTable[harness].shard === shard)
	addJourneys(contractJourneys(harnesses))

	type Providers = Awaited<ReturnType<typeof startProductProviders>>
	let providers: Providers
	let worker: Awaited<ReturnType<typeof startAlchemyDev>>
	const startedStages = new Set<string>()

	const start = async (stage?: string) => {
		const started = await startAlchemyDev(
			providers.openAI.baseUrl,
			providers.openAI.baseUrl,
			stage,
			{
				anthropicBaseUrl: providers.provider.baseUrl,
				deepSeekBaseUrl: providers.provider.baseUrl,
				openRouterBaseUrl: providers.provider.baseUrl,
				customHarness: providers.custom.registration,
			},
		)
		startedStages.add(started.stage)
		return started
	}

	beforeAll(async () => {
		providers = await startProductProviders()
		worker = await start()
	}, 480_000)

	afterAll(async () => {
		try {
			await worker?.stop()
			await removeCrashedRuntimes(startedStages)
		} finally {
			await Promise.all([
				providers?.openAI.close(),
				providers?.provider.close(),
				providers?.custom.close(),
			])
		}
	}, 120_000)

	const helpers = () =>
		piSessionHelpers({ baseUrl: () => worker.baseUrl, agentId: () => "", environmentId: () => "" })

	type Fixture = "small" | "large" | "ask" | "down" | "signin" | "huge" | "big" | "slow"
	const fixtures: Record<
		Fixture,
		() => Promise<{ readonly url: string; readonly server?: ScriptedMcpServer }>
	> = {
		small: async () => {
			const server = await startScriptedMcpServer({ tools: smallTools })
			return { url: server.url, server }
		},
		large: async () => {
			const server = await startScriptedMcpServer({ tools: largeTools })
			return { url: server.url, server }
		},
		ask: async () => {
			const server = await startScriptedMcpServer({ tools: askTools })
			return { url: server.url, server }
		},
		down: async () => ({ url: "http://127.0.0.1:1/mcp" }),
		signin: async () => {
			const server = await startScriptedMcpServer({ tools: smallTools, authorize: () => false })
			return { url: server.url, server }
		},
		huge: async () => {
			const server = await startScriptedMcpServer({ tools: huge, hugeBytes: HUGE_RESULT_BYTES })
			return { url: server.url, server }
		},
		big: async () => {
			const server = await startScriptedMcpServer({
				tools: huge,
				callContent: [{ type: "text", text: `a large table ${"x".repeat(100_000)}` }],
			})
			return { url: server.url, server }
		},
		slow: async () => {
			const server = await startScriptedMcpServer({ tools: slow })
			return { url: server.url, server }
		},
	}

	const setups: Record<
		CaseName,
		{
			readonly fixtures: ReadonlyArray<Fixture>
			readonly codemode?: false
			readonly timeout?: number
		}
	> = {
		small: { fixtures: ["small"] },
		"large-free": { fixtures: ["large"] },
		"large-ask": { fixtures: ["large"] },
		"large-wide": { fixtures: ["large"] },
		"large-request-size": { fixtures: ["large"] },
		"ask-allow": { fixtures: ["ask"] },
		"ask-deny": { fixtures: ["ask"] },
		"ask-script": { fixtures: ["ask"] },
		unavailable: { fixtures: ["small", "down", "signin"] },
		huge: { fixtures: ["huge"] },
		slow: { fixtures: ["slow"], timeout: 480_000 },
		"slow-restart": { fixtures: ["slow"] },
		"invalid-arguments": { fixtures: ["small"] },
		"large-no-codemode": { fixtures: ["large"], codemode: false },
		"long-script": { fixtures: ["small"] },
		"result-limit": { fixtures: ["big"] },
		"managed-call-exact": { fixtures: ["small"], codemode: false, timeout: 300_000 },
		"managed-call-limit": { fixtures: ["small"], codemode: false, timeout: 300_000 },
	}

	const askPolicy = { permission_policy: { type: "always_ask" } } as const
	const allowPolicy = { permission_policy: { type: "always_allow" } } as const

	const open = async (harness: AgentHarness, name: CaseName) => {
		const { createResource } = helpers()
		const started = await Promise.all(
			setups[name].fixtures.map(async (fixture) => [fixture, await fixtures[fixture]()] as const),
		)
		const agent = await createResource("/v1/agents", {
			name: `Tool contract ${name}`,
			harness,
			model: productModels[harness],
			mcp_servers: started.map(([fixture, { url }]) => ({
				type: "url",
				name: serverName(fixture),
				url,
			})),
			tools: [
				...started.map(([fixture]) => ({
					type: "mcp_toolset",
					mcp_server_name: serverName(fixture),
					default_config: fixture === "ask" ? askPolicy : allowPolicy,
					...(fixture === "large" ? { configs: [{ name: largeTargets.ask, ...askPolicy }] } : {}),
				})),
				...(setups[name].codemode === false
					? [{ type: "agent_toolset", configs: [{ name: "codemode", enabled: false }] }]
					: []),
			],
		})
		const environment = await createResource("/v1/environments", { name: `Tool contract ${name}` })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const servers = new Map(started.map(([fixture, { server }]) => [fixture, server]))
		return {
			session: session.id,
			calls: (fixture: Fixture) => servers.get(fixture)?.calls ?? [],
			close: () => Promise.all([...servers.values()].map((server) => server?.close())),
		}
	}

	const idleAfter = async (
		sessionId: string,
		seq: number,
		stop: "end_turn" | "requires_action",
		timeout = 240_000,
	) => {
		const { listAllEvents } = helpers()
		return vi.waitFor(
			async () => {
				const events = await listAllEvents(sessionId)
				const idle = events.findLast(
					({ type, seq: at }) => type === "session.status_idle" && at > seq,
				)
				if (idle?.stop_reason?.type !== stop) {
					throw new Error(`Session ${sessionId} has not stopped with ${stop}: ${story(events)}`)
				}
				return events
			},
			{ timeout, interval: 250 },
		)
	}

	const send = async (sessionId: string, event: Schema.JsonObject) => {
		const sent = await helpers().apiJson(`/v1/sessions/${sessionId}/events`, {
			method: "POST",
			body: { events: [event] },
		})
		expect(sent.status, JSON.stringify(sent.body)).toBe(200)
	}

	const story = (events: Awaited<ReturnType<typeof idleAfter>>) =>
		JSON.stringify(
			events
				.filter(({ type }) => type.startsWith("agent.") || type.startsWith("session."))
				.map(({ type, name, input, content, is_error, stop_reason, ...rest }) => ({
					type,
					...(type === "session.error" ? { rest } : {}),
					name,
					input,
					content: JSON.stringify(content)?.slice(0, 400),
					is_error,
					stop_reason,
				})),
		).slice(0, 6000)

	const finalReply = (events: Awaited<ReturnType<typeof idleAfter>>) =>
		events.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text

	const runTurn = async (harness: AgentHarness, name: CaseName, answer?: "allow" | "deny") => {
		const opened = await open(harness, name)
		try {
			await send(opened.session, userMessage(promptOf(name, harness)))
			let seq = 0
			if (answer !== undefined) {
				const parked = await idleAfter(opened.session, seq, "requires_action")
				const call = parked.findLast(({ type }) => type === "agent.mcp_tool_use")
				expect(call?.tool_use_id).toBeDefined()
				expect(call?.permission_source, story(parked)).toBe(
					setups[name].fixtures.includes("large") ? "configured" : "default",
				)
				seq = parked.at(-1)?.seq ?? 0
				await send(opened.session, {
					type: "user.tool_confirmation",
					tool_use_id: call?.tool_use_id ?? "",
					result: answer,
					...(answer === "deny" ? { deny_message: "Restricted by the owner." } : {}),
				})
			}
			const events = await idleAfter(opened.session, seq, "end_turn", setups[name].timeout)
			return { ...opened, events }
		} finally {
			await opened.close()
		}
	}

	const modelRequests = (harness: AgentHarness, prompt: string) => {
		if (harness === "pi" || harness === "codex") {
			return providers.openAI.requests
				.filter(({ userTexts }) => userTexts.some((text) => text.includes(prompt)))
				.map(({ bytes, body }) => ({ bytes, text: JSON.stringify(body) }))
		}
		if (harness === "custom") {
			return providers.custom.calls
				.filter(({ input }) => input === prompt)
				.map((call) => ({ bytes: providers.custom.bytes(call), text: JSON.stringify(call) }))
		}
		return providers.provider.calls
			.filter(({ body }) => body.includes(prompt))
			.map(({ body }) => ({ bytes: Buffer.byteLength(body), text: body }))
	}

	const waitForIdleEvent = async (sessionId: string, afterSeq = 0, timeout = 240_000) => {
		const { apiJson } = helpers()
		const path = `/v1/sessions/${sessionId}/events`
		await vi.waitFor(
			async () => {
				const latest = await apiJson<{ readonly data: ReadonlyArray<SessionEventItem> }>(
					`${path}?limit=10&order=desc`,
				)
				expect(latest.status).toBe(200)
				expect(
					latest.body.data.some(
						({ type, seq }) => type === "session.status_idle" && seq > afterSeq,
					),
				).toBe(true)
			},
			{ timeout, interval: 500 },
		)
	}

	const fetchPagedEvents = (sessionId: string) => {
		const { apiJson } = helpers()
		const path = `/v1/sessions/${sessionId}/events`
		return collectPagedSessionEvents(async (cursor) => {
			const query = new URLSearchParams({ limit: "100" })
			if (cursor !== undefined) {
				query.set("page", cursor)
			}
			const response = await apiJson<SessionEventPage>(`${path}?${query}`)
			expect(response.status, `GET ${path}?${query}`).toBe(200)
			return response.body
		})
	}

	const managedCallExact = async (harness: AgentHarness) => {
		const name = "managed-call-exact"
		const opened = await open(harness, name)
		try {
			await send(opened.session, userMessage(promptOf(name, harness)))
			await waitForIdleEvent(opened.session)
			const { events } = await fetchPagedEvents(opened.session)
			assertManagedToolBoundary({
				events,
				physicalCalls: opened.calls("small"),
				expectedEchoCalls: managedEchoCalls(harness),
				serverName: serverName("small"),
				managedLimit: MANAGED_TOOL_CALL_LIMIT,
				mode: "exact",
				discoveryToolName: managedToolDiscoveryTool(harness),
				expectedReply: replyOf(name),
				diagnostic: story(events.slice(-12)),
			})
			expect(modelRequests(harness, promptOf(name, harness))).toHaveLength(
				managedToolExpectedModelRequests(harness),
			)
		} finally {
			await opened.close()
		}
	}

	const managedCallLimit = async (harness: AgentHarness) => {
		const name = "managed-call-limit"
		const opened = await open(harness, name)
		try {
			await send(opened.session, userMessage(promptOf(name, harness)))
			await waitForIdleEvent(opened.session)
			const { events } = await fetchPagedEvents(opened.session)
			const expectedTurn1Calls = managedEchoCalls(harness)
			assertManagedToolBoundary({
				events,
				physicalCalls: opened.calls("small"),
				expectedEchoCalls: expectedTurn1Calls,
				serverName: serverName("small"),
				managedLimit: MANAGED_TOOL_CALL_LIMIT,
				mode: "limit",
				discoveryToolName: managedToolDiscoveryTool(harness),
				diagnostic: story(events.slice(-12)),
			})
			expect(modelRequests(harness, promptOf(name, harness))).toHaveLength(
				managedToolExpectedModelRequests(harness),
			)

			const seqAfterLimit = events.at(-1)?.seq ?? 0
			await send(opened.session, userMessage(managedCallFollowupPrompt(harness)))
			await waitForIdleEvent(opened.session, seqAfterLimit)
			const { events: allEvents } = await fetchPagedEvents(opened.session)
			const turn2Events = allEvents.filter(({ seq }) => seq > seqAfterLimit)
			expect(
				turn2Events.findLast(({ type }) => type === "session.status_idle")?.stop_reason?.type,
				story(turn2Events),
			).toBe("end_turn")
			expect(
				turn2Events.filter(({ type }) => type === "session.error"),
				story(turn2Events),
			).toEqual([])
			expect(finalReply(turn2Events), story(turn2Events)).toBe(managedCallFollowupReply)
			expect(opened.calls("small"), story(turn2Events)).toEqual([
				...expectedTurn1Calls,
				{ name: "lookup", arguments: { text: managedCallFollowupText } },
			])
			const turn2Uses = turn2Events.filter(({ type }) => type === "agent.mcp_tool_use")
			const turn2Results = turn2Events.filter(({ type }) => type === "agent.mcp_tool_result")
			expect(turn2Uses, story(turn2Events)).toMatchObject([
				{
					name: "lookup",
					input: { text: managedCallFollowupText },
					mcp_server_name: serverName("small"),
				},
			])
			expect(turn2Results, story(turn2Events)).toMatchObject([
				{ tool_use_id: turn2Uses[0]?.tool_use_id, is_error: false },
			])
			expect(turn2Results[0]?.content?.[0]?.text, story(turn2Events)).toContain(
				`echo:${managedCallFollowupText}:`,
			)
		} finally {
			await opened.close()
		}
	}

	const contract: Record<
		Exclude<CaseName, "slow-restart" | "managed-call-exact" | "managed-call-limit">,
		(harness: AgentHarness) => Promise<void>
	> = {
		small: async (harness) => {
			const { events } = await runTurn(harness, "small")
			expect(finalReply(events), story(events)).toBe(replyOf("small"))
			const use = events.find(
				({ type, name }) => type === "agent.mcp_tool_use" && name === "lookup",
			)
			expect(use).toMatchObject({ mcp_server_name: serverName("small"), input: { text: "first" } })
			const result = events.find(
				({ type, tool_use_id }) =>
					type === "agent.mcp_tool_result" && tool_use_id === use?.tool_use_id,
			)
			expect(result).toMatchObject({ is_error: false })
			expect(JSON.stringify(result?.content)).toContain("echo:first")
		},
		"large-free": async (harness) => {
			const { events, calls } = await runTurn(harness, "large-free")
			expect(finalReply(events), story(events)).toBe(replyOf("large-free"))
			expect(calls("large")).toEqual([{ name: largeTargets.free, arguments: { text: "ledger" } }])
		},
		"large-ask": async (harness) => {
			const { events, calls } = await runTurn(harness, "large-ask", "allow")
			expect(finalReply(events), story(events)).toBe(replyOf("large-ask"))
			expect(calls("large")).toEqual([{ name: largeTargets.ask, arguments: { text: "close" } }])
		},
		"large-wide": async (harness) => {
			const { events, calls } = await runTurn(harness, "large-wide")
			expect(finalReply(events), story(events)).toBe(replyOf("large-wide"))
			expect(calls("large")).toEqual([
				{ name: largeTargets.wide, arguments: { filing: wideArgument(6) } },
			])
		},
		"large-request-size": async (harness) => {
			const { events } = await runTurn(harness, "large-request-size")
			expect(finalReply(events), story(events)).toBe(replyOf("large-request-size"))
			const sizes = modelRequests(harness, promptOf("large-request-size", harness)).map(
				({ bytes }) => bytes,
			)
			expect(sizes.length).toBeGreaterThan(0)
			expect(Math.max(...sizes)).toBeLessThanOrEqual(MODEL_REQUEST_LIMIT)
		},
		"ask-allow": async (harness) => {
			const { events, calls } = await runTurn(harness, "ask-allow", "allow")
			expect(finalReply(events), story(events)).toBe(replyOf("ask-allow"))
			expect(calls("ask")).toEqual([{ name: "confirm", arguments: { text: "yes" } }])
		},
		"ask-deny": async (harness) => {
			const { events, calls } = await runTurn(harness, "ask-deny", "deny")
			expect(finalReply(events), story(events)).toBe(replyOf("ask-deny"))
			expect(calls("ask")).toEqual([])
		},
		"ask-script": async (harness) => {
			const { events, calls } = await runTurn(harness, "ask-script")
			expect(finalReply(events), story(events)).toBe(replyOf("ask-script"))
			expect(calls("ask")).toEqual([])
		},
		unavailable: async (harness) => {
			const { events, calls } = await runTurn(harness, "unavailable")
			expect(finalReply(events), story(events)).toBe(replyOf("unavailable"))
			expect(calls("small")).toEqual([{ name: "echo", arguments: { text: "still" } }])
			expect(
				unavailableServers.map((server) =>
					events.some(
						(event) =>
							event.type === "session.error" &&
							JSON.stringify(event).includes(`"mcp_server_name":"${server}"`),
					),
				),
				story(events),
			).toEqual([true, true])
			const notice = harnessTable[harness].unavailable
			if (notice !== "namespace") {
				const requests = modelRequests(harness, promptOf("unavailable", harness))
				expect(requests.length).toBeGreaterThan(0)
				for (const server of unavailableServers) {
					expect(
						requests[notice === "finder" ? "some" : "every"](
							({ text }) =>
								text.includes("Unavailable connections: ") && text.includes(`${server} (`),
						),
						`${server} is named with its reason in the script tool`,
					).toBe(true)
				}
			}
		},
		huge: async (harness) => {
			const { events } = await runTurn(harness, "huge")
			expect(finalReply(events), story(events)).toBe(replyOf("huge"))
			const result = events.find(({ type }) => type === "agent.mcp_tool_result")
			expect(JSON.stringify(result?.content).length).toBeLessThan(HUGE_RESULT_BYTES)
		},
		slow: async (harness) => {
			const { events, calls } = await runTurn(harness, "slow")
			expect(finalReply(events), story(events)).toBe(replyOf("slow"))
			expect(calls("slow")).toHaveLength(1)
		},
		"invalid-arguments": async (harness) => {
			const { events, calls } = await runTurn(harness, "invalid-arguments")
			expect(finalReply(events), story(events)).toBe(replyOf("invalid-arguments"))
			expect(calls("small")).toEqual(
				harnessTable[harness].convertsArguments === true
					? [{ name: "lookup", arguments: { text: "5" } }]
					: [],
			)
		},
		"large-no-codemode": async (harness) => {
			const { events, calls } = await runTurn(harness, "large-no-codemode")
			const offered = modelRequests(harness, promptOf("large-no-codemode", harness)).map(
				({ text }) => Option.getOrUndefined(declaredTools(text))?.tools?.length,
			)
			expect(finalReply(events), `${story(events)} offered ${offered.join()}`).toBe(
				replyOf("large-no-codemode"),
			)
			expect(calls("large")).toEqual([{ name: largeTargets.free, arguments: { text: "plain" } }])
			if (harness === "antigravity") {
				const seen = modelRequests(harness, promptOf("large-no-codemode", harness)).map(
					({ text }) => text,
				)
				expect(seen[0]).toContain("mcp__contract_large__inventory_499")
				expect(seen[0]).not.toContain("mcp_checkfu_codemode")
				expect(
					seen.some(
						(text) => text.includes("inputSchema") && text.includes("schema://checkfu/tools/"),
					),
				).toBe(true)
				expect(events.filter(({ type }) => type === "agent.mcp_tool_use")).toMatchObject([
					{ name: largeTargets.free, mcp_server_name: serverName("large") },
				])
			}
		},
		"long-script": async (harness) => {
			if (harness === "custom") {
				const opened = await open(harness, "long-script")
				try {
					await send(opened.session, userMessage(promptOf("long-script", harness)))
					await vi.waitFor(
						async () => {
							const events = await helpers().listAllEvents(opened.session)
							expect(
								events.some(
									(event) =>
										event.type === "session.error" &&
										JSON.stringify(event).includes("custom_harness_response_invalid"),
								),
								story(events),
							).toBe(true)
						},
						{ timeout: 240_000, interval: 250 },
					)
					expect(opened.calls("small")).toEqual([])
				} finally {
					await opened.close()
				}
				return
			}
			const { events, calls } = await runTurn(harness, "long-script")
			expect(finalReply(events), story(events)).toBe(replyOf("long-script"))
			const limit = harnessTable[harness].argumentLimit
			if (limit !== undefined) {
				const task = promptOf("long-script", harness)
				const refusal = `The arguments to codemode are over ${limit} characters`
				const observed = modelRequests(harness, task).some(({ text }) => text.includes(refusal))
				expect(observed, `Provider did not receive the argument-limit refusal on ${harness}`).toBe(
					true,
				)
			}
			expect(calls("small")).toEqual([{ name: "echo", arguments: { text: "after" } }])
		},
		"result-limit": async (harness) => {
			const { events } = await runTurn(harness, "result-limit")
			expect(finalReply(events), story(events)).toBe(replyOf("result-limit"))
			expect(events.find(({ type }) => type === "agent.mcp_tool_result")).toMatchObject({
				truncated: true,
			})
		},
	}

	const cases = Object.entries(contract) as Array<
		[keyof typeof contract, (harness: AgentHarness) => Promise<void>]
	>

	describe("tool contract", () => {
		for (const [name, check] of cases.filter(([name]) => name !== "slow")) {
			for (const harness of harnesses) {
				contractTest(harness, name, setups[name].timeout ?? 300_000, () => check(harness))
			}
		}
	})

	for (const harness of harnesses) {
		contractTest(
			harness,
			"managed-call-exact",
			setups["managed-call-exact"].timeout ?? 300_000,
			() => managedCallExact(harness),
		)
		contractTest(
			harness,
			"managed-call-limit",
			setups["managed-call-limit"].timeout ?? 300_000,
			() => managedCallLimit(harness),
		)
	}

	describe.concurrent("tool contract on a call that never answers", () => {
		for (const harness of harnesses) {
			contractTest(harness, "slow", setups.slow.timeout ?? 480_000, () => contract.slow(harness))
		}
	})

	const settlesOnce = async (
		harness: AgentHarness,
		entry:
			| {
					readonly session: string
					readonly seq: number
					readonly calls: () => ReadonlyArray<ScriptedMcpServer["calls"][number]>
			  }
			| undefined,
	) => {
		if (entry === undefined) {
			throw new Error("The harness never sent the slow call.")
		}
		const events = await vi.waitFor(
			async () => {
				const history = await helpers().listAllEvents(entry.session)
				const idle = history.findLast(
					({ type, seq }) => type === "session.status_idle" && seq > entry.seq,
				)
				expect(idle, story(history)).toBeDefined()
				return history
			},
			{ timeout: 240_000, interval: 250 },
		)
		const stop = events.findLast(({ type }) => type === "session.status_idle")?.stop_reason?.type
		const requests = modelRequests(harness, promptOf("slow-restart", harness))
		let diagnostics = ""
		if (stop !== "end_turn" && checksRecoveryReceipts(harness)) {
			const response = await helpers()
				.apiJson<{ readonly data: ReadonlyArray<JsonModelRequestUsage> }>(
					`/v1/sessions/${entry.session}/usage/requests`,
					{ signal: AbortSignal.timeout(5000) },
				)
				.catch(() => undefined)
			const receipts =
				response?.status === 200
					? response.body.data.map(({ sequence, turn, status, usage, cost }) => ({
							sequence,
							turn,
							status,
							usageReported: usage !== null,
							costType: cost.type,
						}))
					: { status: response?.status ?? "unavailable" }
			diagnostics = ` Usage receipts: ${JSON.stringify(receipts)}.`
		}
		expect(
			stop,
			`${requests.length} provider requests matched the prompt.${diagnostics} ${story(events)}`,
		).toBe("end_turn")
		expect(finalReply(events), story(events)).toBe(replyOf("slow-restart"))
		expect(entry.calls()).toHaveLength(1)
		if (!checksRecoveryReceipts(harness)) {
			return
		}
		const warning = "The tool may have changed provider state"
		const results = events.filter(({ type }) => type === "agent.mcp_tool_result")
		expect(results).toMatchObject([{ is_error: true, unconfirmed: true }])
		expect(results[0]?.content?.[0]?.text).toContain(warning)
		expect(requests).toHaveLength(2)
		expect(requests[1]?.text).toContain(warning)
		await expect
			.poll(() => helpers().apiJson(`/v1/sessions/${entry.session}/usage/requests`), {
				timeout: 30_000,
			})
			.toMatchObject({
				status: 200,
				body: {
					data: [
						{ status: "settled", turn: 1 },
						{ status: "settled", turn: 1 },
					],
					next_page: null,
				},
			})
	}

	const addRestartCases = (selected: ReadonlyArray<AgentHarness>, stop: "halt" | "crash") => {
		if (selected.length === 0) {
			return
		}
		describe("tool contract across a restart", () => {
			const parked = new Map<
				AgentHarness,
				{
					readonly session: string
					readonly seq: number
					readonly calls: () => ReadonlyArray<ScriptedMcpServer["calls"][number]>
				}
			>()
			const servers: Array<() => Promise<ReadonlyArray<void>>> = []
			beforeAll(async () => {
				await Promise.allSettled(
					selected.map(async (harness) => {
						const opened = await open(harness, "slow-restart")
						servers.push(opened.close)
						await send(opened.session, userMessage(promptOf("slow-restart", harness)))
						await vi.waitFor(
							() => {
								if (opened.calls("slow").length === 0) {
									throw new Error(`Wait for ${harness} to send the slow call.`)
								}
							},
							{ timeout: 240_000, interval: 250 },
						)
						if (checksRecoveryReceipts(harness)) {
							expect(opened.calls("slow")).toHaveLength(1)
							expect(modelRequests(harness, promptOf("slow-restart", harness))).toHaveLength(1)
						}
						const events = await helpers().listAllEvents(opened.session)
						parked.set(harness, {
							session: opened.session,
							seq: events.at(-1)?.seq ?? 0,
							calls: () => opened.calls("slow"),
						})
					}),
				)
				const stage = worker.stage
				await worker[stop]()
				worker = await start(stage)
			}, 900_000)
			afterAll(() => Promise.all(servers.map((close) => close())))

			for (const harness of selected) {
				contractTest(harness, "slow-restart", 300_000, () =>
					settlesOnce(harness, parked.get(harness)),
				)
			}
		})
	}
	addRestartCases(
		harnesses.filter((harness) => !checksRecoveryReceipts(harness)),
		"halt",
	)
	addRestartCases(harnesses.filter(checksRecoveryReceipts), "crash")

	describe("tool contract script", () => {
		it("asked every model only what the contract scripted", { tags: ["acceptance"] }, () => {
			expect(providers.unexpected).toEqual([])
		})
	})
}
