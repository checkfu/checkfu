import type { SessionResource } from "@checkfu/sdk/Api"
import { expect, it } from "vitest"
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
