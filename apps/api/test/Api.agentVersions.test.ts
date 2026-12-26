import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { expect, it } from "vitest"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makePiDurableTestLayer,
	makeAssistantReply,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"

interface Reply<A> {
	readonly status: number
	readonly body: A
}

it("restores a historical version without changing drafts or pinned sessions", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				type Agent = {
					readonly id: string
					readonly version: number
					readonly name: string
					readonly system: string | null
					readonly updated_at: string
					readonly draft: {
						readonly base_version: number
						readonly changes: { readonly name?: string; readonly system?: string | null }
					} | null
				}
				type Session = { readonly id: string; readonly agent: { readonly version: number } }

				const agent = yield* call<Agent>("POST", "/v1/agents", {
					name: "Writer",
					model: "gpt-4o-mini",
					system: "Be brief.",
				})
				expect(agent.status).toBe(201)
				expect(agent.body.draft).toBeNull()
				const path = `/v1/agents/${agent.body.id}`
				const env = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
					name: "Env",
				})
				const session = () =>
					call<Session>("POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: env.body.id,
					})

				const changed = yield* call<Agent>("POST", path, {
					name: "Editor",
					system: null,
					description: "new",
					metadata: { role: "edit" },
				})
				expect(changed.body.version).toBe(2)
				const pinned = yield* session()
				expect(pinned.body.agent.version).toBe(2)
				yield* call<Agent>("POST", path, { target: "draft", name: "Pending" })
				const rollback = (version: number, to_version: number) =>
					call<Agent>("POST", path + "/rollback", { version, to_version })
				const restored = yield* rollback(2, 1)
				expect(restored.status).toBe(200)
				expect(restored.body).toMatchObject({
					id: agent.body.id,
					name: "Writer",
					version: 3,
					system: "Be brief.",
					description: null,
					metadata: {},
					draft: { changes: { name: "Pending" } },
				})
				expect((yield* rollback(2, 1)).status).toBe(409)
				expect((yield* rollback(3, 3)).status).toBe(400)
				expect((yield* rollback(3, 4)).status).toBe(404)
				expect((yield* call("POST", path + "/rollback", { to_version: 1 })).status).toBe(400)
				expect(
					(yield* call<Session>("GET", "/v1/sessions/" + pinned.body.id)).body.agent.version,
				).toBe(2)
				expect((yield* session()).body.agent.version).toBe(3)
				expect((yield* call<Agent>("GET", path + "?version=2")).body.name).toBe("Editor")
				expect((yield* rollback(3, 2)).body).toMatchObject({
					version: 4,
					name: "Editor",
					system: null,
					description: "new",
					metadata: { role: "edit" },
				})
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("refuses to restore or pin a version whose skill, subagent or memory store is gone", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async () => ({
								status: response.status,
								body: (await response.json()) as {
									readonly id: string
									readonly version: number
									readonly error?: { readonly message: string }
								},
							})),
					)
				const skill = (yield* call("POST", "/v1/artifacts", {
					name: "Forms",
					files: [
						{
							path: "SKILL.md",
							content: "---\nname: forms\ndescription: Fills in forms.\n---\n\nFill it in.\n",
						},
					],
				})).body.id
				const helper = (yield* call("POST", "/v1/agents", { name: "Helper", model: "gpt-4o-mini" }))
					.body.id
				const store = (yield* call("POST", "/v1/memory_stores", { name: "Notes" })).body.id

				for (const { uses, clear, remove, names } of [
					{
						uses: { skills: [{ type: "skill", artifact_id: skill }] },
						clear: { skills: [] },
						remove: () => call("DELETE", `/v1/artifacts/${skill}`),
						names: skill,
					},
					{
						uses: { subagents: { agents: [{ agent_id: helper }] } },
						clear: { subagents: null },
						remove: () => call("POST", `/v1/agents/${helper}/archive`),
						names: helper,
					},
					{
						uses: { memory_stores: [{ type: "memory_store", memory_store_id: store }] },
						clear: { memory_stores: [] },
						remove: () => call("DELETE", `/v1/memory_stores/${store}`),
						names: store,
					},
				]) {
					const agent = yield* call("POST", "/v1/agents", {
						name: "Writer",
						model: "gpt-4o-mini",
						...uses,
					})
					expect(agent.status, JSON.stringify(agent.body)).toBe(201)
					const path = `/v1/agents/${agent.body.id}`
					const cleared = yield* call("POST", path, clear)
					expect(cleared.body, JSON.stringify(cleared.body)).toMatchObject({ version: 2 })
					const restored = yield* call("POST", `${path}/rollback`, { version: 2, to_version: 1 })
					expect(restored.body, JSON.stringify(restored.body)).toMatchObject({ version: 3 })
					expect((yield* call("POST", path, clear)).body).toMatchObject({ version: 4 })
					const removed = yield* remove()
					expect(removed.status, JSON.stringify(removed.body)).toBe(200)

					const refused = yield* call("POST", `${path}/rollback`, { version: 4, to_version: 1 })
					expect(refused.status, names).toBe(400)
					expect(refused.body.error?.message).toContain(names)
					expect((yield* call("GET", path)).body.version).toBe(4)

					const pinned = yield* call("POST", `${path}/profiles`, { name: "stable", version: 1 })
					expect(pinned.status, names).toBe(400)
					expect(pinned.body.error?.message).toContain(names)
					expect((yield* call("GET", `${path}/profiles/stable`)).status).toBe(404)
					expect(
						(yield* call("POST", `${path}/profiles`, { name: "stable", version: 2 })).status,
					).toBe(201)
					const moved = yield* call("POST", `${path}/profiles/stable`, {
						generation: 1,
						version: 1,
					})
					expect(moved.status, names).toBe(400)
					expect((yield* call("GET", `${path}/profiles/stable`)).body.version).toBe(2)
				}
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("restores a version whose subagent runs on a provider that was removed since", async () => {
	const saved = makeProviderCredentialTestStore(async () => Response.json({ data: [] }))
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						const read = yield* Effect.promise(
							async () =>
								(await response.json()) as { readonly id: string; readonly version: number },
						)
						expect(response.status, JSON.stringify(read)).toBeLessThan(300)
						return read
					})
				const provider = yield* call("POST", "/v1/provider_credentials", {
					provider: "acme",
					display_name: "Acme",
					key: "acme-fixture-key-0001",
					definition: {
						name: "Acme",
						base_url: "https://llm.acme.example/v1",
						format: "openai-completions",
						auth: { type: "bearer" },
					},
				})
				const helper = yield* call("POST", "/v1/agents", { name: "Helper", model: "acme/small" })
				const { id } = yield* call("POST", "/v1/agents", {
					name: "Writer",
					model: "gpt-4o-mini",
					subagents: { agents: [{ agent_id: helper.id }] },
				})
				yield* call("POST", `/v1/agents/${id}`, { subagents: null })
				yield* call("DELETE", `/v1/provider_credentials/${provider.id}`)

				const restored = yield* call("POST", `/v1/agents/${id}/rollback`, {
					version: 2,
					to_version: 1,
				})
				expect(restored).toMatchObject({
					version: 3,
					subagents: { agents: [{ agent_id: helper.id }] },
				})
				const environment = yield* call("POST", "/v1/environments", { name: "Env" })
				yield* call("POST", "/v1/sessions", { agent: id, environment_id: environment.id })
			}).pipe(
				Effect.scoped,
				Effect.provide(
					Layer.provideMerge(
						world.layer,
						Layer.succeed(ProviderCredentialRegistry, saved.registry),
					),
				),
			),
		)
	} finally {
		await world.closeAll()
		saved.close()
	}
})

it("restores a version that names an archived memory store which the current version names too", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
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
							body: yield* Effect.promise(
								async () => (await response.json()) as { readonly id: string },
							),
						}
					})
				const store = (yield* call("POST", "/v1/memory_stores", { name: "Notes" })).body.id
				const memory_stores = [{ type: "memory_store", memory_store_id: store }]
				const { id } = (yield* call("POST", "/v1/agents", {
					name: "Writer",
					model: "gpt-4o-mini",
					system: "First",
					memory_stores,
				})).body
				const path = `/v1/agents/${id}`
				yield* call("POST", path, { system: "Second" })
				expect((yield* call("POST", `/v1/memory_stores/${store}/archive`)).status).toBe(200)

				expect((yield* call("POST", path, { system: "Third" })).body).toMatchObject({ version: 3 })
				expect((yield* call("POST", path, { memory_stores })).status).toBe(409)
				const restored = yield* call("POST", `${path}/rollback`, { version: 3, to_version: 1 })
				expect(restored.body).toMatchObject({ version: 4, system: "First" })

				yield* call("POST", path, { memory_stores: [] })
				expect(
					(yield* call("POST", `${path}/rollback`, { version: 5, to_version: 1 })).status,
				).toBe(400)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("refuses to restore a version whose model or model credential is gone", async () => {
	const saved = makeProviderCredentialTestStore(async () => Response.json({ data: [] }))
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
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
							body: yield* Effect.promise(
								async () =>
									(await response.json()) as {
										readonly id: string
										readonly version: number
										readonly error?: { readonly message: string }
									},
							),
						}
					})
				const key = (display_name: string) =>
					call("POST", "/v1/provider_credentials", {
						provider: "openai",
						display_name,
						key: `sk-fixture-${display_name}`,
					})
				const [first, second] = [(yield* key("First")).body.id, (yield* key("Second")).body.id]
				const on = (provider_credential_id: string) => ({
					model: { id: "gpt-4o-mini", provider_credential_id },
				})
				const { id } = (yield* call("POST", "/v1/agents", {
					name: "Writer",
					system: "First",
					...on(first),
				})).body
				const path = `/v1/agents/${id}`
				expect((yield* call("POST", path, { system: "Second" })).body.version).toBe(2)
				expect((yield* call("DELETE", `/v1/provider_credentials/${first}`)).status).toBe(200)

				// The current version names the deleted credential too, as an update may leave it.
				expect(
					(yield* call("POST", `${path}/rollback`, { version: 2, to_version: 1 })).body,
				).toMatchObject({ version: 3, system: "First" })

				expect((yield* call("POST", path, { system: "Third", ...on(second) })).body.version).toBe(4)
				expect((yield* call("POST", path, on(first))).status).toBe(400)
				const refused = yield* call("POST", `${path}/rollback`, { version: 4, to_version: 1 })
				expect(refused.status, JSON.stringify(refused.body)).toBe(400)
				expect(refused.body.error?.message).toContain("Version 1 cannot be restored.")
				expect(refused.body.error?.message).toContain(first)
				expect(refused.body.error?.message).toContain("send them in an update without this part")
				expect((yield* call("GET", path)).body.version).toBe(4)

				expect((yield* call("POST", path, { system: "First" })).body).toMatchObject({
					version: 5,
					system: "First",
					model: { provider_credential_id: second },
				})

				const custom = yield* call("POST", "/v1/provider_credentials", {
					provider: "acme",
					display_name: "Acme",
					key: "acme-fixture-key-0001",
					definition: {
						name: "Acme",
						base_url: "https://llm.acme.example/v1",
						format: "openai-completions",
						auth: { type: "bearer" },
					},
				})
				const other = (yield* call("POST", "/v1/agents", { name: "Other", model: "acme/small" }))
					.body.id
				yield* call("POST", `/v1/agents/${other}`, on(second))
				yield* call("DELETE", `/v1/provider_credentials/${custom.body.id}`)
				const unsupported = yield* call("POST", `/v1/agents/${other}/rollback`, {
					version: 2,
					to_version: 1,
				})
				expect(unsupported.status, JSON.stringify(unsupported.body)).toBe(400)
				expect(unsupported.body.error?.message).toContain("acme/small")
			}).pipe(
				Effect.scoped,
				Effect.provide(
					Layer.provideMerge(
						world.layer,
						Layer.succeed(ProviderCredentialRegistry, saved.registry),
					),
				),
			),
		)
	} finally {
		await world.closeAll()
		saved.close()
	}
})
