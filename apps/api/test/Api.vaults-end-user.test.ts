import { MAX_SESSION_VAULTS } from "@checkfu/sdk/Limits"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

interface VaultBody {
	readonly id: string
	readonly display_name: string
	readonly end_user: string | null
	readonly metadata: Readonly<Record<string, string>>
}
interface UpsertBody {
	readonly type: string
	readonly created: boolean
	readonly vault: VaultBody
}
interface VaultPage {
	readonly data: ReadonlyArray<VaultBody>
}
interface SessionBody {
	readonly id: string
	readonly end_user: string | null
	readonly vault_ids: ReadonlyArray<string>
}

const world = () => {
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "unused", 1, 1),
		{ vaults: makeVaultsTestLayer({}).layer },
	)
	const run = async <A, E>(
		body: (api: {
			readonly call: (
				method: string,
				path: string,
				payload?: unknown,
				headers?: Record<string, string>,
			) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
		}) => Effect.Effect<A, E, Layer.Success<typeof base.layer>>,
	): Promise<A> => {
		try {
			return await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					return yield* body({
						call: (method, path, payload, headers) =>
							Effect.gen(function* () {
								const res = yield* sendRequest(apiFetch, {
									method,
									path,
									headers: { ...AUTH_HEADERS, ...headers },
									...(payload === undefined ? {} : { body: payload }),
								})
								const text = yield* Effect.promise(() => res.text())
								return { status: res.status, body: text.length === 0 ? null : JSON.parse(text) }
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

type Call = Parameters<Parameters<ReturnType<typeof world>["run"]>[0]>[0]["call"]

const upsert = (
	call: Call,
	endUser: string,
	body: unknown = {},
	headers?: Record<string, string>,
) =>
	Effect.map(
		call("PUT", `/v1/vaults/by-end-user/${encodeURIComponent(endUser)}`, body, headers),
		(res) => {
			expect(res.status).toBe(200)
			return res.body as UpsertBody
		},
	)

const sessionInputs = (call: Call, headers?: Record<string, string>) =>
	Effect.gen(function* () {
		const agent = yield* call(
			"POST",
			"/v1/agents",
			{ name: "Helper", model: "gpt-4o-mini" },
			headers,
		)
		const environment = yield* call("POST", "/v1/environments", { name: "Build" }, headers)
		expect(agent.status).toBe(201)
		expect(environment.status).toBe(201)
		return {
			agent: (agent.body as { readonly id: string }).id,
			environment_id: (environment.body as { readonly id: string }).id,
		}
	})

describe("One vault per end user", () => {
	it("creates a vault with an end user and refuses a second active one with 409", async () => {
		await world().run(({ call }) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/vaults", {
					display_name: "Alice",
					end_user: "user_alice",
				})
				expect(created).toMatchObject({
					status: 201,
					body: { display_name: "Alice", end_user: "user_alice" },
				})
				const { id } = created.body as VaultBody
				expect(yield* call("GET", `/v1/vaults/${id}`)).toMatchObject({
					status: 200,
					body: { end_user: "user_alice" },
				})
				const plain = yield* call("POST", "/v1/vaults", { display_name: "Shared" })
				expect(plain).toMatchObject({ status: 201, body: { end_user: null } })
				const duplicate = yield* call("POST", "/v1/vaults", {
					display_name: "Alice again",
					end_user: "user_alice",
				})
				expect(duplicate.status).toBe(409)
				const renamed = yield* call("POST", `/v1/vaults/${id}`, { display_name: "Alice B" })
				expect(renamed).toMatchObject({
					status: 200,
					body: { display_name: "Alice B", end_user: "user_alice" },
				})
			}),
		)
	})

	it("refuses end user values that are empty, too long, or hold control characters or slashes", async () => {
		await world().run(({ call }) =>
			Effect.gen(function* () {
				for (const end_user of ["", "a".repeat(256), "line\nbreak", "org/user", ".."]) {
					const res = yield* call("POST", "/v1/vaults", { display_name: "Bad", end_user })
					expect(res.status, JSON.stringify(end_user)).toBe(400)
				}
				const longest = yield* call("POST", "/v1/vaults", {
					display_name: "Longest",
					end_user: "a".repeat(255),
				})
				expect(longest.status).toBe(201)
			}),
		)
	})

	it("upserts: creates the vault once, then returns the same vault and ignores later names", async () => {
		await world().run(({ call }) =>
			Effect.gen(function* () {
				const first = yield* upsert(call, "alice@example.com", {
					display_name: "Alice",
					metadata: { plan: "pro" },
				})
				expect(first).toMatchObject({
					type: "vault_upsert",
					created: true,
					vault: {
						display_name: "Alice",
						end_user: "alice@example.com",
						metadata: { plan: "pro" },
					},
				})
				const second = yield* upsert(call, "alice@example.com", {
					display_name: "Someone else",
					metadata: { plan: "free" },
				})
				expect(second.created).toBe(false)
				expect(second.vault).toEqual(first.vault)
				const unnamed = yield* upsert(call, "user_bob")
				expect(unnamed).toMatchObject({
					created: true,
					vault: { display_name: "user_bob", end_user: "user_bob", metadata: {} },
				})
				expect(unnamed.vault.id).not.toBe(first.vault.id)
				const viaCreate = yield* upsert(call, "user_carol")
				const taken = yield* call("POST", "/v1/vaults", {
					display_name: "Carol",
					end_user: "user_carol",
				})
				expect(taken.status).toBe(409)
				expect(viaCreate.created).toBe(true)
			}),
		)
	})

	it("yields one vault for concurrent upserts of the same end user", async () => {
		await world().run(({ call }) =>
			Effect.gen(function* () {
				const results = yield* Effect.forEach(
					Array.from({ length: 12 }),
					() => upsert(call, "user_race"),
					{ concurrency: "unbounded" },
				)
				expect(new Set(results.map((result) => result.vault.id)).size).toBe(1)
				expect(results.filter((result) => result.created)).toHaveLength(1)
				const listed = yield* call("GET", "/v1/vaults?end_user=user_race")
				expect((listed.body as VaultPage).data).toHaveLength(1)
			}),
		)
	})

	it("frees the end user when its vault is archived or deleted", async () => {
		await world().run(({ call }) =>
			Effect.gen(function* () {
				const first = yield* upsert(call, "user_alice")
				const archived = yield* call("POST", `/v1/vaults/${first.vault.id}/archive`)
				expect(archived).toMatchObject({ status: 200, body: { end_user: "user_alice" } })
				const second = yield* upsert(call, "user_alice")
				expect(second.created).toBe(true)
				expect(second.vault.id).not.toBe(first.vault.id)
				expect((yield* call("DELETE", `/v1/vaults/${second.vault.id}`)).status).toBe(200)
				const third = yield* call("POST", "/v1/vaults", {
					display_name: "Alice",
					end_user: "user_alice",
				})
				expect(third.status).toBe(201)
				const all = yield* call("GET", "/v1/vaults?end_user=user_alice&include_archived=true")
				expect((all.body as VaultPage).data.map((vault) => vault.id)).toEqual([
					(third.body as VaultBody).id,
					first.vault.id,
				])
			}),
		)
	})

	it("filters the vault list by exact end user", async () => {
		await world().run(({ call }) =>
			Effect.gen(function* () {
				const alice = yield* upsert(call, "user_alice")
				yield* upsert(call, "user_alice_2")
				yield* call("POST", "/v1/vaults", { display_name: "Shared" })
				const only = yield* call("GET", "/v1/vaults?end_user=user_alice")
				expect(only.status).toBe(200)
				expect((only.body as VaultPage).data.map((vault) => vault.id)).toEqual([alice.vault.id])
				const none = yield* call("GET", "/v1/vaults?end_user=user_nobody")
				expect((none.body as VaultPage).data).toEqual([])
				expect(((yield* call("GET", "/v1/vaults")).body as VaultPage).data).toHaveLength(3)
			}),
		)
	})

	it("creates and attaches the end user's vault on session create and reports end_user", async () => {
		await world().run(({ call }) =>
			Effect.gen(function* () {
				const inputs = yield* sessionInputs(call)
				const created = yield* call("POST", "/v1/sessions", { ...inputs, end_user: "user_alice" })
				expect(created.status).toBe(201)
				const session = created.body as SessionBody
				const listed = yield* call("GET", "/v1/vaults?end_user=user_alice")
				const vaults = (listed.body as VaultPage).data
				expect(vaults).toHaveLength(1)
				expect(session).toMatchObject({ end_user: "user_alice", vault_ids: [vaults[0]?.id] })
				expect(yield* call("GET", `/v1/sessions/${session.id}`)).toMatchObject({
					status: 200,
					body: { end_user: "user_alice", vault_ids: [vaults[0]?.id] },
				})
				const again = yield* call("POST", "/v1/sessions", { ...inputs, end_user: "user_alice" })
				expect(again).toMatchObject({ status: 201, body: { vault_ids: [vaults[0]?.id] } })
				expect(
					((yield* call("GET", "/v1/vaults?end_user=user_alice")).body as VaultPage).data,
				).toHaveLength(1)
				const without = yield* call("POST", "/v1/sessions", inputs)
				expect(without).toMatchObject({ status: 201, body: { end_user: null, vault_ids: [] } })
			}),
		)
	})

	it("lists only the sessions of the end user asked for", async () => {
		await world().run(({ call }) =>
			Effect.gen(function* () {
				const inputs = yield* sessionInputs(call)
				const open = (end_user?: string) =>
					Effect.map(
						call("POST", "/v1/sessions", {
							...inputs,
							...(end_user === undefined ? {} : { end_user }),
						}),
						(res) => (res.body as SessionBody).id,
					)
				const listed = (query: string) =>
					Effect.map(call("GET", `/v1/sessions${query}`), (res) =>
						(res.body as { readonly data: ReadonlyArray<SessionBody> }).data.map(
							(session) => session.id,
						),
					)
				const first = yield* open("user_alice")
				const second = yield* open("user_alice")
				const other = yield* open("user_bob")
				const nobody = yield* open()
				expect(yield* listed("?end_user=user_alice&order=asc")).toEqual([first, second])
				expect(yield* listed("?end_user=user_bob")).toEqual([other])
				expect(yield* listed("?end_user=user_carol")).toEqual([])
				expect(yield* listed("?end_user=user_alic")).toEqual([])
				expect(yield* listed("?order=asc")).toEqual([first, second, other, nobody])
				expect((yield* call("GET", "/v1/sessions?end_user=org/user")).status).toBe(400)
			}),
		)
	})

	it("puts the end user's vault first and drops it from vault_ids when listed again", async () => {
		await world().run(({ call }) =>
			Effect.gen(function* () {
				const inputs = yield* sessionInputs(call)
				const alice = yield* upsert(call, "user_alice")
				const shared = yield* call("POST", "/v1/vaults", { display_name: "Shared" })
				const sharedId = (shared.body as VaultBody).id
				const created = yield* call("POST", "/v1/sessions", {
					...inputs,
					end_user: "user_alice",
					vault_ids: [sharedId, alice.vault.id],
				})
				expect(created).toMatchObject({
					status: 201,
					body: { end_user: "user_alice", vault_ids: [alice.vault.id, sharedId] },
				})
			}),
		)
	})

	it("answers 400 when end_user and vault_ids name more vaults than a session may use", async () => {
		await world().run(({ call }) =>
			Effect.gen(function* () {
				const inputs = yield* sessionInputs(call)
				const ids = yield* Effect.forEach(Array.from({ length: MAX_SESSION_VAULTS }), (_, index) =>
					Effect.map(
						call("POST", "/v1/vaults", { display_name: `Vault ${index}` }),
						(res) => (res.body as VaultBody).id,
					),
				)
				const over = yield* call("POST", "/v1/sessions", {
					...inputs,
					end_user: "user_alice",
					vault_ids: ids,
				})
				expect(over.status).toBe(400)
				expect(
					((yield* call("GET", "/v1/vaults?end_user=user_alice")).body as VaultPage).data,
				).toEqual([])
				const alice = yield* upsert(call, "user_alice")
				const full = yield* call("POST", "/v1/sessions", {
					...inputs,
					end_user: "user_alice",
					vault_ids: [...ids.slice(1), alice.vault.id],
				})
				expect(full.status).toBe(201)
				expect((full.body as SessionBody).vault_ids).toHaveLength(MAX_SESSION_VAULTS)
				expect((full.body as SessionBody).vault_ids[0]).toBe(alice.vault.id)
			}),
		)
	})

	it("keeps the same end user in two workspaces in two vaults", async () => {
		await world().run(({ call }) =>
			Effect.gen(function* () {
				const alpha = yield* call("POST", "/v1/workspaces", { name: "Alpha" })
				const beta = yield* call("POST", "/v1/workspaces", { name: "Beta" })
				expect(alpha.status).toBe(201)
				expect(beta.status).toBe(201)
				const inAlpha = { [WORKSPACE_HEADER]: (alpha.body as { readonly id: string }).id }
				const inBeta = { [WORKSPACE_HEADER]: (beta.body as { readonly id: string }).id }
				const a = yield* upsert(call, "user_alice", {}, inAlpha)
				const b = yield* upsert(call, "user_alice", {}, inBeta)
				expect(a.created).toBe(true)
				expect(b.created).toBe(true)
				expect(a.vault.id).not.toBe(b.vault.id)
				expect((yield* upsert(call, "user_alice", {}, inAlpha)).vault.id).toBe(a.vault.id)
				expect((yield* call("GET", `/v1/vaults/${a.vault.id}`, undefined, inBeta)).status).toBe(404)
				const inputs = yield* sessionInputs(call, inBeta)
				const session = yield* call(
					"POST",
					"/v1/sessions",
					{ ...inputs, end_user: "user_alice" },
					inBeta,
				)
				expect(session).toMatchObject({ status: 201, body: { vault_ids: [b.vault.id] } })
			}),
		)
	})
})
