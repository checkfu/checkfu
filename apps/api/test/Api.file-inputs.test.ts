import { MAX_SESSION_FILES, SessionId } from "@checkfu/domain/Session"
import type { SessionViewSnapshot } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	makeInboundChannelImages,
	mountedAttachment,
} from "../src/Incoming/InboundChannelImages.ts"
import { InboundChannelVault } from "../src/Incoming/InboundChannelVault.ts"
import { SessionArtifactAccess } from "../src/SessionArtifactAccess.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	TEST_RUNTIME,
	extractSystemText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]
type World = ReturnType<typeof makePiDurableTestLayer>

interface ResourceBody {
	readonly id: string
	readonly type: string
	readonly file_id: string
	readonly size: number
	readonly sha256: string
	readonly mount_path: string
}

interface SessionBody {
	readonly id: string
	readonly resources: ReadonlyArray<ResourceBody>
}

const UPLOADS = "/mnt/session/uploads"

const request = (apiFetch: ApiFetch, method: string, path: string, body?: unknown) =>
	sendRequest(apiFetch, {
		method,
		path,
		headers: AUTH_HEADERS,
		...(body === undefined ? {} : { body }),
	})

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)

const withSessions = async (
	run: (
		apiFetch: ApiFetch,
		world: {
			readonly uploadedFiles: World["uploadedFiles"]
			readonly systems: Array<string>
			readonly onTurn: (look: () => Promise<void>) => void
			readonly createSession: (resources: ReadonlyArray<unknown>) => Effect.Effect<Response>
			readonly upload: (
				filename: string,
				content: string,
				lifetimeSeconds?: number,
			) => Effect.Effect<{ id: string }>
		},
	) => Effect.Effect<
		void,
		never,
		| Effect.Services<typeof SessionArtifactAccess>
		| Exclude<Effect.Services<typeof makeInboundChannelImages>, InboundChannelVault>
	>,
	agentOptions: { readonly system?: string; readonly replies_only?: boolean } = {},
) => {
	const systems: Array<string> = []
	let look: () => Promise<void> = () => Promise.resolve()
	const { layer, closeAll, uploadedFiles } = makePiDurableTestLayer(async (model, context) => {
		systems.push(extractSystemText(context))
		await look()
		return makeAssistantReply(model, null, "ok", 1, 1)
	})
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const agent = yield* json<{ id: string }>(
					yield* request(apiFetch, "POST", "/v1/agents", {
						name: "Agent",
						model: "gpt-4o-mini",
						...agentOptions,
					}),
				)
				const environment = yield* json<{ id: string }>(
					yield* request(apiFetch, "POST", "/v1/environments", { name: "Env" }),
				)
				yield* run(apiFetch, {
					uploadedFiles,
					systems,
					onTurn: (next) => {
						look = next
					},
					createSession: (resources) =>
						request(apiFetch, "POST", "/v1/sessions", {
							agent: agent.id,
							environment_id: environment.id,
							resources,
						}),
					upload: (filename, content, lifetimeSeconds) => {
						const lifetime =
							lifetimeSeconds === undefined ? "" : `&expires_in_seconds=${lifetimeSeconds}`
						const bytes = new TextEncoder().encode(content)
						return Effect.flatMap(
							Effect.map(
								apiFetch.pipe(
									Effect.provideService(
										HttpServerRequest.HttpServerRequest,
										HttpServerRequest.fromWeb(
											new Request(
												`http://localhost/v1/files?filename=${encodeURIComponent(filename)}${lifetime}`,
												{
													method: "POST",
													headers: {
														...AUTH_HEADERS,
														"content-type": "application/octet-stream",
														"content-length": String(bytes.byteLength),
													},
													body: new Blob([bytes]),
												},
											),
										),
									),
									Effect.provideService(RuntimeContext, TEST_RUNTIME),
								),
								HttpServerResponse.toWeb,
							),
							(response) => json<{ id: string }>(response),
						)
					},
				})
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

describe("Files in a session", () => {
	it.each([false, true])("renders File and Skill context with replies_only=%s", (replies_only) => {
		const system = "Tell the user how a read tool would open a file."
		return withSessions(
			(apiFetch, { systems, createSession, upload }) =>
				Effect.gen(function* () {
					const file = yield* upload("prompt-notes.txt", "A real attachment.")
					const artifact = yield* json<{ id: string }>(
						yield* request(apiFetch, "POST", "/v1/artifacts", {
							name: "Prompt skill",
							files: [
								{
									path: "SKILL.md",
									content:
										"---\nname: prompt-skill\ndescription: Explain a short example.\n---\n# Example\n",
								},
							],
						}),
					)
					const created = yield* createSession([
						{ type: "file", file_id: file.id },
						{ type: "skill", artifact_id: artifact.id },
					])
					expect(created.status).toBe(201)
					const session = yield* json<SessionBody>(created)
					expect(session.resources).toMatchObject([
						{ type: "file", file_id: file.id },
						{ type: "skill", artifact_id: artifact.id },
					])
					yield* sendAndSettle(apiFetch, session.id, ["Summarize the task."], 1)
					expect(systems[0]).toContain(system)
					expect(systems[0]).toContain(`${UPLOADS}/prompt-notes.txt`)
					expect(systems[0]).toContain("/mnt/skills/prompt-skill/SKILL.md")
					if (replies_only) {
						expect(systems[0]).toContain("Files the user attached to this Session, read-only:")
						expect(systems[0]).not.toContain("read its SKILL.md")
					} else {
						expect(systems[0]).toContain("Files the user gave you, read-only:")
						expect(systems[0]).toContain("read its SKILL.md")
					}
				}),
			{ system, replies_only },
		)
	})

	it("places each file read-only in the uploads directory and tells the agent where", () =>
		withSessions((apiFetch, { uploadedFiles, systems, onTurn, createSession, upload }) =>
			Effect.gen(function* () {
				const sales = "region,total\nEMEA,10\n"
				const csv = yield* upload("sales.csv", sales)
				const notes = yield* upload("notes.md", "Totals are in thousands.")
				const empty = yield* upload("empty.txt", "")
				const created = yield* createSession([
					{ type: "file", file_id: csv.id, mount_path: "data/q3.csv" },
					{ type: "file", file_id: notes.id },
					{ type: "file", file_id: empty.id },
				])
				expect(created.status).toBe(201)
				const session = yield* json<SessionBody>(created)
				expect(session.resources).toMatchObject([
					{
						id: expect.stringMatching(/^sesrsc_/),
						type: "file",
						file_id: csv.id,
						size: sales.length,
						sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
						mount_path: `${UPLOADS}/data/q3.csv`,
					},
					{ type: "file", file_id: notes.id, mount_path: `${UPLOADS}/notes.md` },
					{ type: "file", file_id: empty.id, size: 0, mount_path: `${UPLOADS}/empty.txt` },
				])

				const seen: Array<{
					readonly files: ReadonlyArray<string>
					readonly sales: string | null
					readonly pages: ReadonlyArray<string | null>
					readonly notes: string | null
					readonly empty: string | null
					readonly absent: string | null
				}> = []
				onTurn(async () => {
					const files = uploadedFiles(session.id)
					seen.push({
						files: await files.list(),
						sales: await files.read(`${UPLOADS}/data/q3.csv`),
						pages: [
							await files.read(`${UPLOADS}/data/q3.csv`, { offset: 13, length: 4 }),
							await files.read(`${UPLOADS}/data/q3.csv`, { offset: 100, length: 4 }),
						],
						notes: await files.read(`${UPLOADS}/notes.md`),
						empty: await files.read(`${UPLOADS}/empty.txt`),
						absent: await files.read(`${UPLOADS}/other.txt`),
					})
				})
				yield* sendAndSettle(apiFetch, session.id, ["Sum the sales."], 1)
				expect(seen).toEqual([
					{
						files: [`${UPLOADS}/data/q3.csv`, `${UPLOADS}/empty.txt`, `${UPLOADS}/notes.md`],
						sales,
						pages: ["EMEA", ""],
						notes: "Totals are in thousands.",
						empty: "",
						absent: null,
					},
				])
				expect(systems[0]).toContain(
					`Files the user gave you, read-only:\n- ${UPLOADS}/data/q3.csv (${sales.length} bytes)\n- ${UPLOADS}/notes.md (24 bytes)\n- ${UPLOADS}/empty.txt (0 bytes)`,
				)

				const listed = yield* json<{ data: ReadonlyArray<ResourceBody> }>(
					yield* request(apiFetch, "GET", `/v1/sessions/${session.id}/resources`),
				)
				expect(listed.data.map((resource) => resource.mount_path)).toEqual([
					`${UPLOADS}/data/q3.csv`,
					`${UPLOADS}/notes.md`,
					`${UPLOADS}/empty.txt`,
				])
			}),
		))

	it("reuses a full-length file path on both session creation and attachment", () =>
		withSessions((apiFetch, { createSession, upload }) =>
			Effect.gen(function* () {
				const file = yield* upload("report.csv", "example")
				const relative = "a".repeat(200) + "/" + "b".repeat(200) + "/" + "c".repeat(110)
				const resource = { type: "file" as const, file_id: file.id }
				const original = yield* json<SessionBody>(
					yield* createSession([{ ...resource, mount_path: relative }]),
				)
				const mount_path = original.resources[0]?.mount_path
				expect(mount_path).toBe(`${UPLOADS}/${relative}`)
				const copy = yield* createSession([{ ...resource, mount_path }])
				expect(copy.status).toBe(201)
				expect((yield* json<SessionBody>(copy)).resources[0]?.mount_path).toBe(mount_path)
				const empty = yield* json<SessionBody>(yield* createSession([]))
				const added = yield* request(apiFetch, "POST", `/v1/sessions/${empty.id}/resources`, {
					...resource,
					mount_path,
				})
				expect(added.status).toBe(201)
				expect((yield* json<ResourceBody>(added)).mount_path).toBe(mount_path)
			}),
		))

	it("places a file at the same mount when sent the mount path another session read back", () =>
		withSessions((_apiFetch, { createSession, upload }) =>
			Effect.gen(function* () {
				const file = yield* upload("up.txt", "hello")
				const first = yield* json<SessionBody>(
					yield* createSession([{ type: "file", file_id: file.id, mount_path: "/q3/up.txt" }]),
				)
				const readBack = first.resources[0]?.mount_path
				expect(readBack).toBe(`${UPLOADS}/q3/up.txt`)
				const echoed = yield* createSession([
					{ type: "file", file_id: file.id, mount_path: readBack },
				])
				expect(echoed.status).toBe(201)
				const second = yield* json<SessionBody>(echoed)
				expect(second.resources.map(({ mount_path }) => mount_path)).toEqual([
					`${UPLOADS}/q3/up.txt`,
				])
			}),
		))

	it("shows an empty uploads directory to a session with no files", () =>
		withSessions((apiFetch, { uploadedFiles, systems, onTurn, createSession }) =>
			Effect.gen(function* () {
				const session = yield* json<SessionBody>(yield* createSession([]))
				let listed: ReadonlyArray<string> | undefined
				onTurn(async () => {
					listed = await uploadedFiles(session.id).list()
				})
				yield* sendAndSettle(apiFetch, session.id, ["Anything there?"], 1)
				expect(listed).toEqual([])
				expect(systems[0] ?? "").not.toContain("Files the user gave you")
			}),
		))

	it("refuses a file that is missing or deleted, a path taken twice, and more files than a session holds", () =>
		withSessions((apiFetch, { createSession, upload }) =>
			Effect.gen(function* () {
				const file = yield* upload("a.txt", "a")
				const other = yield* upload("b.txt", "b")
				const refusal = (resources: ReadonlyArray<unknown>) =>
					Effect.flatMap(createSession(resources), (res) =>
						Effect.map(json<{ error: { message: string } }>(res), ({ error }) => [
							res.status,
							error.message,
						]),
					)
				expect(yield* refusal([{ type: "file", file_id: "file_nope" }])).toEqual([
					404,
					"File file_nope not found.",
				])
				const mount = { type: "file", file_id: file.id }
				expect((yield* createSession([mount, mount])).status).toBe(400)
				expect(
					(yield* createSession([mount, { type: "file", file_id: other.id, mount_path: "a.txt" }]))
						.status,
				).toBe(400)
				expect(
					(yield* createSession([
						mount,
						{ type: "file", file_id: other.id, mount_path: "a.txt/inside.txt" },
					])).status,
				).toBe(400)
				expect((yield* createSession([{ ...mount, mount_path: "../escape.txt" }])).status).toBe(400)
				expect((yield* createSession([{ ...mount, mount_path: "/../escape.txt" }])).status).toBe(
					400,
				)
				const rooted = yield* createSession([{ ...mount, mount_path: "/absolute.txt" }])
				expect(rooted.status).toBe(201)
				expect((yield* json<SessionBody>(rooted)).resources[0]?.mount_path).toBe(
					`${UPLOADS}/absolute.txt`,
				)
				expect(
					(yield* createSession([{ ...mount, mount_path: "\u{1F600}".repeat(512) }])).status,
				).toBe(400)
				expect(
					(yield* createSession(
						Array.from({ length: MAX_SESSION_FILES + 1 }, (_, index) => ({
							...mount,
							mount_path: `copies/${index}.txt`,
						})),
					)).status,
				).toBe(400)
				expect(
					(yield* createSession(
						Array.from({ length: MAX_SESSION_FILES }, (_, index) => ({
							...mount,
							mount_path: `copies/${index}.txt`,
						})),
					)).status,
				).toBe(201)

				expect((yield* request(apiFetch, "DELETE", `/v1/files/${file.id}`)).status).toBe(200)
				expect(yield* refusal([mount])).toEqual([404, `File ${file.id} not found.`])
			}),
		))

	it("reads File aliases once per selected owner and refreshes readiness on the next list", () =>
		withSessions((apiFetch, { createSession, upload }) =>
			Effect.gen(function* () {
				const shared = yield* upload("shared.txt", "same")
				const independent = yield* upload("other.txt", "other")
				const copies = Array.from({ length: MAX_SESSION_FILES - 1 }, (_, index) => ({
					type: "file",
					file_id: shared.id,
					mount_path: `copies/${index}.txt`,
				}))
				const other = { type: "file", file_id: independent.id, mount_path: "other.txt" }
				const resources = [...copies.slice(0, 1), other, ...copies.slice(1)]
				const session = yield* json<SessionBody>(yield* createSession(resources))
				const tenants = yield* TenantClient
				const checked: Array<string> = []
				const access = yield* SessionArtifactAccess.pipe(
					Effect.provideService(TenantClient, {
						...tenants,
						getFileById: (id) =>
							Effect.suspend(() => {
								checked.push(id)
								return tenants.getFileById(id)
							}),
					}),
				)
				const list = (path: string | null) =>
					access.artifactFiles(session.id, UPLOADS, path).pipe(Effect.orDie)
				const ownersSeen = () => checked.splice(0).toSorted()

				expect(yield* list("unmounted")).toEqual([])
				expect(ownersSeen()).toEqual([])
				expect(yield* list("copies")).toEqual(
					copies.map(({ mount_path }) => ({ path: mount_path, size: 4, identity: shared.id })),
				)
				expect(ownersSeen()).toEqual([shared.id])
				expect(yield* list(null)).toEqual(
					resources.map(({ file_id, mount_path }) => ({
						path: mount_path,
						size: file_id === shared.id ? 4 : 5,
						identity: file_id,
					})),
				)
				expect(ownersSeen()).toEqual([independent.id, shared.id].toSorted())
				expect((yield* request(apiFetch, "DELETE", `/v1/files/${shared.id}`)).status).toBe(200)
				expect(yield* list(null)).toEqual([
					{ path: other.mount_path, size: 5, identity: independent.id },
				])
				expect(ownersSeen()).toEqual([independent.id, shared.id].toSorted())
				expect(
					yield* access
						.artifactRead(session.id, UPLOADS, copies[0]!.mount_path, 0, 4)
						.pipe(Effect.orDie),
				).toBeNull()
				expect(ownersSeen()).toEqual([shared.id])
			}),
		))

	it("reads only the selected File owner for a targeted upload lookup", () =>
		withSessions((_apiFetch, { createSession, upload }) =>
			Effect.gen(function* () {
				const selected = yield* upload("selected.txt", "one")
				const unrelated = yield* upload("other.txt", "two")
				const session = yield* json<SessionBody>(
					yield* createSession([
						{ type: "file", file_id: selected.id },
						{ type: "file", file_id: unrelated.id },
					]),
				)
				const tenants = yield* TenantClient
				const checked: Array<string> = []
				const access = yield* SessionArtifactAccess.pipe(
					Effect.provideService(TenantClient, {
						...tenants,
						getFileById: (id) => {
							checked.push(id)
							return id === unrelated.id
								? Effect.die(new Error("Unrelated File unavailable"))
								: tenants.getFileById(id)
						},
					}),
				)
				expect(
					yield* access.artifactFiles(session.id, UPLOADS, "selected.txt").pipe(Effect.orDie),
				).toEqual([{ path: "selected.txt", size: 3, identity: selected.id }])
				expect(checked).toEqual([selected.id])
			}),
		))

	it("omits an upload from listings and reads once its lifetime has ended", () =>
		withSessions((_apiFetch, { createSession, upload }) =>
			Effect.gen(function* () {
				const expiring = yield* upload("expiring.txt", "one", 3600)
				const kept = yield* upload("kept.txt", "two")
				const session = yield* json<SessionBody>(
					yield* createSession([
						{ type: "file", file_id: expiring.id },
						{ type: "file", file_id: kept.id },
					]),
				)
				const access = yield* SessionArtifactAccess
				const seen = Effect.all([
					access.artifactFiles(session.id, UPLOADS, null),
					access.artifactRead(session.id, UPLOADS, "expiring.txt", 0, 3),
				]).pipe(Effect.orDie)
				expect(yield* seen).toEqual([
					[
						{ path: "expiring.txt", size: 3, identity: expiring.id },
						{ path: "kept.txt", size: 3, identity: kept.id },
					],
					new TextEncoder().encode("one"),
				])
				const later = (yield* Clock.currentTimeMillis) + 3_600_000
				const afterExpiry = Effect.clockWith((clock) =>
					Effect.provideService(seen, Clock.Clock, {
						currentTimeMillisUnsafe: () => later,
						currentTimeMillis: Effect.succeed(later),
						currentTimeNanosUnsafe: () => BigInt(later) * 1_000_000n,
						currentTimeNanos: Effect.succeed(BigInt(later) * 1_000_000n),
						monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
						monotonicTimeNanos: clock.monotonicTimeNanos,
						sleep: (duration) => clock.sleep(duration),
					}),
				)
				expect(yield* afterExpiry).toEqual([
					[{ path: "kept.txt", size: 3, identity: kept.id }],
					null,
				])
			}),
		))

	it("omits deleted uploads from listings and reads without failing the session's turns", () =>
		withSessions((apiFetch, { uploadedFiles, systems, onTurn, createSession, upload }) =>
			Effect.gen(function* () {
				const file = yield* upload("a.txt", "a")
				const empty = yield* upload("empty.txt", "")
				const session = yield* json<SessionBody>(
					yield* createSession([
						{ type: "file", file_id: file.id },
						{ type: "file", file_id: empty.id },
					]),
				)
				const seen: Array<{
					readonly listed: ReadonlyArray<string>
					readonly readable: ReadonlyArray<string | null>
				}> = []
				onTurn(async () => {
					const files = uploadedFiles(session.id)
					seen.push({
						listed: await files.list(),
						readable: await Promise.all([
							files.read(`${UPLOADS}/a.txt`).catch(() => "unavailable"),
							files.read(`${UPLOADS}/a.txt`, { offset: 1, length: 4 }),
							files.read(`${UPLOADS}/empty.txt`),
						]),
					})
				})
				yield* sendAndSettle(apiFetch, session.id, ["Read them."], 1)
				expect((yield* request(apiFetch, "DELETE", `/v1/files/${file.id}`)).status).toBe(200)
				yield* sendAndSettle(apiFetch, session.id, ["Read them again."], 2)
				expect((yield* request(apiFetch, "DELETE", `/v1/files/${empty.id}`)).status).toBe(200)
				yield* sendAndSettle(apiFetch, session.id, ["Check the last upload."], 3)
				expect(seen).toEqual([
					{ listed: [`${UPLOADS}/a.txt`, `${UPLOADS}/empty.txt`], readable: ["a", "", ""] },
					{ listed: [`${UPLOADS}/empty.txt`], readable: [null, null, ""] },
					{ listed: [], readable: [null, null, null] },
				])
				expect(systems[0]).toContain(`${UPLOADS}/a.txt`)
				expect(systems[1]).not.toContain(`${UPLOADS}/a.txt`)
				expect(systems[1]).toContain(`${UPLOADS}/empty.txt`)
				expect(systems[2]).not.toContain("Files the user gave you")
				const saved = yield* json<SessionBody>(
					yield* request(apiFetch, "GET", `/v1/sessions/${session.id}`),
				)
				expect(saved.resources).toEqual(
					session.resources.map((resource) => ({ ...resource, file_status: "deleted" })),
				)
			}),
		))

	it("adds a file to a session that already exists and removes it again", () =>
		withSessions((apiFetch, { uploadedFiles, systems, onTurn, createSession, upload }) =>
			Effect.gen(function* () {
				const session = yield* json<SessionBody>(yield* createSession([]))
				const seen: Array<ReadonlyArray<string>> = []
				onTurn(async () => {
					seen.push(await uploadedFiles(session.id).list())
				})
				yield* sendAndSettle(apiFetch, session.id, ["Anything there?"], 1)
				const file = yield* upload("later.txt", "added later")
				const added = yield* request(apiFetch, "POST", `/v1/sessions/${session.id}/resources`, {
					type: "file",
					file_id: file.id,
					mount_path: "inbox/later.txt",
				})
				expect(added.status).toBe(201)
				const resource = yield* json<ResourceBody & { created_at: string }>(added)
				expect(resource).toMatchObject({
					id: expect.stringMatching(/^sesrsc_/),
					type: "file",
					file_id: file.id,
					size: 11,
					mount_path: `${UPLOADS}/inbox/later.txt`,
				})
				const listed = yield* json<{ data: ReadonlyArray<ResourceBody> }>(
					yield* request(apiFetch, "GET", `/v1/sessions/${session.id}/resources`),
				)
				expect(listed.data).toEqual([resource])
				yield* sendAndSettle(apiFetch, session.id, ["Read it."], 2)
				expect(
					yield* Effect.promise(() => uploadedFiles(session.id).read(`${UPLOADS}/inbox/later.txt`)),
				).toBe("added later")

				const removed = yield* request(
					apiFetch,
					"DELETE",
					`/v1/sessions/${session.id}/resources/${resource.id}`,
				)
				expect(removed.status).toBe(200)
				expect(yield* json(removed)).toEqual({ id: resource.id, type: "session_resource_deleted" })
				yield* sendAndSettle(apiFetch, session.id, ["Is it gone?"], 3)
				expect(seen).toEqual([[], [`${UPLOADS}/inbox/later.txt`], []])
				expect(systems[0] ?? "").not.toContain("Files the user gave you")
				expect(systems[1]).toContain(`- ${UPLOADS}/inbox/later.txt (11 bytes)`)
				expect(systems[2] ?? "").not.toContain("Files the user gave you")
				const saved = yield* json<SessionBody>(
					yield* request(apiFetch, "GET", `/v1/sessions/${session.id}`),
				)
				expect(saved.resources).toEqual([])
				expect((yield* request(apiFetch, "GET", `/v1/files/${file.id}`)).status).toBe(200)
			}),
		))

	it("keeps every file when several are added and removed at once", () =>
		withSessions((apiFetch, { createSession, upload }) =>
			Effect.gen(function* () {
				const names = Array.from({ length: 8 }, (_, index) => `added-${index}.txt`)
				const kept = yield* upload("kept.txt", "kept")
				const gone = yield* upload("gone.txt", "gone")
				const session = yield* json<SessionBody>(
					yield* createSession([
						{ type: "file", file_id: kept.id, mount_path: "kept.txt" },
						{ type: "file", file_id: gone.id, mount_path: "gone.txt" },
					]),
				)
				const resources = `/v1/sessions/${session.id}/resources`
				const statuses = yield* Effect.all(
					[
						request(apiFetch, "DELETE", `${resources}/${session.resources[1]?.id}`),
						...names.map((name) =>
							request(apiFetch, "POST", resources, {
								type: "file",
								file_id: kept.id,
								mount_path: name,
							}),
						),
					],
					{ concurrency: "unbounded" },
				)
				expect(statuses.map(({ status }) => status)).toEqual([200, ...names.map(() => 201)])
				const listed = yield* json<{ data: ReadonlyArray<{ mount_path: string }> }>(
					yield* request(apiFetch, "GET", resources),
				)
				expect(listed.data).toHaveLength(names.length + 1)
				expect(new Set(listed.data.map(({ mount_path }) => mount_path))).toEqual(
					new Set([...names, "kept.txt"].map((name) => `${UPLOADS}/${name}`)),
				)
			}),
		))

	it("mounts both files when two chat messages bring one name at the same time", () =>
		withSessions((_, { createSession, uploadedFiles }) =>
			Effect.gen(function* () {
				const { id } = yield* json<SessionBody>(yield* createSession([]))
				const unexpected = () => Effect.die("Unexpected call for a channel's resource.")
				const { attachments } = yield* makeInboundChannelImages.pipe(
					Effect.provide(
						Layer.mock(InboundChannelVault, {
							file: (_scope, _source, { url }) =>
								Effect.succeed({
									status: "downloaded" as const,
									bytes: new TextEncoder().encode(url.slice(-5)),
								}),
							active: () => Effect.succeed("active" as const),
							resource: {
								identity: unexpected,
								setup: unexpected,
								subscription: unexpected,
								discover: unexpected,
								read: unexpected,
								reply: unexpected,
							},
						}),
					),
				)
				const read: Pick<SessionViewSnapshot, "id" | "workspace_id" | "resources"> = {
					id: SessionId.make(id),
					workspace_id: DEFAULT_WORKSPACE_ID,
					resources: [],
				}
				const notes = (delivery: string) => ({
					kind: "document" as const,
					url: `https://files.slack.com/${delivery}`,
					mediaType: "text/plain",
					size: 5,
					name: "notes.txt",
				})
				const prepared = yield* Effect.forEach(["first", "later"], (delivery) =>
					attachments(
						{
							workspaceId: DEFAULT_WORKSPACE_ID,
							credential: { vault_id: "vlt_1", credential_id: "vcrd_1" },
							authorization: "bound",
							channel: { id: "ich_1" },
						},
						"slack",
						{ deliveryId: delivery, receivedAt: 0, documents: [notes(delivery)] },
						Effect.succeed(read as SessionViewSnapshot),
						Number.POSITIVE_INFINITY,
					),
				)
				const files = yield* Effect.promise(() => uploadedFiles(id).list())
				expect(files).toHaveLength(2)
				expect(files).toContain(`${UPLOADS}/notes.txt`)
				expect(prepared.flatMap(({ job }) => job.documentLines ?? [])).toEqual(
					expect.arrayContaining(files.map((path) => mountedAttachment(path, notes("first")))),
				)
				const texts = yield* Effect.forEach(files, (path) =>
					Effect.promise(() => uploadedFiles(id).read(path)),
				)
				expect(new Set(texts)).toEqual(new Set(["first", "later"]))
			}),
		))

	it("refuses an added file that is missing, a taken path, a resource that is not a file, and an ended session", () =>
		withSessions((apiFetch, { createSession, upload }) =>
			Effect.gen(function* () {
				const file = yield* upload("a.txt", "a")
				const store = yield* json<{ id: string }>(
					yield* request(apiFetch, "POST", "/v1/memory_stores", { name: "Notes" }),
				)
				const session = yield* json<SessionBody>(
					yield* createSession([
						{ type: "file", file_id: file.id },
						{ type: "memory_store", memory_store_id: store.id },
					]),
				)
				const resources = `/v1/sessions/${session.id}/resources`
				const add = (body: unknown) =>
					Effect.flatMap(request(apiFetch, "POST", resources, body), (res) =>
						Effect.map(json<{ error: { message: string } }>(res), ({ error }) => [
							res.status,
							error.message,
						]),
					)
				expect(yield* add({ type: "file", file_id: "file_nope" })).toEqual([
					404,
					"File file_nope not found.",
				])
				expect((yield* add({ type: "file", file_id: file.id }))[0]).toBe(400)
				expect((yield* add({ type: "file", file_id: file.id, mount_path: "a.txt/b.txt" }))[0]).toBe(
					400,
				)
				expect((yield* add({ type: "memory_store", memory_store_id: store.id }))[0]).toBe(400)
				const memory = session.resources.find(({ type }) => type === "memory_store")
				expect((yield* request(apiFetch, "DELETE", `${resources}/${memory?.id}`)).status).toBe(400)
				expect((yield* request(apiFetch, "DELETE", `${resources}/sesrsc_nope`)).status).toBe(404)

				expect(
					(yield* request(apiFetch, "POST", `/v1/sessions/${session.id}/archive`)).status,
				).toBe(200)
				expect((yield* add({ type: "file", file_id: file.id, mount_path: "b.txt" }))[0]).toBe(409)
				expect(
					(yield* request(apiFetch, "DELETE", `${resources}/${session.resources[0]?.id}`)).status,
				).toBe(409)
			}),
		))
})
