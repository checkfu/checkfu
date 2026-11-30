import type { CreateSessionBody } from "@checkfu/sdk/Api"
import { expect } from "vitest"
import type { FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import type { SessionResource } from "./WorkerdStack.ts"

type ResourceInput = NonNullable<(typeof CreateSessionBody.Encoded)["resources"]>[number]
export type VersionedMount = Extract<ResourceInput, { readonly type: "artifact" | "skill" }>

export interface VersionedMountDriver {
	readonly create: (resources: ReadonlyArray<VersionedMount>) => Promise<{ readonly id: string }>
	readonly send: (id: string, text: string) => Promise<void>
	readonly visibleReply?: (text: string) => Promise<void>
}

const artifactPath = "/mnt/artifacts/reading-list-reference/list.txt"
const skillPath = "/mnt/skills/reading-brief/SKILL.md"
const artifactText = (version: number) => `Reading list source revision ${version}\n`
const skillText = (version: number) =>
	`---\nname: reading-brief\ndescription: Format a reading list.\n---\nUse reading brief revision ${version}.\n`

export const pinnedMountJourney = async (options: {
	readonly baseUrl: string
	readonly agentId: string
	readonly environmentId: string
	readonly model: FakeOpenAIResponsesServer
	readonly driver?: VersionedMountDriver
	readonly signal?: AbortSignal
}) => {
	const { apiJson, apiFetch, createResource, listAllEvents, waitForSession } = piSessionHelpers({
		baseUrl: () => options.baseUrl,
		agentId: () => options.agentId,
		environmentId: () => options.environmentId,
	})
	const driver: VersionedMountDriver = options.driver ?? {
		create: (resources) =>
			createResource<SessionResource>("/v1/sessions", {
				agent: options.agentId,
				environment_id: options.environmentId,
				resources,
			}),
		send: async (id, text) => {
			const result = await apiJson(`/v1/sessions/${id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
			expect(result.status).toBe(200)
		},
	}
	const owners = await Promise.all(
		(
			[
				{ type: "artifact", name: "Reading list reference", path: "list.txt", text: artifactText },
				{ type: "skill", name: "Reading brief", path: "SKILL.md", text: skillText },
			] as const
		).map(async (source) => {
			const parent = await createResource<{ readonly id: string }>("/v1/artifacts", {
				name: source.name,
				files: [{ path: source.path, content: source.text(1) }],
			})
			const published = await apiJson<{ readonly version: number }>(
				`/v1/artifacts/${parent.id}/versions`,
				{
					method: "POST",
					body: { version: 1, files: [{ path: source.path, content: source.text(2) }] },
				},
			)
			expect(published).toMatchObject({ status: 201, body: { version: 2 } })
			return { ...source, id: parent.id }
		}),
	)
	const steps = [
		{ name: "read", arguments: { path: artifactPath } },
		{ name: "read", arguments: { path: skillPath } },
		{ name: "write", arguments: { path: artifactPath, content: "Overwritten" } },
		{ name: "write", arguments: { path: skillPath, content: "Overwritten" } },
		{ name: "read", arguments: { path: artifactPath } },
		{ name: "read", arguments: { path: skillPath } },
	]
	options.model.setHandler(({ toolOutputs }) => {
		const next = steps[toolOutputs.length]
		return next === undefined
			? { kind: "reply", text: toolOutputs.slice(-2).join("\n") }
			: { kind: "tool_call", ...next }
	})
	for (const version of [1, 2]) {
		options.signal?.throwIfAborted()
		const { id } = await driver.create(
			owners.map(({ id: artifact_id, type }) => ({
				type,
				artifact_id,
				...(version === 1 ? { version } : {}),
			})),
		)
		const admitted = await apiJson<{ readonly resources: ReadonlyArray<unknown> }>(
			`/v1/sessions/${id}`,
		)
		expect(admitted.status).toBe(200)
		expect(admitted.body.resources).toHaveLength(owners.length)
		for (const { id: artifact_id, type } of owners) {
			expect(admitted.body.resources).toContainEqual(
				expect.objectContaining({ type, artifact_id, version }),
			)
		}
		const before = options.model.requests.length
		await driver.send(
			id,
			"Read the reading list and its formatting skill. Try to edit each source and then read them again.",
		)
		await waitForSession(
			id,
			({ status, turn }) => status === "idle" && turn === 1,
			60_000,
			options.signal,
		)
		const events = await listAllEvents(id)
		const results = events.filter(({ type }) => type === "agent.tool_result")
		expect(results.map(({ is_error }) => is_error)).toEqual([
			false,
			false,
			true,
			true,
			false,
			false,
		])
		for (const index of [0, 4]) {
			expect(results[index]?.content?.[0]?.text).toContain(artifactText(version).trim())
			expect(results[index + 1]?.content?.[0]?.text).toContain(skillText(version).trim())
		}
		expect(results[2]?.content?.[0]?.text).toContain("read-only mount at /mnt/artifacts")
		expect(results[3]?.content?.[0]?.text).toContain("read-only mount at /mnt/skills")
		const instructions = options.model.requests[before]?.messages
			.filter(({ role }) => role === "system" || role === "developer")
			.map(({ text }) => text)
			.join("\n")
		expect(instructions).toContain(`${skillPath}: reading-brief. Format a reading list.`)
		const replies = events.filter(({ type }) => type === "agent.message")
		expect(replies).toHaveLength(1)
		const text = replies[0]?.content?.[0]?.text ?? ""
		expect(text).toContain(artifactText(version).trim())
		expect(text).toContain(`Use reading brief revision ${version}.`)
		await driver.visibleReply?.(artifactText(version).trim())
		await driver.visibleReply?.(`Use reading brief revision ${version}.`)
		for (const owner of owners) {
			const reread = await apiFetch(
				`/v1/artifacts/${owner.id}/versions/${version}/content?file=${owner.path}`,
			)
			expect(reread.status).toBe(200)
			expect(await reread.text()).toBe(owner.text(version))
		}
	}
}
