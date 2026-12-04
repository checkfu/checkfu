import { CREDENTIAL_FORMAT_HEADER } from "@checkfu/sdk/CredentialRepresentation"
import { AdmitSessionDecision } from "@checkfu/domain/Session/AdmitSession.decision"
import { describe, expect, it } from "@effect/vitest"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import { renderToolSample, toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations"
import fc from "fast-check"
import { createCommandId, idempotentCommandId } from "../src/Http/HttpHelpers.ts"
import { OpenApiDocumentFetch } from "../src/Http/OpenApiTools.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	MAX_TOOL_CATALOG_BYTES,
	MAX_TOOL_LIST_BYTES,
	mcpExtension,
	mcpRegistry,
	withinCatalog,
} from "@checkfu/cloudflare-harnesses/internal/Pi/PiMcp"
import type { McpServerEntry } from "@checkfu/cloudflare-harnesses/internal/Pi/PiMcp"
import { mcpPermission } from "@checkfu/cloudflare-harnesses/internal/Pi/PiActions"
import { listMcpTools } from "@checkfu/cloudflare-harnesses/internal/Pi/PiMcpClient"
import type {
	McpCallOutcome,
	McpToolDescriptor,
} from "@checkfu/cloudflare-harnesses/internal/Pi/PiMcpTypes"
import * as Option from "effect/Option"
import {
	MAX_PUBLIC_TOOL_NAME_LENGTH,
	MODEL_TOOL_NAME,
	assignToolNames,
} from "@checkfu/cloudflare-harnesses/internal/Pi/PiToolNames"
import type { ToolNames } from "@checkfu/cloudflare-harnesses/internal/Pi/PiToolNames"
import { MODEL_TEXT_LIMITS } from "@checkfu/cloudflare-harnesses/internal/Pi/PiToolText"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

it.effect("drops server tool hints and takes permission from the owner's policy", () =>
	Effect.gen(function* () {
		const listed = yield* listMcpTools({
			listTools: () =>
				Effect.succeed([
					{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
				]),
		})
		const tools = Option.getOrElse(listed, () => [])
		expect(tools).toEqual([{ name: "search", description: "", inputSchema: { type: "object" } }])
		expect(tools.map((tool) => mcpPermission([], "docs", tool))).toEqual(["ask"])
	}),
)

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
	wrapAdmit?: (
		admit: typeof AdmitSessionDecision.Service,
	) => Effect.Effect<typeof AdmitSessionDecision.Service, never, Hosted>,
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
				const realAdmit = yield* AdmitSessionDecision
				const admit = wrapAdmit === undefined ? realAdmit : yield* wrapAdmit(realAdmit)
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(AdmitSessionDecision, admit),
					Effect.provideService(OpenApiDocumentFetch, fetchDocument ?? fetch),
				)
				return yield* body(
					(method, path, payload, headers = {}) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: { ...AUTH_HEADERS, [CREDENTIAL_FORMAT_HEADER]: "scoped", ...headers },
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

	it("admits an MCP host listed with mixed case in a saved environment", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* agentWith(call, [
					{ type: "url", name: "docs", url: "https://docs.example.test:8443/mcp" },
				])
				const config = limited(["Docs.Example.Test:8443"])
				const saved = yield* environment(call, config)
				const loaded = yield* call("GET", `/v1/environments/${saved.id}`)
				expect(loaded.status).toBe(200)
				expect(loaded.body.config).toEqual(config)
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
			(realAdmit) =>
				Effect.succeed({
					...realAdmit,
					send: (command, options) => {
						admitted.push(command.agent_version)
						const racing = beforeAdmission
						beforeAdmission = Effect.void
						return Effect.andThen(racing, realAdmit.send(command, options))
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

	it("keeps the fingerprint of a create keyed before sessions and agents took MCP fields", async () => {
		const sent: Array<string | undefined> = []
		await world(
			(call) =>
				Effect.gen(function* () {
					const digest = yield* Digest.Digest
					const key = { "idempotency-key": "pre-upgrade-1" }
					const named = { name: "Researcher", model: "gpt-4o-mini" }
					const created = yield* call("POST", "/v1/agents", named, key)
					expect(created.status).toBe(201)
					const again = yield* call("POST", "/v1/agents", { ...named, mcp_servers: [] }, key)
					expect([again.status, again.body]).toEqual([created.status, created.body])
					expect(
						yield* createCommandId(digest, "agent", "pre-upgrade-1", {
							name: "Researcher",
							model: { id: "gpt-4o-mini" },
							system: null,
							description: null,
							mcp_servers: [],
						}),
					).toBe(
						yield* idempotentCommandId(digest, "create-agent", [
							"create",
							"agent",
							"pre-upgrade-1",
							'{"description":null,"model":{"id":"gpt-4o-mini"},"name":"Researcher","system":null}',
						]),
					)

					const env = yield* environment(call)
					const body = { agent: created.body.id, environment_id: env.id }
					const first = yield* call("POST", "/v1/sessions", body, key)
					const empty = yield* call(
						"POST",
						"/v1/sessions",
						{ ...body, vault_ids: [], mcp_server_credentials: [] },
						key,
					)
					expect([empty.status, empty.body]).toEqual([first.status, first.body])
					const before = yield* idempotentCommandId(digest, "create-session", [
						"create",
						"session",
						"pre-upgrade-1",
						`{"agent_id":"${created.body.id}","agent_version":null,"environment_id":"${env.id}","title":null}`,
					])
					expect(sent).toEqual([before, before])
				}),
			(realAdmit) =>
				Effect.succeed({
					...realAdmit,
					send: (command, options) => {
						sent.push(options?.commandId)
						return realAdmit.send(command, options)
					},
				}),
		)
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

describe("MCP tool registry", () => {
	const binding = { name: "docs", url: DOCS, credential_id: null, vault_id: null }
	const descriptor = (name: string) => ({
		name,
		description: `Tool ${name}`,
		inputSchema: { type: "object" },
	})

	const listed = (...names: ReadonlyArray<string>) => [
		{ binding, tools: { status: "listed" as const, tools: names.map(descriptor) } },
	]
	const modelNameOf = (registry: ReturnType<typeof mcpRegistry>, tool: string): string =>
		[...registry.byName].find(([, registered]) => registered.tool.name === tool)?.[0] ?? ""

	type SampledSchema = NonNullable<Parameters<typeof renderToolSample>[0]["inputSchema"]>

	it("keeps the combined catalog a script starts with under its budget, and says which servers it left out", () => {
		const servers: ReadonlyArray<McpServerEntry> = Array.from({ length: 9 }, (_, server) => ({
			binding: {
				name: `s${server}`,
				url: `https://s${server}.mcp.example/mcp`,
				credential_id: null,
				vault_id: null,
			},
			tools: {
				status: "listed",
				tools: Array.from({ length: 30 }, (_, tool) => ({
					name: `tool_${tool}`,
					description: "d".repeat(8000),
					inputSchema: { type: "object", properties: { q: { type: "string" } } },
				})),
			},
		}))
		for (const { tools } of servers) {
			expect(new TextEncoder().encode(JSON.stringify(tools)).byteLength).toBeLessThan(
				MAX_TOOL_LIST_BYTES,
			)
		}
		const kept = withinCatalog(servers)
		const listedNow = kept.filter(({ tools }) => tools.status === "listed")
		const left = kept.filter(({ tools }) => tools.status === "unavailable")
		expect(listedNow.length).toBeGreaterThan(0)
		expect(left.length).toBeGreaterThan(0)
		expect(kept.map(({ tools }) => tools.status)).toEqual([
			...listedNow.map(() => "listed"),
			...left.map(() => "unavailable"),
		])
		const registry = mcpRegistry(kept)
		const dispatch = async (): Promise<McpCallOutcome> => ({
			ok: true,
			content: [],
			isError: false,
		})
		const extensions = kept.map(({ binding, tools }) =>
			mcpExtension(binding, tools, registry, dispatch),
		)
		const written = extensions
			.flatMap((extension) => extension.tools ?? [])
			.reduce((total, tool) => {
				const sample = renderToolSample({
					name: tool.name,
					description: tool.description,
					inputSchema: tool.parameters as SampledSchema,
					outputSchema: (tool.structuredOutputSchema ?? { type: "string" }) as SampledSchema,
				})
				return (
					total +
					new TextEncoder().encode(
						JSON.stringify({
							name: tool.name,
							jsName: toCodemodeIdentifier(tool.name),
							description: sample,
						}),
					).byteLength
				)
			}, 0)
		expect(written).toBeLessThanOrEqual(MAX_TOOL_CATALOG_BYTES)
		for (const [index, { tools }] of kept.entries()) {
			if (tools.status === "unavailable") {
				expect(tools.reason).toContain("combined tool catalog is too large")
				expect(extensions[index]?.tools).toEqual([])
				expect(extensions[index]?.namespace?.description).toContain(
					"combined tool catalog is too large",
				)
			}
		}
	})

	it("charges the catalog budget only for enabled tools on each server", () => {
		const servers: ReadonlyArray<McpServerEntry> = Array.from({ length: 5 }, (_, index) => ({
			binding: { ...binding, name: `server_${index}` },
			tools: {
				status: "listed",
				tools: Array.from({ length: 30 }, (_, tool) => ({
					...descriptor(`tool_${tool}`),
					description: "Details about this operation. ".repeat(260),
				})),
			},
		}))
		const policies = [
			...servers.slice(0, 4).map(({ binding }) => ({
				type: "mcp_toolset" as const,
				mcp_server_name: binding.name,
				default_config: { enabled: false },
			})),
			{
				type: "mcp_toolset" as const,
				mcp_server_name: "server_4",
				default_config: { enabled: false },
				configs: [{ name: "tool_0", enabled: true }],
			},
		]
		expect(withinCatalog(servers).at(-1)?.tools.status).toBe("unavailable")
		const registry = mcpRegistry(withinCatalog(servers, policies), policies)
		expect([...registry.byName.keys()]).toEqual(["mcp__server_4__tool_0"])
		expect(registry.toolOf("mcp__server_4__tool_0")?.permission).toBe("ask")
	})

	it("gives a long or unusual tool name a stable alias the model can call", async () => {
		const long = `search_${"really_".repeat(12)}long_name`
		const dotted = "files.read"
		const registry = mcpRegistry(listed(long, dotted, "search", `${long}2`))
		for (const tool of [long, dotted]) {
			const alias = modelNameOf(registry, tool)
			expect(alias).toMatch(MODEL_TOOL_NAME)
			expect(alias.startsWith("mcp__docs__")).toBe(true)
			expect(modelNameOf(mcpRegistry(listed("other", tool)), tool)).toBe(alias)
		}
		expect(modelNameOf(registry, "search")).toBe("mcp__docs__search")
		expect(modelNameOf(registry, long)).not.toBe(modelNameOf(registry, `${long}2`))

		const alias = modelNameOf(registry, long)
		expect(registry.toolOf(alias)).toEqual({ server: "docs", tool: long, permission: "ask" })
		const called: Array<string> = []
		const extension = mcpExtension(
			binding,
			{ status: "listed", tools: [descriptor(long), descriptor("search")] },
			registry,
			async (_binding, tool) => {
				called.push(tool.name)
				return { ok: true, content: [{ type: "text", text: "found" }], isError: false }
			},
		)
		expect(extension.namespace?.name).toBe("docs")
		const registration = extension.tools?.find((tool) => tool.name === alias)
		expect(registration?.deferred).toBe(true)
		const result = await registration!.execute({}, {} as never, {} as never)
		expect(called).toEqual([long])
		expect(result).toMatchObject({ output: [{ type: "text", text: "found" }], isError: false })
	})

	it("keeps two tools apart that a script would spell the same, and names a tool with a long name within the log's bound", async () => {
		const endless = `report_${"x".repeat(400)}`
		const registry = mcpRegistry(listed("find-item", "find_item", "plain", endless, `${endless}y`))
		const names = [...registry.byName.values()].map((registered) => registered.names)
		expect(new Set(names.map((name) => name.model)).size).toBe(5)
		expect(new Set(names.map((name) => name.script)).size).toBe(5)
		expect(modelNameOf(registry, "plain")).toBe("mcp__docs__plain")
		expect(modelNameOf(registry, "find-item")).not.toBe("mcp__docs__find-item")
		expect(modelNameOf(registry, "find_item")).not.toBe("mcp__docs__find_item")
		const called: Array<string> = []
		const extension = mcpExtension(binding, listed()[0]!.tools, registry, async (_b, tool) => {
			called.push(tool.name)
			return { ok: true, content: [], isError: false }
		})
		for (const tool of ["find-item", "find_item"]) {
			const name = modelNameOf(registry, tool)
			expect(registry.toolOf(name)).toEqual({ server: "docs", tool, permission: "ask" })
			await extension.tools
				?.find((offered) => offered.name === name)
				?.execute({}, {} as never, {} as never)
		}
		expect(called).toEqual(["find-item", "find_item"])
		expect(new Set(names.map((name) => toCodemodeIdentifier(name.model))).size).toBe(5)
		const logged = [endless, `${endless}y`].map(
			(tool) => registry.toolOf(modelNameOf(registry, tool))?.tool ?? "",
		)
		expect(logged.every((name) => name.length <= MAX_PUBLIC_TOOL_NAME_LENGTH)).toBe(true)
		expect(new Set(logged).size).toBe(2)
	})

	it("names any tools so that no two share a model name, a script name or a public name, whatever their order", () => {
		const name = fc.oneof(
			fc.constantFrom(
				"find-item",
				"find_item",
				"find.item",
				"",
				"a",
				"9lives",
				"é",
				"x".repeat(300),
			),
			fc.string({ maxLength: 12 }),
			fc.string({ minLength: 250, maxLength: 270 }),
		)
		const tool = fc.record({
			prefix: fc.constantFrom("", "mcp__docs__", "mcp__my-docs__", "mcp__my_docs__"),
			name,
		})
		fc.assert(
			fc.property(fc.array(tool, { maxLength: 24 }), (tools) => {
				const named = assignToolNames(tools)
				const distinct = new Set(tools.map((given) => JSON.stringify([given.prefix, given.name])))
				expect(named).toHaveLength(distinct.size)
				expect(new Set(named.map((names) => names.model)).size).toBe(named.length)
				expect(new Set(named.map((names) => names.script)).size).toBe(named.length)
				expect(
					new Set(named.map((names) => JSON.stringify([names.prefix, names.public]))).size,
				).toBe(named.length)
				for (const names of named) {
					expect(names.model).toMatch(MODEL_TOOL_NAME)
					expect(names.script).toBe(toCodemodeIdentifier(names.model))
					expect(names.public.length).toBeGreaterThan(0)
					expect(names.public.length).toBeLessThanOrEqual(MAX_PUBLIC_TOOL_NAME_LENGTH)
				}
				const byTool = (all: ReadonlyArray<ToolNames>) =>
					new Map(all.map((names) => [JSON.stringify([names.prefix, names.name]), names]))
				expect(byTool(assignToolNames(tools.toReversed()))).toEqual(byTool(named))
			}),
		)
	})

	it("lets every custom tool keep its name, and gives way to it whatever else is offered", () => {
		const custom = fc.record({
			prefix: fc.constant(""),
			name: fc.oneof(
				fc.constantFrom("find-item", "find_item", "mcp-_docs__find", "lookup"),
				fc.stringMatching(/^[A-Za-z0-9_-]{1,64}$/u).filter((name) => !name.startsWith("mcp__")),
			),
			kept: fc.constant(true),
		})
		const server = fc.record({
			prefix: fc.constantFrom("mcp__docs__", "mcp__my-docs__"),
			name: fc.oneof(
				fc.constantFrom("find", "find-item", "find_item", "x".repeat(300)),
				fc.string({ maxLength: 12 }),
			),
		})
		fc.assert(
			fc.property(
				fc.uniqueArray(custom, {
					maxLength: 8,
					selector: (tool) => toCodemodeIdentifier(tool.name),
				}),
				fc.array(server, { maxLength: 16 }),
				(customs, servers) => {
					const named = assignToolNames([...servers, ...customs])
					const kept = named.filter((names) => names.kept === true)
					expect(kept.map((names) => names.model).toSorted()).toEqual(
						customs.map((tool) => tool.name).toSorted(),
					)
					for (const names of kept) {
						expect(names.public).toBe(names.name)
					}
					expect(new Set(named.map((names) => names.model)).size).toBe(named.length)
					expect(new Set(named.map((names) => names.script)).size).toBe(named.length)
					const byTool = (all: ReadonlyArray<ToolNames>) =>
						new Map(all.map((names) => [JSON.stringify([names.prefix, names.name]), names]))
					expect(byTool(assignToolNames([...customs, ...servers].toReversed()))).toEqual(
						byTool(named),
					)
				},
			),
		)
	})

	it("names a server's tool apart from a custom tool a script would spell the same", () => {
		const tools = { status: "listed" as const, tools: [descriptor("find")] }
		const plain = mcpRegistry([{ binding, tools }])
		expect([...plain.byName.keys()]).toEqual(["mcp__docs__find"])
		const beside = mcpRegistry(
			[{ binding, tools }],
			[
				{
					type: "custom",
					name: "mcp-_docs__find",
					description: "The caller's own",
					input_schema: { type: "object" },
				},
			],
		)
		const [name] = [...beside.byName.keys()]
		expect(name).not.toBe("mcp__docs__find")
		expect(toCodemodeIdentifier(name ?? "")).not.toBe(toCodemodeIdentifier("mcp-_docs__find"))
		expect(beside.toolOf(name ?? "")).toMatchObject({ server: "docs", tool: "find" })
	})

	it("gives the model a result that came only as a structured value, and a script the value itself", async () => {
		const value = { rows: [{ id: 1 }], total: 1 }
		const run = async (tool: McpToolDescriptor, outcome: McpCallOutcome) => {
			const tools = { status: "listed" as const, tools: [tool] }
			const registry = mcpRegistry([{ binding, tools }])
			const [registration] = mcpExtension(binding, tools, registry, async () => outcome).tools ?? []
			return registration!.execute({}, {} as never, {} as never)
		}
		const only = { ok: true as const, content: [], structuredContent: value, isError: false }
		expect(await run(descriptor("lookup"), only)).toEqual({
			output: [{ type: "text", text: JSON.stringify(value) }],
			isError: false,
		})
		expect(await run({ ...descriptor("lookup"), outputSchema: { type: "object" } }, only)).toEqual({
			output: [{ type: "text", text: JSON.stringify(value) }],
			isError: false,
			structuredOutput: value,
		})
		expect(
			await run(descriptor("lookup"), {
				...only,
				content: [{ type: "text", text: "one row" }],
			}),
		).toMatchObject({ output: [{ type: "text", text: "one row" }] })
		const huge = await run(descriptor("lookup"), {
			...only,
			structuredContent: { text: "x".repeat(MODEL_TEXT_LIMITS.maxBytes * 2) },
		})
		const [block] = "output" in huge ? (huge.output ?? []) : []
		expect(block?.type === "text" && block.text.length).toBeLessThan(MODEL_TEXT_LIMITS.maxBytes * 2)
		const dropped = await run(
			{ ...descriptor("lookup"), outputSchema: { type: "object" } },
			{ ok: true, content: [{ type: "text", text: "left out" }], isError: true },
		)
		expect(dropped).toEqual({ output: [{ type: "text", text: "left out" }], isError: true })
	})

	it("saves large model results under the admitted turn while nested tools retain their data", async () => {
		const value = { report: "a".repeat(4097) }
		const caption = { type: "text" as const, text: "One report." }
		const tools = {
			status: "listed" as const,
			tools: [{ ...descriptor("report"), outputSchema: { type: "object" } }],
		}
		const registry = mcpRegistry([{ binding, tools }])
		const signal = new AbortController().signal
		let turn = 7
		let saves = 0
		const [tool] =
			mcpExtension(
				binding,
				tools,
				registry,
				async () => {
					turn = 8
					return { ok: true, content: [caption], structuredContent: value, isError: false }
				},
				"MCP server",
				{
					admittedTurn: () => turn,
					saveFiles: async (files, originTurn, taskId, active) => {
						saves++
						expect([originTurn, taskId, active]).toEqual([7, 12, signal])
						expect(files).toEqual([{ name: "structured.json", content: JSON.stringify(value) }])
						return true
					},
				},
			).tools ?? []
		const execute = (kind: "model" | "nested") =>
			tool!.execute(
				{},
				{ taskId: 12, getTask: async () => ({ input: { kind } }) } as never,
				{ abortSignal: signal } as never,
			)
		expect(await execute("model")).toEqual({
			output: [
				{
					type: "text",
					text: "Structured tool result: /workspace/.checkfu/tool-results/7/12/structured.json",
				},
				caption,
			],
			isError: false,
			structuredOutput: value,
		})
		expect(await execute("nested")).toEqual({
			output: [caption],
			isError: false,
			structuredOutput: value,
		})
		expect(saves).toBe(1)
	})

	const before = { type: "text", text: "Before the report." } as const
	const after = { type: "text", text: "After the report." } as const
	const gif = (red: number) => {
		const bytes = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")
		bytes[13] = red
		return {
			part: { type: "image", mimeType: "image/gif", data: bytes.toString("base64") } as const,
			content: Uint8Array.from(bytes),
		}
	}
	const first = gif(0)
	const second = gif(255)
	const unsupported = { ...first.part, mimeType: "image/tiff" }

	it.each([
		{
			name: "captions before images",
			content: [before, first.part, after, second.part],
			kept: [before, first.part, after, second.part],
			names: ["2.gif", "4.gif"],
		},
		{
			name: "first image and last caption",
			content: [first.part, before, second.part, after],
			kept: [first.part, before, second.part, after],
			names: ["1.gif", "3.gif"],
		},
		{
			name: "an unsupported image",
			content: [before, first.part, unsupported, after, second.part],
			kept: [before, first.part, after, second.part],
			names: ["2.gif", "5.gif"],
			omitted: true,
		},
		{
			name: "a refused save",
			content: [before, first.part, after, second.part],
			kept: [before, after],
			names: ["2.gif", "4.gif"],
			refused: true,
		},
		{
			name: "only text",
			content: [before, after],
			kept: [before, after],
			names: [],
		},
	])(
		"preserves interleaved tool results with $name",
		async ({ content, kept, names, omitted, refused }) => {
			const value = { reports: 2 }
			const tools = {
				status: "listed" as const,
				tools: [{ ...descriptor("report"), outputSchema: { type: "object" } }],
			}
			const signal = new AbortController().signal
			let saves = 0
			const [tool] =
				mcpExtension(
					binding,
					tools,
					mcpRegistry([{ binding, tools }]),
					async () => ({ ok: true, content, structuredContent: value, isError: false }),
					"MCP server",
					{
						admittedTurn: () => 7,
						saveFiles: async (files, turn, taskId, active) => {
							saves++
							expect([turn, taskId, active]).toEqual([7, 12, signal])
							expect(files).toEqual([
								{ name: names[0], content: first.content },
								{ name: names[1], content: second.content },
							])
							return refused !== true
						},
					},
				).tools ?? []
			const execute = (kind: "model" | "nested") =>
				tool!.execute(
					{},
					{ taskId: 12, getTask: async () => ({ input: { kind } }) } as never,
					{ abortSignal: signal } as never,
				)
			const references =
				refused === true
					? ["The tool result files could not be saved in the workspace."]
					: names.map((name) => `Tool result image: /workspace/.checkfu/tool-results/7/12/${name}`)
			const notice = "[1 tool result images exceeded the supported limits.]"
			expect(await execute("model")).toEqual({
				output: [
					...[
						...references,
						...(omitted === true ? [notice] : []),
						`Structured tool result: ${JSON.stringify(value)}`,
					].map((text) => ({ type: "text", text })),
					...kept,
				],
				isError: refused === true,
				...(refused === true ? {} : { structuredOutput: value }),
				...(omitted === true || refused === true
					? {
							diagnostics: [
								{ severity: "warn", code: "truncated", message: "The tool result was truncated." },
							],
						}
					: {}),
			})
			expect(await execute("nested")).toEqual({
				output: content,
				isError: false,
				structuredOutput: value,
			})
			expect(saves).toBe(names.length === 0 ? 0 : 1)
		},
	)

	it("tells the model why a server's tools are missing, without hiding the other servers'", () => {
		const other = {
			name: "files",
			url: "https://files.mcp.example/mcp",
			credential_id: null,
			vault_id: null,
		}
		const servers = [
			{
				binding,
				tools: { status: "unavailable" as const, reason: "its tool list is too large" },
			},
			{ binding: other, tools: { status: "listed" as const, tools: [descriptor("read")] } },
		]
		const registry = mcpRegistry(servers)
		const [docs, files] = servers.map((server) =>
			mcpExtension(server.binding, server.tools, registry, async () => ({
				ok: false,
				message: "unused",
			})),
		)
		expect(docs?.tools).toEqual([])
		expect(docs?.namespace?.description).toContain("its tool list is too large")
		expect(files?.tools?.map((tool) => tool.name)).toEqual(["mcp__files__read"])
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
	it("validates the harness model before importing a toolset and keeps the committed version on refusal", async () => {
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
					const alternate = { harness: "opencode", model: "anthropic/claude-sonnet-5-5" }
					const unsupported = yield* call("POST", "/v1/agents", {
						name: "Billing",
						harness: "opencode",
						model: "gpt-4o-mini",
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
					expect(edited.body).toMatchObject({ version: 2, harness: "opencode" })
					expect(edited.body.tools).toHaveLength(1)
					const rejected = yield* call("POST", agent, { version: 2, model: "gpt-4o-mini", tools })
					expect(rejected.status).toBe(400)
					expect(imports).toBe(1)
					const current = yield* call("GET", agent)
					expect(current.body).toMatchObject({ version: 2, harness: "opencode" })

					const imported = yield* call("POST", agent, {
						version: 2,
						tools: tools.map((tool) => ({ ...tool, name: "billing_reports" })),
					})
					expect(imported.status).toBe(200)
					expect(imported.body).toMatchObject({
						version: 3,
						harness: alternate.harness,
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
				const swagger = yield* create({ document: { swagger: "2.0", paths: {} } })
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

	it("binds a session's prefix-scope credential to the toolset by name, never by vault alone", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* call("POST", "/v1/agents", {
					name: "Billing",
					model: "gpt-4o-mini",
					tools: [{ type: "openapi_toolset", name: "billing", document: BILLING }],
				})
				const env = yield* environment(call)
				const vault = yield* call("POST", "/v1/vaults", { display_name: "Team" })
				const token = (match: "exact" | "prefix", targets: ReadonlyArray<string>) =>
					call("POST", `/v1/vaults/${vault.body.id}/credentials`, {
						auth: {
							type: "static_secret",
							scope: { match, targets },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: TOKEN,
						},
					})
				const prefix = yield* token("prefix", ["https://billing.example.com/"])
				const exact = yield* token("exact", ["https://billing.example.com/v1"])
				const create = (credential_id?: string) =>
					call("POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: env.id,
						vault_ids: [vault.body.id],
						...(credential_id === undefined
							? {}
							: { mcp_server_credentials: [{ mcp_server_name: "billing", credential_id }] }),
					})
				const byVault = yield* create()
				expect(byVault.status).toBe(201)
				expect(byVault.body.mcp_server_credentials).toEqual([])
				const named = yield* create(prefix.body.id)
				expect(named.status).toBe(201)
				expect(named.body.mcp_server_credentials).toEqual([
					{ mcp_server_name: "billing", credential_id: prefix.body.id, vault_id: vault.body.id },
				])
				const wrong = yield* create(exact.body.id)
				expect(wrong.status).toBe(400)
				expect(wrong.body.error.code).toBe("mcp_server_credential_invalid")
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
