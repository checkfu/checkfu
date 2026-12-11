import assert from "node:assert/strict"
import type { AgentHarness, JsonModelRequestUsage } from "@checkfu/sdk"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startScriptedCustomHarnessServer } from "./ScriptedCustomHarnessServer.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

const WORKSPACE_MARKER_PATH = "/workspace/subagent-handoff.txt"
const WORKSPACE_MARKER_TEXT = "SUBAGENT_MARKER_42"
const DELEGATE_PROMPT = "Delegate writing the workspace marker to worker."
const CHILD_WRITE_TASK = "Write the workspace marker file and confirm."
const CHILD_WRITE_REPLY = "Listed worker wrote the marker."
const DELEGATE_FINAL_REPLY = "Coordinator verified the subagent marker."

const CONCURRENCY_PROMPT = "Spawn two workers at once to test max_concurrent."
const CONCURRENCY_TASK_1 = "Concurrency task one."
const CONCURRENCY_TASK_2 = "Concurrency task two."
const CONCURRENCY_CHILD_REPLY = "Task one completed."
const CONCURRENCY_FINAL_REPLY = "Concurrency cap observed."

const APPROVAL_PROMPT = "Ask an anonymous subagent to run an approved shell check."
const APPROVAL_TASK = "Run the approval-gated shell echo."
const APPROVAL_CHILD_REPLY = "Approved shell check ran."
const APPROVAL_FINAL_REPLY = "Coordinator got approved child answer."

const INTERRUPT_PROMPT = "Start a long-running subagent that will be interrupted."
const INTERRUPT_TASK = "Hold forever until interrupted."
const INTERRUPT_FOLLOWUP_PROMPT = "Confirm coordinator works after interrupt."
const INTERRUPT_FOLLOWUP_REPLY = "Coordinator recovered after subagent interrupt."

const UNATTENDED_PROMPT = "Run an unattended subagent requesting approval."
const UNATTENDED_TASK = "Try approval-gated shell in unattended mode."
const UNATTENDED_CHILD_REPLY = "Approval refused in unattended mode."
const UNATTENDED_FINAL_REPLY = "Unattended subagent refusal handled."

let openAI: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let custom: Awaited<ReturnType<typeof startScriptedCustomHarnessServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
const startedStages = new Set<string>()
let releaseHold: (() => void) | undefined
let childHoldReached = false

const helpers = () =>
	piSessionHelpers({
		baseUrl: () => worker.baseUrl,
		agentId: () => "",
		environmentId: () => "",
	})

beforeAll(async () => {
	openAI = await startFakeOpenAIResponsesServer((request): FakeOpenAIAction => {
		const prompt = request.lastUserText
		const outputs = request.toolOutputs

		if (prompt === DELEGATE_PROMPT) {
			if (outputs.length === 0) {
				return {
					kind: "tool_call",
					name: "subagent",
					arguments: { agent: "worker", task: CHILD_WRITE_TASK },
					callId: "call_subagent_worker",
				}
			}
			if (outputs.length === 1) {
				if (!outputs[0]?.includes(CHILD_WRITE_REPLY)) {
					return { kind: "reply", text: `Missing child write reply: ${outputs[0] ?? ""}` }
				}
				return {
					kind: "tool_call",
					name: "read",
					arguments: { path: WORKSPACE_MARKER_PATH },
					callId: "call_read_marker",
				}
			}
			if (!outputs[1]?.includes(WORKSPACE_MARKER_TEXT)) {
				return { kind: "reply", text: `Missing workspace marker: ${outputs[1] ?? ""}` }
			}
			return { kind: "reply", text: DELEGATE_FINAL_REPLY, inputTokens: 20, outputTokens: 8 }
		}

		if (prompt === CHILD_WRITE_TASK) {
			// Depth bound: subagents must never be offered the subagent tool.
			if (request.toolNames.includes("subagent")) {
				return { kind: "reply", text: "Subagent tool leaked into child." }
			}
			if (outputs.length === 0) {
				return {
					kind: "tool_call",
					name: "write",
					arguments: { path: WORKSPACE_MARKER_PATH, content: WORKSPACE_MARKER_TEXT },
					callId: "call_child_write",
				}
			}
			return { kind: "reply", text: CHILD_WRITE_REPLY, inputTokens: 14, outputTokens: 5 }
		}

		if (prompt === CONCURRENCY_PROMPT) {
			if (outputs.length === 0) {
				return {
					kind: "tool_calls",
					calls: [
						{
							callId: "call_conc_1",
							name: "subagent",
							arguments: { agent: "worker", task: CONCURRENCY_TASK_1 },
						},
						{
							callId: "call_conc_2",
							name: "subagent",
							arguments: { agent: "worker", task: CONCURRENCY_TASK_2 },
						},
					],
				}
			}
			return { kind: "reply", text: CONCURRENCY_FINAL_REPLY }
		}

		if (prompt === CONCURRENCY_TASK_1) {
			return { kind: "reply", text: CONCURRENCY_CHILD_REPLY }
		}

		if (prompt === APPROVAL_PROMPT) {
			if (outputs.length === 0) {
				return {
					kind: "tool_call",
					name: "subagent",
					arguments: { task: APPROVAL_TASK },
					callId: "call_subagent_approval",
				}
			}
			if (!outputs[0]?.includes(APPROVAL_CHILD_REPLY)) {
				return { kind: "reply", text: `Missing approval child reply: ${outputs[0] ?? ""}` }
			}
			return { kind: "reply", text: APPROVAL_FINAL_REPLY }
		}

		if (prompt === APPROVAL_TASK) {
			if (request.toolNames.includes("subagent")) {
				return { kind: "reply", text: "Subagent tool leaked into anonymous child." }
			}
			if (outputs.length === 0) {
				return {
					kind: "tool_call",
					name: "bash",
					arguments: { command: "echo child-approved-ok" },
					callId: "call_child_bash",
				}
			}
			if (!outputs[0]?.includes("child-approved-ok")) {
				return { kind: "reply", text: `Missing approved bash output: ${outputs[0] ?? ""}` }
			}
			return { kind: "reply", text: APPROVAL_CHILD_REPLY }
		}

		if (prompt === INTERRUPT_PROMPT) {
			if (outputs.length === 0) {
				return {
					kind: "tool_call",
					name: "subagent",
					arguments: { agent: "worker", task: INTERRUPT_TASK },
					callId: "call_subagent_interrupt",
				}
			}
			return { kind: "reply", text: "Should have been interrupted." }
		}

		if (prompt === INTERRUPT_TASK) {
			childHoldReached = true
			return {
				kind: "hold",
				release: new Promise<null>((resolve) => {
					releaseHold = () => resolve(null)
				}),
			}
		}

		if (prompt === INTERRUPT_FOLLOWUP_PROMPT) {
			return { kind: "reply", text: INTERRUPT_FOLLOWUP_REPLY }
		}

		if (prompt === UNATTENDED_PROMPT) {
			if (outputs.length === 0) {
				return {
					kind: "tool_call",
					name: "subagent",
					arguments: { task: UNATTENDED_TASK },
					callId: "call_subagent_unattended",
				}
			}
			return { kind: "reply", text: UNATTENDED_FINAL_REPLY }
		}

		if (prompt === UNATTENDED_TASK) {
			if (outputs.length === 0) {
				return {
					kind: "tool_call",
					name: "bash",
					arguments: { command: "echo should-not-run" },
					callId: "call_unattended_bash",
				}
			}
			return { kind: "reply", text: UNATTENDED_CHILD_REPLY }
		}

		return { kind: "reply", text: `Unexpected prompt: ${prompt}` }
	})

	custom = await startScriptedCustomHarnessServer(() => undefined)
	worker = await startAlchemyDev(openAI.baseUrl, openAI.baseUrl, undefined, {
		customHarness: custom.registration,
	})
	startedStages.add(worker.stage)
}, 480_000)

afterAll(async () => {
	releaseHold?.()
	try {
		await worker?.stop()
		await removeCrashedRuntimes(startedStages)
	} finally {
		await Promise.all([openAI?.close(), custom?.close()])
	}
}, 120_000)

describe("Checkfu subagent lifecycle (#2113)", () => {
	it(
		"delegates to a listed Pi subagent with shared workspace, depth bound, concurrency cap, and parent-budget accounting",
		{ tags: ["acceptance"], timeout: 180_000 },
		async () => {
			const { apiFetch, apiJson, createResource, listAllEvents, waitForSession } = helpers()
			const childAgent = await createResource("/v1/agents", {
				name: "worker",
				description: "Writes files inside the shared workspace.",
				harness: "pi",
				model: "gpt-4o-mini",
				system: "Follow coordinator workspace tasks.",
			})
			const coordinator = await createResource("/v1/agents", {
				name: "Subagent coordinator",
				harness: "pi",
				model: "gpt-5.4",
				subagents: {
					max_concurrent: 1,
					agents: [{ agent_id: childAgent.id }],
				},
			})
			const environment = await createResource("/v1/environments", {
				name: "Subagent environment",
			})
			const session = await createResource("/v1/sessions", {
				agent: coordinator.id,
				environment_id: environment.id,
			})
			const eventsPath = `/v1/sessions/${session.id}/events`

			const sent1 = await apiFetch(eventsPath, {
				method: "POST",
				body: { events: [userMessage(DELEGATE_PROMPT)] },
			})
			expect(sent1.status, await sent1.text()).toBe(200)
			await waitForSession(
				session.id,
				(state) => state.status === "idle" && state.turn === 1,
				90_000,
			)

			const turn1Events = await listAllEvents(session.id)
			expect(turn1Events.filter(({ type }) => type === "session.error")).toEqual([])
			expect(turn1Events.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text).toBe(
				DELEGATE_FINAL_REPLY,
			)

			const subagentUse = turn1Events.find(
				({ type, name }) => type === "agent.tool_use" && name === "subagent",
			)
			assert.ok(subagentUse?.tool_use_id, JSON.stringify(turn1Events))

			// Parent budget accounting: both coordinator and child model calls settle on the parent session.
			const receipts = await apiJson<{ readonly data: ReadonlyArray<JsonModelRequestUsage> }>(
				`/v1/sessions/${session.id}/usage/requests`,
			)
			expect(receipts.status).toBe(200)
			expect(receipts.body.data.length).toBeGreaterThanOrEqual(4)
			expect(receipts.body.data.every(({ status }) => status === "settled")).toBe(true)

			// Concurrency bound (max_concurrent = 1): second parallel call in the same response is refused.
			const sent2 = await apiFetch(eventsPath, {
				method: "POST",
				body: { events: [userMessage(CONCURRENCY_PROMPT)] },
			})
			expect(sent2.status, await sent2.text()).toBe(200)
			await waitForSession(
				session.id,
				(state) => state.status === "idle" && state.turn === 2,
				90_000,
			)
			const allEvents = await listAllEvents(session.id)
			const turn2Results = allEvents.filter(
				({ type, seq }) => type === "agent.tool_result" && seq > (turn1Events.at(-1)?.seq ?? 0),
			)
			expect(
				turn2Results.some(
					(event) =>
						event.is_error === true &&
						JSON.stringify(event.content).includes("At most 1 subagents run at once"),
				),
				JSON.stringify(turn2Results),
			).toBe(true)
			expect(allEvents.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text).toBe(
				CONCURRENCY_FINAL_REPLY,
			)
		},
	)

	it(
		"enforces inherited approvals, exactly-once confirmation, interrupt recovery, and unattended refusal",
		{ tags: ["acceptance"], timeout: 180_000 },
		async () => {
			const { apiFetch, createResource, listAllEvents, pollResourceReady, waitForSession } =
				helpers()
			const childAgent = await createResource("/v1/agents", {
				name: "worker",
				harness: "pi",
				model: "gpt-4o-mini",
			})
			const coordinator = await createResource("/v1/agents", {
				name: "Approval subagent coordinator",
				harness: "pi",
				model: "gpt-5.4",
				tools: [
					{
						type: "agent_toolset",
						configs: [{ name: "bash", permission_policy: { type: "always_ask" } }],
					},
				],
				subagents: {
					max_concurrent: 2,
					agents: [{ agent_id: childAgent.id }],
				},
			})
			const environment = await createResource("/v1/environments", {
				name: "Approval subagent env",
			})
			const session = await createResource("/v1/sessions", {
				agent: coordinator.id,
				environment_id: environment.id,
			})
			const eventsPath = `/v1/sessions/${session.id}/events`

			const sent = await apiFetch(eventsPath, {
				method: "POST",
				body: { events: [userMessage(APPROVAL_PROMPT)] },
			})
			expect(sent.status, await sent.text()).toBe(200)

			const lastIdle = async () =>
				(await listAllEvents(session.id)).findLast(({ type }) => type === "session.status_idle")
			await expect
				.poll(async () => (await lastIdle())?.stop_reason?.type, { timeout: 60_000 })
				.toBe("requires_action")
			const pause = await lastIdle()
			const parkedEvents = await listAllEvents(session.id)
			const pendingBash = parkedEvents.find(
				({ type, name }) =>
					(type === "agent.mcp_tool_use" || type === "agent.tool_use") && name === "bash",
			)
			assert.ok(pendingBash?.tool_use_id && pause !== undefined, JSON.stringify(parkedEvents))
			expect(pendingBash.subagent_id, JSON.stringify(pendingBash)).toBeTruthy()

			const confirm = () =>
				apiFetch(eventsPath, {
					method: "POST",
					body: {
						events: [
							{
								type: "user.tool_confirmation",
								tool_use_id: pendingBash.tool_use_id,
								result: "allow",
							},
						],
					},
				})
			const confirmed = await confirm()
			expect(confirmed.status, await confirmed.text()).toBe(200)
			await waitForSession(
				session.id,
				(state) => state.status === "idle" && state.turn === 1,
				90_000,
			)

			const settledEvents = await listAllEvents(session.id)
			expect(
				settledEvents.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text,
			).toBe(APPROVAL_FINAL_REPLY)
			const duplicate = await confirm()
			expect(duplicate.status).toBe(409)

			// Interrupt an active subagent turn and verify follow-up turn works cleanly.
			childHoldReached = false
			const sentInterruptTurn = await apiFetch(eventsPath, {
				method: "POST",
				body: { events: [userMessage(INTERRUPT_PROMPT)] },
			})
			expect(sentInterruptTurn.status, await sentInterruptTurn.text()).toBe(200)
			await expect.poll(() => childHoldReached, { timeout: 45_000 }).toBe(true)
			const interrupted = await apiFetch(eventsPath, {
				method: "POST",
				body: { events: [{ type: "user.interrupt" }] },
			})
			expect(interrupted.status, await interrupted.text()).toBe(200)
			releaseHold?.()
			await waitForSession(session.id, (state) => state.status === "idle", 60_000)

			const followup = await apiFetch(eventsPath, {
				method: "POST",
				body: { events: [userMessage(INTERRUPT_FOLLOWUP_PROMPT)] },
			})
			expect(followup.status, await followup.text()).toBe(200)
			await expect
				.poll(
					async () =>
						(await listAllEvents(session.id)).findLast(({ type }) => type === "agent.message")
							?.content?.[0]?.text,
					{ timeout: 60_000 },
				)
				.toBe(INTERRUPT_FOLLOWUP_REPLY)

			// Unattended automation run refuses subagent approval-gated tools cleanly.
			const automation = await createResource("/v1/automations", {
				name: "Unattended subagent refusal",
				agent: { type: "agent", id: coordinator.id, version: 1 },
				environment_id: environment.id,
				custom_tools: "refuse",
				schedule: { type: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
				initial_events: [userMessage(UNATTENDED_PROMPT)],
			})
			await pollResourceReady(`/v1/automations/${automation.id}`)
			const runRes = await apiFetch(`/v1/automations/${automation.id}/run`, {
				method: "POST",
				headers: { "idempotency-key": `unattended-subagent-${automation.id}` },
			})
			expect(runRes.status, await runRes.clone().text()).toBe(201)
			const run = (await runRes.json()) as {
				readonly run: number
				readonly session_id: string | null
			}
			const started = await pollResourceReady<{ readonly session_id: string | null }>(
				`/v1/automations/${automation.id}/runs/${run.run}`,
				(row) => typeof row.session_id === "string",
			)
			assert.ok(started.session_id)
			await waitForSession(
				started.session_id,
				(state) => state.status === "idle" && state.turn === 1,
				90_000,
			)
			const unattendedEvents = await listAllEvents(started.session_id)
			expect(
				unattendedEvents.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text,
			).toBe(UNATTENDED_FINAL_REPLY)
		},
	)

	it(
		"keeps subagent save and runtime-switch guards explicit on every unsupported harness",
		{ tags: ["acceptance"], timeout: 90_000 },
		async () => {
			const { apiFetch, createResource } = helpers()
			const childAgent = await createResource("/v1/agents", {
				name: "worker",
				harness: "pi",
				model: "gpt-4o-mini",
			})
			const guardModels = {
				codex: "gpt-5.4",
				deepseek: "deepseek-flash",
				opencode: "anthropic/claude-sonnet-4-6",
				"claude-code": "anthropic/claude-sonnet-4-6",
				antigravity: "openrouter/deepseek/deepseek-v4.1-flash",
				"grok-build": "openrouter/deepseek/deepseek-v4.1-flash",
				custom: "research-v1",
			} satisfies Record<Exclude<AgentHarness, "pi">, string>
			const unsupportedHarnesses = AGENT_HARNESSES.filter(
				(harness): harness is Exclude<AgentHarness, "pi"> => harness !== "pi",
			)
			for (const harness of unsupportedHarnesses) {
				const refused = await apiFetch("/v1/agents", {
					method: "POST",
					body: {
						name: `Unsupported subagent ${harness}`,
						harness,
						model: guardModels[harness],
						subagents: {
							max_concurrent: 1,
							agents: [{ agent_id: childAgent.id }],
						},
					},
				})
				expect(refused.status, `Expected 400 on ${harness}`).toBe(400)
				expect(await refused.text()).toContain("Subagents run only on the pi harness.")
			}

			const piCoordinator = await createResource("/v1/agents", {
				name: "Runtime switch guard coordinator",
				harness: "pi",
				model: "gpt-5.4",
				subagents: {
					max_concurrent: 1,
					agents: [{ agent_id: childAgent.id }],
				},
			})
			const environment = await createResource("/v1/environments", {
				name: "Runtime switch guard env",
			})
			const session = await createResource("/v1/sessions", {
				agent: piCoordinator.id,
				environment_id: environment.id,
			})
			const switched = await apiFetch(`/v1/sessions/${session.id}/runtime`, {
				method: "POST",
				body: { harness: "claude-code", model: "anthropic/claude-sonnet-4-6" },
			})
			expect(switched.status).toBe(409)
			expect(await switched.text()).toContain(
				"This Session uses subagents, which require the Pi harness.",
			)
		},
	)
})
