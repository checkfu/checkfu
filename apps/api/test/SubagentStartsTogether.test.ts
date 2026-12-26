import { setTimeout } from "node:timers/promises"
import { expect, it, vi } from "vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { sessionSubagent } from "../src/Session/SessionSubagents.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeWorkspaceHarness } from "./SessionWorkspaceHarness.ts"

vi.mock("@cloudflare/computer", async () => ({
	Workspace: (await import("./SessionWorkspaceHarness.ts")).SqliteMockWorkspace,
	PASSTHROUGH_WALK_LIMIT: 1000,
}))

const PARENT = "sess_parentofmany"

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
	const harness = makeWorkspaceHarness(PARENT, {
		api: {
			artifactMounts: async () => [],
			memoryMounts: async () => [],
			newWorkPaused: async () => false,
			reportMachineTime: async () => undefined,
			sessionSubagent: (...args: Parameters<typeof sessionSubagent>) =>
				Effect.runPromise(sessionSubagent(...args).pipe(Effect.provide(services))),
		},
	})
	try {
		const workspace = await harness.boot()
		const answers = await Promise.all(
			[1, 2, 3, 4].map((taskId) =>
				Effect.runPromise(
					workspace.runTool(
						{ id: `call_${taskId}`, name: "subagent_start", arguments: { task: "Count." } },
						{ turn: 1 },
						taskId,
					),
				),
			),
		)
		return {
			running: running.size,
			recorded: store.listSubagentSessions().length,
			refused: answers.filter(({ isError }) => isError).map(({ content }) => content),
		}
	} finally {
		harness[Symbol.dispose]()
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
