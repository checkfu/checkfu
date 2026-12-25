import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { restoreWorkspace } from "../src/Workspace/WorkspaceRestore.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

interface Answer {
	readonly type?: string
	readonly id?: string
	readonly message?: string
	readonly content?: string
	readonly data?: ReadonlyArray<{
		readonly id: string
		readonly event_id: string
		readonly event_type: string
	}>
}

const text = (value: string) => new TextEncoder().encode(value)

describe("Session workspace restore", () => {
	it("saves the machine's files before it restores, and starts the next machine from the restore", async () => {
		const calls: Array<string> = []
		const steps = (over: Partial<Parameters<typeof restoreWorkspace>[0]> = {}) => ({
			saves: async () => true,
			turnWorkEnded: async () => {},
			busy: () => false,
			sleep: async (then: () => Promise<void>) => {
				calls.push("sleep")
				await then()
				calls.push("asleep")
			},
			uncommitted: () => undefined,
			restore: async () => {
				calls.push("restore")
				return { commitId: "c2", message: "restore c1", createdAt: 5 }
			},
			adopt: (commitId: string) => {
				calls.push(`adopt ${commitId}`)
			},
			record: async (commitId: string) => {
				calls.push(`record ${commitId}`)
			},
			...over,
		})
		expect(await restoreWorkspace(steps())).toEqual({
			status: "restored",
			commit: { id: "c2", message: "restore c1", created_at: 5 },
		})
		expect(calls).toEqual(["sleep", "restore", "adopt c2", "asleep", "record c2"])

		calls.length = 0
		expect(await restoreWorkspace(steps({ busy: () => true }))).toEqual({ status: "busy" })
		expect(await restoreWorkspace(steps({ saves: async () => false }))).toEqual({
			status: "unknown_commit",
		})
		expect(calls).toEqual([])
		expect(await restoreWorkspace(steps({ uncommitted: () => "no_commits" }))).toEqual({
			status: "no_commits",
		})
		expect(calls).toEqual(["sleep", "asleep"])
		calls.length = 0
		expect(await restoreWorkspace(steps({ restore: async () => null }))).toEqual({
			status: "unknown_commit",
		})
		expect(calls).toEqual(["sleep", "asleep"])

		calls.length = 0
		let saving = true
		expect(
			await restoreWorkspace(
				steps({
					turnWorkEnded: async () => {
						saving = false
					},
					busy: () => saving,
				}),
			),
		).toMatchObject({ status: "restored" })
		expect(calls).toEqual(["sleep", "restore", "adopt c2", "asleep", "record c2"])
	})

	it("restores an idle session's workspace to an earlier commit and refuses while a run is going", async () => {
		const released = Promise.withResolvers<void>()
		let hold = false
		const world = makePiDurableTestLayer(async (model) => {
			if (hold) {
				await released.promise
			}
			return makeAssistantReply(model, null, "Done.", 8, 4)
		})
		const send = (apiFetch: ApiFetch, method: "GET" | "POST", path: string, body?: unknown) =>
			Effect.gen(function* () {
				const res = yield* sendRequest(apiFetch, {
					method,
					path,
					headers: AUTH_HEADERS,
					...(body === undefined ? {} : { body }),
				})
				return {
					status: res.status,
					body: (yield* Effect.promise(() => res.json())) as Answer,
				}
			})
		const save = async (sessionId: string, message: string, content: string | null) => {
			const meta = world.sessionClient.storeFor(sessionId).getMeta()
			const repo = world.repoClient.storeFor(meta.lineageId)
			repo.ensureLineage(meta.tenantId, meta.lineageId)
			const { commit } = await repo.applyFileChanges({
				refName: meta.refName,
				author: "test",
				message,
				...(content === null
					? { writes: [], deletes: ["workspace/notes.txt"] }
					: { writes: [{ path: "workspace/notes.txt", bytes: text(content) }] }),
			})
			return commit.commitId
		}
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const other = yield* createIdleSession(apiFetch)
					const base = `/v1/sessions/${session.id}`
					const run = (wait: boolean) =>
						send(apiFetch, "POST", `${base}/runs`, {
							prompt: "Go",
							...(wait ? { wait: true, timeout_ms: 10_000 } : {}),
						})
					const hook = yield* send(apiFetch, "POST", "/v1/webhooks", {
						url: "https://hooks.example.com/workspace",
						event_types: ["workspace.checkpoint", "workspace.restored", "session.forked"],
					})
					yield* run(true)
					yield* run(true)
					const first = yield* Effect.promise(() => save(session.id, "first", "one\n"))
					const second = yield* Effect.promise(() => save(session.id, "second", "two\n"))
					const deleted = yield* Effect.promise(() => save(session.id, "deleted", null))
					const foreign = yield* Effect.promise(() => save(other.id, "foreign", "other\n"))

					const notes = send(
						apiFetch,
						"GET",
						`${base}/workspace/files/content?path=/workspace/notes.txt`,
					)
					expect((yield* notes).status).toBe(404)

					const restored = yield* send(apiFetch, "POST", `${base}/workspace/restore`, {
						commit_id: first,
					})
					expect(restored.status).toBe(200)
					expect(restored.body).toMatchObject({
						type: "session_workspace_commit",
						message: `restore ${first.slice(0, 12)}`,
					})
					expect(restored.body.id).not.toBe(first)
					const fork = yield* send(apiFetch, "POST", `${base}/fork`, {})
					expect(fork.status).toBe(201)
					const announced = (type: string) =>
						Effect.gen(function* () {
							for (let attempt = 0; attempt < 100; attempt++) {
								const deliveries = yield* send(
									apiFetch,
									"GET",
									`/v1/webhooks/${hook.body.id}/deliveries`,
								)
								const found = deliveries.body.data?.filter((d) => d.event_type === type) ?? []
								if (found.length > 0) {
									return found
								}
								yield* Effect.sleep("10 millis")
							}
							return []
						})
					expect((yield* announced("workspace.restored")).map((d) => d.event_id)).toEqual([
						`evt_workspace_restored_${session.id}_${restored.body.id}`,
					])
					expect((yield* announced("session.forked")).map((d) => d.event_id)).toEqual([
						`evt_session_forked_${fork.body.id}`,
					])
					expect((yield* announced("workspace.checkpoint")).map((d) => d.event_id)).toEqual([
						`evt_workspace_checkpoint_${session.id}_2_1`,
					])
					expect(world.workspaceCalls).toContain(`sleep ${session.id}`)
					expect((yield* notes).body.content).toBe("one\n")
					const history = yield* send(apiFetch, "GET", `${base}/workspace/commits`)
					expect(history.body.data?.map(({ id }) => id)).toEqual([
						restored.body.id,
						deleted,
						second,
						first,
					])

					for (const [commit, status] of [
						[foreign, 404],
						["0".repeat(64), 404],
					] as const) {
						expect(
							(yield* send(apiFetch, "POST", `${base}/workspace/restore`, { commit_id: commit }))
								.status,
						).toBe(status)
					}
					expect((yield* send(apiFetch, "POST", `${base}/workspace/restore`, {})).status).toBe(400)

					world.busyWorkspaces.add(session.id)
					expect(
						(yield* send(apiFetch, "POST", `${base}/workspace/restore`, { commit_id: second }))
							.status,
					).toBe(409)
					world.busyWorkspaces.delete(session.id)

					hold = true
					yield* run(false)
					expect(
						(yield* send(apiFetch, "POST", `${base}/workspace/restore`, { commit_id: second }))
							.status,
					).toBe(409)
					released.resolve()
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			released.resolve()
			await world.closeAll()
		}
	}, 30_000)
})
