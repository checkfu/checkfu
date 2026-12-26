import { setTimeout } from "node:timers/promises"
import { expect, it, vi } from "vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { sessionSubagent } from "../src/Session/SessionSubagents.ts"
import type { SubagentReply } from "../src/Session/SessionSubagents.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeWorkspaceHarness } from "./SessionWorkspaceHarness.ts"

vi.mock("@cloudflare/computer", async () => ({
	Workspace: (await import("./SessionWorkspaceHarness.ts")).SqliteMockWorkspace,
	PASSTHROUGH_WALK_LIMIT: 1000,
}))

const PARENT = "sess_parentofmany"

const TURN = { turn: 1 }

/** The parent's real workspace object, whose subagent calls `ask` answers. */
const workspaceAsking = async (
	ask: (...args: Parameters<typeof sessionSubagent>) => Promise<SubagentReply>,
) => {
	const harness = makeWorkspaceHarness(PARENT, {
		api: {
			artifactMounts: async () => [],
			memoryMounts: async () => [],
			newWorkPaused: async () => false,
			reportMachineTime: async () => undefined,
			sessionSubagent: ask,
		},
	})
	const workspace = await harness.boot()
	return {
		start: (taskId: number) =>
			Effect.runPromise(
				workspace.runTool(
					{ id: `call_${taskId}`, name: "subagent_start", arguments: { task: "Count." } },
					TURN,
					taskId,
				),
			),
		stop: (taskId: number) => Effect.runPromise(workspace.stopTask(TURN, taskId)),
		[Symbol.dispose]: () => harness[Symbol.dispose](),
	}
}

/** Four `subagent_start` calls at once, as an answer with four calls or a script's `Promise.all` makes them. */
const startFour = async (maxConcurrent: number, before: number) => {
	const memory = makeSessionClientMemory()
	const store = memory.storeFor(PARENT)
	store.initSession({
		sessionId: PARENT,
		tenantId: "default",
		agentId: "agnt_1",
		agentVersion: 1,
		environmentId: "env_1",
		harness: "pi",
		model: "openrouter/test",
	})
	store.applyAction({ type: "start_turn", runId: "run_1" })
	for (let index = 0; index < before; index++) {
		store.recordSubagentSession(`sess_earlier${index}`, 1)
	}
	const running = new Set<string>()
	const services = Layer.mergeAll(
		Layer.succeed(TenantClient, {
			forTenant: () => ({
				getAgentVersionV2: () =>
					Effect.succeed({ subagents: JSON.stringify({ max_concurrent: maxConcurrent }) }),
			}),
		} as never),
		Layer.succeed(SessionClient, memory.service),
		Layer.mock(SessionRunner, {
			getSession: (id) =>
				Effect.succeed(running.has(id) ? ({ status: "running", turn: 1 } as never) : null),
			openSession: () => Effect.promise(() => setTimeout(5)) as never,
			sendUserMessage: ({ session_id }) => {
				running.add(session_id)
				return Effect.succeed({ status: "ok" }) as never
			},
		}),
		Layer.mock(RepoClient, { forLineage: () => ({}) as never }),
	)
	try {
		using workspace = await workspaceAsking((...args) =>
			Effect.runPromise(sessionSubagent(...args).pipe(Effect.provide(services))),
		)
		const answers = await Promise.all([1, 2, 3, 4].map(workspace.start))
		return {
			running: running.size,
			recorded: store.listSubagentSessions().length,
			refused: answers.filter(({ isError }) => isError).map(({ content }) => content),
		}
	} finally {
		memory.close()
	}
}

it("starts one of four subagents asked for at once when one may run", async () => {
	const { running, recorded, refused } = await startFour(1, 0)
	expect({ running, recorded }).toEqual({ running: 1, recorded: 1 })
	expect(refused).toHaveLength(3)
	expect(JSON.stringify(refused[0])).toContain("At most 1 subagents run at once")
})

it("starts all four when they may run beside each other", async () => {
	expect(await startFour(4, 0)).toEqual({ running: 4, recorded: 4, refused: [] })
})

it("does not pass 64 subagents of one session with four asked for at once", async () => {
	const { running, recorded, refused } = await startFour(4, 62)
	expect({ running, recorded }).toEqual({ running: 2, recorded: 64 })
	expect(JSON.stringify(refused)).toContain("A session starts at most 64 subagents.")
})

it("sends no start that was stopped while it waited, and lets a later one through", async () => {
	const asked: Array<number> = []
	const first = Promise.withResolvers<void>()
	using workspace = await workspaceAsking((_session, _turn, taskId) => {
		asked.push(taskId)
		first.resolve()
		return taskId === 1
			? Promise.withResolvers<never>().promise
			: Promise.resolve({ text: "Started.", is_error: false })
	})
	const starts = Promise.allSettled([1, 2, 3].map(workspace.start))
	await first.promise
	await setTimeout(20)
	await Promise.all([1, 2, 3].map(workspace.stop))
	await starts
	expect(asked).toEqual([1])
	expect(await workspace.start(4)).toMatchObject({ isError: false })
	expect(asked).toEqual([1, 4])
})

it("lets the next start through after one that failed", async () => {
	using workspace = await workspaceAsking((_session, _turn, taskId) =>
		taskId === 1
			? Promise.reject(new Error("The API could not be reached."))
			: Promise.resolve({ text: "Started.", is_error: false }),
	)
	const answers = await Promise.all([1, 2].map(workspace.start))
	expect(answers.map(({ isError }) => isError)).toEqual([true, false])
})
