import { FileId } from "@checkfu/domain/File"
import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER, WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Stream from "effect/Stream"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { makeStoreFile } from "../src/Files/StoreFile.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { makePlatformSandboxes } from "../src/Sandbox/PlatformSandboxes.ts"
import { selfHostedPlatform } from "../src/SelfHosted/SelfHostedPlatform.ts"
import { makeWorkBodies } from "../src/SelfHosted/WorkBodies.ts"
import { RunnerWork, makeLocalRunnerWork } from "../src/SelfHosted/RunnerWork.ts"
import type { WorkItem, WorkResult } from "../src/SelfHosted/WorkQueue.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	TEST_RUNTIME,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Body {
	readonly id: string
	readonly key: string
	readonly items: ReadonlyArray<{ readonly id: string; readonly argv: ReadonlyArray<string> }>
	readonly cancel: ReadonlyArray<string>
	readonly expired: ReadonlyArray<string>
	readonly result: unknown
	readonly error: { readonly message: string }
}

describe("Runner work endpoints", () => {
	it("show the folders the environment's runner was started with", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const local = yield* makeLocalRunnerWork
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(RunnerWork, local.service),
					)
					const call = (
						method: string,
						path: string,
						headers: Record<string, string>,
						body?: unknown,
					) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: response.status,
								body: (yield* Effect.promise(() => response.json())) as Body & {
									readonly runner?: unknown
								},
							}
						})
					const { id } = (yield* call("POST", "/v1/environments", AUTH_HEADERS, {
						name: "On-prem",
						config: { type: "self_hosted" },
					})).body
					const path = `/v1/environments/${id}`
					const { key } = (yield* call("POST", `${path}/runner_key`, AUTH_HEADERS)).body
					expect((yield* call("GET", path, AUTH_HEADERS)).body.runner).toBeNull()
					const lease = (mounts: ReadonlyArray<unknown>) =>
						call(
							"POST",
							`${path}/work/lease`,
							{ authorization: `Bearer ${key}` },
							{ runner_id: "runner-1", wait_seconds: 0, mounts },
						)
					const docs = { name: "docs", access: "read_only" }
					expect((yield* lease([docs])).status).toBe(200)
					expect((yield* call("GET", path, AUTH_HEADERS)).body.runner).toEqual({
						mounts: [docs],
						seen_at: expect.stringMatching(/^\d{4}-.*Z$/u),
					})
					expect((yield* lease([{ ...docs, name: "../docs" }])).status).toBe(400)
					const listed = (yield* call("GET", "/v1/environments", AUTH_HEADERS)).body as unknown as {
						readonly data: ReadonlyArray<object>
					}
					expect(listed.data.every((environment) => !("runner" in environment))).toBe(true)
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})

	it.each(["replaced", "deleted"])(
		"keep work from a runner whose key was %s while it waited, for a runner with the new key",
		async (change) => {
			const base = makePiDurableTestLayer(async (model) =>
				makeAssistantReply(model, null, "unused", 1, 1),
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const local = yield* makeLocalRunnerWork
						const { fetch } = yield* makeApiHandler.pipe(
							Effect.provideService(RunnerWork, local.service),
						)
						const call = (
							method: string,
							path: string,
							headers: Record<string, string>,
							body?: unknown,
						) =>
							Effect.gen(function* () {
								const response = yield* sendRequest(fetch, {
									method,
									path,
									headers,
									...(body === undefined ? {} : { body }),
								})
								const text = yield* Effect.promise(() => response.text())
								return {
									status: response.status,
									body: (text === "" ? {} : JSON.parse(text)) as Body,
								}
							})
						const { id } = (yield* call("POST", "/v1/environments", AUTH_HEADERS, {
							name: "On-prem",
							config: { type: "self_hosted" },
						})).body
						const path = `/v1/environments/${id}`
						const newKey = Effect.map(
							call("POST", `${path}/runner_key`, AUTH_HEADERS),
							({ body }) => body.key,
						)
						const lease = (key: string, wait_seconds: number) =>
							call(
								"POST",
								`${path}/work/lease`,
								{ authorization: `Bearer ${key}` },
								{ runner_id: "host-1", wait_seconds },
							)
						const waiting = yield* Effect.forkChild(lease(yield* newKey, 20))
						while ((yield* local.service.runner(id)) === null) {
							yield* Effect.sleep("5 millis")
						}
						if (change === "deleted") {
							const deleted = yield* call("DELETE", `${path}/runner_key`, AUTH_HEADERS)
							expect(deleted.status).toBe(200)
						}
						const key = change === "deleted" ? undefined : yield* newKey
						const result = { exit_code: 0, stdout: "hi", stderr: "" }
						const submitted = yield* Effect.forkChild(
							local.submit(id, {
								session_id: "sesn_1",
								op: "exec",
								argv: ["echo", "hi"],
								cwd: null,
								env: {},
								stdin_base64: null,
								stdin_file: null,
							}),
						)
						const refused = yield* Fiber.join(waiting)
						expect(refused.status).toBe(401)
						expect(refused.body.items).toBeUndefined()

						const taken = yield* lease(key ?? (yield* newKey), 0)
						expect(taken.body.items).toMatchObject([{ argv: ["echo", "hi"] }])
						yield* local.service.report(id, "host-1", taken.body.items[0]!.id, result)
						expect(yield* Fiber.join(submitted)).toEqual({ _tag: "completed", result })
					}).pipe(Effect.scoped, Effect.provide(base.layer)),
				)
			} finally {
				await base.closeAll()
			}
		},
	)

	it("serve an environment's work only to that environment's runner key", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const local = yield* makeLocalRunnerWork
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(RunnerWork, local.service),
					)
					const call = (
						method: string,
						path: string,
						headers: Record<string, string>,
						body?: unknown,
					) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: response.status,
								body: (yield* Effect.promise(() => response.json())) as Body,
							}
						})
					const runner = (key: string) => ({ authorization: `Bearer ${key}` })
					const selfHosted = (name: string) =>
						call("POST", "/v1/environments", AUTH_HEADERS, {
							name,
							config: { type: "self_hosted" },
						})
					const a = (yield* selfHosted("A")).body.id
					const b = (yield* selfHosted("B")).body.id
					const keyA = (yield* call("POST", `/v1/environments/${a}/runner_key`, AUTH_HEADERS)).body
						.key
					const keyB = (yield* call("POST", `/v1/environments/${b}/runner_key`, AUTH_HEADERS)).body
						.key
					const lease = (environment: string, headers: Record<string, string>) =>
						call("POST", `/v1/environments/${environment}/work/lease`, headers, {
							runner_id: "runner-1",
							wait_seconds: 0,
						})

					const waiting = yield* Effect.forkChild(
						local.submit(a, {
							session_id: "sesn_1",
							op: "exec",
							argv: ["echo", "hi"],
							cwd: null,
							env: {},
							stdin_base64: null,
							stdin_file: null,
						}),
					)
					yield* Effect.yieldNow

					const none = yield* lease(a, {})
					expect(none.status).toBe(401)
					expect((yield* lease(a, AUTH_HEADERS)).status).toBe(401)
					expect((yield* lease(a, runner(keyB))).status).toBe(401)
					expect((yield* lease(b, runner(keyA))).status).toBe(401)
					const empty = yield* lease(b, runner(keyB))
					expect(empty).toMatchObject({ status: 200, body: { items: [] } })

					const leased = yield* lease(a, runner(keyA))
					expect(leased.status).toBe(200)
					expect(leased.body.items.map(({ argv }) => argv)).toEqual([["echo", "hi"]])
					const item = leased.body.items[0]!.id

					const workPath = `/v1/environments/${a}/work`
					const runnerRequests = [
						{
							method: "POST",
							path: `${workPath}/heartbeat`,
							body: { runner_id: "runner-1", leased: [item] },
						},
						{
							method: "POST",
							path: `${workPath}/${item}/result`,
							body: { runner_id: "runner-1", error: "invalid key" },
						},
						{ method: "GET", path: `${workPath}/${item}/stdin` },
						{
							method: "PUT",
							path: `${workPath}/${item}/output`,
							rawBody: "test",
							headers: { "content-type": "application/octet-stream", "content-length": "4" },
						},
					]
					for (const headers of [{}, AUTH_HEADERS, runner(keyB)]) {
						for (const request of runnerRequests) {
							const denied = yield* sendRequest(fetch, {
								...request,
								headers: { ...request.headers, ...headers },
							})
							expect(denied.status, `${request.method} ${request.path}`).toBe(401)
						}
					}

					const beat = yield* call("POST", `/v1/environments/${a}/work/heartbeat`, runner(keyA), {
						runner_id: "runner-1",
						leased: [item, "work_missing"],
					})
					expect(beat.body).toMatchObject({ cancel: [], expired: ["work_missing"] })

					const report = (environment: string, key: string, id: string, result: WorkResult) =>
						call("POST", `/v1/environments/${environment}/work/${id}/result`, runner(key), {
							runner_id: "runner-1",
							...result,
						})
					expect(
						(yield* report(b, keyB, item, { exit_code: 0, stdout: "", stderr: "" })).status,
					).toBe(404)
					const first = yield* report(a, keyA, item, { exit_code: 0, stdout: "hi\n", stderr: "" })
					expect(first.status).toBe(200)
					const repeat = yield* report(a, keyA, item, { error: "too late" })
					expect(repeat.body.result).toEqual({ exit_code: 0, stdout: "hi\n", stderr: "" })
					expect(yield* Fiber.join(waiting)).toEqual({
						_tag: "completed",
						result: { exit_code: 0, stdout: "hi\n", stderr: "" },
					})

					yield* call("DELETE", `/v1/environments/${a}/runner_key`, AUTH_HEADERS)
					expect((yield* lease(a, runner(keyA))).status).toBe(401)
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})

	it("move bodies over 1 MiB through internal files only the leased item's runner reaches", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const local = yield* makeLocalRunnerWork
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(RunnerWork, local.service),
					)
					const bodies = yield* makeWorkBodies
					const send = (
						method: string,
						path: string,
						headers: Record<string, string>,
						body?: unknown,
						rawBody?: string,
					) =>
						sendRequest(fetch, {
							method,
							path,
							headers,
							...(body === undefined ? {} : { body }),
							...(rawBody === undefined ? {} : { rawBody }),
						})
					const call = (
						method: string,
						path: string,
						headers: Record<string, string>,
						body?: unknown,
						rawBody?: string,
					) =>
						Effect.gen(function* () {
							const response = yield* send(method, path, headers, body, rawBody)
							return {
								status: response.status,
								body: (yield* Effect.promise(() => response.json())) as Body & {
									readonly file_id: string
									readonly data: ReadonlyArray<{ readonly id: string }>
								},
							}
						})
					const runner = (key: string) => ({ authorization: `Bearer ${key}` })
					const selfHosted = (name: string) =>
						call("POST", "/v1/environments", AUTH_HEADERS, {
							name,
							config: { type: "self_hosted" },
						})
					const a = (yield* selfHosted("A")).body.id
					const b = (yield* selfHosted("B")).body.id
					const keyA = (yield* call("POST", `/v1/environments/${a}/runner_key`, AUTH_HEADERS)).body
						.key
					const keyB = (yield* call("POST", `/v1/environments/${b}/runner_key`, AUTH_HEADERS)).body
						.key
					const work = (environment: string, rest: string) =>
						`/v1/environments/${environment}/work/${rest}`
					const report = (item: string, result: WorkResult) =>
						call("POST", work(a, `${item}/result`), runner(keyA), {
							runner_id: "runner-1",
							...result,
						})
					const upload = (item: string, text: string) =>
						call(
							"PUT",
							work(a, `${item}/output`),
							{
								...runner(keyA),
								"content-type": "application/octet-stream",
								"content-length": String(text.length),
							},
							undefined,
							text,
						)

					const refusals: Array<number> = []
					const serve = Effect.forever(
						Effect.gen(function* () {
							const leased = yield* call("POST", work(a, "lease"), runner(keyA), {
								runner_id: "runner-1",
								capacity: 16,
								wait_seconds: 1,
							})
							for (const item of leased.body.items as ReadonlyArray<WorkItem>) {
								const marking =
									item.argv[2]?.includes("incarnation") === true && item.argv[3] !== "guard"
								if (item.op !== "exec" || marking) {
									yield* report(item.id, {
										exit_code: 0,
										stdout: marking ? "0123456789abcdef0123456789abcdef\n/root/.marker" : "",
										stderr: "",
									})
									continue
								}
								expect(item.stdin_base64).toBeNull()
								refusals.push(
									(yield* send("GET", work(a, `${item.id}/stdin`), runner(keyB))).status,
									(yield* send("GET", work(b, `${item.id}/stdin`), runner(keyB))).status,
								)
								const input = yield* send("GET", work(a, `${item.id}/stdin`), runner(keyA))
								const text = yield* Effect.promise(() => input.text())
								const stored = yield* upload(item.id, text)
								expect(stored.status).toBe(200)
								refusals.push(
									(yield* send("GET", `/v1/files/${stored.body.file_id}`, AUTH_HEADERS)).status,
								)
								const listed = yield* call("GET", "/v1/files", AUTH_HEADERS)
								expect(listed.body.data.map(({ id }) => id)).not.toContain(stored.body.file_id)
								expect(
									(yield* report(item.id, {
										exit_code: 0,
										stdout_file: stored.body.file_id,
										stderr: "",
									})).status,
								).toBe(200)
							}
						}),
					)
					yield* Effect.forkChild(serve)

					const sandboxes = yield* makePlatformSandboxes(
						Effect.succeed(
							selfHostedPlatform(
								(request) => local.submit(a, request),
								{
									store: (bytes) => Effect.orDie(bodies.store(bytes)),
									take: (id) => Effect.orDie(bodies.take(id)),
									drop: (id) => Effect.orDie(bodies.drop(id)),
								},
								() => null,
							),
						),
					).pipe(Effect.provideService(RuntimeContext, TEST_RUNTIME))
					const sandbox = yield* sandboxes.open("sesn_big")
					const big = "abcdefgh".repeat(3 * 128 * 1024)
					const ran = yield* sandbox.exec(["cat"], { stdin: big })
					expect(ran.exitCode).toBe(0)
					expect(ran.stdout.length).toBe(big.length)
					expect(ran.stdout === big).toBe(true)
					expect(refusals).toEqual([401, 404, 404])
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})

	it("explain missing, expired and foreign bodies", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const local = yield* makeLocalRunnerWork
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(RunnerWork, local.service),
					)
					const call = (
						method: string,
						path: string,
						headers: Record<string, string>,
						body?: unknown,
					) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: response.status,
								body: (yield* Effect.promise(() => response.json())) as Body,
							}
						})
					const environment = (yield* call("POST", "/v1/environments", AUTH_HEADERS, {
						name: "A",
						config: { type: "self_hosted" },
					})).body.id
					const key = (yield* call(
						"POST",
						`/v1/environments/${environment}/runner_key`,
						AUTH_HEADERS,
					)).body.key
					const runner = { authorization: `Bearer ${key}` }
					const work = (rest: string) => `/v1/environments/${environment}/work/${rest}`

					expect(yield* call("GET", work("work_unknown/stdin"), runner)).toMatchObject({
						status: 404,
						body: { error: { message: expect.stringContaining("not leased") } },
					})

					yield* Effect.forkChild(
						local.submit(environment, {
							session_id: "sesn_1",
							op: "exec",
							argv: ["cat"],
							cwd: null,
							env: {},
							stdin_base64: null,
							stdin_file: "file_000000000000000000000000",
						}),
					)
					yield* Effect.yieldNow
					const leased = yield* call("POST", work("lease"), runner, {
						runner_id: "runner-1",
						wait_seconds: 0,
					})
					const item = leased.body.items[0]!.id
					expect(yield* call("GET", work(`${item}/stdin`), runner)).toMatchObject({
						status: 404,
						body: { error: { message: expect.stringContaining("expired") } },
					})
					const result = (stdout_file: string) =>
						call("POST", work(`${item}/result`), runner, {
							runner_id: "runner-1",
							exit_code: 0,
							stdout_file,
							stderr: "",
						})
					expect((yield* result("file_000000000000000000000000")).status).toBe(400)
					const bodies = yield* makeWorkBodies
					const expected = yield* bodies.outputId(environment, item)
					expect(yield* result(expected)).toMatchObject({
						status: 404,
						body: { error: { message: expect.stringContaining("never uploaded") } },
					})
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})

	it("blocks internal work bodies in artifacts and message images and isolates them to the environment workspace", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		const PNG_BYTES = Uint8Array.from(
			atob(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
			),
			(ch) => ch.charCodeAt(0),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const local = yield* makeLocalRunnerWork
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(RunnerWork, local.service),
					)
					const bodies = yield* makeWorkBodies
					const storeFile = yield* makeStoreFile
					const tenants = yield* TenantClient

					const call = (
						method: string,
						path: string,
						headers: Record<string, string>,
						body?: unknown,
						rawBody?: string,
					) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers,
								...(body === undefined ? {} : { body }),
								...(rawBody === undefined ? {} : { rawBody }),
							})
							return {
								status: response.status,
								body: (yield* Effect.promise(() => response.json())) as Body & {
									readonly file_id: string
								},
							}
						})

					// 1. Store an internal file via WorkBodies.put in ws_default + an internal image file
					const internalId = FileId.make("file_0123456789abcdef01234567")
					const storedInternal = yield* bodies.put(
						internalId,
						Stream.succeed(PNG_BYTES),
						PNG_BYTES.byteLength,
					)
					expect(storedInternal._tag).toBe("Stored")

					const internalPngId = FileId.make("file_abcdef0123456789abcdef01")
					const storedInternalPng = yield* storeFile({
						id: internalPngId,
						filename: "internal.png",
						content_type: "image/png",
						origin: null,
						body: Stream.succeed(PNG_BYTES),
						size: PNG_BYTES.byteLength,
						internal: true,
					})
					expect(storedInternalPng._tag).toBe("Stored")

					// Artifacts MUST reject internal files with 404
					const leakArtifact = yield* call("POST", "/v1/artifacts", AUTH_HEADERS, {
						name: "Leak",
						files: [{ path: "leak.bin", file_id: internalId }],
					})
					expect(leakArtifact.status).toBe(404)

					// Message images MUST reject internal files (both octet-stream and image/png) with 404
					const agent = (yield* call("POST", "/v1/agents", AUTH_HEADERS, {
						name: "Viewer",
						model: "gpt-4o-mini",
					})).body.id
					const session = (yield* call("POST", "/v1/sessions", AUTH_HEADERS, { agent })).body.id
					const leakImageOctet = yield* call(
						"POST",
						`/v1/sessions/${session}/events`,
						AUTH_HEADERS,
						{
							events: [
								{
									type: "user.message",
									content: [{ type: "image", source: { type: "file", file_id: internalId } }],
								},
							],
						},
					)
					expect(leakImageOctet.status).toBe(404)
					const leakImagePng = yield* call("POST", `/v1/sessions/${session}/events`, AUTH_HEADERS, {
						events: [
							{
								type: "user.message",
								content: [{ type: "image", source: { type: "file", file_id: internalPngId } }],
							},
						],
					})
					expect(leakImagePng.status).toBe(404)

					// 2. Runner output upload for an environment in workspace wsB stores file under wsB (NOT ws_default)
					const wsB = (yield* call("POST", "/v1/workspaces", AUTH_HEADERS, { name: "WS B" })).body
						.id
					const wsBHeaders = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: wsB }
					const envB = (yield* call("POST", "/v1/environments", wsBHeaders, {
						name: "Self Hosted B",
						config: { type: "self_hosted" },
					})).body.id
					const keyB = (yield* call("POST", `/v1/environments/${envB}/runner_key`, wsBHeaders)).body
						.key
					const runnerB = { authorization: `Bearer ${keyB}` }

					const submitted = yield* Effect.forkChild(
						local.submit(envB, {
							session_id: "sesn_wsb",
							op: "exec",
							argv: ["echo", "secret-ws-b"],
							cwd: null,
							env: {},
							stdin_base64: null,
							stdin_file: null,
						}),
					)
					yield* Effect.yieldNow
					const leased = yield* call("POST", `/v1/environments/${envB}/work/lease`, runnerB, {
						runner_id: "runner-b",
						wait_seconds: 0,
					})
					expect(leased.status).toBe(200)
					const itemB = leased.body.items[0]!.id
					const uploaded = yield* call(
						"PUT",
						`/v1/environments/${envB}/work/${itemB}/output`,
						{
							...runnerB,
							"content-type": "application/octet-stream",
							"content-length": "11",
						},
						undefined,
						"secret-ws-b",
					)
					expect(uploaded.status).toBe(200)
					const outputFileId = uploaded.body.file_id
					expect(yield* tenants.forTenant(DEFAULT_WORKSPACE_ID).getFile(outputFileId)).toBeNull()
					const storedInWsB = yield* tenants.forTenant(wsB).getFile(outputFileId)
					expect(storedInWsB).not.toBeNull()
					expect(storedInWsB?.workspace_id).toBe(wsB)
					expect(storedInWsB?.internal).toBe(true)

					// Reporting and taking the output still works seamlessly across workspaces
					const reported = yield* call(
						"POST",
						`/v1/environments/${envB}/work/${itemB}/result`,
						runnerB,
						{
							runner_id: "runner-b",
							exit_code: 0,
							stdout_file: outputFileId,
							stderr: "",
						},
					)
					expect(reported.status).toBe(200)
					yield* Fiber.join(submitted)
					const taken = yield* bodies.take(outputFileId)
					expect(taken).not.toBeNull()
					expect(new TextDecoder().decode(taken!)).toBe("secret-ws-b")

					// Direct WorkBodies.put with explicit workspaceId also isolates to wsB
					const directId = FileId.make("file_222222222222222222222222")
					const directBytes = new TextEncoder().encode("direct-ws-b")
					const directOutcome = yield* bodies.put(
						directId,
						Stream.succeed(directBytes),
						directBytes.byteLength,
						WorkspaceId.make(wsB),
					)
					expect(directOutcome._tag).toBe("Stored")
					expect(yield* tenants.forTenant(DEFAULT_WORKSPACE_ID).getFile(directId)).toBeNull()
					expect((yield* tenants.forTenant(wsB).getFile(directId))?.workspace_id).toBe(wsB)
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})
})
