import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import * as Deferred from "effect/Deferred"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import {
	buildArtifactVersion,
	MAX_ARTIFACT_BODY_BYTES,
	MAX_INLINE_FILE_BYTES,
	MAX_ARTIFACT_FILES,
	MAX_INLINE_TOTAL_BYTES,
} from "../src/Artifacts/ArtifactFiles.ts"
import { ArtifactBytes, ArtifactId } from "@checkfu/domain/Artifact"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type { ArtifactFileInput, BuiltArtifactVersion } from "../src/Artifacts/ArtifactFiles.ts"
import {
	ArtifactStore,
	artifactBlobKey,
	artifactPrefix,
	deleteUntilEmpty,
} from "../src/Artifacts/ArtifactStore.ts"
import type { ArtifactStoreService } from "../src/Artifacts/ArtifactStore.ts"
import { ARTIFACT_BODY_TOO_LARGE_MESSAGE, MAX_REQUEST_BODY_BYTES } from "../src/Http/HttpHelpers.ts"
import { keyedWorkspaceCreationId } from "../src/Http/ResourceCreation.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { DEFAULT_STORAGE_SCOPE } from "../src/Placement.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import type { TenantArtifactRecord } from "../src/Tenant/TenantStore.ts"
import {
	AUTH_HEADERS,
	TEST_RUNTIME,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface FileEntry {
	readonly path: string
	readonly sha256: string
	readonly size: number
	readonly content_type: string
}

interface ArtifactBody {
	readonly id: string
	readonly type: string
	readonly name: string
	readonly version: number
	readonly file_count: number
	readonly total_bytes: number
	readonly files: ReadonlyArray<FileEntry>
	readonly created_at: string
	readonly updated_at: string
}

interface VersionBody {
	readonly type: string
	readonly artifact_id: string
	readonly version: number
	readonly file_count: number
	readonly total_bytes: number
	readonly files: ReadonlyArray<FileEntry>
}

interface FileBody {
	readonly type: string
	readonly path: string
	readonly size: number
	readonly content_type: string
	readonly encoding: string
	readonly content: string
}

interface ErrorBody {
	readonly error: { readonly type: string; readonly message: string }
}

interface Gate {
	readonly reached: Effect.Effect<void>
	readonly release: Effect.Effect<boolean>
}

const SCOPE = DEFAULT_STORAGE_SCOPE

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe])

const withApi = <A>(
	run: (api: {
		readonly call: (
			method: string,
			path: string,
			body?: unknown,
			headers?: Record<string, string>,
		) => Effect.Effect<Response>
		readonly store: ReturnType<typeof makePiDurableTestLayer>["artifactStore"]
		readonly statusForKey: (idempotencyKey: string) => Effect.Effect<string>
		readonly postRaw: (path: string, body: string) => Effect.Effect<Response>
		readonly uploadFile: (filename: string, bytes: Uint8Array) => Effect.Effect<Response>
		readonly callLagging: (path: string) => Effect.Effect<Response>
		readonly steerReads: (read: (call: number) => "real" | "die" | "stale") => void
		readonly callSteered: (
			method: string,
			path: string,
			body?: unknown,
			headers?: Record<string, string>,
		) => Effect.Effect<Response>
		readonly callViewless: (
			method: string,
			path: string,
			body?: unknown,
			headers?: Record<string, string>,
		) => Effect.Effect<Response>
		readonly viewReads: () => number
		readonly callInterleaved: (method: string, path: string) => Effect.Effect<Response>
		readonly afterNextRead: (effect: Effect.Effect<void>) => void
		readonly callLostReply: (path: string, body: unknown) => Effect.Effect<Response>
		readonly steerSends: (mode: (command: string) => "real" | "lost" | "landed") => void
		readonly sentCommandIds: ReadonlyArray<string | undefined>
		readonly callSteeredSend: (
			path: string,
			body: unknown,
			headers?: Record<string, string>,
		) => Effect.Effect<Response>
		readonly holdSend: (command: string) => Effect.Effect<Gate>
		readonly deleteSteeredSend: (path: string) => Effect.Effect<Response>
		readonly reservationsOf: (
			artifactId: string,
		) => Effect.Effect<{ readonly made: number; readonly open: number }>
		readonly expire: (artifactId: string, reservation: number) => Effect.Effect<void>
		readonly service: ArtifactStoreService
		readonly serviceIn: (scope: string) => Effect.Effect<ArtifactStoreService>
		readonly build: (files: ReadonlyArray<ArtifactFileInput>) => Effect.Effect<BuiltArtifactVersion>
	}) => Effect.Effect<A>,
) => {
	const { layer, closeAll, artifactStore } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	return Effect.runPromise(
		Effect.gen(function* () {
			const { fetch: apiFetch } = yield* makeApiHandler
			const tenants = yield* TenantClient
			const artifactBytes = yield* ArtifactBytes
			const digest = yield* Digest.Digest
			const lagging = yield* makeApiHandler
			let viewReads = 0
			const viewless = yield* makeApiHandler.pipe(
				Effect.provideService(TenantClient, {
					...tenants,
					forTenant: (workspaceId) => {
						const inner = tenants.forTenant(workspaceId)
						return {
							...inner,
							getArtifactVersionV2: (id, version) =>
								Effect.suspend(() => {
									viewReads += 1
									return inner.getArtifactVersionV2(id, version)
								}),
						}
					},
				}),
			)
			let afterRead: Effect.Effect<void> = Effect.void
			const interleaved = yield* makeApiHandler.pipe(
				Effect.provideService(TenantClient, {
					...tenants,
					forTenant: (workspaceId) => {
						const inner = tenants.forTenant(workspaceId)
						return {
							...inner,
							getArtifactV2: (id) =>
								Effect.tap(inner.getArtifactV2(id), () => {
									const run = afterRead
									afterRead = Effect.void
									return run
								}),
						}
					},
				}),
			)
			const lostReply = yield* makeApiHandler.pipe(
				Effect.provideService(TenantClient, {
					...tenants,
					forTenant: (workspaceId) => {
						const inner = tenants.forTenant(workspaceId)
						return {
							...inner,
							addArtifactVersionV2: (input) =>
								Effect.andThen(
									inner.addArtifactVersionV2(input),
									Effect.die(new Error("reply was lost")),
								),
						}
					},
				}),
			)
			let sendMode: (command: string) => "real" | "lost" | "landed" = () => "real"
			let beforeSend: (command: string) => Effect.Effect<void> = () => Effect.void
			const sentCommandIds: Array<string | undefined> = []
			const runSteeredCommand = <A>(
				command: string,
				call: () => Effect.Effect<A>,
			): Effect.Effect<A> =>
				Effect.andThen(
					Effect.suspend(() => beforeSend(command)),
					Effect.suspend(() => {
						sentCommandIds.push(undefined)
						const mode = sendMode(command)
						return mode === "lost"
							? Effect.die(new Error("command was lost"))
							: mode === "landed"
								? Effect.andThen(call(), Effect.die(new Error("reply was lost")))
								: call()
					}),
				)
			const steeredSend = yield* makeApiHandler.pipe(
				Effect.provideService(TenantClient, {
					...tenants,
					forTenant: (workspaceId) => {
						const inner = tenants.forTenant(workspaceId)
						return {
							...inner,
							reserveArtifactV2: (input) =>
								runSteeredCommand("ReserveArtifact", () => inner.reserveArtifactV2(input)),
							createArtifactV2: (input) =>
								runSteeredCommand("CreateArtifact", () => inner.createArtifactV2(input)),
							addArtifactVersionV2: (input) =>
								runSteeredCommand("AddArtifactVersion", () => inner.addArtifactVersionV2(input)),
							deleteArtifactV2: (id) =>
								runSteeredCommand("DeleteArtifact", () => inner.deleteArtifactV2(id)),
						}
					},
				}),
			)
			const service = yield* ArtifactStore
			const serviceIn = (scope: string) =>
				Effect.provide(Effect.service(ArtifactStore), artifactStore.layerIn(scope))
			let steer: (call: number) => "real" | "die" | "stale" = () => "real"
			const reads = new Map<string, number>()
			const firstSeen = new Map<string, TenantArtifactRecord | null>()
			const steered = yield* makeApiHandler.pipe(
				Effect.provideService(TenantClient, {
					...tenants,
					forTenant: (workspaceId) => {
						const inner = tenants.forTenant(workspaceId)
						return {
							...inner,
							getArtifactV2: (id) =>
								Effect.gen(function* () {
									const call = (reads.get(id) ?? 0) + 1
									reads.set(id, call)
									const mode = steer(call)
									if (mode === "die") {
										return yield* Effect.die(new Error("aggregate read failed"))
									}
									const earlier = firstSeen.get(id)
									if (mode === "stale" && earlier !== undefined) {
										return earlier
									}
									const state = yield* inner.getArtifactV2(id)
									if (!firstSeen.has(id)) {
										firstSeen.set(id, state)
									}
									return state
								}),
							getArtifactVersionV2: (id, version) =>
								Effect.gen(function* () {
									const call = (reads.get(id) ?? 0) + 1
									reads.set(id, call)
									if (steer(call) === "die") {
										return yield* Effect.die(new Error("aggregate read failed"))
									}
									return yield* inner.getArtifactVersionV2(id, version)
								}),
						}
					},
				}),
			)
			return yield* run({
				service,
				build: (files) => Effect.orDie(buildArtifactVersion(digest, files)),
				steerSends: (mode) => {
					sendMode = mode
				},
				sentCommandIds,
				deleteSteeredSend: (path) =>
					sendRequest(steeredSend.fetch, { method: "DELETE", path, headers: AUTH_HEADERS }),
				callSteeredSend: (path, body, headers) =>
					sendRequest(steeredSend.fetch, {
						method: "POST",
						path,
						headers: { ...AUTH_HEADERS, ...headers },
						body,
					}),
				holdSend: (command) =>
					Effect.gen(function* () {
						const reached = yield* Deferred.make<void>()
						const released = yield* Deferred.make<void>()
						beforeSend = (sent) =>
							sent === command
								? Effect.gen(function* () {
										beforeSend = () => Effect.void
										yield* Deferred.succeed(reached, undefined)
										yield* Deferred.await(released)
									})
								: Effect.void
						return {
							reached: Deferred.await(reached),
							release: Deferred.succeed(released, undefined),
						}
					}),
				reservationsOf: (artifactId) =>
					Effect.map(
						tenants.forTenant(DEFAULT_WORKSPACE_ID).getArtifactV2(artifactId),
						(state) => ({
							made: state?.reservations ?? 0,
							open: state?.open_reservation ?? 0,
						}),
					),
				expire: (artifactId, reservation) =>
					Effect.gen(function* () {
						const expired = yield* tenants
							.forTenant(DEFAULT_WORKSPACE_ID)
							.expireArtifactReservationV2(artifactId, reservation)
						if (expired) {
							yield* artifactBytes.release({
								artifact_id: ArtifactId.make(artifactId),
								reservation,
							})
						}
					}),
				serviceIn,
				callLostReply: (path, body) =>
					sendRequest(lostReply.fetch, { method: "POST", path, headers: AUTH_HEADERS, body }),
				steerReads: (read) => {
					steer = read
					reads.clear()
				},
				callSteered: (method, path, body, headers) =>
					sendRequest(steered.fetch, {
						method,
						path,
						headers: { ...AUTH_HEADERS, ...headers },
						...(body === undefined ? {} : { body }),
					}),
				callViewless: (method, path, body, headers) =>
					sendRequest(viewless.fetch, {
						method,
						path,
						headers: { ...AUTH_HEADERS, ...headers },
						...(body === undefined ? {} : { body }),
					}),
				viewReads: () => viewReads,
				callInterleaved: (method, path) =>
					sendRequest(interleaved.fetch, { method, path, headers: AUTH_HEADERS }),
				afterNextRead: (effect) => {
					afterRead = effect
				},
				callLagging: (path) =>
					sendRequest(lagging.fetch, { method: "GET", path, headers: AUTH_HEADERS }),
				uploadFile: (filename, bytes) =>
					Effect.map(
						apiFetch.pipe(
							Effect.provideService(
								HttpServerRequest.HttpServerRequest,
								HttpServerRequest.fromWeb(
									new Request(`http://localhost/v1/files?filename=${filename}`, {
										method: "POST",
										headers: {
											...AUTH_HEADERS,
											"content-type": "application/octet-stream",
											"content-length": String(bytes.byteLength),
										},
										body: new Blob([new Uint8Array(bytes)]),
									}),
								),
							),
							Effect.provideService(RuntimeContext, TEST_RUNTIME),
						),
						HttpServerResponse.toWeb,
					),
				postRaw: (path, body) =>
					Effect.map(
						apiFetch.pipe(
							Effect.provideService(
								HttpServerRequest.HttpServerRequest,
								HttpServerRequest.fromWeb(
									new Request(`http://localhost${path}`, {
										method: "POST",
										headers: { ...AUTH_HEADERS, "content-type": "application/json" },
										body,
									}),
								),
							),
							Effect.provideService(RuntimeContext, TEST_RUNTIME),
						),
						HttpServerResponse.toWeb,
					),
				statusForKey: (idempotencyKey) =>
					Effect.gen(function* () {
						const id = ArtifactId.make(
							yield* keyedWorkspaceCreationId(digest, "artifact", idempotencyKey),
						)
						return (yield* tenants.forTenant(DEFAULT_WORKSPACE_ID).getArtifactV2(id))?.status ?? ""
					}),
				call: (method, path, body, headers) =>
					sendRequest(apiFetch, {
						method,
						path,
						headers: { ...AUTH_HEADERS, ...headers },
						...(body === undefined ? {} : { body }),
					}),
				store: artifactStore,
			})
		}).pipe(Effect.scoped, Effect.provide(layer), Effect.ensuring(Effect.promise(closeAll))),
	)
}

const json = <T>(response: Response) => Effect.promise(() => response.json() as Promise<T>)

const artifactIdsIn = (store: { readonly objects: ReadonlyMap<string, unknown> }) => [
	...new Set(
		[...store.objects.keys()].flatMap((key) => {
			const [root, scope, id] = key.split("/")
			return root === "artifacts" && scope === SCOPE && id !== undefined ? [id] : []
		}),
	),
]

const eventually = (check: Effect.Effect<boolean>, what: string) =>
	Effect.gen(function* () {
		for (let attempt = 0; attempt < 300; attempt++) {
			if (yield* check) {
				return
			}
			yield* Effect.sleep("10 millis")
		}
		return yield* Effect.die(new Error(`timed out waiting until ${what}`))
	})

describe("Artifacts API", () => {
	it("infers a content type from the file name, wherever the file sits", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/artifacts", {
					name: "Types",
					files: ["html", "dir/html", "index.html", "a/b.css"].map((path) => ({
						path,
						content: "x",
					})),
				})
				expect(created.status).toBe(201)
				const artifact = yield* json<ArtifactBody>(created)
				expect(artifact.files.map((file) => [file.path, file.content_type])).toEqual([
					["a/b.css", "text/css"],
					["dir/html", "application/octet-stream"],
					["html", "application/octet-stream"],
					["index.html", "text/html"],
				])
			}),
		))

	it("creates an artifact, adds a version, and reads files of each version back", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/artifacts", {
					name: "Report",
					files: [
						{ path: "index.html", content: "<h1>v1</h1>" },
						{ path: "assets/logo.png", content: Base64.encode(PNG_BYTES), encoding: "base64" },
					],
				})
				expect(created.status).toBe(201)
				const artifact = yield* json<ArtifactBody>(created)
				expect(artifact).toMatchObject({
					type: "artifact",
					name: "Report",
					version: 1,
					file_count: 2,
					total_bytes: 11 + PNG_BYTES.byteLength,
				})
				expect(artifact.id).toMatch(/^art_[0-9a-f]{24}$/u)
				expect(artifact.files.map((file) => [file.path, file.content_type, file.size])).toEqual([
					["assets/logo.png", "image/png", PNG_BYTES.byteLength],
					["index.html", "text/html", 11],
				])

				const added = yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 1,
					files: [{ path: "index.html", content: "<h1>v2</h1>", content_type: "text/plain" }],
				})
				expect(added.status).toBe(201)
				expect(yield* json<VersionBody>(added)).toMatchObject({
					type: "artifact_version",
					artifact_id: artifact.id,
					version: 2,
					file_count: 1,
					total_bytes: 11,
					files: [{ path: "index.html", content_type: "text/plain", size: 11 }],
				})

				const head = yield* json<ArtifactBody>(yield* call("GET", `/v1/artifacts/${artifact.id}`))
				expect(head).toMatchObject({ version: 2, file_count: 1, created_at: artifact.created_at })
				expect(head.files.map((file) => file.path)).toEqual(["index.html"])

				const first = yield* json<VersionBody>(
					yield* call("GET", `/v1/artifacts/${artifact.id}/versions/1`),
				)
				expect(first.files).toEqual(artifact.files)

				const text = yield* json<FileBody>(
					yield* call("GET", `/v1/artifacts/${artifact.id}/versions/1/file?file=index.html`),
				)
				expect(text).toMatchObject({
					type: "artifact_file",
					encoding: "utf8",
					content: "<h1>v1</h1>",
					content_type: "text/html",
				})
				const binary = yield* json<FileBody>(
					yield* call(
						"GET",
						`/v1/artifacts/${artifact.id}/versions/1/file?file=${encodeURIComponent("assets/logo.png")}`,
					),
				)
				expect(binary.encoding).toBe("base64")
				expect(binary.content).toBe(Base64.encode(PNG_BYTES))
				const second = yield* json<FileBody>(
					yield* call("GET", `/v1/artifacts/${artifact.id}/versions/2/file?file=index.html`),
				)
				expect(second.content).toBe("<h1>v2</h1>")
			}),
		))

	it("lists an artifact's versions newest first, a page at a time, without their files", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const artifact = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "Versions",
						files: [
							{ path: "index.html", content: "<h1>v1</h1>" },
							{ path: "notes.txt", content: "one" },
						],
					}),
				)
				const path = `/v1/artifacts/${artifact.id}/versions`
				expect(
					(yield* call("POST", path, {
						version: 1,
						files: [{ path: "index.html", content: "<h1>v2</h1>" }],
					})).status,
				).toBe(201)
				expect(
					(yield* call("POST", path, {
						version: 2,
						made_from: { artifact_id: artifact.id, version: 1 },
						files: [{ path: "extra.txt", content: "three" }],
					})).status,
				).toBe(201)

				interface VersionPage {
					readonly data: ReadonlyArray<
						Omit<VersionBody, "files"> & {
							readonly made_from: { readonly artifact_id: string; readonly version: number } | null
						}
					>
					readonly next_page: string | null
				}
				const all = yield* json<VersionPage>(yield* call("GET", path))
				expect(all.next_page).toBeNull()
				expect(all.data.map((entry) => [entry.version, entry.file_count, entry.made_from])).toEqual(
					[
						[3, 3, { artifact_id: artifact.id, version: 1 }],
						[2, 1, null],
						[1, 2, null],
					],
				)
				expect(all.data[2]).toMatchObject({
					type: "artifact_version",
					artifact_id: artifact.id,
					total_bytes: 14,
					capabilities: expect.any(Object),
					created_at: artifact.created_at,
				})
				expect(all.data.every((entry) => !("files" in entry))).toBe(true)

				const head = yield* json<VersionPage>(yield* call("GET", `${path}?limit=2`))
				expect(head.data.map((entry) => entry.version)).toEqual([3, 2])
				expect(head.next_page).toEqual(expect.any(String))
				const tail = yield* json<VersionPage>(
					yield* call("GET", `${path}?limit=2&page=${encodeURIComponent(head.next_page ?? "")}`),
				)
				expect(tail).toEqual({ data: [all.data[2]], next_page: null })

				const tampered = `${head.next_page ?? ""}0`
				expect((yield* call("GET", `${path}?page=${encodeURIComponent(tampered)}`)).status).toBe(
					400,
				)

				expect((yield* call("DELETE", `/v1/artifacts/${artifact.id}`)).status).toBe(200)
				expect((yield* call("GET", path)).status).toBe(404)
			}),
		))

	it("answers 404 for a missing artifact, version, and file, and 409 for a stale version", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const files = [{ path: "a.txt", content: "a" }]
				expect((yield* call("GET", "/v1/artifacts/art_missing")).status).toBe(404)
				expect(
					(yield* call("POST", "/v1/artifacts/art_missing/versions", { version: 1, files })).status,
				).toBe(404)
				expect((yield* call("DELETE", "/v1/artifacts/art_missing")).status).toBe(404)

				const artifact = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", { name: "A", files }),
				)
				expect((yield* call("GET", `/v1/artifacts/${artifact.id}/versions/2`)).status).toBe(404)
				expect((yield* call("GET", `/v1/artifacts/${artifact.id}/versions/0`)).status).toBe(400)
				expect(
					(yield* call("GET", `/v1/artifacts/${artifact.id}/versions/1/file?file=b.txt`)).status,
				).toBe(404)
				const stale = yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 2,
					files,
				})
				expect(stale.status).toBe(409)
				expect((yield* json<ErrorBody>(stale)).error.type).toBe("conflict_error")
				const invalid = [{ path: "a.bin", content: "***", encoding: "base64" }]
				expect(
					(yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
						version: 2,
						files: invalid,
					})).status,
				).toBe(409)
				expect(
					(yield* call("POST", "/v1/artifacts/art_missing/versions", {
						version: 1,
						files: invalid,
					})).status,
				).toBe(404)
				expect(
					(yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
						version: 1,
						files: invalid,
					})).status,
				).toBe(400)
				expect(
					(yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
						version: 1,
						files: [{ path: "a.txt", content: "b" }],
					})).status,
				).toBe(201)
				expect(
					(yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
						version: 1,
						files: invalid,
					})).status,
				).toBe(409)
			}),
		))

	it("keeps no bytes for a version that was refused", () =>
		withApi(({ call, store }) =>
			Effect.gen(function* () {
				yield* call("POST", "/v1/artifacts/art_missing/versions", {
					version: 1,
					files: [{ path: "a.txt", content: "orphan" }],
				})
				expect([...store.objects.keys()]).toEqual([])

				const artifact = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				const before = [...store.objects.keys()].sort()
				yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 7,
					files: [{ path: "a.txt", content: "stale" }],
				})
				expect([...store.objects.keys()].sort()).toEqual(before)
			}),
		))

	it("rejects unsafe paths, duplicates, bad base64, and oversized uploads with 400", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const create = (files: ReadonlyArray<unknown>) =>
					Effect.map(call("POST", "/v1/artifacts", { name: "A", files }), (res) => res.status)
				for (const path of [
					"",
					"/abs.txt",
					"../up.txt",
					"a/../b.txt",
					"a/./b.txt",
					"a//b.txt",
					"a/",
					String.raw`a\b.txt`,
					"a\nb.txt",
					".",
					"..",
					"x".repeat(513),
					String.fromCodePoint(0x1_f6_00).repeat(513),
					`a${String.fromCodePoint(0xd8_00)}`,
					`a${String.fromCodePoint(0x20_28)}b.txt`,
				]) {
					expect(yield* create([{ path, content: "x" }]), JSON.stringify(path)).toBe(400)
				}
				const joiner = String.fromCodePoint(0x20_0d)
				for (const path of [
					"a.txt",
					".well-known/x",
					"a..b/c.d",
					"dir/sub/file name.txt",
					"..a",
					`family${joiner}emoji.png`,
					String.fromCodePoint(0x1_f6_00).repeat(512),
					`${String.fromCodePoint(0x6_45, 0x6_cc, 0x20_0c, 0x6_2e)}.txt`,
				]) {
					expect(yield* create([{ path, content: "x" }]), JSON.stringify(path)).toBe(201)
				}
				expect(yield* create([])).toBe(400)
				expect(
					yield* create([
						{ path: "a.txt", content: "1" },
						{ path: "a.txt", content: "2" },
					]),
				).toBe(400)
				expect(yield* create([{ path: "a.bin", content: "***", encoding: "base64" }])).toBe(400)
				for (const paths of [
					["docs", "docs/index.md"],
					["docs/index.md", "docs"],
					["a/b", "a/b/c/d.txt"],
				]) {
					expect(
						yield* create(paths.map((path) => ({ path, content: "x" }))),
						paths.join(" + "),
					).toBe(400)
				}
				for (const paths of [
					["docs-old", "docs/x"],
					["a/b", "a/bc/d"],
					["a/b.txt", "a/b/c"],
				]) {
					expect(
						yield* create(paths.map((path) => ({ path, content: "x" }))),
						paths.join(" + "),
					).toBe(201)
				}
				expect(
					yield* create([{ path: "a.txt", content: "x", content_type: "text/html\r\nx: y" }]),
				).toBe(400)
				expect(
					yield* create([
						{
							path: "a.txt",
							content: "x",
							content_type: `text/${String.fromCodePoint(0x1_7f)}tuff`,
						},
					]),
				).toBe(400)
				expect(
					yield* create([
						{ path: "a.txt", content: "x", content_type: "Text/HTML; charset=UTF-8" },
					]),
				).toBe(201)
				for (const content_type of [
					'video/mp4; codecs="avc1.42E01E"',
					"text/plain; charset=utf-8; format=flowed",
				]) {
					expect(yield* create([{ path: "a.bin", content: "x", content_type }])).toBe(201)
				}
				expect(
					yield* create([{ path: "a.txt", content: `a${String.fromCodePoint(0xd8_00)}b` }]),
				).toBe(400)
				expect(
					yield* create(
						Array.from({ length: MAX_ARTIFACT_FILES + 1 }, (_, index) => ({
							path: `f${index}.txt`,
							content: "x",
						})),
					),
				).toBe(400)
				expect(
					yield* create([{ path: "big.txt", content: "x".repeat(MAX_INLINE_FILE_BYTES + 1) }]),
				).toBe(400)
				const chunk = "x".repeat(MAX_INLINE_FILE_BYTES)
				const count = Math.floor(MAX_INLINE_TOTAL_BYTES / MAX_INLINE_FILE_BYTES)
				expect(
					yield* create(
						Array.from({ length: count }, (_, index) => ({ path: `f${index}`, content: chunk })),
					),
				).toBe(201)
				expect(
					yield* create([
						...Array.from({ length: count }, (_, index) => ({ path: `f${index}`, content: chunk })),
						{ path: "one-more", content: "x" },
					]),
				).toBe(400)
			}),
		))

	it("replays an idempotent create and refuses the key for different files", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const body = { name: "A", files: [{ path: "a.txt", content: "a" }] }
				const headers = { "idempotency-key": "artifact-1" }
				const first = yield* json<ArtifactBody>(yield* call("POST", "/v1/artifacts", body, headers))
				const replay = yield* call("POST", "/v1/artifacts", body, headers)
				expect(replay.status).toBe(201)
				expect(yield* json<ArtifactBody>(replay)).toEqual(first)
				const changed = yield* call(
					"POST",
					"/v1/artifacts",
					{ name: "A", files: [{ path: "a.txt", content: "b" }] },
					headers,
				)
				expect(changed.status).toBe(409)
				expect(yield* json<unknown>(changed)).toMatchObject({
					type: "error",
					error: {
						type: "conflict_error",
						message: "Idempotency-Key was already used for a different request.",
						code: "idempotency_key_reused",
					},
				})
				const renamed = yield* call("POST", "/v1/artifacts", { ...body, name: "B" }, headers)
				expect(renamed.status).toBe(409)
				expect(yield* json<ArtifactBody>(yield* call("GET", `/v1/artifacts/${first.id}`))).toEqual(
					first,
				)
				expect((yield* call("DELETE", `/v1/artifacts/${first.id}`)).status).toBe(200)
				const changedAfterDelete = yield* call(
					"POST",
					"/v1/artifacts",
					{ ...body, name: "B" },
					headers,
				)
				expect(changedAfterDelete.status).toBe(409)
				expect((yield* call("POST", "/v1/artifacts", body, headers)).status).toBe(404)
			}),
		))

	it("writes no bytes for an artifact that is already deleted", () =>
		withApi(({ call, store }) =>
			Effect.gen(function* () {
				const body = { name: "A", files: [{ path: "a.txt", content: "a" }] }
				const headers = { "idempotency-key": "gone" }
				const artifact = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", body, headers),
				)
				expect((yield* call("DELETE", `/v1/artifacts/${artifact.id}`)).status).toBe(200)
				expect((yield* call("POST", "/v1/artifacts", body, headers)).status).toBe(404)
				expect([...store.objects.keys()]).toEqual([])

				const racing = yield* json<ArtifactBody>(yield* call("POST", "/v1/artifacts", body))
				store.setBeforePut(
					Effect.asVoid(call("DELETE", `/v1/artifacts/${racing.id}`)).pipe(
						Effect.andThen(Effect.sync(() => store.setBeforePut(Effect.void))),
					),
				)
				const added = yield* call("POST", `/v1/artifacts/${racing.id}/versions`, {
					version: 1,
					files: [{ path: "a.txt", content: "late" }],
				})
				expect(added.status).toBe(404)
				expect([...store.objects.keys()]).toEqual([])
			}),
		))

	it("returns a file's exact text, including a leading byte order mark", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const content = `${String.fromCodePoint(0xfe_ff)}hi`
				const artifact = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "bom.txt", content }],
					}),
				)
				const file = yield* json<FileBody>(
					yield* call("GET", `/v1/artifacts/${artifact.id}/versions/1/file?file=bom.txt`),
				)
				expect(file).toMatchObject({ encoding: "utf8", size: 5, content })
			}),
		))

	it("accepts escaped uploads past the default body limit on create and on new versions", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const newlines = "\n".repeat(MAX_INLINE_FILE_BYTES)
				const files = [0, 1, 2].map((index) => ({ path: `f${index}.txt`, content: newlines }))
				expect(JSON.stringify({ files }).length).toBeGreaterThan(MAX_INLINE_TOTAL_BYTES)
				const created = yield* call("POST", "/v1/artifacts", { name: "A", files })
				expect(created.status).toBe(201)
				const artifact = yield* json<ArtifactBody>(created)
				const medium = [{ path: "a.txt", content: "x".repeat(MAX_REQUEST_BODY_BYTES * 2) }]
				expect(
					(yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
						version: 1,
						files: medium,
					})).status,
				).toBe(201)
				const oversized = [{ path: "a.txt", content: "\n".repeat(MAX_ARTIFACT_BODY_BYTES) }]
				const refusedCreate = yield* call("POST", "/v1/artifacts", { name: "A", files: oversized })
				expect(refusedCreate.status).toBe(413)
				expect((yield* json<ErrorBody>(refusedCreate)).error.message).toBe(
					ARTIFACT_BODY_TOO_LARGE_MESSAGE,
				)
				const refusedVersion = yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 2,
					files: oversized,
				})
				expect(refusedVersion.status).toBe(413)
				expect((yield* json<ErrorBody>(refusedVersion)).error.message).toBe(
					ARTIFACT_BODY_TOO_LARGE_MESSAGE,
				)

				const nul = String.fromCodePoint(0).repeat(MAX_INLINE_FILE_BYTES)
				const count = MAX_INLINE_TOTAL_BYTES / MAX_INLINE_FILE_BYTES
				const nulFiles = Array.from({ length: count }, (_, index) => ({
					path: `n${index}.bin`,
					content: nul,
				}))
				expect(JSON.stringify({ name: "A", files: nulFiles }).length).toBeGreaterThan(
					MAX_INLINE_TOTAL_BYTES * 6,
				)
				const escaped = yield* call("POST", "/v1/artifacts", { name: "A", files: nulFiles })
				expect(escaped.status).toBe(413)
				expect((yield* json<ErrorBody>(escaped)).error.message).toBe(
					ARTIFACT_BODY_TOO_LARGE_MESSAGE,
				)
				const base64 = yield* call("POST", "/v1/artifacts", {
					name: "A",
					files: nulFiles.map((file) => ({
						path: file.path,
						content: Base64.encode(new TextEncoder().encode(file.content)),
						encoding: "base64",
					})),
				})
				expect(base64.status).toBe(201)
				expect((yield* json<ArtifactBody>(base64)).total_bytes).toBe(MAX_INLINE_TOTAL_BYTES)

				const otherRefusal = yield* call("POST", "/v1/agents", {
					name: "A",
					model: "gpt-6.2-sol",
					system: "x".repeat(MAX_ARTIFACT_BODY_BYTES),
				})
				expect(otherRefusal.status).toBe(413)
				expect((yield* json<ErrorBody>(otherRefusal)).error.message).toBe(
					"Request body is too large.",
				)
			}),
		))

	it("accepts a full version of two-byte text sent as ASCII escapes", () =>
		withApi(({ postRaw }) =>
			Effect.gen(function* () {
				const escaped = `${String.fromCodePoint(0x5c)}u0436`.repeat(MAX_INLINE_FILE_BYTES / 2)
				const count = MAX_INLINE_TOTAL_BYTES / MAX_INLINE_FILE_BYTES
				const files = Array.from(
					{ length: count },
					(_, index) => `{"path":"f${index}.txt","content":"${escaped}"}`,
				)
				const body = `{"name":"A","files":[${files.join(",")}]}`
				expect(body.length).toBeGreaterThan(MAX_INLINE_TOTAL_BYTES * 2.9)
				const created = yield* postRaw("/v1/artifacts", body)
				expect(created.status).toBe(201)
				expect((yield* json<ArtifactBody>(created)).total_bytes).toBe(MAX_INLINE_TOTAL_BYTES)
			}),
		))

	it("answers 404, not 500, when a delete removes the bytes mid-read", () =>
		withApi(({ call, store }) =>
			Effect.gen(function* () {
				const artifact = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				store.setBeforeGet(
					Effect.asVoid(call("DELETE", `/v1/artifacts/${artifact.id}`)).pipe(
						Effect.andThen(Effect.sync(() => store.setBeforeGet(Effect.void))),
					),
				)
				expect((yield* call("GET", `/v1/artifacts/${artifact.id}/versions/1`)).status).toBe(404)
			}),
		))

	it("waits for an older version row the view has not served yet", () =>
		withApi(({ call, callLagging }) =>
			Effect.gen(function* () {
				const artifact = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 1,
					files: [{ path: "b.txt", content: "b" }],
				})
				const version = yield* callLagging(`/v1/artifacts/${artifact.id}/versions/1`)
				expect(version.status).toBe(200)
				expect((yield* json<VersionBody>(version)).files.map((file) => file.path)).toEqual([
					"a.txt",
				])
				expect((yield* callLagging(`/v1/artifacts/${artifact.id}/versions/3`)).status).toBe(404)
			}),
		))

	it("serves head and older versions directly from SQLite without a separate view", () =>
		withApi(({ call, callViewless, viewReads }) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/artifacts", {
					name: "A",
					files: [{ path: "a.txt", content: "one" }],
				})
				expect(created.status).toBe(201)
				const artifact = yield* json<ArtifactBody>(created)
				expect(artifact).toMatchObject({ version: 1, file_count: 1, total_bytes: 3 })
				expect(artifact.updated_at).toBe(artifact.created_at)
				const added = yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 1,
					files: [
						{ path: "b.txt", content: "two" },
						{ path: "c.txt", content: "three" },
					],
				})
				expect(added.status).toBe(201)
				expect(yield* json<VersionBody>(added)).toMatchObject({
					version: 2,
					file_count: 2,
					total_bytes: 8,
				})
				const head = yield* json<ArtifactBody>(
					yield* callViewless("GET", `/v1/artifacts/${artifact.id}`),
				)
				expect(head).toMatchObject({ version: 2, name: "A", file_count: 2, total_bytes: 8 })
				expect(head.created_at).toBe(artifact.created_at)
				expect(head.files.map((file) => file.path)).toEqual(["b.txt", "c.txt"])
				const link = yield* callViewless(
					"POST",
					`/v1/artifacts/${artifact.id}/versions/1/links`,
					{},
				)
				expect(link.status).toBe(201)
				expect(viewReads()).toBe(0)
				expect((yield* callViewless("GET", `/v1/artifacts/${artifact.id}/versions/2`)).status).toBe(
					200,
				)
				expect(
					(yield* callViewless("GET", `/v1/artifacts/${artifact.id}/versions/2/file?file=c.txt`))
						.status,
				).toBe(200)
				expect((yield* callViewless("GET", `/v1/artifacts/${artifact.id}/versions/1`)).status).toBe(
					200,
				)
				expect(viewReads()).toBeGreaterThan(0)
			}),
		))

	it("answers a read from the one state it read, though a version lands before the reply", () =>
		withApi(({ call, callInterleaved, afterNextRead }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "one" }],
					}),
				)
				afterNextRead(
					Effect.asVoid(
						call("POST", `/v1/artifacts/${id}/versions`, {
							version: 1,
							files: [{ path: "b.txt", content: "two" }],
						}),
					),
				)
				const head = yield* json<ArtifactBody>(yield* callInterleaved("GET", `/v1/artifacts/${id}`))
				expect(head).toMatchObject({ version: 1, file_count: 1, total_bytes: 3 })
				expect(head.files.map((file) => file.path)).toEqual(["a.txt"])
				expect(head.updated_at).toBe(head.created_at)
				const now = yield* json<ArtifactBody>(yield* call("GET", `/v1/artifacts/${id}`))
				expect(now.version).toBe(2)
				expect(now.files.map((file) => file.path)).toEqual(["b.txt"])
			}),
		))

	it("writes nothing back for a keyed replay after delete, even while the head view lags", () =>
		withApi(({ callViewless, store }) =>
			Effect.gen(function* () {
				const body = { name: "A", files: [{ path: "a.txt", content: "a" }] }
				const headers = { "idempotency-key": "replay-after-delete" }
				const created = yield* callViewless("POST", "/v1/artifacts", body, headers)
				expect(created.status).toBe(201)
				const { id } = yield* json<ArtifactBody>(created)
				expect((yield* callViewless("DELETE", `/v1/artifacts/${id}`)).status).toBe(200)
				expect([...store.objects.keys()]).toEqual([])
				expect((yield* callViewless("POST", "/v1/artifacts", body, headers)).status).toBe(404)
				expect([...store.objects.keys()]).toEqual([])
				store.setFailing(true)
				expect((yield* callViewless("POST", "/v1/artifacts", body, headers)).status).toBe(404)
				store.setFailing(false)
			}),
		))

	it("leaves nothing behind when a delete lands while a keyed create is writing", () =>
		withApi(({ callViewless, store }) =>
			Effect.gen(function* () {
				const body = { name: "A", files: [{ path: "a.txt", content: "a" }] }
				const headers = { "idempotency-key": "delete-during-write" }
				store.setBeforePut(
					Effect.gen(function* () {
						store.setBeforePut(Effect.void)
						const inner = yield* callViewless("POST", "/v1/artifacts", body, headers)
						const { id } = yield* json<ArtifactBody>(inner)
						yield* callViewless("DELETE", `/v1/artifacts/${id}`)
					}),
				)
				expect((yield* callViewless("POST", "/v1/artifacts", body, headers)).status).toBe(404)
				expect([...store.objects.keys()]).toEqual([])
			}),
		))

	it("releases the partial upload of a create that storage refused part-way once its reservation expires", () =>
		withApi(({ call, store, expire, reservationsOf }) =>
			Effect.gen(function* () {
				store.setFailManifest(true)
				const failed = yield* call("POST", "/v1/artifacts", {
					name: "A",
					files: [
						{ path: "a.txt", content: "a" },
						{ path: "b.txt", content: "b" },
					],
				})
				expect(failed.status).toBe(503)
				store.setFailManifest(false)
				const [id, ...others] = artifactIdsIn(store)
				expect(others).toEqual([])
				expect(store.objects.size).toBe(2)
				yield* expire(id ?? "", (yield* reservationsOf(id ?? "")).open)
				yield* eventually(
					Effect.sync(() => store.objects.size === 0),
					"the partial upload is released",
				)
			}),
		))

	it("reads the head at the version the artifact has committed, not an older projection", () =>
		withApi(({ call, callViewless }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "one" }],
					}),
				)
				expect(
					(yield* json<ArtifactBody>(yield* callViewless("GET", `/v1/artifacts/${id}`))).version,
				).toBe(1)
				yield* call("POST", `/v1/artifacts/${id}/versions`, {
					version: 1,
					files: [{ path: "b.txt", content: "two" }],
				})
				const head = yield* json<ArtifactBody>(yield* callViewless("GET", `/v1/artifacts/${id}`))
				expect(head.version).toBe(2)
				expect(head.files.map((file) => file.path)).toEqual(["b.txt"])
			}),
		))

	it("answers a keyed replay with the artifact as its create made it", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const body = { name: "A", files: [{ path: "a.txt", content: "one" }] }
				const headers = { "idempotency-key": "create-as-made" }
				const created = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", body, headers),
				)
				yield* call("POST", `/v1/artifacts/${created.id}/versions`, {
					version: 1,
					files: [{ path: "b.txt", content: "two" }],
				})
				expect((yield* call("POST", `/v1/artifacts/${created.id}/publication`, {})).status).toBe(
					200,
				)
				expect(created).toMatchObject({ publication: null })
				expect(
					yield* json<ArtifactBody>(yield* call("POST", "/v1/artifacts", body, headers)),
				).toEqual(created)
			}),
		))

	it("asks for a retry when the read after a committed version fails", () =>
		withApi(({ call, steerReads, callSteered }) =>
			Effect.gen(function* () {
				const artifact = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				steerReads((n) => (n === 2 ? "die" : "real"))
				const unreadable = yield* callSteered("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 1,
					files: [{ path: "a.txt", content: "b" }],
				})
				expect(unreadable.status).toBe(503)
				expect(unreadable.headers.get("x-should-retry")).toBe("true")
				const replayed = yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 1,
					files: [{ path: "a.txt", content: "b" }],
				})
				expect(replayed.status).toBe(201)
				expect(yield* json<unknown>(replayed)).toMatchObject({ version: 2 })
				const version = yield* call("GET", `/v1/artifacts/${artifact.id}/versions/2`)
				expect(version.status).toBe(200)
			}),
		))

	it("asks for a retry when the read after a committed create fails", () =>
		withApi(({ call, steerReads, callSteered }) =>
			Effect.gen(function* () {
				steerReads((n) => (n === 2 ? "die" : "real"))
				const body = { name: "A", files: [{ path: "a.txt", content: "a" }] }
				const key = { "Idempotency-Key": "artifact-read-fails" }
				const created = yield* callSteered("POST", "/v1/artifacts", body, key)
				expect(created.status).toBe(503)
				expect(created.headers.get("x-should-retry")).toBe("true")
				const replayed = yield* call("POST", "/v1/artifacts", body, key)
				expect(replayed.status).toBe(201)
				expect(yield* json<ArtifactBody>(replayed)).toMatchObject({ name: "A", version: 1 })
			}),
		))

	it("lets a delete that overlapped another delete finish with 200 and purge", () =>
		withApi(({ call, steerReads, callSteered, store }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				steerReads((n) => (n === 2 ? "stale" : "real"))
				yield* callSteered("GET", `/v1/artifacts/${id}`)
				store.setBeforeDelete(Effect.sync(() => store.setFailing(true)))
				expect((yield* call("DELETE", `/v1/artifacts/${id}`)).status).toBe(503)
				store.setBeforeDelete(Effect.void)
				store.setFailing(false)
				expect([...store.objects.keys()].length).toBeGreaterThan(0)
				const overlapping = yield* callSteered("DELETE", `/v1/artifacts/${id}`)
				expect(overlapping.status).toBe(200)
				expect([...store.objects.keys()]).toEqual([])
			}),
		))

	it("deletes a prefix page by page until nothing is left", async () => {
		const keys = new Set(Array.from({ length: 2500 }, (_, index) => `k${index}`))
		const pages: Array<number> = []
		await Effect.runPromise(
			deleteUntilEmpty(
				Effect.sync(() => [...keys].slice(0, 1000)),
				(page) =>
					Effect.sync(() => {
						pages.push(page.length)
						for (const key of page) {
							keys.delete(key)
						}
					}),
			),
		)
		expect(pages).toEqual([1000, 1000, 500])
		expect(keys.size).toBe(0)
	})

	it("deletes the artifact and every stored byte, and a repeated delete finishes a failed purge", () =>
		withApi(({ call, store }) =>
			Effect.gen(function* () {
				const keep = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "Keep",
						files: [{ path: "a.txt", content: "keep" }],
					}),
				)
				const artifact = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "Drop",
						files: [{ path: "a.txt", content: "drop" }],
					}),
				)
				const owned = () =>
					[...store.objects.keys()].filter((key) =>
						key.startsWith(artifactPrefix(SCOPE, artifact.id)),
					)
				expect(owned()).toHaveLength(2)

				store.setBeforeDelete(Effect.sync(() => store.setFailing(true)))
				expect((yield* call("DELETE", `/v1/artifacts/${artifact.id}`)).status).toBe(503)
				store.setBeforeDelete(Effect.void)
				store.setFailing(false)
				expect(owned()).toHaveLength(2)
				expect((yield* call("GET", `/v1/artifacts/${artifact.id}`)).status).toBe(404)
				expect((yield* call("GET", `/v1/artifacts/${artifact.id}/versions/1`)).status).toBe(404)
				expect(
					(yield* call("GET", `/v1/artifacts/${artifact.id}/versions/1/file?file=a.txt`)).status,
				).toBe(404)

				const again = yield* call("DELETE", `/v1/artifacts/${artifact.id}`)
				expect(again.status).toBe(200)
				expect(yield* json<{ id: string; type: string }>(again)).toEqual({
					id: artifact.id,
					type: "artifact_deleted",
				})
				expect(owned()).toEqual([])
				expect(
					[...store.objects.keys()].filter((key) => key.startsWith(artifactPrefix(SCOPE, keep.id))),
				).toHaveLength(2)
				expect(
					(yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
						version: 1,
						files: [{ path: "a.txt", content: "back" }],
					})).status,
				).toBe(404)
			}),
		))

	it("keeps the files and deletes of each jurisdiction apart", () =>
		withApi(({ call, store, build, serviceIn }) =>
			Effect.gen(function* () {
				const files = [{ path: "a.txt", content: "a" }]
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", { name: "A", files }),
				)
				const eu = yield* serviceIn("eu")
				const built = yield* build(files)
				yield* Effect.orDie(eu.stage(id, built, null))
				const keysIn = (scope: string) =>
					[...store.objects.keys()]
						.flatMap((key) =>
							key.startsWith(artifactPrefix(scope, id))
								? [key.slice(artifactPrefix(scope, id).length)]
								: [],
						)
						.sort()
				const euKeys = keysIn("eu")
				expect(euKeys).toHaveLength(2)
				expect(keysIn(SCOPE)).toEqual(euKeys)

				expect((yield* call("DELETE", `/v1/artifacts/${id}`)).status).toBe(200)
				expect(keysIn(SCOPE)).toEqual([])
				expect(keysIn("eu")).toEqual(euKeys)
				const [blob] = built.blobs
				expect(yield* Effect.orDie(eu.getBlob(id, blob?.sha256 ?? ""))).toEqual(blob?.bytes)
			}),
		))

	it("answers 503 and commits nothing when storage is down", () =>
		withApi(({ call, store, statusForKey }) =>
			Effect.gen(function* () {
				store.setFailing(true)
				const failed = yield* call(
					"POST",
					"/v1/artifacts",
					{ name: "A", files: [{ path: "a.txt", content: "a" }] },
					{ "idempotency-key": "retry-me" },
				)
				expect(failed.status).toBe(503)
				store.setFailing(false)
				expect(yield* statusForKey("retry-me")).toBe("")
				const retried = yield* call(
					"POST",
					"/v1/artifacts",
					{ name: "A", files: [{ path: "a.txt", content: "a" }] },
					{ "idempotency-key": "retry-me" },
				)
				expect(retried.status).toBe(201)
				const artifact = yield* json<ArtifactBody>(retried)
				expect(artifact.version).toBe(1)
				expect(
					(yield* call("GET", `/v1/artifacts/${artifact.id}/versions/1/file?file=a.txt`)).status,
				).toBe(200)
			}),
		))

	it("commits the winner's version and serves nothing of the loser's when two writers race", () =>
		withApi(({ call, store }) =>
			Effect.gen(function* () {
				const shared = { path: "shared.txt", content: "shared" }
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [shared, { path: "one.txt", content: "one" }],
					}),
				)
				let winner: Response | undefined
				store.setBeforePut(
					Effect.gen(function* () {
						store.setBeforePut(Effect.void)
						winner = yield* call("POST", `/v1/artifacts/${id}/versions`, {
							version: 1,
							files: [shared, { path: "b.txt", content: "winner" }],
						})
					}),
				)
				const loser = yield* call("POST", `/v1/artifacts/${id}/versions`, {
					version: 1,
					files: [shared, { path: "a.txt", content: "loser" }],
				})
				expect(winner?.status).toBe(201)
				expect(loser.status).toBe(409)
				const read = (version: number, path: string) =>
					call("GET", `/v1/artifacts/${id}/versions/${version}/file?file=${path}`)
				expect((yield* json<FileBody>(yield* read(1, "one.txt"))).content).toBe("one")
				expect((yield* json<FileBody>(yield* read(2, "shared.txt"))).content).toBe("shared")
				expect((yield* json<FileBody>(yield* read(2, "b.txt"))).content).toBe("winner")
				expect((yield* read(2, "a.txt")).status).toBe(404)
				expect((yield* call("DELETE", `/v1/artifacts/${id}`)).status).toBe(200)
				expect(store.objects.size).toBe(0)
			}),
		))

	it("keeps the head version intact when a version's upload fails part-way", () =>
		withApi(({ call, store }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				store.setFailManifest(true)
				const failed = yield* call("POST", `/v1/artifacts/${id}/versions`, {
					version: 1,
					files: [
						{ path: "a.txt", content: "a" },
						{ path: "b.txt", content: "new" },
					],
				})
				store.setFailManifest(false)
				expect(failed.status).toBe(503)
				expect((yield* json<ArtifactBody>(yield* call("GET", `/v1/artifacts/${id}`))).version).toBe(
					1,
				)
				const file = yield* call("GET", `/v1/artifacts/${id}/versions/1/file?file=a.txt`)
				expect((yield* json<FileBody>(file)).content).toBe("a")
			}),
		))

	it("finishes a keyed create on retry after its first attempt failed part-way", () =>
		withApi(({ call, store, statusForKey }) =>
			Effect.gen(function* () {
				const body = {
					name: "A",
					files: [
						{ path: "a.txt", content: "a" },
						{ path: "b.txt", content: "b" },
					],
				}
				const headers = { "idempotency-key": "partial" }
				store.setFailManifest(true)
				expect((yield* call("POST", "/v1/artifacts", body, headers)).status).toBe(503)
				expect(yield* statusForKey("partial")).toBe("")
				store.setFailManifest(false)
				const retried = yield* call("POST", "/v1/artifacts", body, headers)
				expect(retried.status).toBe(201)
				const { id } = yield* json<ArtifactBody>(retried)
				for (const file of body.files) {
					const read = yield* call("GET", `/v1/artifacts/${id}/versions/1/file?file=${file.path}`)
					expect((yield* json<FileBody>(read)).content).toBe(file.content)
				}
			}),
		))

	it("stores a file a new version keeps without writing it again", () =>
		withApi(({ call, store, build }) =>
			Effect.gen(function* () {
				const keep = { path: "keep.txt", content: "keep" }
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [keep, { path: "a.txt", content: "1" }],
					}),
				)
				const [blob] = (yield* build([keep])).blobs
				const key = artifactBlobKey(SCOPE, id, blob?.sha256 ?? "")
				expect(store.putCount(key)).toBe(1)
				for (const version of [1, 2]) {
					const added = yield* call("POST", `/v1/artifacts/${id}/versions`, {
						version,
						files: [keep, { path: "b.txt", content: String(version) }],
					})
					expect(added.status).toBe(201)
				}
				expect(store.putCount(key)).toBe(1)
			}),
		))

	it("keeps a file of the replaced version by its sha256, without sending or storing it again", () =>
		withApi(({ call, store }) =>
			Effect.gen(function* () {
				const created = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "Site",
						files: [
							{ path: "index.html", content: "<h1>home</h1>" },
							{ path: "app.js", content: "start()" },
						],
					}),
				)
				const sha = (path: string) => created.files.find((file) => file.path === path)?.sha256 ?? ""
				const key = artifactBlobKey(SCOPE, created.id, sha("app.js"))
				const body = {
					version: 1,
					files: [
						{ path: "index.html", content: "<h1>fixed</h1>" },
						{ path: "app.js", sha256: sha("app.js") },
						{ path: "old/index.html", sha256: sha("index.html") },
					],
				}
				const added = yield* call("POST", `/v1/artifacts/${created.id}/versions`, body)
				expect(added.status).toBe(201)
				const version = yield* json<VersionBody>(added)
				expect(version.files.map((file) => [file.path, file.content_type])).toEqual([
					["app.js", "text/javascript"],
					["index.html", "text/html"],
					["old/index.html", "text/html"],
				])
				expect(version.total_bytes).toBe(
					"<h1>fixed</h1>".length + "start()".length + "<h1>home</h1>".length,
				)
				expect(store.putCount(key)).toBe(1)
				const read = (path: string) =>
					Effect.flatMap(
						call("GET", `/v1/artifacts/${created.id}/versions/2/file?file=${path}`),
						json<FileBody>,
					)
				expect((yield* read("app.js")).content).toBe("start()")
				expect((yield* read("old/index.html")).content).toBe("<h1>home</h1>")

				const resent = yield* call("POST", `/v1/artifacts/${created.id}/versions`, body)
				expect(resent.status).toBe(201)
				expect((yield* json<VersionBody>(resent)).version).toBe(2)

				const missing = yield* call("POST", `/v1/artifacts/${created.id}/versions`, {
					version: 2,
					files: [{ path: "gone.txt", sha256: "0".repeat(64) }],
				})
				expect(missing.status).toBe(400)
				expect((yield* json<ErrorBody>(missing)).error.message).toContain(
					"not a file of the current version",
				)
				const onCreate = yield* call("POST", "/v1/artifacts", {
					name: "New",
					files: [{ path: "a.txt", sha256: sha("app.js") }],
				})
				expect(onCreate.status).toBe(400)
			}),
		))

	it("answers a resent version that kept files with the committed version, without reading a view", () =>
		withApi(({ call, callViewless, viewReads }) =>
			Effect.gen(function* () {
				const created = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "Site",
						files: [
							{ path: "index.html", content: "<h1>home</h1>" },
							{ path: "app.js", content: "start()" },
						],
					}),
				)
				const kept = created.files.find((file) => file.path === "app.js")?.sha256 ?? ""
				const body = {
					version: 1,
					files: [
						{ path: "index.html", content: "<h1>fixed</h1>" },
						{ path: "app.js", sha256: kept },
					],
				}
				const path = `/v1/artifacts/${created.id}/versions`
				expect((yield* call("POST", path, body)).status).toBe(201)
				const resent = yield* callViewless("POST", path, body)
				expect(resent.status).toBe(201)
				const replayed = yield* json<VersionBody>(resent)
				expect(replayed.version).toBe(2)
				const changed = yield* callViewless("POST", path, {
					...body,
					files: [{ path: "app.js", sha256: kept }],
				})
				expect(changed.status).toBe(409)
				const introduced = replayed.files.find((file) => file.path === "index.html")?.sha256
				const sameAsHead = yield* callViewless("POST", path, {
					version: 1,
					files: [
						{ path: "index.html", sha256: introduced ?? "" },
						{ path: "app.js", sha256: kept },
					],
				})
				expect(sameAsHead.status).toBe(409)
				expect(viewReads()).toBe(1)
			}),
		))

	it("lists each artifact's size and publication without its files or a storage read", () =>
		withApi(({ call, store }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "Listed",
						files: [
							{ path: "a.txt", content: "aa" },
							{ path: "b.txt", content: "bbb" },
						],
					}),
				)
				yield* call("POST", `/v1/artifacts/${id}/versions`, {
					version: 1,
					files: [{ path: "c.txt", content: "c" }],
				})
				let reads = 0
				store.setBeforeGet(
					Effect.sync(() => {
						reads += 1
					}),
				)
				const page = yield* json<{
					readonly data: ReadonlyArray<Omit<ArtifactBody, "files"> & { readonly files?: never }>
				}>(yield* call("GET", "/v1/artifacts"))
				store.setBeforeGet(Effect.void)
				const listed = page.data.find((artifact) => artifact.id === id)
				expect(listed).toMatchObject({
					version: 2,
					file_count: 1,
					total_bytes: 1,
					publication: null,
				})
				expect(listed).not.toHaveProperty("files")
				expect(reads).toBe(0)
			}),
		))

	it("searches literal Artifact names before paging and excludes deleted matches", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const create = (name: string) =>
					Effect.flatMap(
						call("POST", "/v1/artifacts", {
							name,
							files: [{ path: "guide.txt", content: "Review one book." }],
						}),
						json<ArtifactBody>,
					)
				const saved = yield* create("Café %_! Guide")
				yield* create("Café ABC Guide")
				const name = "  cafe\u0301 %_!  "
				const query = new URLSearchParams({ name, limit: "1" })
				const read = (params: URLSearchParams) =>
					Effect.flatMap(
						call("GET", `/v1/artifacts?${params}`),
						json<{
							readonly data: ReadonlyArray<{ readonly id: string }>
							readonly next_page: string | null
						}>,
					)
				const first = yield* read(query)
				expect(first.data.map(({ id }) => id)).toEqual([saved.id])
				expect(first.next_page).toBeNull()
				const deleted = yield* create("Café %_! Deleted guide")
				expect((yield* call("DELETE", `/v1/artifacts/${deleted.id}`)).status).toBe(200)
				const immediately = yield* read(new URLSearchParams({ name }))
				expect(immediately.data.map(({ id }) => id)).toEqual([saved.id])
				yield* eventually(
					read(query).pipe(
						Effect.map(({ data, next_page }) => {
							expect(data.some(({ id }) => id === deleted.id)).toBe(false)
							return data[0]?.id === saved.id && next_page === null
						}),
					),
					"the deleted Artifact leaves the search index",
				)
			}),
		))

	it("keeps the files of a version that never committed until the artifact is deleted", () =>
		withApi(({ call, store, service, build }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				const before = store.objects.size
				yield* Effect.orDie(
					service.stage(
						id,
						yield* build([
							{ path: "a.txt", content: "a" },
							{ path: "c.txt", content: "crashed" },
						]),
						null,
					),
				)
				expect(store.objects.size).toBe(before + 2)
				const file = yield* call("GET", `/v1/artifacts/${id}/versions/1/file?file=a.txt`)
				expect((yield* json<FileBody>(file)).content).toBe("a")
				expect((yield* call("DELETE", `/v1/artifacts/${id}`)).status).toBe(200)
				expect(store.objects.size).toBe(0)
			}),
		))

	it("keeps the bytes of a version whose commit outcome is unknown", () =>
		withApi(({ call, callLostReply }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				const lost = yield* callLostReply(`/v1/artifacts/${id}/versions`, {
					version: 1,
					files: [{ path: "b.txt", content: "kept" }],
				})
				expect(lost.status).toBe(500)
				const file = yield* call("GET", `/v1/artifacts/${id}/versions/2/file?file=b.txt`)
				expect(file.status).toBe(200)
				expect((yield* json<FileBody>(file)).content).toBe("kept")
			}),
		))

	it("answers a resent version upload with the version it already committed", () =>
		withApi(({ call, callLostReply }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				const body = { version: 1, files: [{ path: "b.txt", content: "kept" }] }
				const lost = yield* callLostReply(`/v1/artifacts/${id}/versions`, body)
				expect(lost.status).toBe(500)
				const resent = yield* call("POST", `/v1/artifacts/${id}/versions`, body)
				expect(resent.status).toBe(201)
				expect((yield* json<VersionBody>(resent)).version).toBe(2)
				const head = yield* call("GET", `/v1/artifacts/${id}`)
				expect((yield* json<ArtifactBody>(head)).version).toBe(2)
			}),
		))

	it("refuses a resend whose files differ from the committed version", () =>
		withApi(({ call, callLostReply }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				const lost = yield* callLostReply(`/v1/artifacts/${id}/versions`, {
					version: 1,
					files: [{ path: "b.txt", content: "kept" }],
				})
				expect(lost.status).toBe(500)
				const resent = yield* call("POST", `/v1/artifacts/${id}/versions`, {
					version: 1,
					files: [{ path: "b.txt", content: "other" }],
				})
				expect(resent.status).toBe(409)
			}),
		))

	it("commits one version when the same upload arrives twice at once", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				const body = { version: 1, files: [{ path: "b.txt", content: "kept" }] }
				const [first, second] = yield* Effect.all(
					[
						call("POST", `/v1/artifacts/${id}/versions`, body),
						call("POST", `/v1/artifacts/${id}/versions`, body),
					],
					{ concurrency: 2 },
				)
				expect(first.status).toBe(201)
				expect(second.status).toBe(201)
				expect((yield* json<VersionBody>(first)).version).toBe(2)
				expect((yield* json<VersionBody>(second)).version).toBe(2)
				const head = yield* call("GET", `/v1/artifacts/${id}`)
				expect((yield* json<ArtifactBody>(head)).version).toBe(2)
			}),
		))

	it("refuses a resend once a later version exists", () =>
		withApi(({ call, callLostReply }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				const body = { version: 1, files: [{ path: "b.txt", content: "kept" }] }
				const lost = yield* callLostReply(`/v1/artifacts/${id}/versions`, body)
				expect(lost.status).toBe(500)
				const next = yield* call("POST", `/v1/artifacts/${id}/versions`, {
					version: 2,
					files: [{ path: "c.txt", content: "c" }],
				})
				expect(next.status).toBe(201)
				const resent = yield* call("POST", `/v1/artifacts/${id}/versions`, body)
				expect(resent.status).toBe(409)
			}),
		))

	it("answers 404 and keeps no bytes when a delete lands between a version's upload and its commit", () =>
		withApi(({ call, store }) =>
			Effect.gen(function* () {
				const { id } = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [{ path: "a.txt", content: "a" }],
					}),
				)
				store.setAfterStage(
					Effect.gen(function* () {
						store.setAfterStage(Effect.void)
						expect((yield* call("DELETE", `/v1/artifacts/${id}`)).status).toBe(200)
					}),
				)
				const added = yield* call("POST", `/v1/artifacts/${id}/versions`, {
					version: 1,
					files: [{ path: "b.txt", content: "late" }],
				})
				expect(added.status).toBe(404)
				expect([...store.objects.keys()]).toEqual([])
			}),
		))

	describe("creates and deletes whose request did not finish", () => {
		const files = [
			{ path: "a.txt", content: "a" },
			{ path: "b.txt", content: "b" },
		]

		it("releases the files of a create that never landed once its reservation expires", () =>
			withApi(({ callSteeredSend, steerSends, store, reservationsOf, expire }) =>
				Effect.gen(function* () {
					steerSends((command) => (command === "CreateArtifact" ? "lost" : "real"))
					expect((yield* callSteeredSend("/v1/artifacts", { name: "A", files })).status).toBe(500)
					const [id] = artifactIdsIn(store)
					const writeId = (yield* reservationsOf(id ?? "")).open
					expect(writeId).toBe(1)
					expect(store.objects.size).toBe(3)
					yield* expire(id ?? "", writeId)
					yield* eventually(
						Effect.sync(() => store.objects.size === 0),
						"the files are released",
					)
					expect((yield* reservationsOf(id ?? "")).open).toBe(0)
				}),
			))

		it("keeps a create that landed although its reply was lost", () =>
			withApi(({ call, callSteeredSend, steerSends, store, expire, reservationsOf }) =>
				Effect.gen(function* () {
					steerSends((command) => (command === "CreateArtifact" ? "landed" : "real"))
					expect((yield* callSteeredSend("/v1/artifacts", { name: "A", files })).status).toBe(500)
					const [id] = artifactIdsIn(store)
					yield* expire(id ?? "", (yield* reservationsOf(id ?? "")).made)
					const file = yield* call("GET", `/v1/artifacts/${id}/versions/1/file?file=b.txt`)
					expect((yield* json<FileBody>(file)).content).toBe("b")
					expect(store.objects.size).toBe(3)
				}),
			))

		it("refuses a create that stalls past its reservation, and a retry with the same key succeeds", () =>
			withApi(({ call, callSteeredSend, holdSend, store, reservationsOf, expire, statusForKey }) =>
				Effect.gen(function* () {
					const headers = { "idempotency-key": "stalled-then-retried" }
					const held = yield* holdSend("CreateArtifact")
					const stalled = yield* Effect.forkDetach(
						callSteeredSend("/v1/artifacts", { name: "A", files }, headers),
					)
					yield* held.reached
					const [id] = artifactIdsIn(store)
					yield* expire(id ?? "", (yield* reservationsOf(id ?? "")).open)
					yield* eventually(
						Effect.sync(() => store.objects.size === 0),
						"the files are released",
					)
					yield* held.release
					expect((yield* Fiber.join(stalled)).status).toBe(503)
					expect(yield* statusForKey("stalled-then-retried")).toBe("")
					const retried = yield* call("POST", "/v1/artifacts", { name: "A", files }, headers)
					expect(retried.status).toBe(201)
					expect(yield* statusForKey("stalled-then-retried")).toBe("active")
					const file = yield* call("GET", `/v1/artifacts/${id}/versions/1/file?file=a.txt`)
					expect((yield* json<FileBody>(file)).content).toBe("a")
				}),
			))

		it("keeps a retry's files when the reservation of an earlier attempt expires after it", () =>
			withApi(({ call, callSteeredSend, steerSends, store, reservationsOf, expire }) =>
				Effect.gen(function* () {
					const headers = { "idempotency-key": "expired-under-a-retry" }
					steerSends((command) => (command === "CreateArtifact" ? "lost" : "real"))
					expect(
						(yield* callSteeredSend("/v1/artifacts", { name: "A", files }, headers)).status,
					).toBe(500)
					const [id] = artifactIdsIn(store)
					const first = (yield* reservationsOf(id ?? "")).open
					expect((yield* call("POST", "/v1/artifacts", { name: "A", files }, headers)).status).toBe(
						201,
					)
					yield* expire(id ?? "", first)
					yield* Effect.sleep("50 millis")
					const file = yield* call("GET", `/v1/artifacts/${id}/versions/1/file?file=b.txt`)
					expect((yield* json<FileBody>(file)).content).toBe("b")
				}),
			))

		it("releases a failed create's files when a retry dies between its reservation and its upload", () =>
			withApi(({ call, callSteeredSend, steerSends, store, reservationsOf, expire }) =>
				Effect.gen(function* () {
					const headers = { "idempotency-key": "retry-died-before-upload" }
					steerSends((command) => (command === "CreateArtifact" ? "lost" : "real"))
					expect(
						(yield* callSteeredSend("/v1/artifacts", { name: "A", files }, headers)).status,
					).toBe(500)
					const [id] = artifactIdsIn(store)
					expect(store.objects.size).toBe(3)
					store.setBeforePut(
						Effect.suspend(() => {
							store.setBeforePut(Effect.void)
							return Effect.die(new Error("the retry died before its upload"))
						}),
					)
					expect((yield* call("POST", "/v1/artifacts", { name: "A", files }, headers)).status).toBe(
						500,
					)
					expect(yield* reservationsOf(id ?? "")).toEqual({ made: 2, open: 2 })
					yield* expire(id ?? "", 1)
					expect(store.objects.size).toBe(3)
					yield* expire(id ?? "", 2)
					yield* eventually(
						Effect.sync(() => store.objects.size === 0),
						"the files are released",
					)
				}),
			))

		it("uploads nothing when a keyed create's reservation is refused because the create already landed", () =>
			withApi(({ call, callSteeredSend, holdSend, store }) =>
				Effect.gen(function* () {
					const headers = { "idempotency-key": "reserve-lost-the-race" }
					const body = { name: "A", files }
					const held = yield* holdSend("ReserveArtifact")
					const slow = yield* Effect.forkDetach(callSteeredSend("/v1/artifacts", body, headers))
					yield* held.reached
					expect((yield* call("POST", "/v1/artifacts", body, headers)).status).toBe(201)
					const puts = [...store.objects.keys()].map((key) => store.putCount(key))
					yield* held.release
					expect((yield* Fiber.join(slow)).status).toBe(201)
					expect([...store.objects.keys()].map((key) => store.putCount(key))).toEqual(puts)
				}),
			))

		it("purges a deleted artifact's files although the delete request died after it committed", () =>
			withApi(({ call, deleteSteeredSend, steerSends, store }) =>
				Effect.gen(function* () {
					const { id } = yield* json<ArtifactBody>(
						yield* call("POST", "/v1/artifacts", { name: "A", files }),
					)
					expect(store.objects.size).toBe(3)
					steerSends((command) => (command === "DeleteArtifact" ? "landed" : "real"))
					expect((yield* deleteSteeredSend(`/v1/artifacts/${id}`)).status).toBe(500)
					yield* eventually(
						Effect.sync(() => store.objects.size === 0),
						"the files are purged",
					)
					expect((yield* call("GET", `/v1/artifacts/${id}`)).status).toBe(404)
				}),
			))

		it("refuses files staged into an artifact after its purge", () =>
			withApi(({ call, service, build, store }) =>
				Effect.gen(function* () {
					const { id } = yield* json<ArtifactBody>(
						yield* call("POST", "/v1/artifacts", { name: "A", files }),
					)
					expect((yield* call("DELETE", `/v1/artifacts/${id}`)).status).toBe(200)
					const late = yield* Effect.exit(service.stage(id, yield* build(files), null))
					expect(Exit.isFailure(late)).toBe(true)
					expect(store.objects.size).toBe(0)
				}),
			))
	})
})

describe("Artifact bytes", () => {
	const bytesOf = (length: number) =>
		Uint8Array.from({ length }, (_, index) => (index * 37 + 11) % 256)
	const hexOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

	it("builds versions from uploaded files, and keeps its own copy of their bytes", () =>
		withApi(({ call, uploadFile, store }) =>
			Effect.gen(function* () {
				const data = bytesOf(300)
				const sha256 = hexOf(data)
				const file = yield* json<{ id: string }>(yield* uploadFile("data.bin", data))
				const created = yield* call("POST", "/v1/artifacts", {
					name: "Data",
					files: [
						{ path: "data.bin", file_id: file.id },
						{ path: "note.txt", content: "hi" },
					],
				})
				expect(created.status).toBe(201)
				const artifact = yield* json<ArtifactBody>(created)
				expect(artifact).toMatchObject({
					version: 1,
					file_count: 2,
					total_bytes: 302,
					files: [
						{ path: "data.bin", sha256, size: 300, content_type: "application/octet-stream" },
						{ path: "note.txt", size: 2 },
					],
				})
				const key = `artifacts/${DEFAULT_STORAGE_SCOPE}/${artifact.id}/blobs/${sha256}`
				expect(store.putCount(key)).toBe(1)

				const typed = yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 1,
					files: [
						{ path: "pictures/data.png", file_id: file.id, content_type: "image/png" },
						{ path: "data.bin", sha256 },
					],
				})
				expect(typed.status).toBe(201)
				expect((yield* json<VersionBody>(typed)).files).toMatchObject([
					{ path: "data.bin", sha256, content_type: "application/octet-stream" },
					{ path: "pictures/data.png", sha256, content_type: "image/png" },
				])
				expect(store.putCount(key)).toBe(1)

				expect((yield* call("DELETE", `/v1/files/${file.id}`)).status).toBe(200)
				const download = yield* call(
					"GET",
					`/v1/artifacts/${artifact.id}/versions/1/content?file=data.bin`,
				)
				expect(download.status).toBe(200)
				expect(new Uint8Array(yield* Effect.promise(() => download.arrayBuffer()))).toEqual(data)

				const gone = yield* call("POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 2,
					files: [{ path: "data.bin", file_id: file.id }],
				})
				expect(gone.status).toBe(404)
				expect((yield* json<ErrorBody>(gone)).error.message).toBe(`File ${file.id} not found.`)
				const unknown = yield* call("POST", "/v1/artifacts", {
					name: "Other",
					files: [{ path: "a.bin", file_id: "file_missing" }],
				})
				expect(unknown.status).toBe(404)

				expect((yield* call("DELETE", `/v1/artifacts/${artifact.id}`)).status).toBe(200)
				expect([...store.objects.keys()].filter((stored) => stored.includes(artifact.id))).toEqual(
					[],
				)
			}),
		))

	it("answers a retry with the committed artifact or version after the source file is deleted", () =>
		withApi(({ call, uploadFile }) =>
			Effect.gen(function* () {
				const file = yield* json<{ id: string }>(yield* uploadFile("data.bin", bytesOf(64)))
				const body = { name: "Kept", files: [{ path: "data.bin", file_id: file.id }] }
				const created = yield* call("POST", "/v1/artifacts", body, {
					"idempotency-key": "from-file",
				})
				expect(created.status).toBe(201)
				const artifact = yield* json<ArtifactBody>(created)
				const next = {
					version: 1,
					files: [
						{ path: "copy.bin", file_id: file.id },
						{ path: "note.txt", content: "hi" },
					],
				}
				const versions = `/v1/artifacts/${artifact.id}/versions`
				expect((yield* call("POST", versions, next)).status).toBe(201)

				expect((yield* call("DELETE", `/v1/files/${file.id}`)).status).toBe(200)
				const retried = yield* call("POST", "/v1/artifacts", body, {
					"idempotency-key": "from-file",
				})
				expect(retried.status).toBe(201)
				expect((yield* json<ArtifactBody>(retried)).id).toBe(artifact.id)
				const resent = yield* call("POST", versions, next)
				expect(resent.status).toBe(201)
				expect((yield* json<VersionBody>(resent)).version).toBe(2)

				const fresh = yield* call("POST", "/v1/artifacts", body, {
					"idempotency-key": "another-key",
				})
				expect(fresh.status).toBe(404)
				expect((yield* call("POST", versions, { ...next, version: 2 })).status).toBe(404)
			}),
		))

	it("keeps existing-version digests separate from imported file IDs", () =>
		withApi(({ call, uploadFile }) =>
			Effect.gen(function* () {
				const data = bytesOf(32)
				const digest = hexOf(data)
				const first = yield* json<{ id: string }>(yield* uploadFile("first.bin", data))
				const second = yield* json<{ id: string }>(yield* uploadFile("second.bin", data))
				const created = yield* call("POST", "/v1/artifacts", {
					name: "Version membership",
					files: [{ path: "original.txt", content: "original version" }],
				})
				expect(created.status).toBe(201)
				const { id } = yield* json<ArtifactBody>(created)
				const versions = `/v1/artifacts/${id}/versions`
				const mismatched = yield* call("POST", versions, {
					version: 1,
					files: [
						{ path: "new.bin", file_id: first.id },
						{ path: "alias.bin", sha256: digest },
					],
				})
				expect(mismatched.status).toBe(400)
				expect((yield* json<ErrorBody>(mismatched)).error.message).toContain(
					"not a file of the current version",
				)

				expect((yield* call("DELETE", `/v1/files/${first.id}`)).status).toBe(200)
				const entries = [
					{ path: "gone.bin", file_id: first.id },
					{ path: "ready.bin", file_id: second.id },
				]
				for (const files of [entries, entries.toReversed()]) {
					const refused = yield* call("POST", versions, { version: 1, files })
					expect(refused.status).toBe(404)
					expect((yield* json<ErrorBody>(refused)).error.message).toBe(
						`File ${first.id} not found.`,
					)
				}
				const accepted = yield* call("POST", versions, {
					version: 1,
					files: [{ path: "ready.bin", file_id: second.id }],
				})
				expect(accepted.status).toBe(201)
				expect((yield* json<VersionBody>(accepted)).version).toBe(2)
			}),
		))

	it("refuses an entry that names its bytes two ways", () =>
		withApi(({ call, uploadFile }) =>
			Effect.gen(function* () {
				const file = yield* json<{ id: string }>(yield* uploadFile("data.bin", bytesOf(8)))
				for (const entry of [
					{ path: "a.bin", file_id: file.id, content: "x" },
					{ path: "a.bin", file_id: file.id, sha256: "0".repeat(64) },
				]) {
					expect(
						(yield* call("POST", "/v1/artifacts", { name: "Both", files: [entry] })).status,
					).toBe(400)
				}
			}),
		))

	it("records what a version's artifact.json declares, and shows it on the artifact and each version", () =>
		withApi(({ call, uploadFile }) =>
			Effect.gen(function* () {
				const capabilities = {
					database: {
						collections: { responses: { visitors: "add" }, settings: { visitors: "read" } },
					},
				}
				const declaration = JSON.stringify({ capabilities })
				const page = { path: "index.html", content: "<h1>Form</h1>" }
				const created = yield* call("POST", "/v1/artifacts", {
					name: "Form",
					files: [page, { path: "artifact.json", content: declaration }],
				})
				expect(created.status).toBe(201)
				const artifact = yield* json<ArtifactBody & { capabilities: unknown }>(created)
				expect(artifact.capabilities).toEqual(capabilities)
				const path = `/v1/artifacts/${artifact.id}`
				const shown = (suffix: string) =>
					Effect.map(
						Effect.flatMap(call("GET", `${path}${suffix}`), (res) =>
							json<{ capabilities: unknown }>(res),
						),
						(body) => body.capabilities,
					)
				expect(yield* shown("")).toEqual(capabilities)
				expect(yield* shown("/versions/1")).toEqual(capabilities)

				const kept = artifact.files.find((file) => file.path === "artifact.json")?.sha256 ?? ""
				const second = yield* call("POST", `${path}/versions`, {
					version: 1,
					files: [
						{ path: "index.html", content: "<h1>Form, improved</h1>" },
						{ path: "artifact.json", sha256: kept },
					],
				})
				expect((yield* json<{ capabilities: unknown }>(second)).capabilities).toEqual(capabilities)

				const third = yield* call("POST", `${path}/versions`, { version: 2, files: [page] })
				expect((yield* json<{ capabilities: unknown }>(third)).capabilities).toEqual({})
				expect(yield* shown("")).toEqual({})
				expect(yield* shown("/versions/2")).toEqual(capabilities)
				expect(yield* shown("/versions/3")).toEqual({})

				const uploaded = yield* json<{ id: string }>(
					yield* uploadFile("artifact.json", new TextEncoder().encode(declaration)),
				)
				const fromFile = yield* call("POST", "/v1/artifacts", {
					name: "From a file",
					files: [page, { path: "artifact.json", file_id: uploaded.id }],
				})
				expect((yield* json<{ capabilities: unknown }>(fromFile)).capabilities).toEqual(
					capabilities,
				)
				const plain = yield* call("POST", "/v1/artifacts", {
					name: "Nothing declared",
					files: [page, { path: "artifact.json", content: "{}" }],
				})
				expect((yield* json<{ capabilities: unknown }>(plain)).capabilities).toEqual({})
			}),
		))

	it("answers a retried create with the committed artifact after the file that declared its capabilities is deleted", () =>
		withApi(({ call, uploadFile }) =>
			Effect.gen(function* () {
				const capabilities = { database: { collections: { votes: { visitors: "add" } } } }
				const declaration = yield* json<{ id: string }>(
					yield* uploadFile(
						"artifact.json",
						new TextEncoder().encode(JSON.stringify({ capabilities })),
					),
				)
				const body = {
					name: "Poll",
					files: [
						{ path: "index.html", content: "<h1>Poll</h1>" },
						{ path: "artifact.json", file_id: declaration.id },
					],
				}
				const key = { "idempotency-key": "poll" }
				const created = yield* json<ArtifactBody & { capabilities: unknown }>(
					yield* call("POST", "/v1/artifacts", body, key),
				)
				expect(created.capabilities).toEqual(capabilities)
				expect((yield* call("DELETE", `/v1/files/${declaration.id}`)).status).toBe(200)
				const retried = yield* call("POST", "/v1/artifacts", body, key)
				expect(retried.status).toBe(201)
				expect(yield* json(retried)).toMatchObject({ id: created.id, capabilities })
			}),
		))

	it("refuses a new version with an unusable artifact.json or a reserved path, and keeps the version before", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const page = { path: "index.html", content: "x" }
				const artifact = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", { name: "Page", files: [page] }),
				)
				const add = (files: ReadonlyArray<unknown>) =>
					Effect.map(
						call("POST", `/v1/artifacts/${artifact.id}/versions`, { version: 1, files }),
						(res) => res.status,
					)
				expect(yield* add([page, { path: "artifact.json", content: "[]" }])).toBe(400)
				expect(yield* add([page, { path: "_/data/votes", content: "x" }])).toBe(400)
				expect(
					yield* add([
						page,
						{ path: "artifact.json", content: `{"pad":"${"x".repeat(64 * 1024)}"}` },
					]),
				).toBe(400)
				expect(
					(yield* json<ArtifactBody>(yield* call("GET", `/v1/artifacts/${artifact.id}`))).version,
				).toBe(1)
				expect(yield* add([page, { path: "docs/artifact.json", content: "not read" }])).toBe(201)
			}),
		))

	it("refuses a version whose artifact.json cannot be used, or that holds files under the reserved directory", () =>
		withApi(({ call, statusForKey }) =>
			Effect.gen(function* () {
				const refusal = (files: ReadonlyArray<unknown>, key: string) =>
					Effect.flatMap(
						call("POST", "/v1/artifacts", { name: "Bad", files }, { "idempotency-key": key }),
						(res) =>
							Effect.map(json<ErrorBody>(res), ({ error }) => [res.status, error.message] as const),
					)
				const declared = (declaration: unknown) => [
					{ path: "index.html", content: "x" },
					{
						path: "artifact.json",
						content: typeof declaration === "string" ? declaration : JSON.stringify(declaration),
					},
				]
				const database = (collections: unknown) => ({ capabilities: { database: { collections } } })
				const cases: ReadonlyArray<readonly [string, unknown, string]> = [
					["not-json", "{", "it is not JSON"],
					["unknown-capability", { capabilities: { email: {} } }, "it may hold only"],
					["unknown-key", { capabilities: {}, theme: "dark" }, "it may hold only"],
					["bad-name", database({ Responses: { visitors: "add" } }), "it may hold only"],
					["bad-access", database({ responses: { visitors: "all" } }), "it may hold only"],
					[
						"too-many",
						database(
							Object.fromEntries(
								Array.from({ length: 17 }, (_, index) => [`c${index}`, { visitors: "read" }]),
							),
						),
						"it may hold only",
					],
				]
				for (const [key, declaration, reason] of cases) {
					const [status, message] = yield* refusal(declared(declaration), key)
					expect([key, status]).toEqual([key, 400])
					expect(message).toContain(`artifact.json cannot be used: ${reason}`)
					expect(yield* statusForKey(key)).toBe("")
				}
				for (const path of ["_/data.js", "_/data/responses", "_"]) {
					const [status, message] = yield* refusal([{ path, content: "x" }], `reserved-${path}`)
					expect([path, status]).toEqual([path, 400])
					expect(message).toContain("is reserved")
				}
				expect(
					(yield* call("POST", "/v1/artifacts", {
						name: "Fine",
						files: [{ path: "_private/notes.txt", content: "x" }],
					})).status,
				).toBe(201)
			}),
		))

	it("makes an artifact from another artifact's version: its files and declaration, plus the new artifact's own", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				const capabilities = { database: { collections: { comments: { visitors: "add" } } } }
				const typeFiles = (page: string) => [
					{ path: "index.html", content: page },
					{ path: "style.css", content: "body{}" },
					{ path: "artifact.json", content: JSON.stringify({ capabilities }) },
				]
				const type = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", { name: "Document type", files: typeFiles("v1") }),
				)
				const from = (version: number) => ({ artifact_id: type.id, version })
				interface Made extends ArtifactBody {
					readonly capabilities: unknown
					readonly made_from: unknown
				}
				const read = (id: string, version: number, file: string) =>
					Effect.flatMap(
						call("GET", `/v1/artifacts/${id}/versions/${version}/content?file=${file}`),
						(res) => Effect.promise(() => res.text()),
					)

				const created = yield* call("POST", "/v1/artifacts", {
					name: "Q3 notes",
					made_from: from(1),
					files: [{ path: "content.md", content: "# Q3" }],
				})
				expect(created.status).toBe(201)
				const made = yield* json<Made>(created)
				expect(made.files.map((file) => file.path)).toEqual([
					"artifact.json",
					"content.md",
					"index.html",
					"style.css",
				])
				expect(made.capabilities).toEqual(capabilities)
				expect(made.made_from).toEqual(from(1))
				expect(yield* read(made.id, 1, "index.html")).toBe("v1")
				expect(yield* read(made.id, 1, "content.md")).toBe("# Q3")
				expect(
					(yield* json<Made>(yield* call("GET", `/v1/artifacts/${type.id}`))).made_from,
				).toBeNull()

				const bare = yield* json<Made>(
					yield* call("POST", "/v1/artifacts", { name: "Bare", made_from: from(1) }),
				)
				expect(bare.files.map((file) => file.path)).toEqual([
					"artifact.json",
					"index.html",
					"style.css",
				])

				const key = { "idempotency-key": "from-type" }
				const keyed = { name: "Keyed", made_from: from(1), files: [{ path: "a.md", content: "a" }] }
				const first = yield* json<Made>(yield* call("POST", "/v1/artifacts", keyed, key))
				expect((yield* json<Made>(yield* call("POST", "/v1/artifacts", keyed, key))).id).toBe(
					first.id,
				)

				expect(
					(yield* call("POST", "/v1/artifacts", { name: keyed.name, made_from: from(1) }, key))
						.status,
				).toBe(409)
				expect(
					(yield* call(
						"POST",
						"/v1/artifacts",
						{ ...keyed, files: [...keyed.files, typeFiles("v1")[0]] },
						key,
					)).status,
				).toBe(409)
				const matchingType = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", { name: "Identical type", files: typeFiles("v1") }),
				)
				const other = { artifact_id: matchingType.id, version: 1 }
				expect(
					(yield* call("POST", "/v1/artifacts", { ...keyed, made_from: other }, key)).status,
				).toBe(409)
				const versions = `/v1/artifacts/${first.id}/versions`
				const second = { version: 1, made_from: other, files: keyed.files }
				expect((yield* call("POST", versions, second)).status).toBe(201)
				expect((yield* call("POST", versions, { ...second, made_from: from(1) })).status).toBe(409)
				expect(yield* json<Made>(yield* call("POST", "/v1/artifacts", keyed, key))).toEqual(first)
				expect((yield* call("DELETE", `/v1/artifacts/${matchingType.id}`)).status).toBe(200)
				expect((yield* call("POST", versions, { version: 1, made_from: other })).status).toBe(409)
				const retriedVersion = yield* call("POST", versions, second)
				expect(retriedVersion.status).toBe(201)
				expect((yield* json<Made>(retriedVersion)).made_from).toEqual(other)

				const clash = yield* call("POST", "/v1/artifacts", {
					name: "Clash",
					made_from: from(1),
					files: [{ path: "index.html", content: "mine" }],
				})
				expect(clash.status).toBe(400)
				expect((yield* json<ErrorBody>(clash)).error.message).toContain(
					`index.html comes from artifact ${type.id} and cannot be replaced`,
				)
				const status = (body: unknown) =>
					Effect.map(call("POST", "/v1/artifacts", body), (res) => res.status)
				expect(yield* status({ name: "X", made_from: from(2) })).toBe(404)
				expect(
					yield* status({
						name: "X",
						made_from: { artifact_id: "art_000000000000000000000000", version: 1 },
					}),
				).toBe(404)
				expect(yield* status({ name: "X", made_from: { artifact_id: type.id } })).toBe(400)
				expect(yield* status({ name: "X", made_from: { ...from(1), extra: true } })).toBe(400)

				expect(
					(yield* call("POST", `/v1/artifacts/${type.id}/versions`, {
						version: 1,
						files: typeFiles("v2"),
					})).status,
				).toBe(201)
				expect(yield* read(made.id, 1, "index.html")).toBe("v1")

				const content = made.files.find((file) => file.path === "content.md")?.sha256 ?? ""
				const adopted = yield* call("POST", `/v1/artifacts/${made.id}/versions`, {
					version: 1,
					made_from: from(2),
					files: [{ path: "content.md", sha256: content }],
				})
				expect(adopted.status).toBe(201)
				expect((yield* json<{ made_from: unknown }>(adopted)).made_from).toEqual(from(2))
				expect(yield* read(made.id, 2, "index.html")).toBe("v2")
				expect(yield* read(made.id, 2, "content.md")).toBe("# Q3")
				const version = (number: number) =>
					Effect.map(
						Effect.flatMap(call("GET", `/v1/artifacts/${made.id}/versions/${number}`), (res) =>
							json<{ made_from: unknown }>(res),
						),
						(body) => body.made_from,
					)
				expect(yield* version(1)).toEqual(from(1))
				expect(yield* version(2)).toEqual(from(2))

				const plainKey = { "idempotency-key": "plain-before-type" }
				const plainBody = {
					name: "Initially plain",
					files: [{ path: "plain.md", content: "plain" }],
				}
				const plainCreated = yield* json<Made>(
					yield* call("POST", "/v1/artifacts", plainBody, plainKey),
				)
				expect(
					(yield* call("POST", `/v1/artifacts/${plainCreated.id}/versions`, {
						version: 1,
						made_from: from(2),
					})).status,
				).toBe(201)
				expect(
					yield* json<Made>(yield* call("POST", "/v1/artifacts", plainBody, plainKey)),
				).toEqual(plainCreated)

				expect((yield* call("DELETE", `/v1/artifacts/${type.id}`)).status).toBe(200)
				expect(yield* read(made.id, 2, "index.html")).toBe("v2")
				expect(yield* read(made.id, 1, "style.css")).toBe("body{}")
				const retried = yield* call("POST", "/v1/artifacts", keyed, key)
				expect(retried.status).toBe(201)
				expect(yield* json<Made>(retried)).toEqual(first)
				expect(yield* status({ name: "Late", made_from: from(2) })).toBe(404)
				const withoutDeclaration = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "Without declaration",
						files: [{ path: "index.html", content: "plain" }],
					}),
				)
				const rejectedDeclaration = yield* call("POST", "/v1/artifacts", {
					name: "Tries to declare access",
					made_from: { artifact_id: withoutDeclaration.id, version: 1 },
					files: [{ path: "artifact.json", content: JSON.stringify({ capabilities }) }],
				})
				expect(rejectedDeclaration.status).toBe(400)
				expect((yield* json<ErrorBody>(rejectedDeclaration)).error.message).toContain(
					"artifact.json is supplied by the source version",
				)

				const plain = yield* call("POST", `/v1/artifacts/${made.id}/versions`, {
					version: 2,
					files: [{ path: "index.html", content: "on its own" }],
				})
				expect((yield* json<{ made_from: unknown }>(plain)).made_from).toBeNull()
				expect(yield* version(2)).toEqual(from(2))
				expect(
					(yield* json<Made>(yield* call("GET", `/v1/artifacts/${made.id}`))).made_from,
				).toBeNull()

				const again = yield* call("POST", `/v1/artifacts/${made.id}/versions`, {
					version: 3,
					made_from: { artifact_id: made.id, version: 1 },
					files: [{ path: "extra.txt", content: "more" }],
				})
				expect(again.status).toBe(201)
				expect(yield* read(made.id, 4, "index.html")).toBe("v1")
				expect(yield* read(made.id, 4, "extra.txt")).toBe("more")
			}),
		))

	it("refuses an artifact with no files", () =>
		withApi(({ call }) =>
			Effect.gen(function* () {
				expect((yield* call("POST", "/v1/artifacts", { name: "Empty" })).status).toBe(400)
				expect((yield* call("POST", "/v1/artifacts", { name: "Empty", files: [] })).status).toBe(
					400,
				)
			}),
		))

	it("takes a zero-byte file, and sends a file too large for JSON to the raw download", () =>
		withApi(({ call, uploadFile }) =>
			Effect.gen(function* () {
				const large = bytesOf(MAX_INLINE_FILE_BYTES + 1)
				const emptyFile = yield* json<{ id: string }>(
					yield* uploadFile("empty.txt", new Uint8Array(0)),
				)
				const largeFile = yield* json<{ id: string }>(yield* uploadFile("large.bin", large))
				const artifact = yield* json<ArtifactBody>(
					yield* call("POST", "/v1/artifacts", {
						name: "A",
						files: [
							{ path: "empty.txt", file_id: emptyFile.id },
							{ path: "large.bin", file_id: largeFile.id },
						],
					}),
				)
				expect(artifact).toMatchObject({ version: 1, total_bytes: large.byteLength })
				const asJson = (path: string) =>
					call("GET", `/v1/artifacts/${artifact.id}/versions/1/file?file=${path}`)
				expect(yield* json(yield* asJson("empty.txt"))).toMatchObject({ size: 0, content: "" })
				const refused = yield* asJson("large.bin")
				expect(refused.status).toBe(400)
				const message = (yield* json<ErrorBody>(refused)).error.message
				expect(message).toContain("checkfu artifacts download")
				expect(message).toContain("/content?file=large.bin")
				const raw = yield* call(
					"GET",
					`/v1/artifacts/${artifact.id}/versions/1/content?file=large.bin`,
				)
				expect((yield* Effect.promise(() => raw.arrayBuffer())).byteLength).toBe(large.byteLength)
			}),
		))
})
