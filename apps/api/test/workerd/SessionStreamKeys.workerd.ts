import { Checkfu } from "@checkfu/sdk"
import { afterAll, beforeAll, expect, it } from "vitest"
import { startPiSessionStack } from "./PiSessionStack.ts"
import { TEST_MODEL } from "./TestModel.ts"
import { TEST_API_KEY, userMessage } from "./WorkerdStack.ts"

let stack: Awaited<ReturnType<typeof startPiSessionStack>> | undefined

beforeAll(async () => {
	stack = await startPiSessionStack({ waitForApply: true })
}, 660_000)

afterAll(async () => {
	try {
		await stack?.worker.stop()
	} finally {
		await Promise.all([stack?.fakeOpenAI.close(), stack?.fakeGitHub.close()])
	}
}, 120_000)

it.for(["is archived", "expires"] as const)(
	"ends an open event stream when its API key %s, and leaves a stream with another key open",
	{ tags: ["acceptance"], timeout: 120_000 },
	async (ending, { signal }) => {
		if (stack === undefined) {
			throw new Error("The stack did not start.")
		}
		const { fakeOpenAI, worker, environmentId } = stack
		fakeOpenAI.setHandler(() => ({ kind: "reply", text: "Done." }))
		const client = new Checkfu({ baseURL: worker.baseUrl, apiKey: TEST_API_KEY })
		try {
			const agent = await client.agents.create({ name: `Key ${ending}`, model: TEST_MODEL })
			const session = await client.sessions.create({
				agent: agent.id,
				environment_id: environmentId,
			})
			// Opened first, so it would reach the longest time a stream may stay open first.
			const other = await client.sessions.events.stream(session.id, {}, { signal })
			const key = await client.apiKeys.create({
				name: ending,
				...(ending === "expires"
					? { expires_at: new Date(Date.now() + 10_000).toISOString() }
					: {}),
			})
			const response = await fetch(`${worker.baseUrl}/v1/sessions/${session.id}/events/stream`, {
				headers: { authorization: `Bearer ${key.secret}` },
				signal,
			})
			expect(response.status).toBe(200)
			const ended = response.text()
			if (ending === "is archived") {
				await client.apiKeys.archive(key.id)
			}
			await ended

			await client.sessions.events.send(session.id, { events: [userMessage("Reply.")] })
			for await (const event of other) {
				if (event.type === "session.status_idle") {
					expect(event.stop_reason.type).toBe("end_turn")
					return
				}
			}
			throw new Error("The stream with the other key ended too.")
		} finally {
			await client.close()
		}
	},
)
