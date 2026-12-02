import type { Checkfu } from "@checkfu/sdk"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { FileId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { expect } from "vitest"

export const originalRuntime = { harness: "pi", model: "gpt-4o-mini" } as const
export const alternateRuntime = { harness: "deepseek", model: "deepseek-flash" } as const
export const incompatibleRuntime = { ...alternateRuntime, model: originalRuntime.model }
export const remainingRuntimes = [
	{ harness: "opencode", model: "anthropic/claude-sonnet-5-5" },
	{ harness: "custom", model: "reading-room-v1" },
	{ harness: "codex", model: "gpt-5.4" },
	{ harness: "claude-code", model: "anthropic/claude-sonnet-4-6" },
	{ harness: "antigravity", model: "openrouter/deepseek/deepseek-v4.1-flash" },
	{ harness: "grok-build", model: "openrouter/deepseek/deepseek-v4.1-flash" },
	originalRuntime,
] as const
type Runtime = typeof alternateRuntime | (typeof remainingRuntimes)[number]
const source = new TextEncoder().encode("River Maps\nThe Lantern Archive\n")
export const runtimeTask = "Keep the reading list titles exactly as written."
const messages = { types: ["user.message", "agent.message"], order: "asc" } as const

export const runtimeSelectionJourney = async (
	owner: Checkfu,
	connection: { baseUrl: string; apiKey: string; fetch?: typeof fetch },
) => {
	expect(new Set([alternateRuntime, ...remainingRuntimes].map(({ harness }) => harness))).toEqual(
		new Set(AGENT_HARNESSES),
	)
	const agent = await owner.waitForPending(
		await owner.agents.create({
			...originalRuntime,
			name: "Reading list helper",
			replies_only: true,
		}),
	)
	const environment = await owner.waitForPending(
		await owner.environments.create({ name: "Reading list workspace" }),
	)
	// The in-process transport has no HTTP socket to attach a body length.
	const uploaded = await (connection.fetch ?? fetch)(
		new Request(connection.baseUrl + "/v1/files?filename=reading.txt", {
			method: "POST",
			headers: {
				authorization: `Bearer ${connection.apiKey}`,
				"content-length": String(source.byteLength),
			},
			body: source,
		}),
	)
	expect(uploaded.status).toBe(201)
	const file = Schema.decodeUnknownSync(Schema.Struct({ id: FileId }))(await uploaded.json())
	const session = await owner.waitForPending(
		await owner.sessions.create({
			agent: { type: "agent", id: agent.id, version: agent.version },
			environment_id: environment.id,
			resources: [{ type: "file", file_id: file.id, mount_path: "reading.txt" }],
		}),
	)
	expect(session.resources).toMatchObject([{ type: "file", file_id: file.id }])
	const readMessages = async () => (await owner.sessions.events.list(session.id, messages)).data
	await owner.sessions.events.send(session.id, {
		events: [{ type: "user.message", content: [{ type: "text", text: runtimeTask }] }],
	})
	await expect
		.poll(
			async () => {
				const stored = await owner.sessions.retrieve(session.id)
				return { status: stored.status, turn: stored.turn, messages: (await readMessages()).length }
			},
			{ timeout: 15_000 },
		)
		.toEqual({ status: "idle", turn: 1, messages: 2 })
	const transcript = await readMessages()
	expect(transcript.map(({ type }) => type)).toEqual(["user.message", "agent.message"])
	const revised = await owner.waitForPending(
		await owner.agents.update(agent.id, {
			version: agent.version,
			system: "Use the new instructions in future Sessions.",
			replies_only: false,
		}),
	)
	expect(revised.version).toBe(agent.version + 1)
	expect(revised.replies_only).toBe(false)

	const switched = (runtime: Runtime, generation: number) => ({
		id: session.id,
		runtime: { harness: runtime.harness, model: { id: runtime.model }, generation },
		agent: {
			id: agent.id,
			version: agent.version,
			harness: originalRuntime.harness,
			model: { id: originalRuntime.model },
			system: agent.system,
		},
		environment_id: environment.id,
		resources: session.resources,
		status: "idle",
		turn: 1,
	})
	const persisted = async (runtime: Runtime, generation: number) => {
		const read = await owner.sessions.retrieve(session.id)
		expect(read).toMatchObject(switched(runtime, generation))
		expect((await owner.agents.retrieve(agent.id, { version: agent.version })).replies_only).toBe(
			true,
		)
		expect(read.resources).toEqual(session.resources)
		expect(await readMessages()).toEqual(transcript)
		expect(await owner.files.content(file.id)).toEqual(source)
	}
	return { id: session.id, switched, persisted }
}
