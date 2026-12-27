import type { SessionResource, UpdatedSessionResource } from "@checkfu/sdk/Api"
import { beforeAll, describe, expect, it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import {
	PI_WORKER_STARTUP_TIMEOUT_MS,
	piSessionHelpers,
	startPiSessionStack,
} from "./PiSessionStack.ts"
import { OTHER_TEST_MODEL, TEST_MODEL } from "./TestModel.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

const FIRST = "The river is the Tay."
const SECOND = "Which river did I name?"
const THIRD = "And once more?"

const toolset = (...names: ReadonlyArray<string>) => [
	{
		type: "agent_toolset",
		default_config: { enabled: false },
		configs: names.map((name) => ({ name, enabled: true })),
	},
]

it(
	"keeps a session's conversation when it moves to another Agent version, across a killed Worker",
	{ tags: ["acceptance"], timeout: 900_000 },
	async ({ signal }) => {
		const stack = await startPiSessionStack({ signal })
		const { fakeOpenAI, fakeGitHub, environmentId } = stack
		let { worker } = stack
		const release = Promise.withResolvers<void>()
		try {
			const { apiJson, createResource, waitForSession, replyAfterTurn, listAllEvents } =
				piSessionHelpers({
					baseUrl: () => worker.baseUrl,
					agentId: () => "",
					environmentId: () => environmentId,
				})
			const agent = await createResource("/v1/agents", {
				name: "Rivers",
				model: TEST_MODEL,
				system: "Answer like a boatman.",
				tools: toolset("read", "write"),
			})
			const session = await createResource("/v1/sessions", {
				agent: { type: "agent", id: agent.id, version: 1 },
				environment_id: environmentId,
			})
			const updated = await apiJson<{ readonly version: number }>(`/v1/agents/${agent.id}`, {
				method: "POST",
				body: {
					model: OTHER_TEST_MODEL,
					system: "Answer like a surveyor.",
					tools: toolset("read"),
				},
			})
			expect(updated).toMatchObject({ status: 200, body: { version: 2 } })
			const moveTo = (version: number) =>
				apiJson<typeof SessionResource.Encoded>(`/v1/sessions/${session.id}`, {
					method: "POST",
					body: { agent_version: version },
				})
			const requestFor = (text: string) => {
				const request = fakeOpenAI.requests.findLast(({ lastUserText }) => lastUserText === text)
				return {
					model: request?.model,
					// A changed prompt is appended, so the last instructions are the ones in force.
					system: request?.messages.findLast(
						({ role, text }) =>
							(role === "system" || role === "developer") && text.includes("<instructions>"),
					)?.text,
					said: [...(request?.userTexts ?? []), ...(request?.assistantTexts ?? [])].join("\n"),
					writes: request?.toolNames.includes("write"),
					reads: request?.toolNames.includes("read"),
					outputs: request?.toolOutputs.join("\n"),
				}
			}

			fakeOpenAI.setHandler(async ({ lastUserText, toolOutputs }) => {
				if (lastUserText === FIRST) {
					await release.promise
				}
				if (lastUserText === SECOND && toolOutputs.length === 0) {
					return {
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/dropped.txt", content: "dropped" },
					}
				}
				return { kind: "reply", text: `Noted: ${lastUserText}` }
			})
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(FIRST)] },
			})
			expect(sent.status).toBe(200)
			await fakeOpenAI.waitForRequest(({ lastUserText }) => lastUserText === FIRST, 240_000)

			const during = await moveTo(2)
			expect(during.status).toBe(409)
			expect(JSON.stringify(during.body)).toContain(
				"cannot change its Agent version while a turn runs",
			)
			release.resolve()
			await waitForSession(session.id, ({ status, turn }) => status === "idle" && turn === 1)
			const first = requestFor(FIRST)
			expect(first).toMatchObject({
				model: TEST_MODEL,
				writes: true,
				reads: true,
			})
			expect(first.system).toContain("Answer like a boatman.")

			expect(await moveTo(2)).toMatchObject({ status: 200, body: { agent: { version: 2 } } })
			await worker.crash()
			worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, worker.stage, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				signal,
			})

			expect(await replyAfterTurn(session.id, SECOND, 2)).toBe(`Noted: ${SECOND}`)
			const second = requestFor(SECOND)
			expect(second).toMatchObject({
				model: OTHER_TEST_MODEL,
				writes: false,
				reads: true,
			})
			expect(second.outputs).toContain("Tool write is not available")
			expect(second.system).toContain("Answer like a surveyor.")
			expect(second.system).not.toContain("Answer like a boatman.")
			expect(second.said).toContain(FIRST)
			expect(second.said).toContain(`Noted: ${FIRST}`)

			expect(await moveTo(1)).toMatchObject({ status: 200, body: { agent: { version: 1 } } })
			expect(await replyAfterTurn(session.id, THIRD, 3)).toBe(`Noted: ${THIRD}`)
			const third = requestFor(THIRD)
			expect(third).toMatchObject({
				model: TEST_MODEL,
				writes: true,
			})
			expect(third.system).toContain("Answer like a boatman.")
			expect(third.said).toContain(`Noted: ${FIRST}`)
			expect(third.said).toContain(`Noted: ${SECOND}`)

			expect(
				(await listAllEvents(session.id)).filter(({ type }) => type === "session.agent_updated"),
			).toMatchObject([
				{ from_version: 1, to_version: 2 },
				{ from_version: 2, to_version: 1 },
			])
		} finally {
			release.resolve()
			const { stage } = worker
			try {
				await worker.stop()
			} finally {
				await Promise.all([
					fakeOpenAI.close(),
					fakeGitHub.close(),
					removeCrashedRuntimes(new Set([stage])),
				])
			}
		}
	},
)

type Session = typeof SessionResource.Encoded
const stores = (...ids: ReadonlyArray<string>) =>
	ids.map((memory_store_id) => ({ type: "memory_store", memory_store_id }))
const mounted = ({ resources }: Session) =>
	new Map(
		resources.map((resource) => [
			"memory_store_id" in resource ? resource.memory_store_id : undefined,
			resource.id,
		]),
	)

describe("moving a session to another Agent version", { tags: ["acceptance"] }, () => {
	let stack: Awaited<ReturnType<typeof startPiSessionStack>>
	const { apiJson, createResource, replyAfterTurn, listAllEvents, storedMemories } =
		piSessionHelpers({
			baseUrl: () => stack.worker.baseUrl,
			agentId: () => stack.agentId,
			environmentId: () => stack.environmentId,
		})
	beforeAll(async () => {
		stack = await startPiSessionStack()
		return async () => {
			try {
				await stack.worker.stop()
			} finally {
				await Promise.all([stack.fakeOpenAI.close(), stack.fakeGitHub.close()])
			}
		}
	}, PI_WORKER_STARTUP_TIMEOUT_MS + 60_000)
	const updateAgent = async (id: string, body: unknown) => {
		const update = await apiJson(`/v1/agents/${id}`, { method: "POST", body })
		expect(update.status).toBe(200)
	}
	const move = (id: string, agent_version: number) =>
		apiJson<typeof UpdatedSessionResource.Encoded>(`/v1/sessions/${id}`, {
			method: "POST",
			body: { agent_version },
		})
	const sessions = async (query: string) => {
		const result = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
			`/v1/sessions?${query}`,
		)
		expect(result.status).toBe(200)
		return result.body.data.map(({ id }) => id)
	}

	it("uses the new instructions once moved and forks and replays the earlier turn on its old version", async () => {
		const agent = await createResource("/v1/agents", {
			name: "Translator",
			model: TEST_MODEL,
			system: "Answer in French.",
		})
		const opened = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: stack.environmentId,
		})
		const path = `/v1/sessions/${opened.id}`
		const instructions = () =>
			stack.fakeOpenAI.requests
				.at(-1)
				?.messages.findLast(
					({ role, text }) =>
						(role === "system" || role === "developer") && text.includes("<instructions>"),
				)?.text
		expect(await replyAfterTurn(opened.id, "First", 1)).toBe("Echo: First")
		expect(instructions()).toContain("Answer in French.")
		expect((await move(opened.id, 2)).status).toBe(404)
		await updateAgent(agent.id, { system: "Answer in German." })
		expect((await apiJson<Session>(path)).body.agent.version).toBe(1)
		const moved = await apiJson<typeof UpdatedSessionResource.Encoded>(path, {
			method: "POST",
			body: { agent_version: 2, title: "Moved" },
		})
		expect(moved).toMatchObject({
			status: 200,
			body: { title: "Moved", agent: { id: agent.id, version: 2 }, removed_resources: [] },
		})
		const again = await move(opened.id, 2)
		expect(again).toMatchObject({ status: 200, body: { agent: { version: 2 } } })
		expect(again.body).not.toHaveProperty("removed_resources")
		expect(await replyAfterTurn(opened.id, "Second", 2)).toBe("Echo: Second")
		expect(instructions()).toContain("Answer in German.")
		expect(instructions()).not.toContain("Answer in French.")
		const moves = (await listAllEvents(opened.id)).filter(
			({ type }) => type === "session.agent_updated",
		)
		expect(moves).toEqual([expect.objectContaining({ from_version: 1, to_version: 2 })])
		const listed = (version: number) => sessions(`agent_id=${agent.id}&agent_version=${version}`)
		expect(await listed(2)).toEqual([opened.id])
		expect(await listed(1)).toEqual([])
		const early = await apiJson(`${path}/fork`, {
			method: "POST",
			body: { at_seq: (moves[0]?.seq ?? 0) - 1 },
		})
		expect(early).toMatchObject({ status: 201, body: { agent: { version: 1 } } })
		const late = await apiJson(`${path}/fork`, { method: "POST", body: {} })
		expect(late).toMatchObject({ status: 201, body: { agent: { version: 2 } } })
		const replay = await apiJson<Session>(`${path}/replay`, { method: "POST", body: { turn: 1 } })
		expect(replay.body.agent.version).toBe(1)
		expect(await move(opened.id, 1)).toMatchObject({ status: 200, body: { agent: { version: 1 } } })
		const audit = await apiJson<{
			readonly data: ReadonlyArray<{ readonly action: string; readonly resource_id: string }>
		}>("/v1/audit")
		expect(
			audit.body.data.filter(
				(record) => record.action === "session.agent_updated" && record.resource_id === opened.id,
			),
		).toHaveLength(2)
	}, 240_000)

	const using = (id: string) => sessions(`memory_store_id=${id}`)
	it("swaps the memory stores its agent brings, keeps the session's own, and leaves every memory as it was", async () => {
		const store = async (name: string) => (await createResource("/v1/memory_stores", { name })).id
		const before = await store("Before")
		const shared = await store("Shared")
		const after = await store("After")
		const own = await store("Own")
		const memories = `/v1/memory_stores/${before}/memories`
		await createResource(memories, { path: "/plan.md", content: "Ship on Friday." })
		const agent = await createResource("/v1/agents", {
			name: "Helper",
			model: TEST_MODEL,
			memory_stores: stores(before, shared),
		})
		const opened = await createResource<Session>("/v1/sessions", {
			agent: agent.id,
			environment_id: stack.environmentId,
			resources: stores(own),
		})
		const first = mounted(opened)
		expect(new Set(first.keys())).toEqual(new Set([before, shared, own]))
		await updateAgent(agent.id, { memory_stores: stores(shared, after) })
		const moved = await move(opened.id, 2)
		expect(moved.status).toBe(200)
		const removed = [
			{
				type: "memory_store",
				id: first.get(before),
				memory_store_id: before,
				access: "read_write",
				name: "Before",
			},
		]
		expect(moved.body.removed_resources).toEqual(removed)
		const update = (await listAllEvents(opened.id)).find(
			({ type }) => type === "session.agent_updated",
		)
		expect(update).toHaveProperty("removed_resources", removed)
		expect(await using(before)).toEqual([])
		for (const id of [shared, after, own]) {
			expect(await using(id)).toEqual([opened.id])
		}
		const second = mounted(moved.body)
		expect(new Set(second.keys())).toEqual(new Set([shared, after, own]))
		expect(second.get(own)).toBe(first.get(own))
		expect(second.get(shared)).toBe(first.get(shared))
		expect(
			(await apiJson<{ readonly data: ReadonlyArray<{ readonly path: string }> }>(memories)).body
				.data,
		).toEqual([expect.objectContaining({ path: "/plan.md" })])
		expect(await storedMemories(before)).toEqual({ "/plan.md": "Ship on Friday." })
		expect((await apiJson(`/v1/memory_stores/${before}/archive`, { method: "POST" })).status).toBe(
			200,
		)
		expect((await move(opened.id, 1)).status).toBe(409)
		expect(mounted((await apiJson<Session>(`/v1/sessions/${opened.id}`)).body)).toEqual(second)
	}, 30_000)

	it("names the session's own memory store when it leaves because the old Agent version lists the same one", async () => {
		const store = await createResource("/v1/memory_stores", { name: "Both" })
		const both = { type: "memory_store", memory_store_id: store.id, access: "read_only" }
		const agent = await createResource("/v1/agents", {
			name: "Memory helper",
			model: TEST_MODEL,
			memory_stores: [both],
		})
		await updateAgent(agent.id, { memory_stores: [] })
		const open = (access: string) =>
			createResource("/v1/sessions", {
				agent: { type: "agent", id: agent.id, version: 1 },
				environment_id: stack.environmentId,
				resources: [{ ...both, access }],
			})
		const same = await open("read_only")
		const other = await open("read_write")
		expect(await move(same.id, 2)).toMatchObject({
			status: 200,
			body: {
				resources: [],
				removed_resources: [{ memory_store_id: store.id, access: "read_only" }],
			},
		})
		const back = await move(same.id, 1)
		expect(back.body.resources).toMatchObject([{ memory_store_id: store.id, access: "read_only" }])
		expect(await move(other.id, 2)).toMatchObject({
			status: 200,
			body: {
				resources: [{ memory_store_id: store.id, access: "read_write" }],
				removed_resources: [],
			},
		})
	}, 30_000)
})
