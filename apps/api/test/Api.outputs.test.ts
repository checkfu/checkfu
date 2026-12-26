import { createHash } from "node:crypto"
import { SessionId } from "@checkfu/domain/Session"
import { describe, expect, it } from "@effect/vitest"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import type * as Duration from "effect/Duration"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as TestClock from "effect/testing/TestClock"
import { FileStore, FileStoreError } from "../src/Files/FileStore.ts"
import { OutputsSaveTimeout, makeOutputsSaver } from "../src/Files/OutputsSaverLive.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { MAX_OUTPUT_FILES, MAX_OUTPUT_FILE_BYTES } from "../src/Workspace/SessionOutputs.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]
type World = ReturnType<typeof makePiDurableTestLayer>

interface FileBody {
	readonly id: string
	readonly type: string
	readonly filename: string
	readonly content_type: string
	readonly mime_type: string
	readonly size: number
	readonly size_bytes: number
	readonly sha256: string
	readonly origin: {
		readonly type: string
		readonly session_id?: string
		readonly turn?: number
		readonly path?: string
	}
	readonly created_at: string
}

interface OutputsBody {
	readonly type: string
	readonly session_id: string
	readonly turn: number
	readonly status: string
	readonly reason: string | null
	readonly files: ReadonlyArray<FileBody>
	readonly skipped: ReadonlyArray<{ readonly path: string; readonly reason: string }>
	readonly recorded_at: string | null
}

interface SessionBody {
	readonly id: string
}

const OUTPUTS = "/mnt/session/outputs"

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

const ATTEMPTS = 2
const SAVE_CUT_OFF = "400 millis"

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex")

const saved = (sessionId: string, turn: number, path: string, content: string, type: string) => {
	const size = Buffer.byteLength(content)
	return {
		id: expect.stringMatching(/^file_[0-9a-f]{32}$/),
		type: "file",
		filename: path.slice(path.lastIndexOf("/") + 1),
		content_type: type,
		mime_type: type,
		size,
		size_bytes: size,
		sha256: sha256(content),
		origin: { type: "session", session_id: sessionId, turn, path },
		created_at: expect.any(String),
		expires_at: null,
	}
}

const request = (apiFetch: ApiFetch, method: string, path: string, body?: unknown) =>
	sendRequest(apiFetch, {
		method,
		path,
		headers: AUTH_HEADERS,
		...(body === undefined ? {} : { body }),
	})

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)

const purgeBytes = (tenants: World["tenantClient"]) =>
	Effect.gen(function* () {
		const files = yield* FileStore
		const runPurge = Effect.runPromiseWith(yield* Effect.context<never>())
		const now = yield* Clock.currentTimeMillis
		yield* Effect.promise(() =>
			tenants.runAlarms(DEFAULT_WORKSPACE_ID, now + 60_000, {
				purge: (_, id) => runPurge(files.purge(id)),
			}),
		)
	})

type Edit = (signal: AbortSignal | undefined) => void | "aborted" | Promise<void | "aborted">

const withSessions = async (
	run: (
		apiFetch: ApiFetch,
		world: Pick<
			World,
			| "executorLayer"
			| "workspaceFiles"
			| "workspaceBinaryFiles"
			| "fileStore"
			| "outputReads"
			| "outputWalks"
			| "setBeforeOutputsRead"
			| "savedTurns"
			| "saveOutputs"
			| "discardedWorkspaces"
			| "tenantClient"
		> & {
			readonly onTurn: (edit: Edit) => void
			readonly replyAndSave: (
				sessionId: string,
				input: ReadonlyArray<string>,
				turn: number,
			) => Effect.Effect<void>
			readonly createSession: Effect.Effect<SessionBody>
			readonly outputs: (sessionId: string) => Effect.Effect<OutputsBody>
			readonly replies: (sessionId: string) => Effect.Effect<ReadonlyArray<string>>
			readonly textOf: (fileId: string) => Effect.Effect<string>
			/** The reads of file records the API made, in order. */
			readonly fileReads: Array<string>
		},
	) => Effect.Effect<void, never, RuntimeContext | Layer.Success<World["layer"]>>,
	saveTimeout: Duration.Input = "180 seconds",
) => {
	let edit: Edit = () => undefined
	const { layer, closeAll, ...world } = makePiDurableTestLayer(async (model, _context, signal) =>
		(await edit(signal)) === "aborted"
			? { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
			: makeAssistantReply(model, null, "ok", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const tenants = yield* TenantClient
				const fileReads: Array<string> = []
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(TenantClient, {
						...tenants,
						forTenant: (id) => {
							const tenant = tenants.forTenant(id)
							return {
								...tenant,
								getFile: (file) =>
									Effect.suspend(() => {
										fileReads.push("one")
										return tenant.getFile(file)
									}),
								getFiles: (files) =>
									Effect.suspend(() => {
										fileReads.push("many")
										return tenant.getFiles(files)
									}),
							}
						},
					}),
				)
				const agent = yield* json<{ id: string }>(
					yield* request(apiFetch, "POST", "/v1/agents", { name: "Agent", model: "gpt-4o-mini" }),
				)
				const environment = yield* json<{ id: string }>(
					yield* request(apiFetch, "POST", "/v1/environments", { name: "Env" }),
				)
				yield* run(apiFetch, {
					...world,
					fileReads,
					replyAndSave: (sessionId, input, turn) =>
						Effect.gen(function* () {
							yield* sendAndSettle(apiFetch, sessionId, input, turn)
							while (!world.savedTurns.includes(`${sessionId}:${turn}`)) {
								yield* Effect.sleep("5 millis")
							}
						}),
					onTurn: (next) => {
						edit = next
					},
					createSession: Effect.flatMap(
						request(apiFetch, "POST", "/v1/sessions", {
							agent: agent.id,
							environment_id: environment.id,
						}),
						(res) => json<SessionBody>(res),
					),
					outputs: (sessionId) =>
						Effect.flatMap(request(apiFetch, "GET", `/v1/sessions/${sessionId}/outputs`), (res) =>
							json<OutputsBody>(res),
						),
					replies: (sessionId) =>
						Effect.map(
							Effect.flatMap(
								request(apiFetch, "GET", `/v1/sessions/${sessionId}/events?limit=100`),
								(res) =>
									json<{
										data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
									}>(res),
							),
							({ data }) =>
								data
									.filter((event) => event.type === "agent.message")
									.map((event) => event.content?.[0]?.text ?? ""),
						),
					textOf: (fileId) =>
						Effect.flatMap(request(apiFetch, "GET", `/v1/files/${fileId}/content`), (res) =>
							Effect.promise(() => res.text()),
						),
				})
			}).pipe(
				Effect.scoped,
				Effect.provide(
					layer.pipe(Layer.provideMerge(Layer.succeed(OutputsSaveTimeout, saveTimeout))),
				),
			),
		)
	} finally {
		await closeAll()
	}
}

describe("A session's outputs", () => {
	it("saves what a turn leaves in the outputs directory as files that say where they came from", () =>
		withSessions(
			(apiFetch, { replyAndSave, workspaceFiles, onTurn, createSession, outputs, textOf }) =>
				Effect.gen(function* () {
					const session = yield* createSession
					const report = "# Q3\n\nSales rose 12%.\n"
					const totals = "region,total\nEMEA,4217\n"
					onTurn(() => {
						workspaceFiles(session.id).set(`${OUTPUTS}/report.md`, report)
						workspaceFiles(session.id).set(`${OUTPUTS}/data/totals.csv`, totals)
						workspaceFiles(session.id).set("/workspace/notes.md", "private")
					})
					yield* replyAndSave(session.id, ["Write the report."], 1)

					const recorded = yield* outputs(session.id)
					expect(recorded).toEqual({
						type: "session_outputs",
						session_id: session.id,
						turn: 1,
						status: "saved",
						reason: null,
						files: [
							saved(session.id, 1, "data/totals.csv", totals, "text/csv"),
							saved(session.id, 1, "report.md", report, "text/markdown"),
						],
						skipped: [],
						recorded_at: expect.any(String),
					})
					const [csv, markdown] = recorded.files
					expect(yield* textOf(csv?.id ?? "")).toBe(totals)
					expect(yield* textOf(markdown?.id ?? "")).toBe(report)
					expect(
						yield* json(yield* request(apiFetch, "GET", `/v1/files/${markdown?.id ?? ""}`)),
					).toEqual(markdown)
				}),
		))

	it("sends one session.outputs_recorded webhook for each turn whose outputs it records", () =>
		withSessions((apiFetch, { replyAndSave, saveOutputs, createSession }) =>
			Effect.gen(function* () {
				const webhook = yield* json<{ id: string }>(
					yield* request(apiFetch, "POST", "/v1/webhooks", {
						url: "https://hooks.example.com/outputs",
						event_types: ["session.outputs_recorded"],
					}),
				)
				const session = yield* createSession
				const delivered = Effect.map(
					Effect.flatMap(request(apiFetch, "GET", `/v1/webhooks/${webhook.id}/deliveries`), (res) =>
						json<{ data: ReadonlyArray<{ event_type: string; event_id: string }> }>(res),
					),
					({ data }) =>
						data.map((delivery) => `${delivery.event_type} ${delivery.event_id}`).toSorted(),
				)
				const eventFor = (turn: number) =>
					`session.outputs_recorded evt_session_outputs_${session.id}_${turn}`
				// The save does not wait for the send, so the deliveries are read until they are there.
				const deliveredTo = (count: number) =>
					Effect.gen(function* () {
						let seen = yield* delivered
						for (let tries = 0; seen.length < count && tries < 400; tries += 1) {
							yield* Effect.sleep("5 millis")
							seen = yield* delivered
						}
						return seen
					})
				yield* replyAndSave(session.id, ["Write it."], 1)
				expect(yield* deliveredTo(1)).toEqual([eventFor(1)])
				// A turn saved again is not announced again.
				yield* saveOutputs({ session_id: SessionId.make(session.id), turn: 1 })
				yield* replyAndSave(session.id, ["Again."], 2)
				expect(yield* deliveredTo(2)).toEqual([eventFor(1), eventFor(2)])
			}),
		))

	it("lists every file a session saved across turns, apart from uploads and other sessions", () =>
		withSessions((apiFetch, { replyAndSave, workspaceFiles, onTurn, createSession }) =>
			Effect.gen(function* () {
				const sessionA = yield* createSession
				const sessionB = yield* createSession
				for (const turn of [1, 2]) {
					for (const session of [sessionA, sessionB]) {
						onTurn(() => void workspaceFiles(session.id).set(`${OUTPUTS}/t${turn}.txt`, `${turn}`))
						yield* replyAndSave(session.id, [`Turn ${turn}.`], turn)
					}
				}
				const upload = yield* sendRequest(apiFetch, {
					method: "POST",
					path: "/v1/files?filename=upload.txt",
					headers: { ...AUTH_HEADERS, "content-type": "text/plain", "content-length": "8" },
					rawBody: "uploaded",
				})
				expect(upload.status).toBe(201)
				const page = (query: string) =>
					Effect.flatMap(
						request(apiFetch, "GET", `/v1/files?${query}`),
						json<{ data: ReadonlyArray<FileBody>; next_page: string | null }>,
					)
				const head = yield* page(`session_id=${sessionA.id}&limit=1`)
				expect(head.data.map((file) => [file.origin.session_id, file.origin.path])).toEqual([
					[sessionA.id, "t2.txt"],
				])
				expect(head.next_page).not.toBeNull()
				const tail = yield* page(
					`session_id=${sessionA.id}&limit=1&page=${encodeURIComponent(head.next_page ?? "")}`,
				)
				expect(tail.data.map((file) => [file.origin.session_id, file.origin.path])).toEqual([
					[sessionA.id, "t1.txt"],
				])
				expect(tail.next_page).toBeNull()
				const all = yield* page(`session_id=${sessionB.id}`)
				expect(all.data.map((file) => file.origin.path)).toEqual(["t2.txt", "t1.txt"])
				expect((yield* page("limit=10")).data.map((file) => file.origin.type)).toContain("upload")
			}),
		))

	it("answers with no record before a turn replies, and 404 for a session that does not exist", () =>
		withSessions((apiFetch, { createSession, outputs }) =>
			Effect.gen(function* () {
				const session = yield* createSession
				expect(yield* outputs(session.id)).toEqual({
					type: "session_outputs",
					session_id: session.id,
					turn: 0,
					status: "none",
					reason: null,
					files: [],
					skipped: [],
					recorded_at: null,
				})
				expect((yield* request(apiFetch, "GET", "/v1/sessions/sesn_missing/outputs")).status).toBe(
					404,
				)
			}),
		))

	it(
		"keeps the file of a path that did not change, saves changed content as a new file, and drops a removed path",
		{ tags: ["acceptance"] },
		() =>
			withSessions(
				(
					apiFetch,
					{
						replyAndSave,
						workspaceFiles,
						fileStore,
						onTurn,
						createSession,
						outputs,
						textOf,
						fileReads,
					},
				) =>
					Effect.gen(function* () {
						const session = yield* createSession
						const files = workspaceFiles(session.id)
						onTurn(() => {
							files.set(`${OUTPUTS}/a.txt`, "one")
							files.set(`${OUTPUTS}/b.txt`, "kept")
							files.set(`${OUTPUTS}/c.txt`, "gone soon")
						})
						yield* replyAndSave(session.id, ["Write them."], 1)
						const first = yield* outputs(session.id)
						expect(first.files.map((file) => file.origin.path)).toEqual(["a.txt", "b.txt", "c.txt"])
						expect(fileStore.writes()).toBe(3)

						onTurn(() => {
							files.set(`${OUTPUTS}/a.txt`, "two")
							files.delete(`${OUTPUTS}/c.txt`)
						})
						yield* replyAndSave(session.id, ["Change them."], 2)
						const second = yield* outputs(session.id)
						expect(second).toMatchObject({ turn: 2, status: "saved" })
						expect(second.files).toEqual([
							saved(session.id, 2, "a.txt", "two", "text/plain"),
							first.files[1],
						])
						expect(second.files[0]?.id).not.toBe(first.files[0]?.id)
						expect(fileStore.writes()).toBe(4)
						expect(yield* textOf(first.files[0]?.id ?? "")).toBe("one")
						expect(yield* textOf(first.files[2]?.id ?? "")).toBe("gone soon")

						onTurn(() => undefined)
						yield* replyAndSave(session.id, ["Thanks."], 3)
						expect(yield* outputs(session.id)).toMatchObject({ turn: 3, files: second.files })
						expect(fileStore.writes()).toBe(4)

						onTurn(() => void files.set(`${OUTPUTS}/a.txt`, "one"))
						yield* replyAndSave(session.id, ["Put it back."], 4)
						expect((yield* outputs(session.id)).files[0]).toEqual(first.files[0])
						expect(fileStore.writes()).toBe(4)

						const historyPath = `/v1/sessions/${session.id}/outputs/history`
						const history = (path: string) =>
							Effect.flatMap(
								request(apiFetch, "GET", path),
								json<{ data: ReadonlyArray<OutputsBody>; next_page: string | null }>,
							)
						const latest = yield* history(`${historyPath}?order=desc&limit=2`)
						expect(latest.data.map((capture) => capture.turn)).toEqual([4, 3])
						expect(latest.data[0]?.files[0]).toEqual(first.files[0])
						expect(latest.next_page).not.toBeNull()
						const older = yield* history(
							`${historyPath}?order=desc&limit=2&page=${latest.next_page}`,
						)
						expect(older.data.map((capture) => capture.turn)).toEqual([2, 1])
						expect(older.next_page).toBeNull()
						expect(older.data[0]?.files).toEqual(second.files)
						expect(older.data[1]?.files).toEqual(first.files)
						expect(yield* textOf(older.data[1]?.files[0]?.id ?? "")).toBe("one")
						expect(yield* textOf(older.data[0]?.files[0]?.id ?? "")).toBe("two")
						yield* request(apiFetch, "DELETE", `/v1/files/${first.files[2]?.id}`)
						fileReads.length = 0
						const retained = yield* history(historyPath)
						expect(fileReads).toEqual(["many"])
						expect(retained.data.map((capture) => capture.turn)).toEqual([1, 2, 3, 4])
						expect(retained.data[0]?.files).toEqual(first.files.slice(0, 2))
						expect((yield* request(apiFetch, "GET", `${historyPath}?limit=11`)).status).toBe(400)
						expect((yield* request(apiFetch, "GET", `${historyPath}?page=invalid`)).status).toBe(
							400,
						)
						expect(
							(yield* request(apiFetch, "GET", "/v1/sessions/sesn_missing/outputs/history")).status,
						).toBe(404)
					}),
			),
	)

	it("streams a 50 MiB output file directly to storage and rejects files over 100 MiB", () =>
		withSessions(
			(
				apiFetch,
				{
					replyAndSave,
					workspaceFiles,
					workspaceBinaryFiles,
					outputReads,
					onTurn,
					createSession,
					outputs,
				},
			) =>
				Effect.gen(function* () {
					const session = yield* createSession
					const files = workspaceFiles(session.id)
					const binaryFiles = workspaceBinaryFiles(session.id)
					const fiftyMiB = new Uint8Array(50 * 1024 * 1024)
					for (let index = 0; index < fiftyMiB.byteLength; index += 4096) {
						fiftyMiB[index] = (index >> 12) & 0xff
					}
					const overCap = new Uint8Array(MAX_OUTPUT_FILE_BYTES + 1)
					onTurn(() => {
						binaryFiles.set(`${OUTPUTS}/archive.bin`, fiftyMiB)
						binaryFiles.set(`${OUTPUTS}/oversized.bin`, overCap)
						files.set(`${OUTPUTS}/small.txt`, "fits")
					})
					yield* replyAndSave(session.id, ["Write large outputs."], 1)
					const captured = yield* outputs(session.id)
					expect(captured.turn).toBe(1)
					expect(captured.status).toBe("saved")
					expect(captured.skipped).toEqual([
						{ path: "oversized.bin", reason: `Larger than ${MAX_OUTPUT_FILE_BYTES} bytes.` },
					])
					expect(captured.files.map((file) => [file.origin.path, file.size])).toEqual([
						["archive.bin", fiftyMiB.byteLength],
						["small.txt", 4],
					])
					const archiveReads = outputReads.filter((entry) => entry.paths.includes("archive.bin"))
					expect(archiveReads).toHaveLength(25)
					const archiveFile = captured.files.find((file) => file.origin.path === "archive.bin")
					expect(archiveFile).toBeDefined()
					const downloaded = yield* request(apiFetch, "GET", `/v1/files/${archiveFile!.id}/content`)
					expect(downloaded.status).toBe(200)
					const downloadedBytes = new Uint8Array(
						yield* Effect.promise(() => downloaded.arrayBuffer()),
					)
					expect(downloadedBytes.byteLength).toBe(fiftyMiB.byteLength)
					expect(downloadedBytes[0]).toBe(fiftyMiB[0])
					expect(downloadedBytes[4096 * 17]).toBe(fiftyMiB[4096 * 17])
					expect(downloadedBytes[fiftyMiB.byteLength - 4096]).toBe(
						fiftyMiB[fiftyMiB.byteLength - 4096],
					)
				}),
		))

	it("retries the same captured output record and leaves exhausted writes to the policy", () =>
		withSessions(
			(_apiFetch, { createSession, executorLayer, workspaceFiles, outputWalks, outputs, textOf }) =>
				Effect.gen(function* () {
					const session = yield* createSession
					const args = { session_id: SessionId.make(session.id), turn: 1 }
					const files = workspaceFiles(session.id)
					files.set(`${OUTPUTS}/note.txt`, "before retry")
					const sessions = yield* SessionClient
					const recorded: Array<{
						readonly turn: number
						readonly saved_json: string
						readonly skipped_json: string
					}> = []
					let permanentlyUnavailable = false
					const saver = yield* makeOutputsSaver.pipe(
						Effect.provide(executorLayer),
						Effect.provideService(SessionClient, {
							forSession: (sessionId) => {
								const inner = sessions.forSession(sessionId)
								return {
									...inner,
									putSessionOutputs: (input) =>
										Effect.suspend(() => {
											recorded.push(input)
											if (recorded.length === 1 || permanentlyUnavailable) {
												files.set(`${OUTPUTS}/note.txt`, "after retry")
												return Effect.die(
													new Error("The outputs record store is temporarily unavailable"),
												)
											}
											return inner.putSessionOutputs(input)
										}),
								}
							},
						}),
					)
					yield* saver.save(args)
					expect(outputWalks).toHaveLength(1)
					expect(recorded).toHaveLength(2)
					expect(recorded[0]).toBe(recorded[1])
					const saved = yield* outputs(session.id)
					expect(saved).toMatchObject({ turn: 1, status: "saved" })
					const file = saved.files[0]
					if (file === undefined) {
						return yield* Effect.die(new Error("Expected a saved output"))
					}
					expect(yield* textOf(file.id)).toBe("before retry")

					permanentlyUnavailable = true
					expect(Exit.isFailure(yield* Effect.exit(saver.save({ ...args, turn: 2 })))).toBe(true)
					expect(recorded.slice(2)).toMatchObject([{ turn: 2 }, { turn: 2 }])
					expect(yield* sessions.forSession(args.session_id).getSessionOutputs(1)).not.toBeNull()
					expect(yield* sessions.forSession(args.session_id).getSessionOutputs(2)).toBeNull()
				}),
		))

	it("bounds delayed metadata reads without rereading saved output bodies", () =>
		withSessions(
			(
				_apiFetch,
				{ createSession, executorLayer, workspaceFiles, outputReads, fileStore, outputs },
			) =>
				Effect.gen(function* () {
					const session = yield* createSession
					const args = { session_id: SessionId.make(session.id), turn: 1 }
					const workspace = workspaceFiles(session.id)
					const names = Array.from(
						{ length: MAX_OUTPUT_FILES },
						(_, index) => `file-${String(index).padStart(3, "0")}.txt`,
					)
					for (const name of names) {
						workspace.set(`${OUTPUTS}/${name}`, name)
					}
					const initial = yield* makeOutputsSaver.pipe(Effect.provide(executorLayer))
					yield* initial.save(args)
					const first = yield* outputs(session.id)
					expect(first.files.map(({ filename }) => filename)).toEqual(names)
					const bodyReads = outputReads.length
					const writes = fileStore.writes()

					const tenants = yield* TenantClient
					let active = 0
					let peak = 0
					let entered = 0
					let stall = false
					const delayed = yield* makeOutputsSaver.pipe(
						Effect.provide(executorLayer),
						Effect.provideService(TenantClient, {
							...tenants,
							getFileById: (id) =>
								Effect.acquireUseRelease(
									Effect.sync(() => {
										entered += 1
										active += 1
										peak = Math.max(peak, active)
									}),
									() =>
										Effect.andThen(
											stall ? Effect.never : Effect.sleep("2 seconds"),
											tenants.getFileById(id),
										),
									() =>
										Effect.sync(() => {
											active -= 1
										}),
								),
						}),
					)
					const waitForLookups = (count: number) =>
						TestClock.withLive(
							Effect.gen(function* () {
								while (entered < count) {
									yield* Effect.sleep("1 millis")
								}
							}).pipe(Effect.timeout("4 seconds"), Effect.orDie),
						)
					yield* Effect.gen(function* () {
						const capture = yield* Effect.forkChild(delayed.save({ ...args, turn: 2 }))
						for (let expected = 8; expected < MAX_OUTPUT_FILES + 8; expected += 8) {
							yield* waitForLookups(Math.min(expected, MAX_OUTPUT_FILES))
							expect(outputReads).toHaveLength(bodyReads)
							expect(fileStore.writes()).toBe(writes)
							yield* TestClock.adjust("2 seconds")
						}
						yield* TestClock.withLive(
							Fiber.join(capture).pipe(Effect.timeout("4 seconds"), Effect.orDie),
						)
					}).pipe(Effect.provide(TestClock.layer()))
					expect({ entered, active, peak }).toEqual({
						entered: MAX_OUTPUT_FILES,
						active: 0,
						peak: 8,
					})
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 2,
						files: first.files,
						skipped: [],
					})
					expect(outputReads).toHaveLength(bodyReads)
					expect(fileStore.writes()).toBe(writes)

					stall = true
					yield* Effect.gen(function* () {
						const capture = yield* Effect.forkChild(delayed.save({ ...args, turn: 3 }))
						yield* waitForLookups(MAX_OUTPUT_FILES + 8)
						yield* TestClock.adjust("180 seconds")
						yield* TestClock.withLive(
							Fiber.join(capture).pipe(Effect.timeout("4 seconds"), Effect.orDie),
						)
					}).pipe(Effect.provide(TestClock.layer()))
					expect(active).toBe(0)
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 3,
						status: "skipped",
						reason: "Saving the outputs took too long.",
					})
					expect(outputReads).toHaveLength(bodyReads)
					expect(fileStore.writes()).toBe(writes)

					yield* Effect.gen(function* () {
						const capture = yield* Effect.forkChild(delayed.save({ ...args, turn: 4 }))
						yield* waitForLookups(MAX_OUTPUT_FILES + 16)
						yield* Fiber.interrupt(capture)
					}).pipe(Effect.provide(TestClock.layer()))
					expect(active).toBe(0)
					expect(yield* outputs(session.id)).toMatchObject({ turn: 3 })
					expect(outputReads).toHaveLength(bodyReads)
					expect(fileStore.writes()).toBe(writes)
				}),
		))

	it("checks the final skip count before storing any files", () =>
		withSessions(
			(
				_apiFetch,
				{
					replyAndSave,
					workspaceFiles,
					onTurn,
					createSession,
					outputs,
					setBeforeOutputsRead,
					fileStore,
				},
			) =>
				Effect.gen(function* () {
					const session = yield* createSession
					const files = workspaceFiles(session.id)
					onTurn(() => {
						for (let index = 0; index < MAX_OUTPUT_FILES; index += 1) {
							files.set(`${OUTPUTS}/invalid\u0001-${index}.txt`, "ignore")
						}
						files.set(`${OUTPUTS}/first.txt`, "keep")
						files.set(`${OUTPUTS}/last.txt`, "old")
					})
					setBeforeOutputsRead(() => void files.set(`${OUTPUTS}/last.txt`, "changed size"))
					yield* replyAndSave(session.id, ["Write the outputs."], 1)
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 1,
						status: "skipped",
						reason: `${MAX_OUTPUT_FILES + 1} outputs could not be saved.`,
						files: [],
					})
					expect(fileStore.writes()).toBe(0)
				}),
		))

	it("keeps the first files in path order past the file limit, and skips the turn, keeping the files saved before, when the directory cannot be read as one", () =>
		withSessions(
			(apiFetch, { replyAndSave, workspaceFiles, outputWalks, onTurn, createSession, outputs }) =>
				Effect.gen(function* () {
					const session = yield* createSession
					const files = workspaceFiles(session.id)
					onTurn(() => void files.set(`${OUTPUTS}/a.txt`, "one"))
					yield* replyAndSave(session.id, ["Write it."], 1)
					expect(yield* outputs(session.id)).toMatchObject({ turn: 1, status: "saved" })

					onTurn(() => {
						for (let index = 0; index <= MAX_OUTPUT_FILES; index++) {
							files.set(`${OUTPUTS}/many/${index}.txt`, "x")
						}
					})
					yield* replyAndSave(session.id, ["Write many."], 2)
					const many = yield* outputs(session.id)
					const ordered = [
						"a.txt",
						...Array.from({ length: MAX_OUTPUT_FILES + 1 }, (_, index) => `many/${index}.txt`),
					].toSorted()
					expect(many).toMatchObject({ turn: 2, status: "saved" })
					expect(many.files.map((file) => file.origin.path)).toEqual(
						ordered.slice(0, MAX_OUTPUT_FILES),
					)
					expect(many.skipped).toEqual(
						ordered.slice(MAX_OUTPUT_FILES).map((path) => ({
							path,
							reason: `Past the first ${MAX_OUTPUT_FILES} files, in path order.`,
						})),
					)

					onTurn(() => {
						for (const path of Array.from(files.keys())) {
							if (path.startsWith(OUTPUTS)) {
								files.delete(path)
							}
						}
						files.set(OUTPUTS, "not a folder")
					})
					const walks = outputWalks.length
					yield* replyAndSave(session.id, ["Break it."], 3)
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 3,
						status: "skipped",
						reason: `${OUTPUTS} is a file, not a directory.`,
						files: many.files,
					})
					expect(outputWalks).toHaveLength(walks + 1)
					const captures = yield* Effect.flatMap(
						request(apiFetch, "GET", `/v1/sessions/${session.id}/outputs/history`),
						json<{ data: ReadonlyArray<OutputsBody> }>,
					)
					expect(
						captures.data.map((capture) => [capture.turn, capture.status, capture.files.length]),
					).toEqual([
						[1, "saved", 1],
						[2, "saved", MAX_OUTPUT_FILES],
						[3, "skipped", 0],
					])
					expect(captures.data[2]?.reason).toBe(`${OUTPUTS} is a file, not a directory.`)
				}),
		))

	it("skips the turn rather than drop a name when more outputs are skipped than a record can hold", () =>
		withSessions((apiFetch, { replyAndSave, workspaceFiles, onTurn, createSession, outputs }) =>
			Effect.gen(function* () {
				const session = yield* createSession
				const files = workspaceFiles(session.id)
				onTurn(() => {
					for (let index = 0; index < MAX_OUTPUT_FILES; index++) {
						files.set(`${OUTPUTS}/bad\u0001${index}`, "x")
					}
					files.set(`${OUTPUTS}/${"n".repeat(300)}`, "x")
					files.set(`${OUTPUTS}/fine.txt`, "x")
				})
				yield* replyAndSave(session.id, ["Write them."], 1)
				expect(yield* outputs(session.id)).toMatchObject({
					turn: 1,
					status: "skipped",
					reason: `${MAX_OUTPUT_FILES + 1} outputs could not be saved.`,
					files: [],
					skipped: [],
				})

				onTurn(() => {
					for (let index = 1; index < MAX_OUTPUT_FILES; index++) {
						files.delete(`${OUTPUTS}/bad\u0001${index}`)
					}
				})
				yield* replyAndSave(session.id, ["Fewer."], 2)
				expect(yield* outputs(session.id)).toMatchObject({
					turn: 2,
					status: "saved",
					files: [saved(session.id, 2, "fine.txt", "x", "text/plain")],
					skipped: [
						{ path: "bad?0", reason: expect.stringContaining("Rename it to save it.") },
						{ path: "n".repeat(300), reason: "Its name is too long for a file." },
					],
				})
			}),
		))

	it("records nothing for a turn that failed, and saves what it left once a turn replies", () =>
		withSessions(
			(
				apiFetch,
				{ replyAndSave, workspaceFiles, savedTurns, onTurn, createSession, outputs, replies },
			) =>
				Effect.gen(function* () {
					const session = yield* createSession
					const files = workspaceFiles(session.id)
					onTurn(() => {
						files.set(`${OUTPUTS}/a.txt`, "unfinished")
						throw new Error("provider down")
					})
					yield* sendAndSettle(apiFetch, session.id, ["Write it."], 1)
					yield* Effect.sleep("50 millis")
					expect(savedTurns).toEqual([])
					expect(yield* outputs(session.id)).toMatchObject({ turn: 0, status: "none", files: [] })

					onTurn(() => undefined)
					yield* replyAndSave(session.id, ["Again."], 2)
					expect(yield* replies(session.id)).toEqual(["ok"])
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 2,
						status: "saved",
						files: [saved(session.id, 2, "a.txt", "unfinished", "text/plain")],
					})
				}),
		))

	it("leaves the turn successful when storage fails, records why, and saves at the next turn", () =>
		withSessions(
			(
				apiFetch,
				{ replyAndSave, workspaceFiles, fileStore, onTurn, createSession, outputs, replies },
			) =>
				Effect.gen(function* () {
					const session = yield* createSession
					onTurn(() => void workspaceFiles(session.id).set(`${OUTPUTS}/a.txt`, "kept"))
					let writes = 0
					fileStore.setBeforeStore(Effect.sync(() => void (writes += 1)))
					fileStore.setFailing(true)
					yield* replyAndSave(session.id, ["Write it."], 1)
					expect(yield* replies(session.id)).toEqual(["ok"])
					expect(fileStore.objects.size).toBe(0)
					expect(writes).toBe(0)
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 1,
						status: "saved",
						files: [],
						skipped: [{ path: "a.txt", reason: "It could not be stored." }],
					})

					fileStore.setFailing(false)
					onTurn(() => undefined)
					yield* replyAndSave(session.id, ["Thanks."], 2)
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 2,
						status: "saved",
						reason: null,
						files: [saved(session.id, 2, "a.txt", "kept", "text/plain")],
					})
					expect(writes).toBe(1)
				}),
		))

	it("names the one output that keeps failing to store and saves the others", () =>
		withSessions(
			(apiFetch, { replyAndSave, workspaceFiles, fileStore, onTurn, createSession, outputs }) =>
				Effect.gen(function* () {
					const session = yield* createSession
					onTurn(() => {
						workspaceFiles(session.id).set(`${OUTPUTS}/bad.txt`, "never stored")
						workspaceFiles(session.id).set(`${OUTPUTS}/good.txt`, "kept")
					})
					fileStore.setBeforeStore(({ size }) =>
						size === "never stored".length
							? Effect.fail(new FileStoreError({ cause: "disk full" }))
							: Effect.void,
					)
					yield* replyAndSave(session.id, ["Write them."], 1)
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 1,
						status: "saved",
						files: [saved(session.id, 1, "good.txt", "kept", "text/plain")],
						skipped: [{ path: "bad.txt", reason: "It could not be stored." }],
					})
				}),
		))

	it("retries a save when the store fails once", () =>
		withSessions(
			(apiFetch, { replyAndSave, workspaceFiles, fileStore, onTurn, createSession, outputs }) =>
				Effect.gen(function* () {
					const session = yield* createSession
					onTurn(() => void workspaceFiles(session.id).set(`${OUTPUTS}/a.txt`, "kept"))
					let attempts = 0
					fileStore.setBeforeStore(
						Effect.suspend(() => {
							attempts += 1
							return attempts === 1
								? Effect.fail(new FileStoreError({ cause: "write failed" }))
								: Effect.void
						}),
					)
					yield* replyAndSave(session.id, ["Write it."], 1)
					expect(attempts).toBe(ATTEMPTS)
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 1,
						status: "saved",
						files: [saved(session.id, 1, "a.txt", "kept", "text/plain")],
					})
				}),
		))

	it("commits the reply without waiting for its outputs, and records a save that stalls as skipped", () =>
		withSessions(
			(
				apiFetch,
				{
					replyAndSave,
					workspaceFiles,
					fileStore,
					savedTurns,
					onTurn,
					createSession,
					outputs,
					replies,
				},
			) =>
				Effect.gen(function* () {
					const session = yield* createSession
					onTurn(() => void workspaceFiles(session.id).set(`${OUTPUTS}/a.txt`, "kept"))
					fileStore.setBeforeStore(Effect.never)
					yield* sendAndSettle(apiFetch, session.id, ["Write it."], 1)
					expect(yield* replies(session.id)).toEqual(["ok"])
					expect(savedTurns).toEqual([])
					while (savedTurns.length === 0) {
						yield* Effect.sleep("5 millis")
					}
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 1,
						status: "skipped",
						reason: "Saving the outputs took too long.",
						files: [],
					})

					fileStore.setBeforeStore(Effect.void)
					onTurn(() => undefined)
					yield* replyAndSave(session.id, ["Thanks."], 2)
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 2,
						status: "saved",
						files: [saved(session.id, 2, "a.txt", "kept", "text/plain")],
					})
				}),
			SAVE_CUT_OFF,
		))

	it("skips a turn whose workspace a later turn has entered, and records a turn only once", () =>
		withSessions(
			(
				apiFetch,
				{ replyAndSave, workspaceFiles, fileStore, saveOutputs, onTurn, createSession, outputs },
			) =>
				Effect.gen(function* () {
					const session = yield* createSession
					const files = workspaceFiles(session.id)
					onTurn(() => void files.set(`${OUTPUTS}/a.txt`, "one"))
					yield* replyAndSave(session.id, ["Write it."], 1)
					const first = yield* outputs(session.id)

					yield* saveOutputs({ session_id: SessionId.make(session.id), turn: 1 })
					expect(yield* outputs(session.id)).toEqual(first)
					expect(fileStore.writes()).toBe(1)

					onTurn(() => {
						files.set(`${OUTPUTS}/a.txt`, "unfinished")
						throw new Error("provider down")
					})
					yield* sendAndSettle(apiFetch, session.id, ["Change it."], 2)
					yield* sendAndSettle(apiFetch, session.id, ["Again."], 3)
					yield* saveOutputs({ session_id: SessionId.make(session.id), turn: 2 })
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 2,
						status: "skipped",
						reason: "A later turn started before the outputs were read.",
						files: first.files,
					})
					expect(fileStore.writes()).toBe(1)
				}),
		))

	it("leaves a deleted output out, and does not save that content again", () =>
		withSessions(
			(apiFetch, { replyAndSave, workspaceFiles, fileStore, onTurn, createSession, outputs }) =>
				Effect.gen(function* () {
					const session = yield* createSession
					const files = workspaceFiles(session.id)
					onTurn(() => {
						files.set(`${OUTPUTS}/a.txt`, "one")
						files.set(`${OUTPUTS}/b.txt`, "two")
					})
					yield* replyAndSave(session.id, ["Write them."], 1)
					const first = yield* outputs(session.id)
					const deleted = first.files[0]?.id ?? ""
					expect((yield* request(apiFetch, "DELETE", `/v1/files/${deleted}`)).status).toBe(200)
					expect((yield* outputs(session.id)).files).toEqual([first.files[1]])

					onTurn(() => undefined)
					yield* replyAndSave(session.id, ["Thanks."], 2)
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 2,
						files: [first.files[1]],
						skipped: [{ path: "a.txt", reason: "Its saved file was deleted." }],
					})
					expect(fileStore.writes()).toBe(2)

					onTurn(() => {
						files.set(`${OUTPUTS}/a.txt`, "one again")
						files.set(`${OUTPUTS}/invalid\u0001.txt`, "ignore")
					})
					yield* replyAndSave(session.id, ["Change it."], 3)
					const third = yield* outputs(session.id)
					expect(third.skipped).toEqual([
						{ path: "invalid?.txt", reason: expect.stringContaining("Rename it to save it.") },
					])
					expect(third.files.map((file) => file.origin)).toEqual([
						{ type: "session", session_id: session.id, turn: 3, path: "a.txt" },
						{ type: "session", session_id: session.id, turn: 1, path: "b.txt" },
					])
				}),
		))

	it("keeps an unchanged output's ID and first turn, gives changed bytes a new ID, and gives reverted bytes their old ID back", () =>
		withSessions((_apiFetch, { replyAndSave, workspaceFiles, onTurn, createSession, outputs }) =>
			Effect.gen(function* () {
				const session = yield* createSession
				const files = workspaceFiles(session.id)
				const capture = (turn: number, a: string) =>
					Effect.gen(function* () {
						onTurn(() => {
							files.set(`${OUTPUTS}/a.txt`, a)
							files.set(`${OUTPUTS}/b.txt`, "steady")
						})
						yield* replyAndSave(session.id, [`Turn ${turn}.`], turn)
						const recorded = yield* outputs(session.id)
						return recorded.files.map((file) => [file.origin.path, file.id, file.origin.turn])
					})
				const first = yield* capture(1, "one")
				const second = yield* capture(2, "two")
				const third = yield* capture(3, "one")
				const [a1, b1] = first
				const [a2, b2] = second
				expect(b2).toEqual(b1)
				expect(a2?.[1]).not.toBe(a1?.[1])
				expect(a2?.[2]).toBe(2)
				expect(third).toEqual(first)
			}),
		))

	it("reads the files it lacks in calls that stay within the read budget", () =>
		withSessions((apiFetch, { replyAndSave, workspaceFiles, outputReads, onTurn, createSession }) =>
			Effect.gen(function* () {
				const session = yield* createSession
				onTurn(() => {
					for (const name of ["a", "b", "c"]) {
						workspaceFiles(session.id).set(`${OUTPUTS}/${name}.txt`, name.repeat(990_000))
					}
				})
				yield* replyAndSave(session.id, ["Write them."], 1)
				expect(outputReads.map((read) => read.paths)).toEqual([["a.txt", "b.txt"], ["c.txt"]])
			}),
		))

	it("saves a reply's outputs before an archive right after it discards the workspace", () =>
		withSessions(
			(
				apiFetch,
				{
					workspaceFiles,
					setBeforeOutputsRead,
					discardedWorkspaces,
					onTurn,
					createSession,
					outputs,
				},
			) =>
				Effect.gen(function* () {
					const session = yield* createSession
					onTurn(() => void workspaceFiles(session.id).set(`${OUTPUTS}/a.txt`, "last words"))
					setBeforeOutputsRead(
						() =>
							new Promise((resolve) => {
								setTimeout(resolve, 200)
							}),
					)
					yield* sendAndSettle(apiFetch, session.id, ["Write it."], 1)
					expect(
						(yield* request(apiFetch, "POST", `/v1/sessions/${session.id}/archive`)).status,
					).toBe(200)
					while (!discardedWorkspaces.includes(session.id)) {
						yield* Effect.sleep("5 millis")
					}
					expect(yield* outputs(session.id)).toMatchObject({
						turn: 1,
						status: "saved",
						files: [saved(session.id, 1, "a.txt", "last words", "text/plain")],
					})
				}),
		))

	it.each([1, 2])(
		"keeps the workspace when turn %i saves first and the other save is pending",
		(first) =>
			withSessions(
				(
					apiFetch,
					{
						workspaceFiles,
						setBeforeOutputsRead,
						discardedWorkspaces,
						onTurn,
						createSession,
						savedTurns,
					},
				) =>
					Effect.gen(function* () {
						const session = yield* createSession
						const releases: Array<() => void> = []
						setBeforeOutputsRead(
							() =>
								new Promise<void>((resolve) => {
									releases.push(resolve)
								}),
						)
						try {
							for (const turn of [1, 2]) {
								onTurn(
									() => void workspaceFiles(session.id).set(`${OUTPUTS}/a.txt`, `turn ${turn}`),
								)
								yield* sendAndSettle(apiFetch, session.id, ["Write it."], turn)
								while (releases.length < turn) {
									yield* Effect.sleep("5 millis")
								}
							}
							releases[first - 1]?.()
							while (!savedTurns.includes(`${session.id}:${first}`)) {
								yield* Effect.sleep("5 millis")
							}
							expect(savedTurns).toEqual([`${session.id}:${first}`])
							expect(
								(yield* request(apiFetch, "POST", `/v1/sessions/${session.id}/archive`)).status,
							).toBe(200)
							expect(discardedWorkspaces).not.toContain(session.id)
						} finally {
							for (const release of releases) {
								release()
							}
						}
						while (!discardedWorkspaces.includes(session.id)) {
							yield* Effect.sleep("5 millis")
						}
						expect(savedTurns).toEqual([`${session.id}:${first}`, `${session.id}:${3 - first}`])
					}),
			),
	)

	it("answers an archive while the last turn's outputs are still being saved, and discards the workspace after that save", () =>
		withSessions(
			(
				apiFetch,
				{
					workspaceFiles,
					setBeforeOutputsRead,
					discardedWorkspaces,
					onTurn,
					createSession,
					outputs,
				},
			) =>
				Effect.gen(function* () {
					const session = yield* createSession
					onTurn(() => void workspaceFiles(session.id).set(`${OUTPUTS}/a.txt`, "last words"))
					let release: () => void = () => undefined
					setBeforeOutputsRead(
						() =>
							new Promise<void>((resolve) => {
								release = resolve
							}),
					)
					yield* sendAndSettle(apiFetch, session.id, ["Write it."], 1)
					const archived = yield* request(
						apiFetch,
						"POST",
						`/v1/sessions/${session.id}/archive`,
					).pipe(Effect.timeoutOption("10 seconds"))
					expect(Option.map(archived, (response) => response.status)).toEqual(Option.some(200))
					expect(discardedWorkspaces).not.toContain(session.id)
					release()
					while (!discardedWorkspaces.includes(session.id)) {
						yield* Effect.sleep("5 millis")
					}
					expect(yield* outputs(session.id)).toMatchObject({ turn: 1, status: "saved" })
				}),
		))

	it.each([
		["a delete", ["DELETE"]],
		["an archive and a delete", ["POST", "DELETE"]],
	])("stores no output of a session after %s, when its save was still running", (_, methods) =>
		withSessions(
			(apiFetch, { workspaceFiles, fileStore, savedTurns, onTurn, createSession, tenantClient }) =>
				Effect.gen(function* () {
					const session = yield* createSession
					onTurn(() => void workspaceFiles(session.id).set(`${OUTPUTS}/a.txt`, "late"))
					const storing = Promise.withResolvers<void>()
					const release = Promise.withResolvers<void>()
					fileStore.setBeforeStore(
						Effect.promise(() => {
							storing.resolve()
							return release.promise
						}),
					)
					yield* sendAndSettle(apiFetch, session.id, ["Write it."], 1)
					yield* Effect.promise(() => storing.promise)
					for (const method of methods) {
						const path = `/v1/sessions/${session.id}${method === "POST" ? "/archive" : ""}`
						expect((yield* request(apiFetch, method, path)).status).toBe(200)
					}
					release.resolve()
					while (savedTurns.length === 0) {
						yield* Effect.sleep("5 millis")
					}
					for (const query of ["", `?session_id=${session.id}`]) {
						const listed = yield* json<{ data: ReadonlyArray<unknown> }>(
							yield* request(apiFetch, "GET", `/v1/files${query}`),
						)
						expect(listed.data).toEqual([])
					}
					yield* purgeBytes(tenantClient)
					expect(fileStore.objects.size).toBe(0)
				}),
		),
	)

	it("stores no image of a message that arrives while its session is deleted", () =>
		withSessions((apiFetch, { fileStore, createSession, tenantClient }) =>
			Effect.gen(function* () {
				const session = yield* createSession
				const storing = Promise.withResolvers<void>()
				const release = Promise.withResolvers<void>()
				fileStore.setBeforeStore(
					Effect.promise(() => {
						storing.resolve()
						return release.promise
					}),
				)
				const send = request(apiFetch, "POST", `/v1/sessions/${session.id}/events`, {
					events: [
						{
							type: "user.message",
							content: [
								{
									type: "image",
									source: { type: "base64", media_type: "image/png", data: PNG },
								},
							],
						},
					],
				})
				const sending = yield* Effect.forkChild(send)
				yield* Effect.promise(() => storing.promise)
				expect((yield* request(apiFetch, "DELETE", `/v1/sessions/${session.id}`)).status).toBe(200)
				release.resolve()
				expect((yield* Fiber.join(sending)).status).toBe(503)
				expect((yield* send).status).toBe(404)
				yield* purgeBytes(tenantClient)
				expect(fileStore.objects.size).toBe(0)
			}),
		))

	it("stores no output in another workspace when its session is deleted before the save asks for its own", () =>
		withSessions((apiFetch, { workspaceFiles, fileStore, executorLayer, tenantClient }) =>
			Effect.gen(function* () {
				const { id: workspace } = yield* json<{ id: string }>(
					yield* request(apiFetch, "POST", "/v1/workspaces", { name: "Other" }),
				)
				const call = (method: string, path: string, body?: unknown) =>
					sendRequest(apiFetch, {
						method,
						path,
						headers: { ...AUTH_HEADERS, "x-checkfu-workspace": workspace },
						...(body === undefined ? {} : { body }),
					})
				const create = (path: string, body: unknown) =>
					Effect.flatMap(call("POST", path, body), (res) => json<SessionBody>(res))
				const agent = yield* create("/v1/agents", { name: "Agent", model: "gpt-4o-mini" })
				const environment = yield* create("/v1/environments", { name: "Env" })
				const session = yield* create("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				workspaceFiles(session.id).set(`${OUTPUTS}/a.txt`, "late")
				const sessions = yield* SessionClient
				const deletes: Array<number> = []
				const saver = yield* makeOutputsSaver.pipe(
					Effect.provide(executorLayer),
					Effect.provideService(SessionClient, {
						forSession: (sessionId) => {
							const inner = sessions.forSession(sessionId)
							return {
								...inner,
								getMeta: () =>
									Effect.gen(function* () {
										deletes.push((yield* call("DELETE", `/v1/sessions/${session.id}`)).status)
										return yield* inner.getMeta()
									}),
							}
						},
					}),
				)
				yield* Effect.exit(saver.save({ session_id: SessionId.make(session.id), turn: 1 }))
				expect(deletes).toEqual([200])
				const listed = yield* json<{ data: ReadonlyArray<unknown> }>(
					yield* request(apiFetch, "GET", "/v1/files"),
				)
				expect(listed.data).toEqual([])
				yield* purgeBytes(tenantClient)
				expect(fileStore.objects.size).toBe(0)
			}),
		))
})
