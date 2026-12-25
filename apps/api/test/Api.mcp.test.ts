import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import { OpenApiDocumentFetch } from "../src/Http/OpenApiTools.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import type { SessionRunnerService } from "../src/Session/SessionRunner.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

const DOCS = "https://docs.mcp.example/mcp"
const TOKEN = "tok_live_mcp_SECRET_1b2c"

const limited = (allowed_hosts: ReadonlyArray<string>) => ({
	type: "cloud",
	networking: {
		type: "limited",
		allow_mcp_servers: false,
		allow_package_managers: false,
		allowed_hosts,
	},
})

type Call = (
	method: string,
	path: string,
	payload?: unknown,
	headers?: Record<string, string>,
) => Effect.Effect<{ readonly status: number; readonly body: any }>

type Hosted = Layer.Success<ReturnType<typeof makePiDurableTestLayer>["layer"]>

const world = async <A>(
	body: (
		call: Call,
		vaults: ReturnType<typeof makeVaultsTestLayer>,
	) => Effect.Effect<A, never, Hosted | Scope.Scope>,
	wrapRunner?: (runner: SessionRunnerService) => Effect.Effect<SessionRunnerService, never, Hosted>,
	fetchDocument?: typeof fetch,
): Promise<A> => {
	const vaults = makeVaultsTestLayer()
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		{ vaults: vaults.layer },
	)
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const realRunner = yield* SessionRunner
				const runner = wrapRunner === undefined ? realRunner : yield* wrapRunner(realRunner)
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(SessionRunner, runner),
					Effect.provideService(OpenApiDocumentFetch, fetchDocument ?? fetch),
				)
				return yield* body(
					(method, path, payload, headers = {}) =>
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
					vaults,
				)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

const agentWith = (call: Call, mcp_servers: ReadonlyArray<unknown>) =>
	Effect.map(
		call("POST", "/v1/agents", { name: "Researcher", model: "gpt-4o-mini", mcp_servers }),
		(res) => {
			expect(res.status).toBe(201)
			return res.body as { id: string; version: number; mcp_servers: ReadonlyArray<unknown> }
		},
	)

const environment = (call: Call, config?: unknown) =>
	Effect.map(
		call("POST", "/v1/environments", {
			name: "Cloud",
			...(config === undefined ? {} : { config }),
		}),
		(res) => {
			expect(res.status).toBe(201)
			return res.body as { id: string }
		},
	)

const credentialIn = (call: Call, url = DOCS) =>
	Effect.gen(function* () {
		const vault = yield* call("POST", "/v1/vaults", { display_name: "Team" })
		expect(vault.status).toBe(201)
		const credential = yield* call("POST", `/v1/vaults/${vault.body.id}/credentials`, {
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: [url] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				token: TOKEN,
			},
		})
		expect(credential.status).toBe(201)
		return { vault: vault.body.id as string, credential: credential.body.id as string }
	})

describe("MCP servers on agents", () => {
	it("stores each version's servers with the version, normalized", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* agentWith(call, [
					{ type: "url", name: "docs", url: "https://docs.mcp.example/mcp#top" },
				])
				expect(agent.mcp_servers).toEqual([{ type: "url", name: "docs", url: DOCS }])
				const updated = yield* call("POST", `/v1/agents/${agent.id}`, {
					version: 1,
					mcp_servers: [],
				})
				expect(updated.body).toMatchObject({ version: 2, mcp_servers: [] })
				const head = yield* call("GET", `/v1/agents/${agent.id}`)
				expect(head.body).toMatchObject({ version: 2, mcp_servers: [] })
			}),
		)
	})

	it("refuses two servers whose tools would share names, and names that would blur the boundary", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const twice = yield* call("POST", "/v1/agents", {
					name: "Twice",
					model: "gpt-4o-mini",
					mcp_servers: [
						{ type: "url", name: "docs", url: DOCS },
						{ type: "url", name: "docs", url: "https://other.mcp.example/mcp" },
					],
				})
				expect(twice.status).toBe(400)
				expect(twice.body.error.message).toContain('"docs"')
				for (const name of ["a__b", "_docs", "docs_", "x".repeat(33)]) {
					const res = yield* call("POST", "/v1/agents", {
						name: "Blurred",
						model: "gpt-4o-mini",
						mcp_servers: [{ type: "url", name, url: DOCS }],
					})
					expect(res.status).toBe(400)
				}
				const plain = yield* call("POST", "/v1/agents", {
					name: "Plain",
					model: "gpt-4o-mini",
					mcp_servers: [{ type: "url", name: "docs", url: "http://docs.mcp.example/mcp" }],
				})
				expect(plain.status).toBe(400)
			}),
		)
	})
})

describe("Session credentials", () => {
	it("gives a server the one credential across the session's vaults, refuses two, and takes the one named", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* agentWith(call, [{ type: "url", name: "docs", url: DOCS }])
				const env = yield* environment(call)
				const first = yield* credentialIn(call)
				const second = yield* credentialIn(call)
				const create = (extra: Record<string, ReadonlyArray<unknown>>) =>
					call("POST", "/v1/sessions", { agent: agent.id, environment_id: env.id, ...extra })
				const pair = (credential_id: string) => [{ mcp_server_name: "docs", credential_id }]

				const none = yield* create({})
				expect(none.status).toBe(201)
				expect(none.body.mcp_server_credentials).toEqual([])

				const one = yield* create({ vault_ids: [first.vault, first.vault] })
				const placed = (held: { vault: string; credential: string }) => [
					{ mcp_server_name: "docs", credential_id: held.credential, vault_id: held.vault },
				]
				expect(one.body.mcp_server_credentials).toEqual(placed(first))

				const both = yield* create({ vault_ids: [first.vault, second.vault] })
				expect(both.status).toBe(400)
				expect(both.body.error.message).toContain('"docs"')
				expect(both.body.error.code).toBe("mcp_server_credentials_ambiguous")

				const named = yield* create({
					vault_ids: [first.vault, second.vault],
					mcp_server_credentials: pair(second.credential),
					initial_events: [{ type: "user.message", content: [{ type: "text", text: "Start" }] }],
				})
				expect(named.status).toBe(201)
				expect(named.body).toMatchObject({ status: "running", turn: 1 })
				expect(named.body.mcp_server_credentials).toEqual(placed(second))
				const read = yield* call("GET", `/v1/sessions/${named.body.id}`)
				expect(read.body.mcp_server_credentials).toEqual(placed(second))

				const elsewhere = yield* credentialIn(call, "https://elsewhere.mcp.example/mcp")
				for (const [refused, code] of [
					[pair(elsewhere.credential), "mcp_server_credential_invalid"],
					[pair("cred_missing"), "mcp_server_credential_invalid"],
					[[{ mcp_server_name: "files", credential_id: first.credential }], undefined],
					[[...pair(first.credential), ...pair(second.credential)], undefined],
				] as const) {
					const result = yield* create({ mcp_server_credentials: refused })
					expect(result.status).toBe(400)
					expect(result.body.error.code).toBe(code)
				}
				expect(JSON.stringify([none.body, one.body, named.body])).not.toContain(TOKEN)
			}),
		)
	})

	it("binds a session's own servers from its vaults at create and at an update, keeping a named credential while the URL stays", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* agentWith(call, [])
				const env = yield* environment(call)
				const limitedEnv = yield* environment(call, limited(["other.example"]))
				const first = yield* credentialIn(call)
				const second = yield* credentialIn(call)
				const OTHER = "https://other.mcp.example/mcp"
				const other = yield* credentialIn(call, OTHER)
				const docs = [{ type: "url", name: "docs", url: DOCS }]
				const placed = (held: { vault: string; credential: string }, name = "docs") => ({
					mcp_server_name: name,
					credential_id: held.credential,
					vault_id: held.vault,
				})
				const create = (environment_id: string) =>
					call("POST", "/v1/sessions", {
						agent: { type: "agent", id: agent.id, overrides: { mcp_servers: docs } },
						environment_id,
						vault_ids: [first.vault, second.vault, other.vault],
						mcp_server_credentials: [{ mcp_server_name: "docs", credential_id: second.credential }],
					})

				const blocked = yield* create(limitedEnv.id)
				expect(blocked.status).toBe(400)
				expect(blocked.body.error.code).toBe("mcp_server_blocked")

				const created = yield* create(env.id)
				expect(created.status).toBe(201)
				expect(created.body.overrides).toEqual({ mcp_servers: docs })
				expect(created.body.mcp_server_credentials).toEqual([placed(second)])
				const id = created.body.id as string

				const added = yield* call("POST", `/v1/sessions/${id}`, {
					mcp_servers: [...docs, { type: "url", name: "other", url: OTHER }],
				})
				expect(added.status).toBe(200)
				expect(added.body.mcp_server_credentials).toEqual([placed(second), placed(other, "other")])

				const moved = yield* call("POST", `/v1/sessions/${id}`, {
					mcp_servers: [{ type: "url", name: "docs", url: "https://moved.mcp.example/mcp" }],
				})
				expect(moved.status).toBe(200)
				expect(moved.body.mcp_server_credentials).toEqual([])

				const ambiguous = yield* call("POST", `/v1/sessions/${id}`, { mcp_servers: docs })
				expect(ambiguous.status).toBe(400)
				expect(ambiguous.body.error.code).toBe("mcp_server_credentials_ambiguous")

				const named = yield* call("POST", `/v1/sessions/${id}`, {
					mcp_servers: docs,
					mcp_server_credentials: [{ mcp_server_name: "docs", credential_id: first.credential }],
				})
				expect(named.status).toBe(200)
				expect(named.body.mcp_server_credentials).toEqual([placed(first)])
				const read = yield* call("GET", `/v1/sessions/${id}`)
				expect(read.body).toMatchObject({
					overrides: { mcp_servers: docs },
					mcp_server_credentials: [placed(first)],
				})
				expect(JSON.stringify([created.body, added.body, read.body])).not.toContain(TOKEN)
			}),
		)
	})

	it("binds a server to an API token named for it whose target is a prefix of the server URL, and never by vault alone", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* agentWith(call, [{ type: "url", name: "docs", url: DOCS }])
				const env = yield* environment(call)
				const vault = yield* call("POST", "/v1/vaults", { display_name: "Team" })
				const token = (targets: ReadonlyArray<string>) =>
					call("POST", `/v1/vaults/${vault.body.id}/credentials`, {
						auth: {
							type: "static_secret",
							scope: { match: "prefix", targets },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: TOKEN,
						},
					})
				const prefix = yield* token(["https://docs.mcp.example/"])
				const other = yield* token(["https://docs.mcp.example/other"])
				expect([prefix.status, other.status]).toEqual([201, 201])
				const create = (extra: {
					readonly mcp_server_credentials?: ReadonlyArray<{
						readonly mcp_server_name: string
						readonly credential_id: string
					}>
				}) =>
					call("POST", "/v1/sessions", {
						agent: agent.id,
						environment_id: env.id,
						vault_ids: [vault.body.id],
						...extra,
					})

				const byVault = yield* create({})
				expect(byVault.status).toBe(201)
				expect(byVault.body.mcp_server_credentials).toEqual([])

				const named = yield* create({
					mcp_server_credentials: [{ mcp_server_name: "docs", credential_id: prefix.body.id }],
				})
				expect(named.status).toBe(201)
				expect(named.body.mcp_server_credentials).toEqual([
					{ mcp_server_name: "docs", credential_id: prefix.body.id, vault_id: vault.body.id },
				])

				const mismatched = yield* create({
					mcp_server_credentials: [{ mcp_server_name: "docs", credential_id: other.body.id }],
				})
				expect(mismatched.status).toBe(400)
				expect(mismatched.body.error.code).toBe("mcp_server_credential_invalid")
			}),
		)
	})

	it("binds credentials from the session's vaults to its machine, and refuses ones it can't use", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* agentWith(call, [{ type: "url", name: "docs", url: DOCS }])
				const env = yield* environment(call)
				const vault = yield* call("POST", "/v1/vaults", { display_name: "Team" })
				const elsewhere = yield* call("POST", "/v1/vaults", { display_name: "Elsewhere" })
				const token = (vaultId: string) =>
					call("POST", `/v1/vaults/${vaultId}/credentials`, {
						auth: {
							type: "static_secret",
							scope: { match: "prefix", targets: ["https://api.github.com/"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: TOKEN,
						},
					})
				const cli = yield* token(vault.body.id)
				const outside = yield* token(elsewhere.body.id)
				const create = (machine_credentials: ReadonlyArray<Record<string, string>>) =>
					call("POST", "/v1/sessions", {
						agent: agent.id,
						environment_id: env.id,
						vault_ids: [vault.body.id],
						machine_credentials,
					})

				const bound = yield* create([{ credential_id: cli.body.id, env: "GH_TOKEN" }])
				expect(bound.status).toBe(201)
				expect(bound.body.machine_credentials).toEqual([
					{ credential_id: cli.body.id, vault_id: vault.body.id, env: "GH_TOKEN" },
				])
				expect(JSON.stringify(bound.body)).not.toContain(TOKEN)
				const read = yield* call("GET", `/v1/sessions/${bound.body.id}`)
				expect(read.body.machine_credentials).toEqual(bound.body.machine_credentials)

				const server = yield* call("POST", `/v1/vaults/${vault.body.id}/credentials`, {
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [DOCS] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: TOKEN,
					},
				})
				const exact = yield* create([{ credential_id: server.body.id }])
				expect(exact.status).toBe(400)
				expect(exact.body.error.code).toBe("machine_credential_invalid")
				expect(exact.body.error.message).toContain("needs a prefix scope")

				const fromOtherVault = yield* create([{ credential_id: outside.body.id }])
				expect(fromOtherVault.status).toBe(400)
				expect(fromOtherVault.body.error.code).toBe("machine_credential_invalid")

				const reservedVariable = yield* create([{ credential_id: cli.body.id, env: "PATH" }])
				expect(reservedVariable.status).toBe(400)

				const twice = yield* create([
					{ credential_id: cli.body.id },
					{ credential_id: cli.body.id },
				])
				expect(twice.status).toBe(400)
				expect(twice.body.error.code).toBe("machine_credential_invalid")
			}),
		)
	})

	it("binds a server to the credential holding its URL while that credential's token is still being stored", async () => {
		await world((call, vaults) =>
			Effect.gen(function* () {
				const agent = yield* agentWith(call, [{ type: "url", name: "docs", url: DOCS }])
				const env = yield* environment(call)
				const vault = (yield* call("POST", "/v1/vaults", { display_name: "Team" })).body
					.id as string
				const path = `/v1/vaults/${vault}/credentials`
				vaults.unreachable.add(vault)
				const storing = yield* call("POST", path, {
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [DOCS] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: TOKEN,
					},
				})
				expect(storing.status).toBe(503)
				const credential = /vcrd_[0-9a-f]+/u.exec(JSON.stringify(storing.body))?.[0] ?? ""
				expect((yield* call("GET", `${path}/${credential}`)).body.custody).toBe("storing")

				const session = yield* call("POST", "/v1/sessions", {
					agent: agent.id,
					environment_id: env.id,
					vault_ids: [vault],
				})
				expect(session.status).toBe(201)
				expect(session.body.mcp_server_credentials).toEqual([
					{ mcp_server_name: "docs", credential_id: credential, vault_id: vault },
				])

				vaults.unreachable.clear()
				const stored = yield* call("POST", `${path}/${credential}`, {
					token: TOKEN,
				})
				expect(stored.status).toBe(200)
				expect((yield* call("GET", `${path}/${credential}`)).body.custody).toBe("held")
				expect(vaults.secretOf(credential)).toBe(TOKEN)
			}),
		)
	})

	it("refuses early a server the environment's network rules do not allow", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* agentWith(call, [{ type: "url", name: "docs", url: DOCS }])
				const closed = yield* environment(call, limited(["api.openai.com"]))
				const refused = yield* call("POST", "/v1/sessions", {
					agent: agent.id,
					environment_id: closed.id,
				})
				expect(refused.status).toBe(400)
				expect(refused.body.error.message).toContain("docs.mcp.example")
				expect(refused.body.error.code).toBe("mcp_server_blocked")
				const open = yield* environment(call, limited(["docs.mcp.example"]))
				const allowed = yield* call("POST", "/v1/sessions", {
					agent: agent.id,
					environment_id: open.id,
				})
				expect(allowed.status).toBe(201)
			}),
		)
	})

	it("refuses a session in an environment that does not exist, whatever the agent declares", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* agentWith(call, [{ type: "url", name: "docs", url: DOCS }])
				const missing = yield* call("POST", "/v1/sessions", {
					agent: agent.id,
					environment_id: "env_missing",
				})
				expect(missing.status).toBe(404)
			}),
		)
	})

	it("admits an MCP host listed with mixed case, saved in lower case", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* agentWith(call, [
					{ type: "url", name: "docs", url: "https://docs.example.test:8443/mcp" },
				])
				const saved = yield* environment(call, limited(["Docs.Example.Test:8443"]))
				const loaded = yield* call("GET", `/v1/environments/${saved.id}`)
				expect(loaded.status).toBe(200)
				expect(loaded.body.config).toEqual(limited(["docs.example.test:8443"]))
				const session = yield* call("POST", "/v1/sessions", {
					agent: agent.id,
					environment_id: loaded.body.id,
				})
				expect(session.status).toBe(201)
				expect(session.body.environment_id).toBe(saved.id)
			}),
		)
	})

	it("admits the version whose servers it read, and none that appears between the read and admission", async () => {
		let beforeAdmission: Effect.Effect<unknown> = Effect.void
		const admitted: Array<number | null> = []
		await world(
			(call) =>
				Effect.gen(function* () {
					const env = yield* environment(call)
					const held = yield* credentialIn(call)
					const docs = [{ type: "url", name: "docs", url: DOCS }]
					const create = (agent: string, version?: number) =>
						call("POST", "/v1/sessions", {
							agent: version === undefined ? agent : { type: "agent", id: agent, version },
							environment_id: env.id,
							vault_ids: [held.vault],
						})

					expect((yield* create("agent_missing")).status).toBe(404)

					const bare = yield* agentWith(call, [])
					const gained = call("POST", `/v1/agents/${bare.id}`, { version: 1, mcp_servers: docs })
					beforeAdmission = gained
					const early = yield* create(bare.id, 2)
					expect(early.status).toBe(404)
					expect(admitted).toEqual([])
					expect((yield* gained).status).toBe(200)
					const later = yield* create(bare.id, 2)
					expect(later.body.mcp_server_credentials).toEqual([
						{ mcp_server_name: "docs", credential_id: held.credential, vault_id: held.vault },
					])

					const bound = yield* agentWith(call, docs)
					beforeAdmission = call("POST", `/v1/agents/${bound.id}`, {
						version: 1,
						mcp_servers: [{ type: "url", name: "other", url: "https://other.mcp.example/mcp" }],
					})
					const head = yield* create(bound.id)
					expect(head.status).toBe(201)
					expect(head.body.agent.version).toBe(1)
					expect(head.body.mcp_server_credentials).toEqual([
						{ mcp_server_name: "docs", credential_id: held.credential, vault_id: held.vault },
					])
					expect(admitted).toEqual([2, 1])
				}),
			(realRunner) =>
				Effect.succeed({
					...realRunner,
					openSession: (input) => {
						admitted.push(input.agent_version)
						const racing = beforeAdmission
						beforeAdmission = Effect.void
						return Effect.andThen(racing, realRunner.openSession(input))
					},
				}),
		)
	})

	it("answers a keyed retry with the session as admitted, after its vault, its agent and its network rules changed", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* agentWith(call, [{ type: "url", name: "docs", url: DOCS }])
				const env = yield* environment(call)
				const held = yield* credentialIn(call)
				const key = { "idempotency-key": "admitted-retry-1" }
				const body = {
					agent: agent.id,
					environment_id: env.id,
					title: "Retry",
					vault_ids: [held.vault],
				}
				const first = yield* call("POST", "/v1/sessions", body, key)
				expect(first.status).toBe(201)
				expect(first.body.mcp_server_credentials).toEqual([
					{ mcp_server_name: "docs", credential_id: held.credential, vault_id: held.vault },
				])
				expect((yield* call("POST", `/v1/vaults/${held.vault}/archive`)).status).toBe(200)
				const gained = yield* call("POST", `/v1/agents/${agent.id}`, {
					version: 1,
					mcp_servers: [{ type: "url", name: "other", url: "https://other.mcp.example/mcp" }],
				})
				expect(gained.body.version).toBe(2)
				const tightened = yield* call("POST", `/v1/environments/${env.id}`, {
					version: 1,
					config: limited([]),
				})
				expect(tightened.status).toBe(200)
				const retry = yield* call("POST", "/v1/sessions", body, key)
				expect(retry.status).toBe(first.status)
				expect(retry.body).toEqual(first.body)
				const other = yield* call("POST", "/v1/sessions", { ...body, title: "Other" }, key)
				expect(other.status).toBe(409)
			}),
		)
	})

	it("reuses keyed Agent and Session creation with omitted or empty MCP fields", async () => {
		const sent: Array<string | undefined> = []
		await world(
			(call) =>
				Effect.gen(function* () {
					const key = { "idempotency-key": "empty-mcp-fields" }
					const named = { name: "Researcher", model: "gpt-4o-mini" }
					const created = yield* call("POST", "/v1/agents", named, key)
					expect(created.status).toBe(201)
					const again = yield* call("POST", "/v1/agents", { ...named, mcp_servers: [] }, key)
					expect([again.status, again.body]).toEqual([created.status, created.body])
					const env = yield* environment(call)
					const body = { agent: created.body.id, environment_id: env.id }
					const first = yield* call("POST", "/v1/sessions", body, key)
					expect(first.status).toBe(201)
					const empty = yield* call(
						"POST",
						"/v1/sessions",
						{ ...body, vault_ids: [], mcp_server_credentials: [] },
						key,
					)
					expect([empty.status, empty.body]).toEqual([first.status, first.body])
					expect(sent).toEqual([first.body.id])
				}),
			(realRunner) =>
				Effect.succeed({
					...realRunner,
					openSession: (input) => {
						sent.push(input.session_id)
						return realRunner.openSession(input)
					},
				}),
		)
	})

	it("binds a credential saved to the session's vault after it opened, from the next turn, and leaves two matches unbound", async () => {
		const vaults = makeVaultsTestLayer()
		const { layer, closeAll, requests } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			{ vaults: vaults.layer },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const call: Call = (method, path, payload) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(payload === undefined ? {} : { body: payload }),
							})
							const text = yield* Effect.promise(() => res.text())
							return { status: res.status, body: text.length === 0 ? null : JSON.parse(text) }
						})
					const agent = yield* agentWith(call, [{ type: "url", name: "docs", url: DOCS }])
					const env = yield* environment(call)
					const vault = yield* call("POST", "/v1/vaults", { display_name: "End user" })
					const other = yield* call("POST", "/v1/vaults", { display_name: "Second" })
					const session = yield* call("POST", "/v1/sessions", {
						agent: agent.id,
						environment_id: env.id,
						vault_ids: [vault.body.id, other.body.id],
					})
					expect(session.body.mcp_server_credentials).toEqual([])
					const save = (vaultId: string) =>
						call("POST", `/v1/vaults/${vaultId}/credentials`, {
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: [DOCS] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: TOKEN,
							},
						})
					const turn = Effect.fnUntraced(function* (number: number) {
						const sent = yield* call("POST", `/v1/sessions/${session.body.id}/events`, {
							events: [{ type: "user.message", content: [{ type: "text", text: "Go" }] }],
						})
						expect(sent.status).toBe(200)
						yield* waitForSession(
							apiFetch,
							session.body.id,
							(seen) => seen.status === "idle" && seen.turn === number,
						)
						return requests.findLast((request) => request.turn === number)?.mcp?.servers
					})
					const unbound = { name: "docs", url: DOCS, credential_id: null, vault_id: null }
					expect(yield* turn(1)).toMatchObject([unbound])
					const saved = yield* save(vault.body.id)
					expect(saved.status).toBe(201)
					expect(yield* turn(2)).toMatchObject([
						{ name: "docs", credential_id: saved.body.id, vault_id: vault.body.id },
					])
					expect((yield* save(other.body.id)).status).toBe(201)
					expect(yield* turn(3)).toMatchObject([unbound])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("MCP servers a command would not carry", () => {
	it("answers 400, never 500, for servers whose normalized form passes a limit", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const grows = `https://docs.mcp.example/${"é".repeat(700)}`
				const long = yield* call("POST", "/v1/agents", {
					name: "Researcher",
					model: "gpt-4o-mini",
					mcp_servers: [{ type: "url", name: "docs", url: grows }],
				})
				expect(long.status).toBe(400)
				const escaped = `https://docs.mcp.example/mcp?q=${"\\".repeat(1990)}`
				const many = yield* call("POST", "/v1/agents", {
					name: "Researcher",
					model: "gpt-4o-mini",
					mcp_servers: Array.from({ length: 20 }, (_, i) => ({
						type: "url",
						name: `docs-${i}`,
						url: escaped,
					})),
				})
				expect(many.status).toBe(400)
				const agent = yield* agentWith(call, [])
				const updated = yield* call("POST", `/v1/agents/${agent.id}`, {
					version: 1,
					mcp_servers: [{ type: "url", name: "docs", url: grows }],
				})
				expect(updated.status).toBe(400)
			}),
		)
	})
})

const BILLING = {
	openapi: "3.1.0",
	info: { title: "Billing", version: "1" },
	servers: [{ url: "https://billing.example.com/v1" }],
	paths: {
		"/invoices/{id}": {
			get: {
				operationId: "getInvoice",
				summary: "Read one invoice",
				parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
				responses: { "200": { description: "ok" } },
			},
		},
		"/invoices": {
			post: {
				operationId: "createInvoice",
				tags: ["writes"],
				requestBody: {
					required: true,
					content: { "application/json": { schema: { type: "object" } } },
				},
				responses: { "201": { description: "created" } },
			},
		},
	},
}

describe("OpenAPI toolsets on agents", () => {
	it("validates the model before importing a toolset and keeps the committed version on refusal", async () => {
		const tools = [
			{
				type: "openapi_toolset",
				name: "billing",
				document_url: "https://billing.example.com/openapi.json",
			},
		]
		let imports = 0
		await world(
			(call) =>
				Effect.gen(function* () {
					const alternate = { model: "claude-sonnet-4-6" }
					const unsupported = yield* call("POST", "/v1/agents", {
						name: "Billing",
						model: "unsupported-model-fixture",
						tools,
					})
					expect(unsupported.status).toBe(400)
					expect(imports).toBe(0)
					const created = yield* call("POST", "/v1/agents", {
						name: "Billing",
						model: "gpt-4o-mini",
						tools,
					})
					expect(created.status).toBe(201)
					const agent = `/v1/agents/${created.body.id}`
					const edited = yield* call("POST", agent, { ...alternate, version: 1 })
					expect(edited.body).toMatchObject({
						version: 2,
						model: { id: "claude-sonnet-4-6" },
					})
					expect(edited.body.tools).toHaveLength(1)
					const rejected = yield* call("POST", agent, {
						version: 2,
						model: "unsupported-model-fixture",
						tools,
					})
					expect(rejected.status).toBe(400)
					expect(imports).toBe(1)
					const current = yield* call("GET", agent)
					expect(current.body).toMatchObject({
						version: 2,
						model: { id: "claude-sonnet-4-6" },
					})

					const imported = yield* call("POST", agent, {
						version: 2,
						tools: tools.map((tool) => ({ ...tool, name: "billing_reports" })),
					})
					expect(imported.status).toBe(200)
					expect(imported.body).toMatchObject({
						version: 3,
						tools: [{ type: "openapi_toolset", name: "billing_reports" }],
					})
					expect(imports).toBe(2)
				}),
			undefined,
			async () => {
				imports++
				return Response.json(BILLING)
			},
		)
	})

	it("describes the document's sign-in on the toolset and saves a credential from it", async () => {
		const document = {
			...BILLING,
			components: {
				securitySchemes: {
					apiKey: { type: "apiKey", in: "query", name: "api_key" },
					login: { type: "http", scheme: "basic" },
					partner: {
						type: "oauth2",
						flows: {
							authorizationCode: {
								authorizationUrl: "https://billing.example.com/authorize",
								tokenUrl: "https://billing.example.com/token",
								scopes: {},
							},
						},
					},
					device: { type: "mutualTLS" },
				},
			},
		}
		await world((call) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/agents", {
					name: "Billing",
					model: "gpt-4o-mini",
					tools: [{ type: "openapi_toolset", name: "billing", document }],
				})
				expect(created.status).toBe(201)
				const base_url = "https://billing.example.com/v1"
				const scope = { match: "prefix", targets: [base_url] }
				const signIn = created.body.tools[0].sign_in
				expect(signIn).toEqual({
					base_url,
					credentials: [
						{
							id: "api_key",
							label: "API key",
							credential: {
								type: "static_secret",
								scope,
								send: { type: "query", name: "api_key" },
							},
							supported: true,
						},
						{
							id: "login",
							label: "User name and password",
							credential: {
								type: "static_secret",
								scope,
								send: { type: "basic", username: "", password: "{token}" },
							},
							supported: true,
						},
						{
							id: "partner",
							label: "OAuth",
							supported: false,
							reason: "an OAuth authorization code flow",
						},
						{ id: "device", label: "device", supported: false, reason: "mutual TLS" },
					],
				})
				const resupplied = yield* call("POST", `/v1/agents/${created.body.id}`, {
					version: 1,
					tools: created.body.tools,
				})
				expect(resupplied.body.tools[0].sign_in).toEqual(signIn)

				const vault = yield* call("POST", "/v1/vaults", { display_name: "Team" })
				const path = `/v1/vaults/${vault.body.id}/credentials`
				const [apiKey, login] = signIn.credentials
				const key = yield* call("POST", path, { auth: { ...apiKey.credential, token: TOKEN } })
				expect(key.status).toBe(201)
				expect(key.body.auth).toEqual(apiKey.credential)
				const basic = { ...login.credential, send: { ...login.credential.send, username: "ops" } }
				const saved = yield* call("POST", path, { auth: { ...basic, token: TOKEN } })
				expect(saved.status).toBe(201)
				expect(saved.body.auth).toEqual(basic)
				expect(JSON.stringify([key.body, saved.body])).not.toContain(TOKEN)
				const refused = yield* call("POST", path, {
					auth: { type: "openapi", agent_id: created.body.id, toolset: "billing", token: TOKEN },
				})
				expect(refused.status).toBe(400)
			}),
		)
	})

	it("replays a keyed create from its committed source without fetching the document again", async () => {
		const headers = { "idempotency-key": "openapi-billing-agent" }
		let imports = 0
		const fetchDocument: typeof fetch = async () => {
			imports++
			return imports === 1 ? Response.json(BILLING) : new Response(null, { status: 503 })
		}
		await world(
			(call) =>
				Effect.gen(function* () {
					const create = (document_url: string) =>
						call(
							"POST",
							"/v1/agents",
							{
								name: "Billing",
								model: "gpt-4o-mini",
								tools: [{ type: "openapi_toolset", name: "billing", document_url }],
							},
							headers,
						)
					const source = "https://billing.example.com/openapi.json"
					const created = yield* create(source)
					expect(created.status).toBe(201)
					const edited = yield* call("POST", `/v1/agents/${created.body.id}`, {
						version: 1,
						tools: [],
					})
					expect(edited.status).toBe(200)
					const replayed = yield* create(source)
					expect(replayed).toEqual(created)
					const mismatch = yield* create("https://billing.example.com/other.json")
					expect(mismatch.status).toBe(409)
					expect(imports).toBe(1)
				}),
			undefined,
			fetchDocument,
		)
	})

	it("validates document destinations before fetching and returns a document error for a broken body", async () => {
		const sent: Array<string> = []
		const fetchDocument: typeof fetch = async (input) => {
			sent.push(String(input))
			return new Response(
				new ReadableStream({ start: (stream) => stream.error(new Error("broken body")) }),
			)
		}
		await world(
			(call) =>
				Effect.gen(function* () {
					const create = (document_url: string) =>
						call("POST", "/v1/agents", {
							name: "Billing",
							model: "gpt-4o-mini",
							tools: [{ type: "openapi_toolset", name: "billing", document_url }],
						})
					const empty = yield* create("")
					expect(empty.status).toBe(400)
					expect(empty.body.error.message).toBe(
						"A document_url is a public HTTPS address with a server and path, without a query or fragment.\n  at tools[0].document_url",
					)
					const sourceless = yield* call("POST", "/v1/agents", {
						name: "Billing",
						model: "gpt-4o-mini",
						tools: [{ type: "openapi_toolset", name: "billing" }],
					})
					expect(sourceless.status).toBe(400)
					expect(sourceless.body.error.message).toBe(
						"An openapi_toolset needs exactly one of operations, document or document_url.\n  at tools[0]",
					)
					const blocked = yield* create("https://documents.internal/openapi.json")
					expect(blocked.status).toBe(400)
					expect(blocked.body.error.message).toContain("public HTTPS address")
					expect(sent).toEqual([])
					const unavailable = yield* create("https://billing.example.com/openapi.json")
					expect(unavailable.status).toBe(400)
					expect(unavailable.body.error.message).toContain(
						"it stopped answering before the document ended",
					)
					expect(sent).toEqual(["https://billing.example.com/openapi.json"])
				}),
			undefined,
			fetchDocument,
		)
	})

	it("refuses a tool with only the reasons of its own type", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const refusal = (tool: unknown) =>
					Effect.map(
						call("POST", "/v1/agents", { name: "Tools", model: "gpt-4o-mini", tools: [tool] }),
						(response): readonly [number, string] => [
							response.status,
							String(response.body.error.message),
						],
					)
				expect(
					yield* refusal({
						type: "custom",
						name: "bash",
						description: "d",
						input_schema: { type: "object" },
					}),
				).toEqual([
					400,
					'The custom tool name "bash" is taken by a built-in tool.\n  at tools[0].name',
				])
				expect(
					yield* refusal({
						type: "custom",
						name: "ok_tool",
						description: "d",
						input_schema: { type: "string" },
					}),
				).toEqual([400, 'An input_schema must have type "object".\n  at tools[0].input_schema'])
				expect(yield* refusal({ type: "agent_toolset", bogus: 1 })).toEqual([
					400,
					'Unknown field "bogus". Expected one of "type", "prewarm", "default_config", "configs".\n  at tools[0].bogus',
				])
				expect(yield* refusal({ type: "nope" })).toEqual([
					400,
					"Expected one of mcp_toolset, custom, openapi_toolset, agent_toolset, browser_toolset\n  at tools[0].type",
				])
			}),
		)
	})

	it("reads the document once, pins its operations to the version, and takes them back unchanged", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/agents", {
					name: "Billing",
					model: "gpt-4o-mini",
					tools: [{ type: "openapi_toolset", name: "billing", document: BILLING }],
				})
				expect(created.status).toBe(201)
				const [stored] = created.body.tools
				expect(stored).toMatchObject({
					type: "openapi_toolset",
					name: "billing",
					base_url: "https://billing.example.com/v1",
				})
				expect(stored.document).toBeUndefined()
				expect(stored.operations).toHaveLength(2)
				expect(stored.operations).toMatchObject([{ name: "getInvoice" }, { name: "createInvoice" }])
				const duplicate = yield* call("POST", `/v1/agents/${created.body.id}`, {
					version: 1,
					tools: [{ ...stored, operations: [stored.operations[0], stored.operations[0]] }],
				})
				expect(duplicate.status).toBe(400)
				const again = yield* call("POST", `/v1/agents/${created.body.id}`, {
					version: 1,
					tools: created.body.tools,
				})
				expect(again.status).toBe(200)
				expect(again.body.tools).toEqual(created.body.tools)
				const moved = yield* call("POST", `/v1/agents/${created.body.id}`, {
					version: again.body.version,
					tools: [{ ...stored, base_url: "https://billing.example.com/moved" }],
				})
				expect(moved.status).toBe(200)
				expect(moved.body.tools[0]).toMatchObject({ base_url: "https://billing.example.com/moved" })
				expect(moved.body.tools[0].source).toBeUndefined()
				const chosen = yield* call("POST", `/v1/agents/${created.body.id}`, {
					tools: [
						{
							type: "openapi_toolset",
							name: "billing",
							base_url: "https://billing.example.com/v2",
							include: { tags: ["writes"] },
							document: BILLING,
						},
					],
				})
				expect(chosen.status).toBe(200)
				expect(chosen.body.tools[0]).toMatchObject({
					base_url: "https://billing.example.com/v2",
					operations: [{ name: "createInvoice", method: "post", path: "/invoices" }],
				})
			}),
		)
	})

	it("refuses a document it cannot use, one with no base URL, and a name an MCP server holds", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const create = (
					tool: { readonly document: object; readonly base_url?: string },
					mcp_servers: ReadonlyArray<unknown> = [],
				) =>
					call("POST", "/v1/agents", {
						name: "Billing",
						model: "gpt-4o-mini",
						mcp_servers,
						tools: [{ type: "openapi_toolset", name: "billing", ...tool }],
					})
				const swagger = yield* create({ document: { swagger: "1.2", paths: {} } })
				expect(swagger.status).toBe(400)
				expect(swagger.body.error.message).toContain("Swagger 2.0")
				const unplaced = yield* create({ document: { ...BILLING, servers: [] } })
				expect(unplaced.status).toBe(400)
				expect(unplaced.body.error.message).toContain("base_url")
				const plain = yield* create({ document: BILLING, base_url: "http://billing.example.com" })
				expect(plain.status).toBe(400)
				const shared = yield* create({ document: BILLING }, [
					{ type: "url", name: "billing", url: DOCS },
				])
				expect(shared.status).toBe(400)
				expect(shared.body.error.message).toContain("mcp__billing__")
			}),
		)
	})

	it("binds the one prefix-scope credential the session's vaults hold for the toolset, refuses two, and takes the one named", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* call("POST", "/v1/agents", {
					name: "Billing",
					model: "gpt-4o-mini",
					tools: [{ type: "openapi_toolset", name: "billing", document: BILLING }],
				})
				const env = yield* environment(call)
				const vaultOf = () =>
					Effect.map(call("POST", "/v1/vaults", { display_name: "End user" }), (res) => {
						expect(res.status).toBe(201)
						return res.body.id as string
					})
				const token = (vault: string, match: "exact" | "prefix", targets: ReadonlyArray<string>) =>
					Effect.map(
						call("POST", `/v1/vaults/${vault}/credentials`, {
							auth: {
								type: "static_secret",
								scope: { match, targets },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: TOKEN,
							},
						}),
						(res) => {
							expect(res.status, JSON.stringify(res.body)).toBe(201)
							return res.body.id as string
						},
					)
				const [first, second, empty] = [yield* vaultOf(), yield* vaultOf(), yield* vaultOf()]
				const prefix = yield* token(first, "prefix", ["https://billing.example.com/"])
				const exact = yield* token(first, "exact", ["https://billing.example.com/v1"])
				yield* token(first, "prefix", ["https://billing.example.com/v2"])
				const other = yield* token(second, "prefix", ["https://billing.example.com/v1"])
				const create = (vault_ids: ReadonlyArray<string>, credential_id?: string) =>
					call("POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: env.id,
						vault_ids,
						...(credential_id === undefined
							? {}
							: { mcp_server_credentials: [{ mcp_server_name: "billing", credential_id }] }),
					})
				const placed = (credential_id: string, vault_id: string) => [
					{ mcp_server_name: "billing", credential_id, vault_id },
				]

				const byVault = yield* create([first])
				expect(byVault.status, JSON.stringify(byVault.body)).toBe(201)
				expect(byVault.body.mcp_server_credentials).toEqual(placed(prefix, first))
				const unheld = yield* create([empty])
				expect(unheld.status).toBe(201)
				expect(unheld.body.mcp_server_credentials).toEqual([])

				const both = yield* create([first, second])
				expect(both.status).toBe(400)
				expect(both.body.error.code).toBe("mcp_server_credentials_ambiguous")
				expect(both.body.error.message).toContain('openapi_toolset "billing"')
				const named = yield* create([first, second], other)
				expect(named.status).toBe(201)
				expect(named.body.mcp_server_credentials).toEqual(placed(other, second))
				const wrong = yield* create([first], exact)
				expect(wrong.status).toBe(400)
				expect(wrong.body.error.code).toBe("mcp_server_credential_invalid")

				const archived = yield* call("POST", `/v1/vaults/${second}/credentials/${other}/archive`)
				expect(archived.status, JSON.stringify(archived.body)).toBe(200)
				const afterArchive = yield* create([first, second])
				expect(afterArchive.status).toBe(201)
				expect(afterArchive.body.mcp_server_credentials).toEqual(placed(prefix, first))
			}),
		)
	})

	it("refuses a session whose environment's network rules do not allow the API", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* call("POST", "/v1/agents", {
					name: "Billing",
					model: "gpt-4o-mini",
					tools: [{ type: "openapi_toolset", name: "billing", document: BILLING }],
				})
				const env = yield* environment(call, limited(["other.example.com"]))
				const session = yield* call("POST", "/v1/sessions", {
					agent: agent.body.id,
					environment_id: env.id,
				})
				expect(session.status).toBe(400)
				expect(session.body.error.code).toBe("mcp_server_blocked")
			}),
		)
	})
})

describe("Views of connected servers", () => {
	it("names a tool's view on the result event of a session whose client shows views, a fork too, and of no other", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model, context) => {
				const reply = makeAssistantReply(model, null, "Done", 1, 1)
				return context.messages.at(-1)?.role === "toolResult"
					? reply
					: {
							...reply,
							content: [
								{ type: "toolCall", id: "call_1", name: "mcp__docs__chart", arguments: {} },
							],
							stopReason: "toolUse",
						}
			},
			{
				mcpTools: [
					{ server: "docs", name: "chart", view: "ui://charts/sales", run: () => "42 sales" },
				],
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const call: Call = (method, path, payload) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(payload === undefined ? {} : { body: payload }),
							})
							const text = yield* Effect.promise(() => res.text())
							return { status: res.status, body: text.length === 0 ? null : JSON.parse(text) }
						})
					const agent = yield* call("POST", "/v1/agents", {
						name: "Analyst",
						model: "gpt-4o-mini",
						mcp_servers: [{ type: "url", name: "docs", url: DOCS }],
						tools: [
							{
								type: "mcp_toolset",
								mcp_server_name: "docs",
								default_config: { permission_policy: { type: "always_allow" } },
							},
						],
					})
					expect(agent.status).toBe(201)
					const env = yield* environment(call)
					const open = (options: { readonly client_capabilities?: ReadonlyArray<string> }) =>
						Effect.map(
							call("POST", "/v1/sessions", {
								agent: agent.body.id,
								environment_id: env.id,
								...options,
							}),
							(session) => {
								expect(session.status).toBe(201)
								return session.body.id as string
							},
						)
					const lastResult = Effect.fnUntraced(function* (id: string) {
						const run = yield* call("POST", `/v1/sessions/${id}/runs`, {
							prompt: "Chart the sales",
							wait: true,
						})
						expect(run.body.status).toBe("completed")
						const events = yield* call("GET", `/v1/sessions/${id}/events?limit=100`)
						return (events.body.data as ReadonlyArray<{ type: string }>).findLast(
							({ type }) => type === "agent.mcp_tool_result",
						)
					})

					const shown = yield* open({ client_capabilities: ["mcp_views"] })
					const ui = { server_name: "docs", uri: "ui://charts/sales" }
					const content = [{ type: "text", text: "42 sales" }]
					expect(yield* lastResult(shown)).toMatchObject({ content, ui })
					const fork = yield* call("POST", `/v1/sessions/${shown}/fork`, {})
					expect(fork.status).toBe(201)
					expect(yield* lastResult(fork.body.id)).toMatchObject({ content, ui })

					const plain = yield* lastResult(yield* open({}))
					expect(plain).toMatchObject({ content })
					expect(plain).not.toHaveProperty("ui")

					const unknown = yield* call("POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: env.id,
						client_capabilities: ["holograms"],
					})
					expect(unknown.status).toBe(400)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})
