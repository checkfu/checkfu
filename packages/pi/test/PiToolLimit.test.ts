import { defineExtension, defineTool } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { toolLimitMessage } from "../src/Harness/ToolLimit.ts"
import { actionsExtension } from "../src/Pi/PiActions.ts"
import { runPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { endAtLimitExtension, repeatedCallsExtension } from "../src/Pi/PiRepeatedCalls.ts"
import { MAX_TOOL_CALLS_PER_TURN } from "../src/Protocol/SessionFields.ts"
import { turnCalls } from "../src/Protocol/ToolEventBounds.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const setUp = async (steps: number | ReadonlyArray<string>, perRound: number, limit?: number) => {
	const callsWanted = typeof steps === "number" ? steps : steps.length
	let repeated: string | undefined
	let made = 0
	let requests = 0
	let ran = 0
	let reached = false
	const contexts: Array<string> = []
	const models = makeScriptedPiModels(async (model, context) => {
		requests++
		contexts.push(JSON.stringify(context.messages))
		if (made >= callsWanted) {
			return makeAssistantReply(model, null, "All done.", 1, 1)
		}
		const round = Array.from({ length: Math.min(perRound, callsWanted - made) }, () => ({
			id: `tc_${++made}`,
			name: "step",
			arguments: { n: typeof steps === "number" ? made : 1 },
		}))
		const reply = makeAssistantReply(model, null, "", 1, 1)
		return {
			...reply,
			stopReason: "toolUse",
			content: round.map((call) => ({ type: "toolCall" as const, ...call })),
		}
	})
	const registry = createCheckfuRegistry()
	registry.install(
		defineExtension({
			name: "test.step",
			tools: [
				defineTool({
					name: "step",
					description: "Do one step",
					parameters: { type: "object", properties: { n: { type: "number" } } },
					callers: ["model"],
					replay: "safe",
					execute: async () => {
						ran++
						return {
							output: [
								{
									type: "text",
									text:
										typeof steps === "number" ? "stepped" : (steps[ran - 1] ?? "unexpected poll"),
								},
							],
						}
					},
				}),
			],
		}),
	)
	const calls = turnCalls(limit)
	if (typeof steps !== "number") {
		registry.install(
			repeatedCallsExtension({
				limit: () => 3,
				operationId: () => "op:1",
				reached: (id) => {
					repeated = id
				},
			}),
		)
	}
	registry.install(endAtLimitExtension(() => reached || repeated !== undefined))
	registry.install(
		actionsExtension(
			() => undefined,
			calls,
			() => false,
			() => undefined,
			() => {
				reached = true
			},
		),
	)
	const backend = await createInMemoryPiDurableBackend(models, 1, registry, () => true, {
		model: (provider, modelId) => models.getModel(provider, modelId),
		turnCalls: () => calls,
	})
	const turn = (number: number, text: string) =>
		Effect.runPromise(
			runPiDurableTurn(
				{
					...backend,
					toolLimitReached: () => reached && number === 1,
					repeatedCallsReached: (id) => id === repeated,
				},
				{
					operationId: `op:${number}`,
					unpublishedOperationIds: [],
					turn: number,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text,
				},
			),
		)
	return { turn, contexts, counts: () => ({ requests, ran }), close: () => backend.close() }
}

it(
	"answers a turn that makes as many tool calls as the limit allows",
	{ timeout: 60_000 },
	async () => {
		const session = await setUp(MAX_TOOL_CALLS_PER_TURN, 1)
		try {
			expect(await session.turn(1, "Work.")).toMatchObject({
				ok: true,
				reply: { text: "All done.", stop_reason: { type: "end_turn" } },
			})
			expect(session.counts().ran).toBe(MAX_TOOL_CALLS_PER_TURN)
		} finally {
			await session.close()
		}
	},
)

it.each([1, 7])(
	"stops a turn at the limit without another model request, and the next message continues it (%i calls a round)",
	{ timeout: 60_000 },
	async (perRound) => {
		const session = await setUp(MAX_TOOL_CALLS_PER_TURN + 20, perRound)
		try {
			const outcome = await session.turn(1, "Work until told to stop.")
			expect(outcome).toMatchObject({
				ok: true,
				reply: {
					text: toolLimitMessage(MAX_TOOL_CALLS_PER_TURN),
					stop_reason: { type: "tool_limit" },
				},
			})
			const { ran, requests } = session.counts()
			expect(ran).toBe(MAX_TOOL_CALLS_PER_TURN)
			expect(requests).toBe(Math.floor(MAX_TOOL_CALLS_PER_TURN / perRound) + 1)

			await session.turn(2, "Go on.")
			const next = session.contexts[requests]
			expect(next).toContain("Work until told to stop.")
			expect(next).toContain(`"tc_${MAX_TOOL_CALLS_PER_TURN}"`)
		} finally {
			await session.close()
		}
	},
)

it.each([3, MAX_TOOL_CALLS_PER_TURN + 100])(
	"stops a turn at the agent's own limit and names it (%i)",
	{ timeout: 60_000 },
	async (limit) => {
		const session = await setUp(limit + 20, 1, limit)
		try {
			const outcome = await session.turn(1, "Work until told to stop.")
			expect(outcome).toMatchObject({
				ok: true,
				reply: {
					text: expect.stringContaining(`limit of ${limit} tool calls`),
					stop_reason: { type: "tool_limit" },
				},
			})
			expect(session.counts().ran).toBe(limit)
			if (!outcome.ok) {
				throw new Error("the turn failed")
			}
			expect(outcome.tool_events?.filter((event) => event.type === "tool_result")).toHaveLength(
				limit,
			)
		} finally {
			await session.close()
		}
	},
)

it.each([
	{
		results: ["queued", "queued", "running", "running", "finished"],
		stop: "end_turn",
		ran: 5,
		requests: 6,
	},
	{
		results: ["queued", "running", "running", "running", "finished"],
		stop: "refusal",
		ran: 4,
		requests: 4,
	},
])(
	"counts consecutive equal results when polling with the same arguments ($stop)",
	async ({ results, stop, ran, requests }) => {
		const session = await setUp(results, 1)
		try {
			expect(await session.turn(1, "Poll until finished.")).toMatchObject({
				ok: true,
				reply: { stop_reason: { type: stop } },
			})
			expect(session.counts()).toEqual({ ran, requests })
		} finally {
			await session.close()
		}
	},
)
