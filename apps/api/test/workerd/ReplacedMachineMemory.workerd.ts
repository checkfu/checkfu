import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"
import { docker } from "./ContainerSandbox.ts"
import type { FakeOpenAIAction } from "./FakeOpenAIResponsesServer.ts"
import {
	PI_WORKER_STARTUP_TIMEOUT_MS,
	piSessionHelpers,
	startPiSessionStack,
} from "./PiSessionStack.ts"
import type { SessionResource } from "./WorkerdStack.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

const NOTES = "/mnt/memory/journal"
const WRITE = "Write the first entry."
const CONTINUE = "Read the journal, then replace the seed with a second entry."

const bash = (command: string): FakeOpenAIAction => ({
	kind: "tool_call",
	name: "bash",
	arguments: { command },
})

/** The running containers in which a command of the test left `mark`. */
const machinesWith = async (mark: string): Promise<ReadonlyArray<string>> => {
	const listed = await docker(["ps", "--quiet", "--filter", "label=alchemy.runtime"])
	const found = await Promise.all(
		listed.stdout
			.toString("utf8")
			.split("\n")
			.filter((id) => id !== "")
			.map(async (id) =>
				(await docker(["exec", id, "test", "-e", mark])).exitCode === 0 ? [id] : [],
			),
	)
	return found.flat()
}

it(
	"mounts the memory saved before a session's machine was lost, and saves what the next machine changes",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 480_000 },
	async () => {
		const { fakeOpenAI, fakeGitHub, worker: first, ...ids } = await startPiSessionStack()
		let worker = first
		try {
			const { apiJson, createResource, waitForSession, storedMemories, replyAfterTurn } =
				piSessionHelpers({
					baseUrl: () => worker.baseUrl,
					agentId: () => ids.agentId,
					environmentId: () => ids.environmentId,
				})
			const store = await createResource<{ readonly id: string }>("/v1/memory_stores", {
				name: "Journal",
			})
			const seeded = await apiJson(`/v1/memory_stores/${store.id}/memories`, {
				method: "POST",
				body: { path: "/seed.md", content: "Seeded.\n" },
			})
			expect(seeded.status).toBe(201)
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: ids.agentId,
				environment_id: ids.environmentId,
				resources: [{ type: "memory_store", memory_store_id: store.id }],
			})

			const mark = `/tmp/${randomUUID()}`
			fakeOpenAI.setHandler(({ lastUserText, toolOutputs }) => {
				if (lastUserText === WRITE) {
					return toolOutputs.length === 0
						? bash(`touch ${mark} && echo 'Written before.' > ${NOTES}/before.md`)
						: { kind: "hold" }
				}
				if (lastUserText !== CONTINUE) {
					return { kind: "reply", text: "unexpected" }
				}
				// The first command on the new machine is told of the loss instead of being run.
				return toolOutputs.length === 3 || toolOutputs.at(-1)?.includes("Written before.") === true
					? { kind: "reply", text: toolOutputs.join("\n") }
					: bash(
							`cat ${NOTES}/seed.md ${NOTES}/before.md && rm ${NOTES}/seed.md && echo 'Written after.' > ${NOTES}/after.md`,
						)
			})
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(WRITE)] },
			})
			expect(sent.status).toBe(200)
			await fakeOpenAI.waitForRequest(
				(request) => request.lastUserText === WRITE && request.toolOutputs.length === 1,
				240_000,
			)
			const saved = { "/seed.md": "Seeded.\n", "/before.md": "Written before.\n" }
			expect(await storedMemories(store.id)).toEqual(saved)

			const machines = await machinesWith(mark)
			expect(machines).toHaveLength(1)
			const { stage } = worker
			await worker.crash()
			await docker(["rm", "--force", "--volumes", ...machines])
			expect(await machinesWith(mark)).toEqual([])
			worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, stage, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
			})
			await waitForSession(
				session.id,
				({ status, turn }) => status === "idle" && turn === 1,
				120_000,
			)

			const reply = await replyAfterTurn(session.id, CONTINUE, 2)
			expect(reply).toContain("The session's machine was replaced.")
			expect(reply).toContain("Seeded.\nWritten before.")
			expect(await storedMemories(store.id)).toEqual({
				"/before.md": "Written before.\n",
				"/after.md": "Written after.\n",
			})
		} finally {
			await worker.stop()
			await Promise.all([fakeOpenAI.close(), fakeGitHub.close()])
		}
	},
)
