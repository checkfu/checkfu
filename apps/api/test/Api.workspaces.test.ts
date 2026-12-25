import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const WorkspaceJson = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("workspace"),
	name: Schema.String,
	description: Schema.NullOr(Schema.String),
	status: Schema.Literals(["active", "archived", "erasing", "erased"]),
	is_default: Schema.Boolean,
	metadata: Schema.Record(Schema.String, Schema.String),
	created_at: Schema.String,
	updated_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
})

const ListWorkspacesJson = Schema.Struct({
	data: Schema.Array(WorkspaceJson),
	next_page: Schema.NullOr(Schema.String),
})

const DeletedWorkspaceJson = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("workspace_deleted"),
})

const decodeWorkspace = Schema.decodeUnknownSync(WorkspaceJson)
const decodeList = Schema.decodeUnknownSync(ListWorkspacesJson)
const decodeDeleted = Schema.decodeUnknownSync(DeletedWorkspaceJson)

const makeWorld = () => {
	const base = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	const run = async <A, E>(
		body: (api: {
			readonly call: (
				method: string,
				path: string,
				payload?: unknown,
				headers?: Readonly<Record<string, string>>,
			) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
		}) => Effect.Effect<A, E, TenantClient>,
	): Promise<A> => {
		try {
			return await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					return yield* body({
						call: (method, path, payload, headers = AUTH_HEADERS) =>
							Effect.gen(function* () {
								const res = yield* sendRequest(apiFetch, {
									method,
									path,
									...(payload === undefined ? {} : { body: payload }),
									headers: { ...headers },
								})
								return { status: res.status, body: yield* Effect.promise(() => res.json()) }
							}),
					})
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	}
	return { run }
}

describe("Workspaces API and X-Checkfu-Workspace middleware", () => {
	it("lists invitations only while their workspace is active", async () => {
		await makeWorld().run(({ call }) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/workspaces", { name: "Team" })
				expect(created.status).toBe(201)
				const path = "/v1/workspaces/" + decodeWorkspace(created.body).id
				const list = () => call("GET", path + "/invites")
				expect(yield* list()).toMatchObject({ status: 200, body: { data: [] } })
				const invite = yield* call("POST", path + "/invites", {
					identifier: "reader@example.test",
					role: "viewer",
				})
				expect(invite.status).toBe(201)
				const again = { identifier: "Reader@example.test", display_name: "Reader", role: "viewer" }
				expect(yield* call("POST", path + "/invites", again)).toMatchObject({
					status: 409,
					body: { error: { message: expect.stringContaining("reader@example.test is already") } },
				})
				const pending = yield* list()
				expect(pending).toMatchObject({
					status: 200,
					body: { data: [{ identifier: "reader@example.test" }] },
				})
				const member = { ...again, identifier: "writer@example.test" }
				expect((yield* call("POST", path + "/members", member)).status).toBe(201)
				expect(yield* call("POST", path + "/members", member)).toMatchObject({
					status: 409,
					body: { error: { message: expect.stringContaining("writer@example.test is already") } },
				})
				expect((yield* call("POST", path + "/archive")).status).toBe(200)
				expect((yield* list()).status).toBe(404)
				expect((yield* call("POST", path + "/restore")).status).toBe(200)
				expect(yield* list()).toMatchObject({ status: 200, body: pending.body })
				expect((yield* call("DELETE", path)).status).toBe(200)
				expect((yield* list()).status).toBe(404)
				expect((yield* call("GET", "/v1/workspaces/ws_missing/invites")).status).toBe(404)
			}),
		)
	})

	it("auto-provisions ws_default, runs full workspace CRUD/archive/restore/delete, and protects ws_default", async () => {
		const world = makeWorld()
		await world.run(({ call }) =>
			Effect.gen(function* () {
				const initialList = yield* call("GET", "/v1/workspaces")
				expect(initialList.status).toBe(200)
				const listed0 = decodeList(initialList.body)
				expect(listed0.data.map((ws) => ws.id)).toEqual([DEFAULT_WORKSPACE_ID])
				expect(listed0.data[0]?.is_default).toBe(true)
				expect(listed0.data[0]?.name).toBe("Default")

				const defaultGet = yield* call("GET", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`)
				expect(defaultGet.status).toBe(200)
				expect(decodeWorkspace(defaultGet.body).is_default).toBe(true)

				const archiveDefault = yield* call("POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}/archive`)
				expect(archiveDefault.status).toBe(409)
				const deleteDefault = yield* call("DELETE", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`)
				expect(deleteDefault.status).toBe(409)

				const createHeaders = { ...AUTH_HEADERS, "idempotency-key": "ws-create-key-1" }
				const createdRes = yield* call(
					"POST",
					"/v1/workspaces",
					{
						name: "Staging",
						description: "Staging agents",
						metadata: { env: "staging" },
					},
					createHeaders,
				)
				expect(createdRes.status).toBe(201)
				const created = decodeWorkspace(createdRes.body)
				expect(created.name).toBe("Staging")
				expect(created.description).toBe("Staging agents")
				expect(created.metadata).toEqual({ env: "staging" })
				expect(created.status).toBe("active")
				expect(created.is_default).toBe(false)

				const replayRes = yield* call(
					"POST",
					"/v1/workspaces",
					{
						name: "Staging",
						description: "Staging agents",
						metadata: { env: "staging" },
					},
					createHeaders,
				)
				expect(replayRes.status).toBe(201)
				expect(decodeWorkspace(replayRes.body).id).toBe(created.id)

				const conflictRes = yield* call(
					"POST",
					"/v1/workspaces",
					{ name: "Different" },
					createHeaders,
				)
				expect(conflictRes.status).toBe(409)

				const updatedRes = yield* call("POST", `/v1/workspaces/${created.id}`, {
					name: "Production",
					description: null,
					metadata: { env: "prod", tier: "primary" },
				})
				expect(updatedRes.status).toBe(200)
				const updated = decodeWorkspace(updatedRes.body)
				expect(updated.name).toBe("Production")
				expect(updated.description).toBeNull()
				expect(updated.metadata).toEqual({ env: "prod", tier: "primary" })

				const filtered = yield* call("GET", "/v1/workspaces?name=prod")
				expect(filtered.status).toBe(200)
				expect(decodeList(filtered.body).data.map((ws) => ws.id)).toEqual([created.id])

				const archivedRes = yield* call("POST", `/v1/workspaces/${created.id}/archive`)
				expect(archivedRes.status).toBe(200)
				expect(decodeWorkspace(archivedRes.body).status).toBe("archived")
				expect(decodeWorkspace(archivedRes.body).archived_at).not.toBeNull()

				const activeOnly = yield* call("GET", "/v1/workspaces")
				expect(decodeList(activeOnly.body).data.map((ws) => ws.id)).toEqual([DEFAULT_WORKSPACE_ID])

				const withArchived = yield* call("GET", "/v1/workspaces?include_archived=true")
				expect(decodeList(withArchived.body).data.map((ws) => ws.id)).toContain(created.id)

				const editArchived = yield* call("POST", `/v1/workspaces/${created.id}`, {
					name: "Blocked",
				})
				expect(editArchived.status).toBe(409)

				const restoredRes = yield* call("POST", `/v1/workspaces/${created.id}/restore`)
				expect(restoredRes.status).toBe(200)
				expect(decodeWorkspace(restoredRes.body).status).toBe("active")
				expect(decodeWorkspace(restoredRes.body).archived_at).toBeNull()

				const deletedRes = yield* call("DELETE", `/v1/workspaces/${created.id}`)
				expect(deletedRes.status).toBe(200)
				expect(decodeDeleted(deletedRes.body)).toEqual({
					id: created.id,
					type: "workspace_deleted",
				})

				const deletedAgain = yield* call("DELETE", `/v1/workspaces/${created.id}`)
				expect(deletedAgain).toMatchObject({ status: 200, body: deletedRes.body })

				for (const id of [created.id, "ws_never_existed"]) {
					expect(yield* call("GET", `/v1/workspaces/${id}`)).toMatchObject({
						status: 404,
						body: { error: { type: "not_found_error", message: `Workspace ${id} not found.` } },
					})
				}
				expect(yield* call("DELETE", "/v1/workspaces/ws_never_existed")).toMatchObject({
					status: 404,
					body: {
						error: { type: "not_found_error", message: "Workspace ws_never_existed not found." },
					},
				})

				const erasing = decodeWorkspace(
					(yield* call("POST", "/v1/workspaces", { name: "Erasing" })).body,
				).id
				yield* (yield* TenantClient).directory.beginWorkspaceErasure(erasing, false)
				expect((yield* call("GET", `/v1/workspaces/${erasing}`)).body).toMatchObject({
					status: "erasing",
				})
				expect(yield* call("DELETE", `/v1/workspaces/${erasing}`)).toMatchObject({
					status: 200,
					body: { id: erasing, type: "workspace_deleted" },
				})
			}),
		)
	})

	it("validates X-Checkfu-Workspace only after authentication and fences archived/erased workspaces", async () => {
		const world = makeWorld()
		await world.run(({ call }) =>
			Effect.gen(function* () {
				// Unauthenticated caller gets 401 even with unknown workspace (no existence oracle).
				const unauth = yield* call("GET", "/v1/agents", undefined, {
					[WORKSPACE_HEADER]: "ws_does_not_exist",
				})
				expect(unauth.status).toBe(401)

				// Invalid header syntax returns 400.
				const badHeader = yield* call("GET", "/v1/agents", undefined, {
					...AUTH_HEADERS,
					[WORKSPACE_HEADER]: "bad/path",
				})
				expect(badHeader.status).toBe(400)

				// Unknown workspace returns 404.
				const missing = yield* call("GET", "/v1/agents", undefined, {
					...AUTH_HEADERS,
					[WORKSPACE_HEADER]: "ws_does_not_exist",
				})
				expect(missing.status).toBe(404)

				// Default workspace works explicitly or when omitted.
				const explicitDefault = yield* call("GET", "/v1/agents", undefined, {
					...AUTH_HEADERS,
					[WORKSPACE_HEADER]: DEFAULT_WORKSPACE_ID,
				})
				expect(explicitDefault.status).toBe(200)

				// Active created workspace succeeds.
				const created = decodeWorkspace(
					(yield* call("POST", "/v1/workspaces", { name: "Alpha" })).body,
				)
				const activeHeader = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: created.id }
				expect((yield* call("GET", "/v1/agents", undefined, activeHeader)).status).toBe(200)

				// Archived workspace allows reads and restore, refuses writes.
				expect((yield* call("POST", `/v1/workspaces/${created.id}/archive`)).status).toBe(200)
				expect((yield* call("GET", "/v1/agents", undefined, activeHeader)).status).toBe(200)
				const writeWhileArchived = yield* call(
					"POST",
					"/v1/agents",
					{ name: "Blocked", model: "claude-sonnet-4-6" },
					activeHeader,
				)
				expect(writeWhileArchived.status).toBe(409)
				expect(
					(yield* call("POST", `/v1/workspaces/${created.id}/restore`, undefined, activeHeader))
						.status,
				).toBe(200)

				// Deleted workspace returns 404 on subsequent requests.
				expect((yield* call("DELETE", `/v1/workspaces/${created.id}`)).status).toBe(200)
				expect((yield* call("GET", "/v1/agents", undefined, activeHeader)).status).toBe(404)
			}),
		)
	})

	it("scopes GET /v1/artifacts/:artifact_id/versions to the caller's workspace", async () => {
		const world = makeWorld()
		await world.run(({ call }) =>
			Effect.gen(function* () {
				const otherRes = yield* call("POST", "/v1/workspaces", { name: "Other" })
				expect(otherRes.status).toBe(201)
				const other = decodeWorkspace(otherRes.body)
				const otherHeader = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: other.id }

				const created = yield* call("POST", "/v1/artifacts", {
					name: "Scoped artifact",
					files: [{ path: "index.txt", content: "hello" }],
				})
				expect(created.status).toBe(201)
				const artifactId = (created.body as { readonly id: string }).id

				const ownerVersions = yield* call("GET", `/v1/artifacts/${artifactId}/versions`)
				expect(ownerVersions.status).toBe(200)

				const crossWorkspaceVersions = yield* call(
					"GET",
					`/v1/artifacts/${artifactId}/versions`,
					undefined,
					otherHeader,
				)
				expect(crossWorkspaceVersions.status).toBe(404)
			}),
		)
	})

	it("keeps both metadata changes that arrive at the same moment", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const both = yield* Deferred.make<void>()
					let writes = 0
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, {
							...tenants,
							directory: {
								...tenants.directory,
								// Neither change is stored until both requests have read the workspace.
								updateWorkspace: (input) =>
									Effect.gen(function* () {
										writes += 1
										if (writes === 2) {
											yield* Deferred.succeed(both, undefined)
										}
										yield* Deferred.await(both)
										return yield* tenants.directory.updateWorkspace(input)
									}),
							},
						}),
					)
					const call = (method: string, path: string, body?: unknown) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: response.status,
								body: decodeWorkspace(yield* Effect.promise(() => response.json())),
							}
						})
					const { id } = (yield* call("POST", "/v1/workspaces", {
						name: "Team",
						metadata: { env: "prod", old: "yes" },
					})).body
					const path = `/v1/workspaces/${id}`
					const answers = yield* Effect.all(
						[
							call("POST", path, { metadata: { tier: "primary" } }),
							call("POST", path, { metadata: { region: "eu", old: null } }),
						],
						{ concurrency: 2 },
					)
					expect(answers.map(({ status }) => status)).toEqual([200, 200])
					expect((yield* call("GET", path)).body.metadata).toEqual({
						env: "prod",
						region: "eu",
						tier: "primary",
					})
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})

	it("confines workspace-scoped API keys to their own workspace on all /v1/workspaces routes", async () => {
		const world = makeWorld()
		await world.run(({ call }) =>
			Effect.gen(function* () {
				const wsA = decodeWorkspace((yield* call("POST", "/v1/workspaces", { name: "Alpha" })).body)
				const wsB = decodeWorkspace((yield* call("POST", "/v1/workspaces", { name: "Beta" })).body)
				const keyRes = yield* call("POST", "/v1/api_keys", { name: "alpha", workspace_id: wsA.id })
				expect(keyRes.status).toBe(201)
				const scoped = {
					authorization: `Bearer ${(keyRes.body as { readonly secret: string }).secret}`,
				}
				const ids = (path: string, headers = scoped) =>
					Effect.map(call("GET", path, undefined, headers), (r) =>
						decodeList(r.body).data.map((w) => w.id),
					)

				expect(yield* ids("/v1/workspaces")).toEqual([wsA.id])
				expect(yield* ids("/v1/workspaces?name=alpha")).toEqual([wsA.id])
				expect(yield* ids("/v1/workspaces?name=beta")).toEqual([])
				expect((yield* call("GET", `/v1/workspaces/${wsA.id}`, undefined, scoped)).status).toBe(200)
				expect(
					(yield* call("POST", `/v1/workspaces/${wsA.id}`, { name: "Alpha 2" }, scoped)).status,
				).toBe(200)

				const blocked: ReadonlyArray<readonly [string, string, unknown?]> = [
					["POST", "/v1/workspaces", { name: "Rogue" }],
					["GET", `/v1/workspaces/${wsB.id}`],
					["POST", `/v1/workspaces/${wsB.id}`, { name: "Hijack" }],
					["POST", `/v1/workspaces/${wsB.id}/archive`],
					["POST", `/v1/workspaces/${wsB.id}/restore`],
					["DELETE", `/v1/workspaces/${wsB.id}`],
					["GET", "/v1/workspaces/ws_missing"],
				]
				for (const [m, p, body] of blocked) {
					expect((yield* call(m, p, body, scoped)).status, `${m} ${p}`).toBe(403)
				}

				expect((yield* call("POST", `/v1/workspaces/${wsA.id}/archive`)).status).toBe(200)
				expect(yield* ids("/v1/workspaces")).toEqual([])
				expect(yield* ids("/v1/workspaces?include_archived=true")).toEqual([wsA.id])
				expect((yield* call("POST", "/v1/workspaces", { name: "Blocked" }, scoped)).status).toBe(
					403,
				)
				expect((yield* call("DELETE", `/v1/workspaces/${wsB.id}`, undefined, scoped)).status).toBe(
					403,
				)
				expect(
					decodeWorkspace((yield* call("GET", `/v1/workspaces/${wsB.id}`)).body),
				).toMatchObject({ name: "Beta", status: "active" })
				expect(yield* ids("/v1/workspaces", AUTH_HEADERS)).toEqual(
					expect.arrayContaining([DEFAULT_WORKSPACE_ID, wsB.id]),
				)
			}),
		)
	})
})
