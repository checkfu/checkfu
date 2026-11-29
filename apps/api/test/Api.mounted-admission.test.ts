import { OpenAutomationSession } from "@checkfu/domain/Automation/OpenAutomationSession.command"
import {
	AdmitSession,
	AdmitSessionWithMessages,
} from "@checkfu/domain/Session/AdmitSession.command"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import {
	AdmitMountedSession,
	AdmitMountedSessionDecision,
} from "@checkfu/domain/Session/AdmitMountedSession.decision"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import { FILE_MOUNT_ROOT } from "@checkfu/sdk/PathSegment"
import { MAX_SESSION_FILES } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

it("normalizes file mount paths before admission and preserves the filename default", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "ok", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: api } = yield* makeApiHandler
				const post = (path: string, body: unknown, key?: string) =>
					sendRequest(api, {
						method: "POST",
						path,
						body,
						headers: { ...AUTH_HEADERS, ...(key === undefined ? {} : { "idempotency-key": key }) },
					})
				const bodyOf = <A>(response: Response) => {
					expect(response.status).toBe(201)
					return Effect.promise(() => response.json() as Promise<A>)
				}
				const agent = yield* bodyOf<{ id: string }>(
					yield* post("/v1/agents", { name: "Agent", model: "gpt-4o-mini" }),
				)
				const environment = yield* bodyOf<{ id: string }>(
					yield* post("/v1/environments", { name: "Files" }),
				)
				const file = yield* bodyOf<{ id: string }>(
					yield* sendRequest(api, {
						method: "POST",
						path: "/v1/files?filename=input.csv",
						headers: { ...AUTH_HEADERS, "content-type": "text/plain", "content-length": "1" },
						rawBody: "x",
					}),
				)
				const session = { agent: agent.id, environment_id: environment.id }
				const mount = { type: "file", file_id: file.id }
				const create = (resource: unknown, key?: string) =>
					post("/v1/sessions", { ...session, resources: [resource] }, key)
				type Mounted = { id: string; resources: Array<{ mount_path: string }> }
				const rooted = yield* bodyOf<Mounted>(
					yield* create({ ...mount, mount_path: "/reports/input.csv" }, "rooted-mount"),
				)
				const replayed = yield* create(
					{ ...mount, mount_path: "reports/input.csv" },
					"rooted-mount",
				)
				expect(replayed.ok).toBe(true)
				expect(yield* Effect.promise(() => replayed.json())).toMatchObject({ id: rooted.id })
				expect(rooted.resources[0]?.mount_path).toBe(`${FILE_MOUNT_ROOT}/reports/input.csv`)
				const omitted = yield* bodyOf<Mounted>(yield* create(mount))
				expect(omitted.resources[0]?.mount_path).toBe(`${FILE_MOUNT_ROOT}/input.csv`)
				const byId = yield* bodyOf<Mounted>(yield* create({ ...mount, mount_path: null }))
				expect(byId.resources[0]?.mount_path).toBe(`${FILE_MOUNT_ROOT}/${file.id}`)
				for (const path of [
					"/",
					"//input.csv",
					"/../input.csv",
					"/reports/../input.csv",
					String.raw`/a\b`,
				]) {
					expect((yield* create({ ...mount, mount_path: path })).status, path).toBe(400)
				}
				const collision = yield* post("/v1/sessions", {
					...session,
					resources: [
						{ ...mount, mount_path: "/reports/input.csv" },
						{ ...mount, mount_path: "reports/input.csv" },
					],
				})
				expect(collision.status).toBe(400)
				const automation = yield* bodyOf<Mounted>(
					yield* post(
						"/v1/automations",
						{
							...session,
							name: "Read reports",
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "Read." }] },
							],
							schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
							resources: [
								{ ...mount, mount_path: "/reports/input.csv" },
								{ ...mount, mount_path: null },
							],
						},
						"rooted-automation-mount",
					),
				)
				expect(automation.resources.map(({ mount_path }) => mount_path)).toEqual([
					"reports/input.csv",
					file.id,
				])
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
})

it(
	"checks resolved mounts against their owners at commit in each initial-message mode",
	{ timeout: 30_000, tags: ["acceptance", "mounted-admission-races"] },
	async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: api } = yield* makeApiHandler
					const admission = yield* AdmitMountedSessionDecision
					const sessions = yield* Session
					let beforeCommit: Effect.Effect<unknown> = Effect.void
					let captured: AdmitMountedSession | undefined
					const capturedCommand = () => captured
					const { fetch: intercepted } = yield* makeApiHandler.pipe(
						Effect.provideService(AdmitMountedSessionDecision, {
							...admission,
							send: (command, options) => {
								captured = command
								return beforeCommit.pipe(Effect.andThen(admission.send(command, options)))
							},
						}),
					)
					const json = <A>(response: Response) =>
						Effect.promise(() => response.json() as Promise<A>)
					const create = (path: string, body: unknown) =>
						sendRequest(api, { method: "POST", path, body, headers: AUTH_HEADERS }).pipe(
							Effect.flatMap((response) => {
								expect(response.status).toBe(201)
								return json<{ id: string }>(response)
							}),
						)
					const agent = yield* create("/v1/agents", { name: "Agent", model: "gpt-4o-mini" })
					const env = yield* create("/v1/environments", { name: "Test" })
					const skill = "---\nname: example\ndescription: Example skill\n---\n# Example"
					const artifact = (name = "Example") =>
						create("/v1/artifacts", {
							name,
							files: [{ path: "SKILL.md", content: skill }],
						})
					const file = () =>
						sendRequest(api, {
							method: "POST",
							path: "/v1/files?filename=a.txt",
							headers: { ...AUTH_HEADERS, "content-type": "text/plain", "content-length": "1" },
							rawBody: "x",
						}).pipe(
							Effect.flatMap((response) => {
								expect(response.status).toBe(201)
								return json<{ id: string }>(response)
							}),
						)
					const messages = [0, 1, 2].map((length) =>
						Array.from({ length }, () => ({
							type: "user.message",
							content: [{ type: "text", text: "Read." }],
						})),
					)
					const store = (name: string) => create("/v1/memory_stores", { name })
					const memoryMount = (id: string) => ({ type: "memory_store", memory_store_id: id })
					const admit = (fetch: typeof api, body: unknown, headers = AUTH_HEADERS) =>
						sendRequest(fetch, { method: "POST", path: "/v1/sessions", body, headers })
					for (const type of ["file", "artifact", "skill"] as const) {
						for (const initial_events of messages) {
							const target = yield* type === "file" ? file() : artifact()
							const url = type === "file" ? `/v1/files/${target.id}` : `/v1/artifacts/${target.id}`
							const mount =
								type === "file"
									? { type, file_id: target.id }
									: { type, artifact_id: target.id, version: 1 }
							const body = {
								agent: agent.id,
								environment_id: env.id,
								resources: [mount],
								initial_events,
							}
							beforeCommit = sendRequest(api, {
								method: "DELETE",
								path: url,
								headers: AUTH_HEADERS,
							}).pipe(Effect.tap((res) => Effect.sync(() => expect(res.status).toBe(200))))
							const refused = yield* sendRequest(intercepted, {
								method: "POST",
								path: "/v1/sessions",
								body,
								headers: AUTH_HEADERS,
							})
							expect([type, initial_events.length, refused.status]).toEqual([
								type,
								initial_events.length,
								404,
							])
							if (captured === undefined) {
								throw new Error("The admission boundary was not reached")
							}
							expect((yield* sessions.get(captured.session_id))._tag).toBe("Uninitialized")
						}
					}
					const shared = yield* file()
					for (const initial_events of messages) {
						for (const archive of [false, true]) {
							const target = yield* store("Context")
							const resources = archive
								? [{ type: "file", file_id: shared.id }, memoryMount(target.id)]
								: [memoryMount(target.id)]
							beforeCommit = sendRequest(api, {
								method: archive ? "POST" : "DELETE",
								path: `/v1/memory_stores/${target.id}${archive ? "/archive" : ""}`,
								headers: AUTH_HEADERS,
							}).pipe(
								Effect.tap((response) => Effect.sync(() => expect(response.status).toBe(200))),
							)
							captured = undefined
							const refused = yield* admit(intercepted, {
								agent: agent.id,
								environment_id: env.id,
								resources,
								initial_events,
							})
							expect(refused.status).toBe(archive ? 409 : 404)
							expect(yield* json(refused)).toMatchObject({
								error: {
									message: `Memory store ${target.id} ${archive ? "is archived" : "not found"}.`,
								},
							})
							const command = capturedCommand()
							if (command === undefined) {
								throw new Error("The mounted admission boundary was not reached")
							}
							expect((yield* sessions.get(command.session_id))._tag).toBe("Uninitialized")
						}
					}
					const activeStore = yield* store("Context")
					const memoryBody = {
						agent: agent.id,
						environment_id: env.id,
						resources: [memoryMount(activeStore.id)],
					}
					const memoryHeaders = { ...AUTH_HEADERS, "idempotency-key": "memory-mount-replay" }
					beforeCommit = Effect.void
					captured = undefined
					const acceptedMemory = yield* admit(intercepted, memoryBody, memoryHeaders)
					expect(acceptedMemory.status).toBe(201)
					const memorySession = yield* json<{ id: string; resources: ReadonlyArray<unknown> }>(
						acceptedMemory,
					)
					const memoryCommand = capturedCommand()
					if (memoryCommand === undefined) {
						throw new Error("The mounted admission boundary was not reached")
					}
					const { _tag: memoryCommandTag, ...memoryInput } = memoryCommand
					expect(memoryCommandTag).toBe("AdmitMountedSession")
					expect(() => new AdmitSession(memoryInput)).toThrow()
					expect(
						() =>
							new OpenAutomationSession({
								...memoryInput,
								content: [{ type: "text", text: "Run." }],
							}),
					).toThrow()
					const deleted = yield* sendRequest(api, {
						method: "DELETE",
						path: `/v1/memory_stores/${activeStore.id}`,
						headers: AUTH_HEADERS,
					})
					expect(deleted.status).toBe(200)
					const memoryReplay = yield* admit(api, memoryBody, memoryHeaders)
					expect(memoryReplay.status).toBe(201)
					expect(yield* json(memoryReplay)).toMatchObject(memorySession)

					const upload = yield* file()
					const secondFile = yield* file()
					const firstArtifact = yield* artifact("first")
					const secondArtifact = yield* artifact("second")
					const mounts = {
						agent: agent.id,
						environment_id: env.id,
						resources: [
							{ type: "file", file_id: upload.id, mount_path: "first.txt" },
							{ type: "file", file_id: upload.id, mount_path: "second.txt" },
							{ type: "file", file_id: secondFile.id, mount_path: "third.txt" },
							{ type: "artifact", artifact_id: firstArtifact.id, version: 1 },
							{ type: "artifact", artifact_id: secondArtifact.id, version: 1 },
						],
					}
					const submit = (fetch: typeof api) =>
						sendRequest(fetch, {
							method: "POST",
							path: "/v1/sessions",
							body: mounts,
							headers: { ...AUTH_HEADERS, "idempotency-key": "admit-two-files-and-two-artifacts" },
						})
					beforeCommit = Effect.void
					const acceptedMounts = yield* submit(intercepted)
					expect(acceptedMounts.status).toBe(201)
					const mounted = yield* json<{
						id: string
						resources: ReadonlyArray<{ mount_path: string }>
					}>(acceptedMounts)
					expect(mounted.resources.map((mount) => mount.mount_path.split("/").at(-1))).toEqual([
						"first.txt",
						"second.txt",
						"third.txt",
						"first",
						"second",
					])
					const mixedCommand = capturedCommand()
					if (mixedCommand === undefined) {
						throw new Error("Mounted admission did not receive the mixed request")
					}
					const { _tag, ...command } = mixedCommand
					expect(_tag).toBe("AdmitMountedSession")
					expect(() => new AdmitSession(command)).toThrow()
					expect(
						() =>
							new AdmitSessionWithMessages({
								...command,
								initial_messages: { count: 1, messages: '[["x"]]' },
							}),
					).toThrow()
					expect(
						() => new OpenAutomationSession({ ...command, content: [{ type: "text", text: "x" }] }),
					).toThrow()
					for (const [index, change] of [
						{ size: 12 },
						{ sha256: "0".repeat(64) },
						{ version: 2 },
					].entries()) {
						const session_id = SessionId.make(`sess_invalid_mount_${index}`)
						const resources = command.resources.map((mount) =>
							(mount.type === "file" &&
								!("version" in change) &&
								mount.file_id === secondFile.id) ||
							(mount.type === "artifact" &&
								"version" in change &&
								mount.artifact_id === secondArtifact.id)
								? { ...mount, ...change }
								: mount,
						)
						const denied = yield* Effect.flip(
							admission.send(new AdmitMountedSession({ ...command, session_id, resources })),
						)
						expect(denied._tag).toBe(
							"version" in change ? "ArtifactVersionNotFound" : "FileNotFound",
						)
						expect((yield* sessions.get(session_id))._tag).toBe("Uninitialized")
					}
					yield* sendRequest(api, {
						method: "DELETE",
						path: `/v1/files/${upload.id}`,
						headers: AUTH_HEADERS,
					})
					const replayed = yield* submit(api)
					expect(replayed.status).toBe(201)
					expect(yield* json(replayed)).toMatchObject({
						id: mounted.id,
						resources: mounted.resources,
					})
					const capacityFiles = yield* Effect.forEach(
						Array.from({ length: MAX_SESSION_FILES - 1 }),
						file,
					)
					const stale = yield* file()
					const capacityMounts = [...capacityFiles, stale].map(({ id }, index) => ({
						type: "file",
						file_id: id,
						mount_path: `/batch/${index}.txt`,
					}))
					expect(new Set(capacityMounts.map((mount) => mount.file_id)).size).toBe(MAX_SESSION_FILES)
					const capacityBody = { agent: agent.id, environment_id: env.id }
					beforeCommit = Effect.void
					captured = undefined
					const overCapacity = yield* admit(intercepted, {
						...capacityBody,
						resources: [
							...capacityMounts,
							{ type: "file", file_id: shared.id, mount_path: "/extra.txt" },
						],
					})
					expect(overCapacity.status).toBe(400)
					expect(capturedCommand()).toBeUndefined()

					beforeCommit = sendRequest(api, {
						method: "DELETE",
						path: `/v1/files/${stale.id}`,
						headers: AUTH_HEADERS,
					}).pipe(Effect.tap((response) => Effect.sync(() => expect(response.status).toBe(200))))
					const staleAtCapacity = yield* admit(intercepted, {
						...capacityBody,
						resources: capacityMounts,
					})
					expect(staleAtCapacity.status).toBe(404)
					const refusedCapacity = capturedCommand()
					if (refusedCapacity === undefined) {
						throw new Error("The full set of mounts did not reach the admission boundary")
					}
					expect(refusedCapacity.resources).toHaveLength(MAX_SESSION_FILES)
					expect((yield* sessions.get(refusedCapacity.session_id))._tag).toBe("Uninitialized")

					const replacement = yield* file()
					const repairedMounts = capacityMounts.map((mount) =>
						mount.file_id === stale.id ? { ...mount, file_id: replacement.id } : mount,
					)
					beforeCommit = Effect.void
					captured = undefined
					const repaired = yield* admit(intercepted, { ...capacityBody, resources: repairedMounts })
					expect(repaired.status).toBe(201)
					const repairedSession = yield* json<{
						resources: ReadonlyArray<{ file_id: string; mount_path: string }>
					}>(repaired)
					expect(
						repairedSession.resources.map(({ file_id, mount_path }) => [file_id, mount_path]),
					).toEqual(
						repairedMounts.map(({ file_id, mount_path }) => [
							file_id,
							FILE_MOUNT_ROOT + mount_path,
						]),
					)
					const admittedCapacity = capturedCommand()
					if (admittedCapacity === undefined) {
						throw new Error("The repaired mounts did not reach the admission boundary")
					}
					const { _tag: capacityCommandTag, ...capacityInput } = admittedCapacity
					expect(capacityCommandTag).toBe("AdmitMountedSession")
					for (const [index, fileMount] of repairedMounts.entries()) {
						const session_id = SessionId.make(`sess_full_mount_mismatch_${index}`)
						const resources = admittedCapacity.resources.map((mount) =>
							mount.type === "file" && mount.file_id === fileMount.file_id
								? { ...mount, size: mount.size + 1 }
								: mount,
						)
						const refused = yield* Effect.flip(
							admission.send(new AdmitMountedSession({ ...capacityInput, session_id, resources })),
						)
						expect(refused, fileMount.mount_path).toMatchObject({
							_tag: "FileNotFound",
							file_id: fileMount.file_id,
						})
						expect((yield* sessions.get(session_id))._tag).toBe("Uninitialized")
					}

					const pin = yield* artifact()
					const body = {
						agent: agent.id,
						environment_id: env.id,
						resources: [{ type: "skill", artifact_id: pin.id, version: 1 }],
					}
					const headers = { ...AUTH_HEADERS, "idempotency-key": "mounted-session-replay" }
					beforeCommit = sendRequest(api, {
						method: "POST",
						path: `/v1/artifacts/${pin.id}/versions`,
						headers: AUTH_HEADERS,
						body: { version: 1, files: [{ path: "SKILL.md", content: skill + "\nNew revision." }] },
					}).pipe(Effect.tap((response) => Effect.sync(() => expect(response.status).toBe(201))))
					const first = yield* sendRequest(intercepted, {
						method: "POST",
						path: "/v1/sessions",
						headers,
						body,
					})
					expect(first.status).toBe(201)
					const accepted = yield* json<{
						id: string
						resources: ReadonlyArray<{ version: number }>
					}>(first)
					expect(accepted.resources[0]?.version).toBe(1)
					yield* sendRequest(api, {
						method: "DELETE",
						path: `/v1/artifacts/${pin.id}`,
						headers: AUTH_HEADERS,
					})
					const replay = yield* sendRequest(api, {
						method: "POST",
						path: "/v1/sessions",
						headers,
						body,
					})
					expect(replay.status).toBe(201)
					expect(yield* json(replay)).toMatchObject({
						id: accepted.id,
						resources: accepted.resources,
					})
					expect(
						(yield* sendRequest(api, {
							method: "POST",
							path: "/v1/sessions",
							headers,
							body: { ...body, title: "another intent" },
						})).status,
					).toBe(409)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)

it("binds a keyed Session create to its pinned Artifact and requested directory", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "OK", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: api } = yield* makeApiHandler
				const post = (path: string, body: unknown, key?: string) =>
					sendRequest(api, {
						method: "POST",
						path,
						body,
						headers: key === undefined ? AUTH_HEADERS : { ...AUTH_HEADERS, "idempotency-key": key },
					})
				const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)
				const create = (path: string, body: unknown) =>
					Effect.gen(function* () {
						const response = yield* post(path, body)
						expect(response.status).toBe(201)
						return yield* json<{ id: string }>(response)
					})
				const agent = yield* create("/v1/agents", { name: "Artifact reader", model: "gpt-4o-mini" })
				const environment = yield* create("/v1/environments", { name: "Artifact workspace" })
				const artifact = yield* create("/v1/artifacts", {
					name: "Original",
					files: [{ path: "notes.md", content: "Pinned notes." }],
				})
				const mount = { type: "artifact", artifact_id: artifact.id, version: 1 }
				const submit = (resource: unknown) =>
					post(
						"/v1/sessions",
						{ agent: agent.id, environment_id: environment.id, resources: [resource] },
						"artifact-directory",
					)
				const original = { ...mount, mount_path: "reports" }
				const admitted = yield* submit(original)
				expect(admitted.status).toBe(201)
				const session = yield* json<{ id: string }>(admitted)
				const retry = yield* submit(original)
				expect(retry.status).toBe(201)
				expect(yield* json<{ id: string }>(retry)).toMatchObject({ id: session.id })
				for (const changed of [
					{ ...mount, mount_path: "other" },
					mount,
					{ ...original, version: 2 },
				]) {
					expect((yield* submit(changed)).status).toBe(409)
				}
				const loaded = yield* sendRequest(api, {
					method: "GET",
					path: `/v1/sessions/${session.id}`,
					headers: AUTH_HEADERS,
				})
				expect(loaded.status).toBe(200)
				expect(yield* json<{ resources: ReadonlyArray<unknown> }>(loaded)).toMatchObject({
					resources: [expect.objectContaining({ ...mount, mount_path: "/mnt/artifacts/reports" })],
				})
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}, 30_000)
