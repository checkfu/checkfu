import { createHash } from "node:crypto"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { vaultProjectDefinition } from "@checkfu/sdk/ResourceConfiguration"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import { exactToken } from "./helpers/CustodyDatabase.ts"
import {
	CredentialId,
	CredentialSecrets,
	VaultId,
	MAX_MCP_SERVER_URL_LENGTH,
	MAX_VAULT_CREDENTIALS,
} from "@checkfu/domain/Vault"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import { credentialAccessInVault } from "../src/Connection/CredentialCustody.ts"
import { vaultsOver, MCP_CREDENTIAL_ENDED } from "@checkfu/pi/mcp"
import { makeVaultMcp } from "../src/Connection/VaultMcp.ts"
import type { VaultMcp } from "../src/Connection/VaultMcp.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { makeMachineFetch } from "../src/Connection/MachineFetch.ts"
import { MachineCredentialAccess } from "../src/MachineCredentialAccess.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	machineEnvironment,
	machinePlaceholders,
	withMachineCredentials,
} from "../src/Workspace/MachineCredentials.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"
import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { scopedCredentialAuth } from "@checkfu/sdk/CredentialRepresentation"
import type {
	EnvironmentVariableCredentialAuth,
	OAuthCredentialAuth,
} from "@checkfu/sdk/CredentialRepresentation"

const TOKEN = "tok_live_SECRET_do_not_leak_4f9a"
const ROTATED = "tok_live_ROTATED_do_not_leak_77c1"
const GITHUB = "https://mcp.github.example/mcp"
const SEALED = { secrets: [], sealed: true }

interface VaultBody {
	readonly id: string
	readonly type: string
	readonly display_name: string
	readonly custody: { readonly storing: number; readonly held: number; readonly erasing: number }
	readonly archived_at: string | null
	readonly updated_at: string
}
interface WriteBody {
	readonly id: string
	readonly archived_at: string | null
}
interface CredentialBody {
	readonly id: string
	readonly type: string
	readonly vault_id: string
	readonly auth: CredentialAuth | OAuthCredentialAuth | EnvironmentVariableCredentialAuth
	readonly display_name: string | null
	readonly custody: "storing" | "held" | "erasing" | "erased"
	readonly archived_at: string | null
	readonly updated_at: string
}
interface CredentialPage {
	readonly data: ReadonlyArray<CredentialBody>
	readonly next_page: string | null
}

const world = (
	options: Parameters<typeof makeVaultsTestLayer>[0] = {},
	env?: Readonly<Record<string, string>>,
) => {
	const vaults = makeVaultsTestLayer(options)
	const logs: Array<unknown> = []
	const transcript: Array<string> = []
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "unused", 1, 1),
		{ vaults: vaults.layer, ...(env === undefined ? {} : { env }) },
	)
	const layer = base.layer.pipe(
		Layer.provideMerge(
			Logger.layer([
				Logger.make(({ message, cause }) => {
					logs.push(message, String(cause))
				}),
			]),
		),
	)
	const run = async <A, E>(
		body: (api: {
			readonly call: (
				method: string,
				path: string,
				payload?: unknown,
				headers?: Record<string, string>,
			) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
		}) => Effect.Effect<A, E, Layer.Success<typeof layer>>,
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
								transcript.push(text, JSON.stringify([...res.headers]))
								return { status: res.status, body: text.length === 0 ? null : JSON.parse(text) }
							}),
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await base.closeAll()
		}
	}
	return { vaults, logs, transcript, run }
}

type Call = Parameters<Parameters<ReturnType<typeof world>["run"]>[0]>[0]["call"]

const createVault = (call: Call, display_name = "Alice") =>
	Effect.map(call("POST", "/v1/vaults", { display_name }), (res) => {
		expect(res.status).toBe(201)
		return res.body as VaultBody
	})

const createCredential = (
	call: Call,
	vaultId: string,
	mcp_server_url = GITHUB,
	extra: {
		readonly display_name?: string | null
		readonly metadata?: Readonly<Record<string, string>>
	} = {},
) =>
	call("POST", `/v1/vaults/${vaultId}/credentials`, {
		auth: {
			type: "static_secret",
			scope: { match: "exact", targets: [mcp_server_url] },
			send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			token: TOKEN,
		},
		...extra,
	})

const listCredentials = (call: Call, vaultId: string, query: string, atLeast: number) =>
	call("GET", `/v1/vaults/${vaultId}/credentials${query}`).pipe(
		Effect.repeat({
			schedule: Schedule.spaced("5 millis"),
			times: 400,
			until: (res) => res.status === 200 && (res.body as CredentialPage).data.length >= atLeast,
		}),
		Effect.map((res) => {
			expect(res.status).toBe(200)
			return res.body as CredentialPage
		}),
	)

const custodyOf = (call: Call, path: string, custody: CredentialBody["custody"]) =>
	call("GET", path).pipe(
		Effect.repeat({
			schedule: Schedule.spaced("5 millis"),
			times: 400,
			until: (res) => (res.body as CredentialBody).custody === custody,
		}),
		Effect.map((res) => {
			expect(res).toMatchObject({ status: 200, body: { custody } })
			return res.body as CredentialBody
		}),
	)

const vaultCustody = (
	call: Call,
	vaultId: string,
	settled: (custody: VaultBody["custody"]) => boolean,
) =>
	call("GET", `/v1/vaults/${vaultId}`).pipe(
		Effect.repeat({
			schedule: Schedule.spaced("5 millis"),
			times: 400,
			until: (res) => settled((res.body as VaultBody).custody),
		}),
		Effect.map((res) => (res.body as VaultBody).custody),
	)

const settles = (condition: () => boolean) =>
	Effect.sync(condition).pipe(
		Effect.repeat({ schedule: Schedule.spaced("5 millis"), times: 400, until: (met) => met }),
		Effect.tap((met) =>
			Effect.sync(() => {
				expect(met).toBe(true)
			}),
		),
		Effect.asVoid,
	)

it("keeps approved machine credentials on a Session started with one initial message and replayed", async () => {
	await world().run(({ call }) =>
		Effect.gen(function* () {
			const vault = yield* createVault(call)
			const credential = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token: TOKEN,
					scope: { match: "prefix", targets: ["https://service.example.com/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			expect(credential.status).toBe(201)
			const binding = {
				credential_id: (credential.body as CredentialBody).id,
				env: "RELEASE_TOKEN",
			}
			const agent = yield* call("POST", "/v1/agents", { name: "Release", model: "gpt-4o-mini" })
			const environment = yield* call("POST", "/v1/environments", { name: "Build" })
			expect(agent.status).toBe(201)
			expect(environment.status).toBe(201)
			const body = {
				agent: (agent.body as { readonly id: string }).id,
				environment_id: (environment.body as { readonly id: string }).id,
				vault_ids: [vault.id],
				machine_credentials: [binding],
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Build the release." }] },
				],
			}
			const headers = { "idempotency-key": "seed-session-machine-credentials" }
			const created = yield* call("POST", "/v1/sessions", body, headers)
			expect(created.status).toBe(201)
			const recorded = [{ ...binding, vault_id: vault.id }]
			expect(created.body).toMatchObject({ turn: 1, machine_credentials: recorded })
			const { id } = created.body as { readonly id: string }
			const read = yield* call("GET", `/v1/sessions/${id}`)
			expect(read.status).toBe(200)
			expect(read.body).toMatchObject({ machine_credentials: recorded })
			const repeated = yield* call("POST", "/v1/sessions", body, headers)
			expect(repeated).toEqual(created)
		}),
	)
})

describe("Vaults", () => {
	it("stores OAuth tokens for one MCP server write-only, returns their expiry and refresh settings, and replaces them", async () => {
		const { run, vaults, transcript, logs } = world()
		const ACCESS = "oauth_access_SECRET_do_not_leak_91b2"
		const REFRESH = "oauth_refresh_SECRET_do_not_leak_5d0e"
		const CLIENT_SECRET = "oauth_client_SECRET_do_not_leak_c3a8"
		const NEXT_ACCESS = "oauth_access_ROTATED_do_not_leak_0f61"
		const NEXT_REFRESH = "oauth_refresh_ROTATED_do_not_leak_8e27"
		const target = "https://mcp.oauth.example/mcp"
		const refresh = {
			refresh_token: REFRESH,
			token_endpoint: "https://auth.oauth.example/token",
			client_id: "checkfu-client",
			client_secret: CLIENT_SECRET,
			token_endpoint_auth: "client_secret_basic",
			scope: "tools:read tools:write",
		}
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const path = `/v1/vaults/${vault.id}/credentials`
				const created = yield* call("POST", path, {
					auth: {
						type: "mcp_oauth",
						mcp_server_url: target,
						access_token: ACCESS,
						expires_at: "2030-01-01T00:00:00.000Z",
						refresh,
					},
				})
				const auth = {
					type: "mcp_oauth",
					mcp_server_url: target,
					expires_at: "2030-01-01T00:00:00.000Z",
					refresh: {
						token_endpoint: refresh.token_endpoint,
						client_id: refresh.client_id,
						token_endpoint_auth: "client_secret_basic",
						scope: "tools:read tools:write",
						resource: null,
					},
				}
				expect(created).toMatchObject({ status: 201, body: { auth, custody: "held" } })
				const id = (created.body as CredentialBody).id
				expect(yield* call("GET", `${path}/${id}`)).toMatchObject({ status: 200, body: { auth } })
				expect(vaults.grantOf(id)).toMatchObject({
					type: "held",
					grant: {
						lifecycle: { phase: "ready" },
						access_token: ACCESS,
						refresh_token: REFRESH,
						expires_at: Date.parse("2030-01-01T00:00:00.000Z"),
						profile: { server_url: target, client_secret: CLIENT_SECRET, supplied: true },
					},
				})
				expect(vaults.secretOf(id)).not.toBe(ACCESS)
				const listed = yield* listCredentials(call, vault.id, "", 1)
				expect(listed.data.find((credential) => credential.id === id)?.auth).toEqual(auth)

				expect(
					(yield* call("POST", path, {
						auth: { type: "mcp_oauth", mcp_server_url: target, access_token: ACCESS },
					})).status,
				).toBe(409)
				for (const unsafe of [
					{ ...refresh, token_endpoint: "http://auth.oauth.example/token" },
					{ ...refresh, token_endpoint: "https://127.0.0.1/token" },
					{ ...refresh, token_endpoint: "https://localhost/token" },
					{ ...refresh, resource: "https://internal.localhost/mcp" },
					{ ...refresh, token_endpoint_auth: "none" },
					{ ...refresh, client_secret: null },
				]) {
					expect(
						yield* call("POST", path, {
							auth: {
								type: "mcp_oauth",
								mcp_server_url: "https://other.oauth.example/mcp",
								access_token: ACCESS,
								refresh: unsafe,
							},
						}),
					).toMatchObject({ status: 400 })
				}

				expect((yield* call("POST", `${path}/${id}`, { token: NEXT_ACCESS })).status).toBe(400)
				for (const incomplete of [
					{ access_token: NEXT_ACCESS },
					{ access_token: NEXT_ACCESS, refresh_token: NEXT_REFRESH },
					{ access_token: NEXT_ACCESS, client_secret: CLIENT_SECRET },
				]) {
					expect(
						(yield* call("POST", `${path}/${id}`, { auth: { type: "mcp_oauth", ...incomplete } }))
							.status,
					).toBe(400)
				}
				expect(vaults.grantOf(id)).toMatchObject({ grant: { access_token: ACCESS } })
				expect(vaults.loseGrant(id)).toBe(true)
				expect(yield* call("GET", `${path}/${id}`)).toMatchObject({
					status: 200,
					body: { auth: { ...auth, expires_at: null } },
				})
				const rotated = yield* call("POST", `${path}/${id}`, {
					auth: {
						type: "mcp_oauth",
						access_token: NEXT_ACCESS,
						refresh_token: NEXT_REFRESH,
						client_secret: CLIENT_SECRET,
					},
				})
				expect(rotated).toMatchObject({
					status: 200,
					body: { id, auth: { ...auth, expires_at: null } },
				})
				expect(vaults.grantOf(id)).toMatchObject({
					type: "held",
					grant: { access_token: NEXT_ACCESS, refresh_token: NEXT_REFRESH, expires_at: null },
				})

				const staticCredential = (yield* createCredential(call, vault.id)).body as CredentialBody
				expect(
					(yield* call("POST", `${path}/${staticCredential.id}`, {
						auth: { type: "mcp_oauth", access_token: NEXT_ACCESS },
					})).status,
				).toBe(400)
				expect(vaults.secretOf(staticCredential.id)).toBe(TOKEN)

				expect(yield* call("POST", `${path}/${id}/archive`)).toMatchObject({
					status: 200,
					body: { auth: { ...auth, expires_at: null }, custody: "erased" },
				})
				const written = [transcript.join("\n"), JSON.stringify(logs)].join("\n")
				for (const secret of [ACCESS, REFRESH, CLIENT_SECRET, NEXT_ACCESS, NEXT_REFRESH]) {
					expect(written).not.toContain(secret)
				}
			}),
		)
	})

	it("stores OAuth tokens for HTTP API prefixes with their send rule, and replaces them only as api_oauth", async () => {
		const { run, vaults, transcript, logs } = world()
		const ACCESS = "api_access_SECRET_do_not_leak_3c71"
		const REFRESH = "api_refresh_SECRET_do_not_leak_9a04"
		const CLIENT_SECRET = "api_client_SECRET_do_not_leak_e5d2"
		const NEXT_ACCESS = "api_access_ROTATED_do_not_leak_47b9"
		const NEXT_REFRESH = "api_refresh_ROTATED_do_not_leak_1f8c"
		const refresh = {
			refresh_token: REFRESH,
			token_endpoint: "https://oauth.api.example/token",
			client_id: "api-client",
			client_secret: CLIENT_SECRET,
			token_endpoint_auth: "client_secret_post",
		}
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const path = `/v1/vaults/${vault.id}/credentials`
				const scope = { match: "prefix", targets: ["https://api.example/v1"] }
				const created = yield* call("POST", path, {
					auth: {
						type: "api_oauth",
						scope,
						access_token: ACCESS,
						expires_at: "2030-01-01T00:00:00.000Z",
						refresh,
					},
				})
				const auth = {
					type: "api_oauth",
					scope,
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					expires_at: "2030-01-01T00:00:00.000Z",
					refresh: {
						token_endpoint: refresh.token_endpoint,
						client_id: refresh.client_id,
						token_endpoint_auth: "client_secret_post",
						scope: null,
						resource: null,
					},
				}
				expect(created).toMatchObject({ status: 201, body: { auth, custody: "held" } })
				const id = (created.body as CredentialBody).id
				expect(yield* call("GET", `${path}/${id}`)).toMatchObject({ status: 200, body: { auth } })
				expect(vaults.grantOf(id)).toMatchObject({
					type: "held",
					grant: {
						lifecycle: { phase: "ready" },
						access_token: ACCESS,
						refresh_token: REFRESH,
						profile: { server_url: "https://api.example/v1", supplied: true },
					},
				})

				const queried = yield* call("POST", path, {
					auth: {
						type: "api_oauth",
						scope: { match: "prefix", targets: ["https://query.example/"] },
						send: { type: "query", name: "access_token" },
						access_token: ACCESS,
					},
				})
				expect(queried).toMatchObject({
					status: 201,
					body: {
						auth: {
							type: "api_oauth",
							send: { type: "query", name: "access_token" },
							expires_at: null,
							refresh: null,
						},
					},
				})
				for (const refused of [
					{ type: "api_oauth", scope: { match: "exact", targets: ["https://api.example/mcp"] } },
					{ type: "api_oauth", scope: { match: "prefix", targets: ["http://api.example/"] } },
				]) {
					expect(
						(yield* call("POST", path, { auth: { ...refused, access_token: ACCESS } })).status,
					).toBe(400)
				}

				for (const wrong of [
					{ token: NEXT_ACCESS },
					{
						auth: {
							type: "mcp_oauth",
							access_token: NEXT_ACCESS,
							refresh_token: NEXT_REFRESH,
							client_secret: CLIENT_SECRET,
						},
					},
					{ auth: { type: "api_oauth", access_token: NEXT_ACCESS } },
				]) {
					expect((yield* call("POST", `${path}/${id}`, wrong)).status).toBe(400)
				}
				const rotated = yield* call("POST", `${path}/${id}`, {
					auth: {
						type: "api_oauth",
						access_token: NEXT_ACCESS,
						refresh_token: NEXT_REFRESH,
						client_secret: CLIENT_SECRET,
					},
				})
				expect(rotated).toMatchObject({
					status: 200,
					body: { id, auth: { ...auth, expires_at: null } },
				})
				expect(vaults.grantOf(id)).toMatchObject({
					type: "held",
					grant: { access_token: NEXT_ACCESS, refresh_token: NEXT_REFRESH },
				})
				const staticCredential = (yield* createCredential(call, vault.id)).body as CredentialBody
				expect(
					(yield* call("POST", `${path}/${staticCredential.id}`, {
						auth: { type: "api_oauth", access_token: NEXT_ACCESS },
					})).status,
				).toBe(400)
				const written = [transcript.join("\n"), JSON.stringify(logs)].join("\n")
				for (const secret of [ACCESS, REFRESH, CLIENT_SECRET, NEXT_ACCESS, NEXT_REFRESH]) {
					expect(written).not.toContain(secret)
				}
			}),
		)
	})

	it("lists vaults in creation order, a page at a time, leaving out archived and deleted ones unless asked", async () => {
		const { run } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const first = yield* createVault(call, "First")
				const second = yield* createVault(call, "Second")
				const third = yield* createVault(call, "Third")
				const gone = yield* createVault(call, "Gone")
				expect((yield* call("POST", `/v1/vaults/${second.id}/archive`)).status).toBe(200)
				expect((yield* call("DELETE", `/v1/vaults/${gone.id}`)).status).toBe(200)

				const names = (body: unknown) =>
					(body as { readonly data: ReadonlyArray<VaultBody> }).data.map(
						(vault) => vault.display_name,
					)
				const listed = (query: string) =>
					call("GET", `/v1/vaults${query}`).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("5 millis"),
							times: 400,
							until: (res) => res.status === 200 && names(res.body).length > 0,
						}),
						Effect.map((res) => {
							expect(res.status).toBe(200)
							return res.body as {
								readonly data: ReadonlyArray<VaultBody>

								readonly next_page: string | null
							}
						}),
					)

				expect(names(yield* listed(""))).toEqual(["Third", "First"])
				expect(names(yield* listed("?order=asc"))).toEqual(["First", "Third"])
				expect(names(yield* listed("?include_archived=true"))).toEqual(["Third", "Second", "First"])

				const page = yield* listed("?limit=1")
				expect(names(page)).toEqual(["Third"])
				expect(page.next_page).not.toBeNull()
				const next = yield* listed(`?limit=1&page=${encodeURIComponent(page.next_page ?? "")}`)
				expect(names(next)).toEqual(["First"])
				expect(first.id).not.toBe(third.id)

				expect((yield* call("GET", "/v1/vaults?page=not-a-cursor")).status).toBe(400)
			}),
		)
	})

	it("rejects misplaced archive guards before retiring Vault credentials", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const credential = (yield* createCredential(call, vault.id)).body as CredentialBody
				const path = `/v1/vaults/${vault.id}`
				const archive = path + "/archive"
				const hash = createHash("sha256")
					.update(canonicalJson(vaultProjectDefinition(vault)))
					.digest("hex")
				const current = archive + "?configuration_sha256=" + hash
				const stale = "0".repeat(64)
				const guard = { configuration_sha256: stale }
				const live = yield* call("GET", path)
				const audit = yield* call("GET", "/v1/audit?limit=100")
				for (const [url, body] of [
					[archive, guard],
					[archive, {}],
					[current, guard],
					[archive, guard],
				] as const) {
					const response = yield* call("POST", url, body)
					expect(response.status).toBe(400)
					expect(response.body).toMatchObject({
						error: { message: expect.stringContaining("configuration_sha256 in the query") },
					})
				}
				expect(yield* call("GET", path)).toEqual(live)
				expect(yield* call("GET", path + "/credentials/" + credential.id)).toEqual({
					status: 200,
					body: credential,
				})
				expect(yield* vaults.credentialUsable(credential.id)).toBe(true)
				expect(yield* call("POST", archive + "?configuration_sha256=" + stale)).toMatchObject({
					status: 409,
					body: {
						error: { message: expect.stringContaining("send the hash of what it holds now") },
					},
				})
				expect(yield* call("GET", "/v1/audit?limit=100")).toEqual(audit)
				expect((yield* call("POST", current)).status).toBe(200)
				expect(yield* vaults.credentialUsable(credential.id)).toBe(false)
			}),
		)
	})
	it("creates, reads, renames, archives and deletes a vault", async () => {
		const { run } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				expect(vault).toMatchObject({
					type: "vault",
					display_name: "Alice",
					custody: { storing: 0, held: 0, erasing: 0 },
					archived_at: null,
				})
				expect(vault.id).toMatch(/^vlt_[0-9a-f]{24}$/u)
				expect(Object.keys(vault).sort()).toEqual([
					"archived_at",
					"created_at",
					"custody",
					"display_name",
					"id",
					"metadata",
					"type",
					"updated_at",
				])

				const read = yield* call("GET", `/v1/vaults/${vault.id}`)
				expect(read).toEqual({ status: 200, body: vault })

				const renamed = yield* call("POST", `/v1/vaults/${vault.id}`, { display_name: "Alice B" })
				expect(renamed.status).toBe(200)
				expect(renamed.body).toMatchObject({ id: vault.id, display_name: "Alice B" })

				const unchanged = yield* call("POST", `/v1/vaults/${vault.id}`, {})
				expect(unchanged.body).toMatchObject({ display_name: "Alice B" })
				const sameName = yield* call("POST", `/v1/vaults/${vault.id}`, { display_name: "Alice B" })
				expect(sameName.status).toBe(200)
				const audit = yield* call("GET", "/v1/audit?limit=100")
				const updates = (
					audit.body as {
						readonly data: ReadonlyArray<{
							readonly action: string
							readonly resource_id: string
							readonly detail: unknown
						}>
					}
				).data.filter(
					(record) => record.resource_id === vault.id && record.action === "vault.updated",
				)
				expect(updates.map(({ detail }) => detail)).toEqual([
					{ display_name: { from: "Alice", to: "Alice B" }, metadata_changed: false },
				])

				const archived = yield* call("POST", `/v1/vaults/${vault.id}/archive`)
				expect(archived.status).toBe(200)
				expect((archived.body as VaultBody).archived_at).not.toBeNull()
				const again = yield* call("POST", `/v1/vaults/${vault.id}/archive`)
				expect(again).toEqual(archived)

				const late = yield* call("POST", `/v1/vaults/${vault.id}`, { display_name: "Late" })
				expect(late.status).toBe(409)

				const gone = { status: 200, body: { id: vault.id, type: "vault_deleted" } }
				expect(yield* call("DELETE", `/v1/vaults/${vault.id}`)).toEqual(gone)
				expect(yield* call("DELETE", `/v1/vaults/${vault.id}`)).toEqual(gone)
				for (const [method, path] of [
					["GET", `/v1/vaults/${vault.id}`],
					["POST", `/v1/vaults/${vault.id}/archive`],
					["GET", `/v1/vaults/${vault.id}/credentials`],
				] as const) {
					expect((yield* call(method, path)).status).toBe(404)
				}
				expect((yield* call("GET", "/v1/vaults/vlt_missing")).status).toBe(404)
				expect((yield* call("DELETE", "/v1/vaults/vlt_missing")).status).toBe(404)
				expect((yield* call("POST", "/v1/vaults", { display_name: "" })).status).toBe(400)
			}),
		)
	})

	it("creates one vault for one Idempotency-Key, and refuses the key with another body", async () => {
		const { run } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const key = { "idempotency-key": "vault-key-1" }
				const first = yield* call("POST", "/v1/vaults", { display_name: "Alice" }, key)
				expect(first.status).toBe(201)
				const id = (first.body as VaultBody).id
				expect(id).toMatch(/^vlt_[0-9a-f]{64}$/u)
				expect(yield* call("POST", "/v1/vaults", { display_name: "Alice" }, key)).toEqual(first)

				const reused = yield* call("POST", "/v1/vaults", { display_name: "Mallory" }, key)
				expect(reused.status).toBe(409)
				expect(JSON.stringify(reused.body)).toContain("Idempotency-Key")
				expect(yield* call("GET", `/v1/vaults/${id}`)).toEqual({ status: 200, body: first.body })

				const other = yield* call(
					"POST",
					"/v1/vaults",
					{ display_name: "Alice" },
					{ "idempotency-key": "vault-key-2" },
				)
				expect((other.body as VaultBody).id).not.toBe(id)
			}),
		)
	})

	it("stores a credential's secret with its connection and returns everything but the secret", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const created = yield* createCredential(
					call,
					vault.id,
					"https://MCP.GitHub.example/mcp#x",
					{
						display_name: "GitHub (work)",
					},
				)
				expect(created.status).toBe(201)
				const credential = created.body as CredentialBody
				expect(credential).toMatchObject({
					type: "vault_credential",
					vault_id: vault.id,
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [GITHUB] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
					display_name: "GitHub (work)",
					custody: "held",
					archived_at: null,
				})
				expect(credential.id).toMatch(/^vcrd_[0-9a-f]{24}$/u)
				expect(Object.keys(credential.auth).sort()).toEqual(["scope", "send", "type"])
				expect(vaults.secretOf(credential.id)).toBe(TOKEN)
				expect(yield* vaults.credentialUsable(credential.id)).toBe(true)

				const read = yield* call("GET", `/v1/vaults/${vault.id}/credentials/${credential.id}`)
				expect(read).toEqual({ status: 200, body: credential })
				expect(yield* listCredentials(call, vault.id, "", 1)).toEqual({
					data: [credential],
					next_page: null,
				})
				expect(((yield* call("GET", `/v1/vaults/${vault.id}`)).body as VaultBody).custody).toEqual({
					storing: 0,
					held: 1,
					erasing: 0,
				})

				const renamed = yield* call("POST", `/v1/vaults/${vault.id}/credentials/${credential.id}`, {
					display_name: null,
				})
				expect(renamed.status).toBe(200)
				expect(renamed.body).toMatchObject({ id: credential.id, display_name: null })
				expect(vaults.secretOf(credential.id)).toBe(TOKEN)

				const rotated = yield* call("POST", `/v1/vaults/${vault.id}/credentials/${credential.id}`, {
					token: ROTATED,
					display_name: "Rotated",
				})
				expect(rotated.status).toBe(200)
				expect(rotated.body).toMatchObject({ display_name: "Rotated", auth: credential.auth })
				expect(vaults.secretOf(credential.id)).toBe(ROTATED)

				const untouched = yield* call(
					"POST",
					`/v1/vaults/${vault.id}/credentials/${credential.id}`,
					{
						display_name: credential.display_name,
					},
				)
				expect(untouched.status).toBe(200)
				expect(vaults.secretOf(credential.id)).toBe(ROTATED)
			}),
		)
	})

	it("keeps a credential's metadata and patches it key by key", async () => {
		const { run } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				expect(vault).toMatchObject({ metadata: {} })
				const created = yield* createCredential(call, vault.id, GITHUB, {
					metadata: { a: "1", tenant: "acme" },
				})
				expect(created.status).toBe(201)
				const credential = created.body as CredentialBody & { readonly metadata: unknown }
				expect(credential.metadata).toEqual({ a: "1", tenant: "acme" })
				const path = `/v1/vaults/${vault.id}/credentials/${credential.id}`
				expect((yield* call("GET", path)).body).toMatchObject({
					metadata: { a: "1", tenant: "acme" },
				})

				const patched = yield* call("POST", path, { metadata: { a: null, b: "2" } })
				expect(patched.status).toBe(200)
				expect(patched.body).toMatchObject({
					display_name: null,
					metadata: { b: "2", tenant: "acme" },
				})
				expect((yield* call("GET", path)).body).toMatchObject({
					metadata: { b: "2", tenant: "acme" },
				})

				const tooMany = Object.fromEntries(
					Array.from({ length: 17 }, (_, index) => [`k${index}`, "v"]),
				)
				expect((yield* call("POST", path, { metadata: tooMany })).status).toBe(400)

				const cleared = yield* call("POST", path, { metadata: null })
				expect(cleared.status).toBe(200)
				expect(cleared.body).toMatchObject({ metadata: {} })

				const plain = yield* createCredential(call, vault.id, "https://other.example/mcp")
				expect(plain.body).toMatchObject({ metadata: {} })
			}),
		)
	})

	it("limits an exact-scope bearer credential to its full MCP URL", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const url = "https://mcp.example.com/mcp?tenant=a"
				const created = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [url] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: TOKEN,
					},
				})
				expect(created.status).toBe(201)
				const credential = created.body as CredentialBody
				expect(credential.auth).toEqual({
					type: "static_secret",
					scope: { match: "exact", targets: [url] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				})
				expect(JSON.stringify(credential)).not.toContain(TOKEN)
				expect(vaults.secretOf(credential.id)).toBe(TOKEN)
				const scope = scopedCredentialAuth(credential.auth).scope
				expect(matchesBinding(scope, url)).toBe(true)
				expect(matchesBinding(scope, "https://mcp.example.com/mcp?tenant=b")).toBe(false)
				expect(matchesBinding(scope, "https://mcp.example.com/mcp/admin")).toBe(false)
				expect(matchesBinding(scope, "https://mcp.example.com/mcp")).toBe(false)
			}),
		)
	})

	it("stores an API token for its targets, never returns it, and keeps its targets and send rule through a rotation", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const send = { type: "header", name: "X-Api-Key", value: "{token}" }
				const created = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
					auth: {
						type: "static_secret",
						scope: {
							match: "prefix",
							targets: ["https://API.billing.example/v1?x=1#top", "https://files.billing.example/"],
						},
						send,
						token: TOKEN,
					},
					display_name: "Billing",
				})
				expect(created.status).toBe(201)
				const credential = created.body as CredentialBody
				expect(credential).toMatchObject({
					auth: {
						type: "static_secret",
						scope: {
							match: "prefix",
							targets: ["https://api.billing.example/v1", "https://files.billing.example/"],
						},
						send,
					},
					custody: "held",
				})
				expect(Object.keys(credential.auth).sort()).toEqual(["scope", "send", "type"])
				expect(vaults.secretOf(credential.id)).toBe(TOKEN)
				expect(yield* vaults.credentialUsable(credential.id)).toBe(true)

				const read = yield* call("GET", `/v1/vaults/${vault.id}/credentials/${credential.id}`)
				expect(read).toEqual({ status: 200, body: credential })
				const listed = yield* listCredentials(call, vault.id, "", 1)
				expect(listed.data).toEqual([credential])

				const second = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
					auth: {
						type: "static_secret",
						scope: { match: "prefix", targets: ["https://api.billing.example/v1"] },
						send,
						token: ROTATED,
					},
				})
				expect(second.status).toBe(201)

				const invalidUpdate = yield* call(
					"POST",
					`/v1/vaults/${vault.id}/credentials/${credential.id}`,
					{ token: ROTATED, auth: (second.body as CredentialBody).auth },
				)
				expect(invalidUpdate.status).toBe(400)
				expect(vaults.secretOf(credential.id)).toBe(TOKEN)

				const rotated = yield* call("POST", `/v1/vaults/${vault.id}/credentials/${credential.id}`, {
					token: ROTATED,
				})
				expect(rotated.status).toBe(200)
				expect(rotated.body).toMatchObject({ auth: credential.auth })
				expect(vaults.secretOf(credential.id)).toBe(ROTATED)
				expect(vaults.custodyOf(vault.id).read(credential.id)?.auth).toMatchObject({
					type: "static_secret",
					scope: {
						match: "prefix",
						targets: ["https://api.billing.example/v1", "https://files.billing.example/"],
					},
					send,
				})
				for (const body of [created.body, read.body, listed, rotated.body, second.body]) {
					expect(JSON.stringify(body)).not.toContain(TOKEN)
					expect(JSON.stringify(body)).not.toContain(ROTATED)
				}
			}),
		)
	})

	it("gives every session of a vault an environment variable credential as a placeholder, adding the token outside the machine to its allowed hosts only", async () => {
		const { run, vaults, logs, transcript } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const created = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
					auth: {
						type: "environment_variable",
						name: "GITHUB_TOKEN",
						allowed_hosts: ["API.GitHub.example"],
						token: TOKEN,
					},
				})
				expect(created.status).toBe(201)
				const credential = created.body as CredentialBody
				expect(credential.auth).toEqual({
					type: "environment_variable",
					name: "GITHUB_TOKEN",
					allowed_hosts: ["api.github.example"],
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				})
				expect(vaults.custodyOf(vault.id).read(credential.id)?.auth).toEqual({
					type: "static_secret",
					scope: { match: "prefix", targets: ["https://api.github.example/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				})
				const read = yield* call("GET", `/v1/vaults/${vault.id}/credentials/${credential.id}`)
				expect(read).toEqual({ status: 200, body: credential })
				const listed = yield* listCredentials(call, vault.id, "", 1)
				expect(listed.data).toEqual([credential])

				for (const refused of [
					{ name: "PATH", allowed_hosts: ["api.github.example"] },
					{ name: "github_token", allowed_hosts: ["api.github.example"] },
					{ name: "GITHUB_TOKEN", allowed_hosts: [] },
					{ name: "GITHUB_TOKEN", allowed_hosts: ["api.github.example/repos"] },
					{ name: "GITHUB_TOKEN", allowed_hosts: ["*.github.example"] },
					{ name: "GITHUB_TOKEN", allowed_hosts: ["user@api.github.example"] },
				]) {
					const answer = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
						auth: { type: "environment_variable", ...refused, token: TOKEN },
					})
					expect(answer.status).toBe(400)
				}

				const archived = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
					auth: {
						type: "environment_variable",
						name: "NPM_TOKEN",
						allowed_hosts: ["registry.npm.example"],
						token: ROTATED,
					},
				})
				expect(archived.status).toBe(201)
				const archivedId = (archived.body as CredentialBody).id
				expect(
					(yield* call("POST", `/v1/vaults/${vault.id}/credentials/${archivedId}/archive`)).status,
				).toBe(200)

				const agent = yield* call("POST", "/v1/agents", { name: "Release", model: "gpt-4o-mini" })
				const environment = yield* call("POST", "/v1/environments", { name: "Build" })
				const session = yield* call("POST", "/v1/sessions", {
					agent: (agent.body as { readonly id: string }).id,
					environment_id: (environment.body as { readonly id: string }).id,
					vault_ids: [vault.id],
				})
				expect(session.status).toBe(201)
				const sessionBody = session.body as {
					readonly id: string
					readonly machine_credentials: unknown
				}
				expect(sessionBody.machine_credentials).toEqual([
					{ credential_id: credential.id, vault_id: vault.id, env: "GITHUB_TOKEN" },
				])

				const bindings = yield* (yield* MachineCredentialAccess)(sessionBody.id)
				const placeholderOf = machinePlaceholders()
				const placeholder = placeholderOf(credential.id)
				expect(machineEnvironment(bindings, placeholderOf)).toEqual({
					GITHUB_TOKEN: placeholder,
				})

				const sent: Array<Request> = []
				const direct: Array<Request> = []
				const machine = withMachineCredentials({
					bindings: () => bindings,
					viaVault: (_binding, request) =>
						makeMachineFetch(vaults.custodyOf(vault.id), async (input: RequestInfo | URL) => {
							sent.push(new Request(input))
							return new Response("ok")
						})(request),
					fetch: async (request) => {
						direct.push(request)
						return new Response("ok")
					},
				})
				const withPlaceholder = { headers: { authorization: `Bearer ${placeholder}` } }
				yield* Effect.promise(() =>
					machine(new Request("https://api.github.example/user", withPlaceholder)),
				)
				yield* Effect.promise(() =>
					machine(new Request("https://other.example/user", withPlaceholder)),
				)
				expect(sent.map((request) => request.headers.get("authorization"))).toEqual([
					`Bearer ${TOKEN}`,
				])
				expect(direct.map((request) => request.headers.get("authorization"))).toEqual([
					`Bearer ${placeholder}`,
				])

				const other = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
					auth: {
						type: "static_secret",
						scope: { match: "prefix", targets: ["https://git.example/"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: ROTATED,
					},
				})
				const otherId = (other.body as CredentialBody).id
				const explicit = yield* call("POST", "/v1/sessions", {
					agent: (agent.body as { readonly id: string }).id,
					environment_id: (environment.body as { readonly id: string }).id,
					vault_ids: [vault.id],
					machine_credentials: [{ credential_id: otherId, env: "GITHUB_TOKEN" }],
				})
				expect(explicit.status).toBe(201)
				expect(
					(explicit.body as { readonly machine_credentials: unknown }).machine_credentials,
				).toEqual([{ credential_id: otherId, vault_id: vault.id, env: "GITHUB_TOKEN" }])

				const limited = yield* call("POST", "/v1/environments", {
					name: "Offline",
					config: {
						type: "cloud",
						networking: {
							type: "limited",
							allow_mcp_servers: false,
							allow_package_managers: false,
							allowed_hosts: ["git.example"],
						},
					},
				})
				expect(limited.status).toBe(201)
				const unreachable = yield* call("POST", "/v1/sessions", {
					agent: (agent.body as { readonly id: string }).id,
					environment_id: (limited.body as { readonly id: string }).id,
					vault_ids: [vault.id],
				})
				expect(unreachable.status).toBe(201)
				expect(
					(unreachable.body as { readonly machine_credentials: unknown }).machine_credentials,
				).toEqual([])

				const everything = [...transcript, ...logs.map(String), JSON.stringify(bindings)].join("\n")
				expect(everything).not.toContain(TOKEN)
				expect(everything).not.toContain(ROTATED)
			}),
		)
	})

	const OTHER_TOKEN = `${TOKEN}_other`
	it.each([
		{ what: "its address with .git", saved: ["/acme/api.git"], plain: TOKEN, dotGit: TOKEN },
		{ what: "its address without .git", saved: ["/acme/api"], plain: TOKEN, dotGit: TOKEN },
		{
			what: "each of its addresses",
			saved: ["/acme/api", "/acme/api.git"],
			plain: TOKEN,
			dotGit: OTHER_TOKEN,
		},
		{
			what: "its owner and its address with .git",
			saved: ["/acme", "/acme/api.git"],
			plain: TOKEN,
			dotGit: undefined,
		},
		{
			what: "two addresses with .git, sending none to the one without",
			saved: ["/acme/api.git", "/acme/api.git/info"],
			plain: null,
			dotGit: undefined,
		},
	])("clones a repository with a credential for $what", async ({ saved, plain, dotGit }) => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const targets = saved.map((path) => `https://github.com${path}`)
				const credentials = yield* Effect.forEach(targets, (target, index) =>
					Effect.map(
						call("POST", `/v1/vaults/${vault.id}/credentials`, {
							auth: {
								type: "static_secret",
								scope: { match: "prefix", targets: [target] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: index === 0 ? TOKEN : OTHER_TOKEN,
							},
						}),
						({ body }) => body as CredentialBody,
					),
				)
				expect(credentials).toMatchObject(
					targets.map((target) => ({ auth: { scope: { targets: [target] } } })),
				)
				const agent = yield* call("POST", "/v1/agents", { name: "Release", model: "gpt-4o-mini" })
				const environment = yield* call("POST", "/v1/environments", { name: "Build" })
				const created = yield* call("POST", "/v1/sessions", {
					agent: (agent.body as { readonly id: string }).id,
					environment_id: (environment.body as { readonly id: string }).id,
					vault_ids: [vault.id],
					machine_credentials: credentials.map(({ id }) => ({ credential_id: id })),
					resources: [{ type: "github_repository", url: "https://github.com/acme/api.git" }],
				})
				expect(created.status).toBe(201)
				const session = created.body as {
					readonly id: string
					readonly resources: ReadonlyArray<{ readonly url: string }>
				}
				const bindings = yield* (yield* MachineCredentialAccess)(session.id)
				const sent: Array<string | null> = []
				const record = async (input: RequestInfo | URL) => {
					sent.push(new Request(input).headers.get("authorization"))
					return new Response("ok")
				}
				const machine = withMachineCredentials({
					bindings: () => bindings,
					viaVault: (_binding, request) =>
						makeMachineFetch(vaults.custodyOf(vault.id), record)(request),
					fetch: record,
				})
				const cloneOf = (repository: string) =>
					Effect.map(
						Effect.promise(() =>
							machine(new Request(`${repository}/info/refs?service=git-upload-pack`)),
						),
						({ status }) => [status, ...sent.splice(0)],
					)
				const mounted = session.resources[0]?.url ?? ""
				expect(yield* cloneOf(mounted)).toEqual([200, plain && `Bearer ${plain}`])
				// Two saved prefixes that both cover the address as it is written stay a conflict.
				expect(yield* cloneOf(`${mounted}.git`)).toEqual(
					dotGit === undefined ? [403] : [200, `Bearer ${dotGit}`],
				)
				expect(yield* cloneOf("https://github.com/other/api")).toEqual([200, null])
			}),
		)
	})

	it("uses committed credential authorization for rotation and Session binding immediately with zero view lag", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const created = yield* createCredential(call, vault.id)
				expect(created.status).toBe(201)
				const credential = created.body as CredentialBody
				const agent = yield* call("POST", "/v1/agents", {
					name: "Report Agent",
					model: "gpt-4o-mini",
					mcp_servers: [{ type: "url", name: "reports", url: GITHUB }],
				})
				const environment = yield* call("POST", "/v1/environments", { name: "Cloud" })
				expect(agent.status).toBe(201)
				expect(environment.status).toBe(201)

				const rotated = yield* call("POST", `/v1/vaults/${vault.id}/credentials/${credential.id}`, {
					token: ROTATED,
				})
				expect(rotated.status).toBe(200)
				expect(vaults.secretOf(CredentialId.make(credential.id))).toBe(ROTATED)

				const binding = { mcp_server_name: "reports", credential_id: credential.id }
				const session = yield* call("POST", "/v1/sessions", {
					agent: (agent.body as { readonly id: string }).id,
					environment_id: (environment.body as { readonly id: string }).id,
					mcp_server_credentials: [binding],
				})
				expect(session.status).toBe(201)
				expect(session.body).toMatchObject({
					mcp_server_credentials: [{ ...binding, vault_id: vault.id }],
				})
			}).pipe(Effect.scoped),
		)
	})

	it("answers vault and credential writes immediately from strongly consistent SQLite state", async () => {
		const { run } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/vaults", { display_name: "Alice" })
				expect(created).toMatchObject({
					status: 201,
					body: {
						type: "vault",
						display_name: "Alice",
						custody: { storing: 0, held: 0, erasing: 0 },
						archived_at: null,
					},
				})
				const vault = created.body as VaultBody & { readonly created_at: string }
				expect(vault.updated_at).toBe(vault.created_at)
				const renamed = yield* call("POST", `/v1/vaults/${vault.id}`, { display_name: "Bob" })
				expect(renamed).toMatchObject({ status: 200, body: { display_name: "Bob" } })
				const credential = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
					display_name: "GitHub",
					auth: {
						type: "static_secret",
						token: TOKEN,
						scope: { match: "exact", targets: [GITHUB] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
				})
				expect(credential).toMatchObject({
					status: 201,
					body: { type: "vault_credential", vault_id: vault.id, display_name: "GitHub" },
				})
				const credentialId = (credential.body as { readonly id: string }).id
				const ended = yield* call(
					"POST",
					`/v1/vaults/${vault.id}/credentials/${credentialId}/archive`,
				)
				expect(ended).toMatchObject({
					status: 200,
					body: { id: credentialId, archived_at: expect.any(String) },
				})
				const archived = yield* call("POST", `/v1/vaults/${vault.id}/archive`)
				expect(archived.status).toBe(200)
				expect((archived.body as WriteBody).archived_at).not.toBeNull()
			}).pipe(Effect.scoped),
		)
	})

	it("refuses a token with a colon when the token is the Basic username, on create and on rotation", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const path = `/v1/vaults/${vault.id}/credentials`
				const auth = (token: string) => ({
					type: "static_secret",
					scope: { match: "prefix", targets: ["https://api.example.com/"] },
					send: { type: "basic", username: "{token}", password: "X" },
					token,
				})
				const refused = yield* call("POST", path, { auth: auth("tok_with:colon") })
				expect(refused.status).toBe(400)
				expect(JSON.stringify(refused.body)).toContain("colon")
				expect(JSON.stringify(refused.body)).not.toContain("tok_with:colon")

				const created = yield* call("POST", path, { auth: auth(TOKEN) })
				expect(created.status).toBe(201)
				const id = (created.body as CredentialBody).id
				const rotated = yield* call("POST", `${path}/${id}`, {
					token: "tok_rotated:colon",
				})
				expect(rotated.status).toBe(400)
				expect(vaults.secretOf(id)).toBe(TOKEN)
			}),
		)
	})

	it.each([
		["a header that cannot carry a credential", { type: "header", name: "Host", value: "{token}" }],
		["an MCP transport header", { type: "header", name: "Mcp-Protocol-Version", value: "{token}" }],
		["a send rule without the token", { type: "header", name: "Authorization", value: "Bearer" }],
	])("refuses an API token with %s", async (_, send) => {
		const { run } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const refused = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
					auth: {
						type: "static_secret",
						scope: { match: "prefix", targets: ["https://api.example.com/"] },
						send,
						token: TOKEN,
					},
				})
				expect(refused.status).toBe(400)
				expect(JSON.stringify(refused.body)).not.toContain(TOKEN)
			}),
		)
	})

	it("creates one credential for one Idempotency-Key, and refuses the key with another body or secret", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const key = { "idempotency-key": "credential-key-1" }
				const body = {
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [GITHUB] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: TOKEN,
					},
					display_name: "GitHub",
				}
				const path = `/v1/vaults/${vault.id}/credentials`
				const first = yield* call("POST", path, body, key)
				expect(first.status).toBe(201)
				const credential = first.body as CredentialBody
				expect(credential.id).toMatch(/^vcrd_[0-9a-f]{64}$/u)

				expect(yield* call("POST", path, body, key)).toEqual(first)
				expect((yield* listCredentials(call, vault.id, "", 1)).data).toHaveLength(1)
				expect(vaults.secretOf(credential.id)).toBe(TOKEN)

				for (const changed of [
					{ ...body, display_name: "Other" },
					{ ...body, auth: { ...body.auth, token: ROTATED } },
					{
						...body,
						auth: {
							...body.auth,
							scope: { match: "exact", targets: ["https://mcp.linear.example/mcp"] },
						},
					},
				]) {
					const reused = yield* call("POST", path, changed, key)
					expect(reused.status).toBe(409)
					expect(reused.body).toMatchObject({ error: { code: "idempotency_key_reused" } })
					expect(JSON.stringify(reused.body)).toContain("Idempotency-Key")
				}
				expect(vaults.secretOf(credential.id)).toBe(TOKEN)
				expect(yield* vaults.credentialUsable(credential.id)).toBe(true)

				const rotate = (token: string) => call("POST", `${path}/${credential.id}`, { token })
				expect((yield* rotate(ROTATED)).status).toBe(200)
				const replayed = yield* call("POST", path, body, key)
				expect(replayed.status).toBe(201)
				expect(replayed.body).toMatchObject({ id: credential.id, custody: "held" })
				expect(vaults.secretOf(credential.id)).toBe(ROTATED)
				const swapped = yield* call(
					"POST",
					path,
					{ ...body, auth: { ...body.auth, token: ROTATED } },
					key,
				)
				expect(swapped.status).toBe(409)
				expect(JSON.stringify(swapped.body)).toContain("Idempotency-Key")
				expect(vaults.secretOf(credential.id)).toBe(ROTATED)
				expect((yield* rotate(TOKEN)).status).toBe(200)

				const other = yield* createVault(call, "Bob")
				const elsewhere = yield* call("POST", `/v1/vaults/${other.id}/credentials`, body, key)
				expect(elsewhere.status).toBe(201)
				expect((elsewhere.body as CredentialBody).id).not.toBe(credential.id)

				const blocked = { "idempotency-key": "credential-key-2" }
				const duplicate = yield* call("POST", path, { ...body, display_name: "Again" }, blocked)
				expect(duplicate.status).toBe(409)
				expect(JSON.stringify(duplicate.body)).not.toContain("Idempotency-Key")
				expect((yield* call("POST", `${path}/${credential.id}/archive`, undefined)).status).toBe(
					200,
				)
				const retried = yield* call("POST", path, { ...body, display_name: "Again" }, blocked)
				expect(retried.status).toBe(201)
				expect(vaults.secretOf((retried.body as CredentialBody).id)).toBe(TOKEN)

				yield* settles(() => vaults.erased(credential.id))
				const late = yield* call("POST", path, body, key)
				expect(late.body).toMatchObject({ id: credential.id })
				expect((late.body as CredentialBody).archived_at).not.toBeNull()
				expect(vaults.secretOf(credential.id)).toBeNull()
			}),
		)
	})

	it("can save an exact loopback MCP credential in local workerd", async () => {
		const { run } = world(
			{},
			{
				CHECKFU_API_KEY: TEST_API_KEY,
				CHECKFU_WEBHOOK_LOCAL_RUNTIME: "local-workerd",
			},
		)
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				expect((yield* createCredential(call, vault.id, "http://127.0.0.1:8787/mcp")).status).toBe(
					201,
				)
			}),
		)
	})

	it("refuses URLs a bearer token must not be sent to, and unknown kinds of credential", async () => {
		const { run, transcript } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				for (const url of [
					"http://mcp.example.com/mcp",
					"https://user:pass@mcp.example.com/mcp",
					"ftp://mcp.example.com",
					"mcp.example.com",
					"https://",
					"https://[/mcp",
					"https://169.254.169.254/mcp",
					"https://10.0.0.1/mcp",
					"https://tools.customer.internal/mcp",
					"http://127.0.0.1:8787/mcp",
				]) {
					expect(`${url} -> ${(yield* createCredential(call, vault.id, url)).status}`).toBe(
						`${url} -> 400`,
					)
				}
				expect((yield* createCredential(call, vault.id, GITHUB)).status).toBe(201)
				const unknownType = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
					auth: { type: "api_key", token: TOKEN, mcp_server_url: GITHUB },
				})
				expect(unknownType.status).toBe(400)
				const listed = yield* listCredentials(call, vault.id, "", 1)
				expect(listed.data).toHaveLength(1)

				const credentialId = listed.data[0]?.id
				const auth = {
					type: "static_secret",
					scope: { match: "exact", targets: ["https://mcp.gitlab.example/mcp"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: TOKEN,
				}
				for (const [path, body] of [
					["/v1/vaults", { display_name: "Bob", displayname: "Bob" }],
					[`/v1/vaults/${vault.id}`, { display_name: "Bob", metadata: { "": "invalid key" } }],
					[`/v1/vaults/${vault.id}/credentials`, { auth, displayname: "x" }],
					[`/v1/vaults/${vault.id}/credentials`, { auth: { ...auth, tokn: TOKEN } }],
					[`/v1/vaults/${vault.id}/credentials/${credentialId}`, { display_name: "x", url: "y" }],
					[
						`/v1/vaults/${vault.id}/credentials/${credentialId}`,
						{
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: ["https://mcp.gitlab.example/mcp"] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: TOKEN,
							},
						},
					],
				] as const) {
					expect(`${path} -> ${(yield* call("POST", path, body)).status}`).toBe(`${path} -> 400`)
				}
				expect(
					((yield* call("GET", `/v1/vaults/${vault.id}`)).body as VaultBody).custody.held,
				).toBe(1)
			}),
		)
		expect(transcript.join("\n")).not.toContain(TOKEN)
	})

	it("refuses a URL whose canonical spelling is too long, before anything is stored", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const grows = `https://mcp.example.com/${"é".repeat(700)}`
				expect(grows.length).toBeLessThan(MAX_MCP_SERVER_URL_LENGTH)
				expect(new URL(grows).href.length).toBeGreaterThan(MAX_MCP_SERVER_URL_LENGTH)
				const refused = yield* createCredential(call, vault.id, grows)
				expect(refused.status).toBe(400)
				expect(vaults.calls).toEqual([])
				expect(
					((yield* call("GET", `/v1/vaults/${vault.id}`)).body as VaultBody).custody.held,
				).toBe(0)

				const prefix = "https://mcp.example.com/"
				const longest = `${prefix}${"a".repeat(MAX_MCP_SERVER_URL_LENGTH - prefix.length)}`
				const created = yield* createCredential(call, vault.id, longest)
				expect(created.status).toBe(201)
				expect((created.body as CredentialBody).auth).toEqual({
					type: "static_secret",
					scope: { match: "exact", targets: [longest] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				})
				expect((yield* createCredential(call, vault.id, longest)).status).toBe(409)
				expect((yield* createCredential(call, vault.id, `${longest}a`)).status).toBe(400)
			}),
		)
	})

	it("holds one active credential per MCP server URL and stores nothing for a refused one", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const first = (yield* createCredential(call, vault.id)).body as CredentialBody
				const refused = yield* createCredential(call, vault.id, `${GITHUB}#again`)
				expect(refused.status).toBe(409)
				expect(refused.body).toMatchObject({
					error: {
						type: "conflict_error",
						message: "The vault already holds an active credential for this MCP server URL.",
						code: "credential_url_taken",
					},
				})
				expect(vaults.calls.filter((entry) => entry.operation === "put")).toHaveLength(1)
				expect(vaults.rowsOf(first.id).secrets).toEqual([first.id])
				expect(vaults.secretOf(first.id)).toBe(TOKEN)

				const other = yield* createVault(call, "Bob")
				expect((yield* createCredential(call, other.id)).status).toBe(201)

				expect(
					(yield* call("POST", `/v1/vaults/${vault.id}/credentials/${first.id}/archive`)).status,
				).toBe(200)
				expect((yield* createCredential(call, vault.id)).status).toBe(201)
			}),
		)
	})

	it("holds no more credentials than the limit", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const held: Array<CredentialBody> = []
				for (let index = 0; index < MAX_VAULT_CREDENTIALS; index++) {
					const res = yield* createCredential(call, vault.id, `https://mcp-${index}.example/mcp`)
					expect(res.status).toBe(201)
					held.push(res.body as CredentialBody)
				}
				const over = yield* createCredential(call, vault.id, "https://one-too-many.example/mcp")
				expect(over.status).toBe(409)
				expect(vaults.calls.filter((entry) => entry.operation === "put")).toHaveLength(
					MAX_VAULT_CREDENTIALS,
				)
				const listed = yield* listCredentials(call, vault.id, "?order=asc", MAX_VAULT_CREDENTIALS)
				expect(listed.data.map(({ id }) => id)).toEqual(held.map(({ id }) => id))
				expect(
					((yield* call("GET", `/v1/vaults/${vault.id}`)).body as VaultBody).custody.held,
				).toBe(MAX_VAULT_CREDENTIALS)

				const page = yield* listCredentials(call, vault.id, "?limit=2&order=desc", 2)
				expect(page.data.map(({ id }) => id)).toEqual(
					held
						.slice(-2)
						.reverse()
						.map(({ id }) => id),
				)
				expect(page.next_page).not.toBeNull()

				const freed = held[0]?.id ?? ""
				expect((yield* call("DELETE", `/v1/vaults/${vault.id}/credentials/${freed}`)).status).toBe(
					200,
				)
				expect(
					(yield* createCredential(call, vault.id, "https://one-too-many.example/mcp")).status,
				).toBe(201)
			}),
		)
	})

	it("archives and deletes a credential, and says when each secret is erased", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const credential = (yield* createCredential(call, vault.id)).body as CredentialBody
				const path = `/v1/vaults/${vault.id}/credentials/${credential.id}`

				const archived = yield* call("POST", `${path}/archive`)
				expect(archived.status).toBe(200)
				expect((archived.body as CredentialBody).archived_at).not.toBeNull()
				const erased = archived.body as CredentialBody
				expect(erased.custody).toBe("erased")
				expect(vaults.erased(credential.id)).toBe(true)
				expect(yield* vaults.credentialUsable(credential.id)).toBe(false)
				expect(yield* call("GET", path)).toEqual({ status: 200, body: erased })
				expect(yield* call("POST", `${path}/archive`)).toEqual({ status: 200, body: erased })
				expect(yield* call("POST", `${path}/archive`)).toEqual({ status: 200, body: erased })
				expect(yield* vaultCustody(call, vault.id, (custody) => custody.erasing === 0)).toEqual({
					storing: 0,
					held: 0,
					erasing: 0,
				})

				expect((yield* listCredentials(call, vault.id, "?include_archived=true", 1)).data).toEqual([
					erased,
				])
				expect((yield* listCredentials(call, vault.id, "", 0)).data).toEqual([])

				const rotate = yield* call("POST", path, {
					token: ROTATED,
				})
				expect(rotate.status).toBe(409)
				expect(vaults.secretOf(credential.id)).toBeNull()
				expect((yield* call("POST", path, { display_name: "Late" })).status).toBe(409)

				const gone = {
					status: 200,
					body: { id: credential.id, type: "vault_credential_deleted" },
				}
				expect(yield* call("DELETE", path)).toEqual(gone)
				expect(yield* call("DELETE", path)).toEqual(gone)
				for (const [method, target] of [
					["GET", path],
					["POST", `${path}/archive`],
					["POST", path],
				] as const) {
					expect((yield* call(method, target, method === "POST" ? {} : undefined)).status).toBe(404)
				}
				expect(vaults.secretOf(credential.id)).toBeNull()
				expect(
					(yield* call("DELETE", `/v1/vaults/${vault.id}/credentials/vcrd_missing`)).status,
				).toBe(404)

				const live = (yield* createCredential(call, vault.id)).body as CredentialBody
				const livePath = `/v1/vaults/${vault.id}/credentials/${live.id}`
				const deleted = {
					status: 200,
					body: { id: live.id, type: "vault_credential_deleted" },
				}
				expect(yield* call("DELETE", livePath)).toEqual(deleted)
				expect(vaults.erased(live.id)).toBe(true)
				expect(yield* vaults.credentialUsable(live.id)).toBe(false)
				expect(yield* call("DELETE", livePath)).toEqual({
					status: 200,
					body: { id: live.id, type: "vault_credential_deleted" },
				})
			}),
		)
	})

	it("answers that a credential or vault ended at once, and its policies finish the erasure once storage is back, with no second request", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const archived = (yield* createCredential(call, vault.id)).body as CredentialBody
				const deleted = (yield* createCredential(call, vault.id, "https://mcp.linear.example/mcp"))
					.body as CredentialBody
				const base = `/v1/vaults/${vault.id}/credentials`
				const services =
					yield* Effect.context<Effect.Services<ReturnType<typeof credentialAccessInVault>>>()
				const runPromise = Effect.runPromiseWith(services)
				const sessionVaults = vaultsOver(
					() => {
						throw new Error("The admitted connection must not be reached after revocation")
					},
					"admitted-session",
					(vaultId, credentialId, signal) =>
						runPromise(credentialAccessInVault(vaultId, credentialId), { signal }),
				)
				expect(yield* credentialAccessInVault(vault.id, archived.id)).toBe("held")
				vaults.eraseBlocked.add(archived.id)
				vaults.eraseBlocked.add(deleted.id)

				const unconfirmed = yield* call("POST", `${base}/${archived.id}/archive`)
				expect(unconfirmed).toMatchObject({
					status: 200,
					body: {
						id: archived.id,
						type: "vault_credential",
						vault_id: vault.id,
						custody: "erasing",
					},
				})
				expect((yield* call("GET", `${base}/${archived.id}`)).body).toMatchObject({
					custody: "erasing",
				})
				expect(yield* vaults.credentialUsable(archived.id)).toBe(false)
				expect(vaults.secretOf(archived.id)).toBe(TOKEN)
				expect(
					yield* Effect.promise(() =>
						sessionVaults.list(
							vault.id,
							archived.id,
							scopedCredentialAuth(archived.auth).scope.targets[0] ?? "",
							1,
							undefined,
						),
					),
				).toEqual({
					ok: false,
					kind: "authentication",
					message: MCP_CREDENTIAL_ENDED,
					credentialEnded: true,
				})
				expect(yield* call("DELETE", `${base}/${deleted.id}`)).toEqual({
					status: 200,
					body: { id: deleted.id, type: "vault_credential_deleted" },
				})
				expect(yield* vaults.credentialUsable(deleted.id)).toBe(false)
				expect(yield* vaultCustody(call, vault.id, (custody) => custody.held === 0)).toEqual({
					storing: 0,
					held: 0,
					erasing: 2,
				})
				expect([archived.id, deleted.id].map((id) => vaults.secretOf(id))).toEqual([TOKEN, TOKEN])

				const whole = yield* createVault(call, "Bob")
				const one = (yield* createCredential(call, whole.id)).body as CredentialBody
				const gone = yield* createVault(call, "Carol")
				const two = (yield* createCredential(call, gone.id)).body as CredentialBody
				vaults.unreachable.add(whole.id)
				vaults.unreachable.add(gone.id)
				expect(yield* call("POST", `/v1/vaults/${whole.id}/archive`)).toMatchObject({
					status: 200,
					body: { id: whole.id, type: "vault", archived_at: expect.any(String) },
				})
				const deletedVault = yield* call("DELETE", `/v1/vaults/${gone.id}`)
				expect(deletedVault).toEqual({
					status: 200,
					body: { id: gone.id, type: "vault_deleted" },
				})
				expect([one.id, two.id].map((id) => vaults.secretOf(id))).toEqual([TOKEN, TOKEN])

				expect(yield* vaults.credentialUsable(one.id)).toBe(false)
				expect(yield* vaults.credentialUsable(two.id)).toBe(false)
				expect(yield* credentialAccessInVault(whole.id, one.id)).toBe("ended")
				expect(yield* credentialAccessInVault(gone.id, two.id)).toBe("ended")

				const failedAttempts = (id: string, operation: string) =>
					vaults.calls.filter(
						(call) => call.operation === operation && (call.credentialId ?? call.vaultId) === id,
					).length
				yield* Effect.sync(
					() => failedAttempts(archived.id, "erase") >= 3 && failedAttempts(whole.id, "seal") >= 3,
				).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("25 millis"),
						times: 320,
						until: (met) => met,
					}),
					Effect.tap((met) =>
						Effect.sync(() =>
							expect(met, "Erasure and sealing retries ran during the outage").toBe(true),
						),
					),
				)
				expect(
					(yield* call("GET", `/v1/vaults/${whole.id}/credentials/${one.id}`)).body,
				).toMatchObject({
					custody: "erasing",
				})
				const requests = vaults.calls.filter(
					(each) => each.operation !== "erase" && each.operation !== "seal",
				).length
				vaults.eraseBlocked.clear()
				vaults.unreachable.clear()
				const ended = [archived.id, deleted.id, one.id, two.id]
				yield* Effect.sync(
					() =>
						ended.every((id) => vaults.erased(id)) &&
						[one.id, two.id].every((id) => vaults.rowsOf(id).sealed),
				).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("25 millis"),
						times: 320,
						until: (met) => met,
					}),
					Effect.tap((met) =>
						Effect.sync(() =>
							expect(met, "Secret storage was erased and both vaults sealed after recovery").toBe(
								true,
							),
						),
					),
				)
				expect(ended.map((id) => vaults.secretOf(id))).toEqual([null, null, null, null])
				expect(yield* vaultCustody(call, vault.id, (custody) => custody.erasing === 0)).toEqual({
					storing: 0,
					held: 0,
					erasing: 0,
				})
				expect(
					yield* vaultCustody(
						call,
						whole.id,
						(custody) => custody.erasing === 0 && custody.held === 0,
					),
				).toEqual({ storing: 0, held: 0, erasing: 0 })
				expect((yield* call("GET", `${base}/${archived.id}`)).body).toMatchObject({
					custody: "erased",
				})
				const tenants = yield* TenantClient
				for (const id of [whole.id, gone.id]) {
					const sealed = yield* tenants.getVaultById(id).pipe(
						Effect.map((v) => v?.sealed === true),
						Effect.repeat({
							schedule: Schedule.spaced("25 millis"),
							times: 320,
							until: (met) => met,
						}),
					)
					expect(sealed, `Seal was confirmed for ${id}`).toBe(true)
				}
				const attemptCount = vaults.calls.length
				vaults.unreachable.add(whole.id)
				vaults.unreachable.add(gone.id)
				vaults.eraseBlocked.add(archived.id)
				expect((yield* call("POST", `/v1/vaults/${whole.id}/archive`)).status).toBe(200)
				expect(yield* call("DELETE", `/v1/vaults/${gone.id}`)).toEqual({
					status: 200,
					body: { id: gone.id, type: "vault_deleted" },
				})
				expect((yield* call("POST", `${base}/${archived.id}/archive`)).status).toBe(200)
				expect(vaults.calls.length).toBe(attemptCount)
				expect(
					vaults.calls.filter((each) => each.operation !== "erase" && each.operation !== "seal"),
				).toHaveLength(requests)
			}),
		)
	}, 35_000)

	it("leaves nothing usable once an archive or delete has answered, whatever the policies have done", async () => {
		const { run, vaults } = world({ policies: "stalled" })
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const archived = (yield* createCredential(call, vault.id)).body as CredentialBody
				const deleted = (yield* createCredential(call, vault.id, "https://mcp.linear.example/mcp"))
					.body as CredentialBody
				const kept = (yield* createCredential(call, vault.id, "https://mcp.kept.example/mcp"))
					.body as CredentialBody
				const base = `/v1/vaults/${vault.id}/credentials`
				const usable = (id: string) => vaults.credentialUsable(id)
				expect(yield* Effect.forEach([archived.id, deleted.id, kept.id], usable)).toEqual([
					true,
					true,
					true,
				])

				const archive = yield* call("POST", `${base}/${archived.id}/archive`)
				expect(archive).toMatchObject({ status: 200, body: { custody: "erased" } })
				expect(yield* usable(archived.id)).toBe(false)
				expect(vaults.custodyOf(vault.id).read(archived.id)).toBeNull()
				expect(yield* call("DELETE", `${base}/${deleted.id}`)).toEqual({
					status: 200,
					body: { id: deleted.id, type: "vault_credential_deleted" },
				})
				expect(vaults.custodyOf(vault.id).read(deleted.id)).toBeNull()
				expect(vaults.secretOf(kept.id)).toBe(TOKEN)

				const whole = yield* createVault(call, "Bob")
				const one = (yield* createCredential(call, whole.id)).body as CredentialBody
				const two = (yield* createCredential(call, whole.id, "https://mcp.linear.example/mcp"))
					.body as CredentialBody
				expect((yield* call("POST", `/v1/vaults/${whole.id}/archive`)).status).toBe(200)
				expect([one.id, two.id].map((id) => vaults.custodyOf(whole.id).read(id) !== null)).toEqual([
					false,
					false,
				])
				expect(yield* Effect.forEach([one.id, two.id], usable)).toEqual([false, false])
				expect(vaults.rowsOf(one.id)).toMatchObject(SEALED)

				const gone = yield* createVault(call, "Carol")
				const three = (yield* createCredential(call, gone.id)).body as CredentialBody
				expect((yield* call("DELETE", `/v1/vaults/${gone.id}`)).status).toBe(200)
				expect(vaults.custodyOf(gone.id).read(three.id)).toBeNull()
				expect(vaults.secretOf(three.id)).toBeNull()
			}),
		)
	})

	it("sends no request with a secret once its archive, its delete or its vault's end has answered, with every policy stalled", async () => {
		const { run, vaults } = world({ policies: "stalled" })
		const authenticated: Array<string> = []
		const upstream = (async (url: string, init: RequestInit) => {
			if (new Headers(init.headers).has("authorization")) {
				authenticated.push(url)
			}
			const message = JSON.parse(String(init.body)) as {
				readonly id?: number
				readonly method: string
			}
			if (message.id === undefined) {
				return new Response(null, { status: 202 })
			}
			const answer =
				message.method === "initialize"
					? {
							result: {
								protocolVersion: "2025-11-25",
								capabilities: { tools: {} },
								serverInfo: { name: "upstream", version: "1" },
							},
						}
					: message.method === "tools/call"
						? { result: { content: [{ type: "text", text: "done" }] } }
						: { error: { code: -32_601, message: "Method not found" } }
			return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answer }), {
				headers: { "content-type": "application/json" },
			})
		}) as typeof fetch
		const objects = new Map<string, VaultMcp>()
		let sent = 0
		const send = (vaultId: string, credentialId: string, url: string) =>
			Effect.promise(async () => {
				const vault = objects.get(vaultId) ?? makeVaultMcp(vaults.custodyOf(vaultId), upstream)
				objects.set(vaultId, vault)
				return (await vault.call(
					credentialId,
					"session",
					url,
					{ name: "act", description: "", inputSchema: { type: "object" } },
					{},
					`call-${(sent += 1)}`,
				)) as { readonly ok: boolean; readonly message?: string }
			})
		const LINEAR = "https://mcp.linear.example/mcp"
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const archived = (yield* createCredential(call, vault.id)).body as CredentialBody
				const deleted = (yield* createCredential(call, vault.id, LINEAR)).body as CredentialBody
				const whole = yield* createVault(call, "Bob")
				const inVault = (yield* createCredential(call, whole.id)).body as CredentialBody
				const base = `/v1/vaults/${vault.id}/credentials`

				expect((yield* send(vault.id, archived.id, GITHUB)).ok).toBe(true)
				expect((yield* send(vault.id, deleted.id, LINEAR)).ok).toBe(true)
				expect((yield* send(whole.id, inVault.id, GITHUB)).ok).toBe(true)
				expect(new Set(authenticated)).toEqual(new Set([GITHUB, LINEAR]))
				const before = authenticated.length

				expect((yield* call("POST", `${base}/${archived.id}/archive`)).status).toBe(200)
				expect(yield* send(vault.id, archived.id, GITHUB)).toMatchObject({
					ok: false,
					message: expect.stringContaining("archived or deleted"),
				})
				expect((yield* call("DELETE", `${base}/${deleted.id}`)).status).toBe(200)
				expect(yield* send(vault.id, deleted.id, LINEAR)).toMatchObject({
					ok: false,
					message: expect.stringContaining("archived or deleted"),
				})
				expect((yield* call("POST", `/v1/vaults/${whole.id}/archive`)).status).toBe(200)
				expect(yield* send(whole.id, inVault.id, GITHUB)).toMatchObject({
					ok: false,
					message: expect.stringContaining("archived or deleted"),
				})
				expect(authenticated.length).toBe(before)
			}),
		)
	})

	it("refuses to rotate a credential that is ending or whose vault has ended, without touching its secret", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const ending = (yield* createCredential(call, vault.id)).body as CredentialBody
				const ended = yield* createVault(call, "Bob")
				const inside = (yield* createCredential(call, ended.id)).body as CredentialBody
				vaults.eraseBlocked.add(ending.id)
				const rotate = (vaultId: string, id: string) =>
					call("POST", `/v1/vaults/${vaultId}/credentials/${id}`, {
						token: ROTATED,
					})

				expect(
					(yield* call("POST", `/v1/vaults/${vault.id}/credentials/${ending.id}/archive`)).status,
				).toBe(200)
				const refused = yield* rotate(vault.id, ending.id)
				expect(refused.status).toBe(409)
				expect(JSON.stringify(refused.body)).toContain("is archived")

				expect((yield* call("POST", `/v1/vaults/${ended.id}/archive`)).status).toBe(200)
				expect((yield* rotate(ended.id, inside.id)).status).toBe(409)

				expect(vaults.calls.map(({ operation }) => operation)).not.toContain("replace")
				expect(vaults.secretOf(ending.id)).toBe(TOKEN)
				expect(vaults.secretOf(inside.id)).toBeNull()
			}),
		)
	})

	it("refuses to rename or rotate a credential once its vault is archived, before any policy runs", async () => {
		const { run, vaults } = world({ policies: "stalled" })
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const credential = (yield* createCredential(call, vault.id)).body as CredentialBody
				const path = `/v1/vaults/${vault.id}/credentials/${credential.id}`
				expect((yield* call("POST", `/v1/vaults/${vault.id}/archive`)).status).toBe(200)

				const renamed = yield* call("POST", path, { display_name: "Renamed" })
				expect(renamed.status).toBe(409)
				expect(JSON.stringify(renamed.body)).toContain("Vault is archived")
				const rotated = yield* call("POST", path, {
					token: ROTATED,
				})
				expect(rotated.status).toBe(409)
				expect(vaults.calls.map(({ operation }) => operation)).not.toContain("replace")
				const current = yield* call("GET", path)
				expect((current.body as CredentialBody).display_name).toBeNull()
				expect(yield* vaults.credentialUsable(credential.id)).toBe(false)
			}),
		)
	})

	it("refuses a secret a header would not carry as written, and stores nothing for it", async () => {
		const { run, vaults, transcript } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const credential = (yield* createCredential(call, vault.id)).body as CredentialBody
				const before = vaults.calls.length
				for (const token of [
					" tok_lead",
					"tok_trail ",
					"tok_line\n",
					"tok in side",
					"tok_ü",
					"\t",
					"short_7",
				]) {
					const created = yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: ["https://mcp.other.example/mcp"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token,
						},
					})
					const rotated = yield* call(
						"POST",
						`/v1/vaults/${vault.id}/credentials/${credential.id}`,
						{ token },
					)
					expect([JSON.stringify(token), created.status, rotated.status]).toEqual([
						JSON.stringify(token),
						400,
						400,
					])
				}
				expect(vaults.calls.length).toBe(before)
				expect(vaults.secretOf(credential.id)).toBe(TOKEN)
			}),
		)
		expect(transcript.join("\n")).not.toContain("tok_lead")
	})

	it("never makes a credential usable again once its secret is erased or its vault has ended", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const credential = (yield* createCredential(call, vault.id)).body as CredentialBody
				const other = (yield* createCredential(call, vault.id, "https://mcp.linear.example/mcp"))
					.body as CredentialBody
				const id = CredentialId.make(credential.id)
				const path = `/v1/vaults/${vault.id}/credentials/${credential.id}`
				expect((yield* call("POST", `${path}/archive`)).status).toBe(200)

				const custody = vaults.custodyOf(vault.id)
				const put = (token: string, mode: "create" | "replace") =>
					Effect.sync(() => custody.put(credential.id, exactToken(token, GITHUB), mode))
				expect(yield* put(TOKEN, "create")).toEqual({ refused: "erased" })
				expect(yield* put(ROTATED, "replace")).toEqual({ refused: "erased" })
				expect(custody.read(credential.id)).toBeNull()
				expect(custody.read(credential.id)).toBeNull()
				expect(vaults.secretOf(credential.id)).toBeNull()
				expect(yield* vaults.credentialUsable(id)).toBe(false)
				expect(((yield* call("GET", path)).body as CredentialBody).custody).toBe("erased")
				expect(vaults.secretOf(other.id)).toBe(TOKEN)
				expect(vaults.rowsOf(credential.id)).toEqual({
					secrets: [other.id],
					tombstones: [credential.id],
					sealed: false,
				})

				expect((yield* call("POST", `/v1/vaults/${vault.id}/archive`)).status).toBe(200)
				const late = (credentialId: string, mode: "create" | "replace") =>
					Effect.sync(() => custody.put(credentialId, exactToken(TOKEN, GITHUB), mode))
				expect(yield* late(other.id, "replace")).toEqual({ refused: "erased" })
				expect(yield* late("vcrd_never_seen", "create")).toEqual({ refused: "erased" })
				expect(vaults.rowsOf(other.id)).toMatchObject(SEALED)
				expect(custody.read(other.id)).toBeNull()
			}),
		)
	})

	it("lets no other vault read, change, archive or delete a credential", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const owner = yield* createVault(call)
				const other = yield* createVault(call, "Mallory")
				const credential = (yield* createCredential(call, owner.id)).body as CredentialBody
				const foreign = `/v1/vaults/${other.id}/credentials/${credential.id}`
				for (const [method, path, payload] of [
					["GET", foreign, undefined],
					["POST", foreign, { token: ROTATED }],
					["POST", foreign, { display_name: "Stolen" }],
					["POST", `${foreign}/archive`, undefined],
					["DELETE", foreign, undefined],
				] as const) {
					expect(`${method} -> ${(yield* call(method, path, payload)).status}`).toBe(
						`${method} -> 404`,
					)
				}
				expect((yield* listCredentials(call, owner.id, "", 1)).data).toHaveLength(1)
				expect((yield* call("GET", `/v1/vaults/${other.id}/credentials`)).body).toMatchObject({
					data: [],
				})
				expect(vaults.secretOf(credential.id)).toBe(TOKEN)
				expect(vaults.calls.map(({ operation }) => operation)).not.toContain("replace")
				const intact = yield* call("GET", `/v1/vaults/${owner.id}/credentials/${credential.id}`)
				expect(intact.body).toEqual(credential)
			}),
		)
	})

	it("archiving or deleting a vault ends every credential in it and erases each secret", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const archived = yield* createVault(call)
				const one = (yield* createCredential(call, archived.id)).body as CredentialBody
				const two = (yield* createCredential(call, archived.id, "https://mcp.linear.example/mcp"))
					.body as CredentialBody
				const old = (yield* createCredential(call, archived.id, "https://old.example/mcp"))
					.body as CredentialBody
				expect(
					(yield* call("POST", `/v1/vaults/${archived.id}/credentials/${old.id}/archive`)).status,
				).toBe(200)
				const ended = yield* call("POST", `/v1/vaults/${archived.id}/archive`)
				expect(ended.status).toBe(200)
				expect((ended.body as VaultBody).custody.held).toBe(0)
				expect([one, two, old].every(({ id }) => vaults.erased(id))).toBe(true)
				expect(yield* vaultCustody(call, archived.id, (custody) => custody.erasing === 0)).toEqual({
					storing: 0,
					held: 0,
					erasing: 0,
				})
				for (const { id } of [one, two, old]) {
					const after = yield* custodyOf(
						call,
						`/v1/vaults/${archived.id}/credentials/${id}`,
						"erased",
					)
					expect(after.archived_at).not.toBeNull()
					expect(yield* vaults.credentialUsable(id)).toBe(false)
				}
				expect((yield* createCredential(call, archived.id, "https://new.example/mcp")).status).toBe(
					409,
				)

				const deleted = yield* createVault(call, "Bob")
				const three = (yield* createCredential(call, deleted.id)).body as CredentialBody
				expect((yield* call("DELETE", `/v1/vaults/${deleted.id}`)).status).toBe(200)
				expect(vaults.erased(three.id)).toBe(true)
				expect(
					(yield* call("GET", `/v1/vaults/${deleted.id}/credentials/${three.id}`)).status,
				).toBe(404)
				const tenants = yield* TenantClient
				const settled = yield* Effect.repeat(tenants.getVaultById(deleted.id), {
					schedule: Schedule.spaced("5 millis"),
					times: 400,
					until: (state) => state !== null && state.custody.erasing === 0,
				})
				expect(settled).toMatchObject({
					status: "deleted",
					custody: { storing: 0, held: 0, erasing: 0 },
				})
				expect(yield* call("DELETE", `/v1/vaults/${deleted.id}`)).toEqual({
					status: 200,
					body: { id: deleted.id, type: "vault_deleted" },
				})
			}),
		)
	})

	it("a credential attached while its vault is archived ends erased, or was never created", async () => {
		const { run, vaults } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				for (let round = 0; round < 12; round++) {
					const vault = yield* createVault(call, `Race ${round}`)
					const settled = (yield* createCredential(call, vault.id)).body as CredentialBody
					const [attached, ended] = yield* Effect.all(
						[
							createCredential(call, vault.id, `https://mcp-${round}.example/mcp`).pipe(
								Effect.delay(`${round % 4} millis`),
							),
							call("POST", `/v1/vaults/${vault.id}/archive`),
						],
						{ concurrency: "unbounded" },
					)
					expect(ended.status).toBe(200)
					expect([201, 409]).toContain(attached.status)
					if (attached.status === 201) {
						const racedId = (attached.body as CredentialBody).id
						const after = yield* custodyOf(
							call,
							`/v1/vaults/${vault.id}/credentials/${racedId}`,
							"erased",
						)
						expect(after.archived_at).not.toBeNull()
						expect(yield* vaults.credentialUsable(racedId)).toBe(false)
					}
					expect(vaults.rowsOf(settled.id)).toMatchObject(SEALED)
					expect(yield* vaults.credentialUsable(settled.id)).toBe(false)
					expect(yield* vaultCustody(call, vault.id, (custody) => custody.erasing === 0)).toEqual({
						storing: 0,
						held: 0,
						erasing: 0,
					})
				}
			}),
		)
	})

	it("says the token must be sent again when the connection cannot be reached, and binds a keyed retry to the original token", async () => {
		const { run, vaults, logs, transcript } = world()
		await run(({ call }) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const credential = (yield* createCredential(call, vault.id)).body as CredentialBody
				const path = `/v1/vaults/${vault.id}/credentials`
				vaults.unreachable.add(vault.id)
				const rotate = yield* call("POST", `${path}/${credential.id}`, {
					token: ROTATED,
				})
				expect(rotate.status).toBe(503)

				const key = { "idempotency-key": "credential-unreachable" }
				const body = {
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: ["https://mcp.b.example/mcp"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: TOKEN,
					},
				}
				const keyed = yield* call("POST", path, body, key)
				expect(keyed.status).toBe(503)
				expect(JSON.stringify(keyed.body)).toContain("same Idempotency-Key")
				const plain = yield* createCredential(call, vault.id, "https://mcp.c.example/mcp")
				expect(plain.status).toBe(503)
				const plainId = /vcrd_[0-9a-f]+/u.exec(JSON.stringify(plain.body))?.[0] ?? ""
				expect(JSON.stringify(plain.body)).toContain("update the credential")

				vaults.unreachable.clear()
				expect(vaults.secretOf(credential.id)).toBe(TOKEN)
				expect(
					((yield* call("GET", `${path}/${credential.id}`)).body as CredentialBody).updated_at,
				).toBe(credential.updated_at)
				expect(yield* vaults.credentialUsable(plainId)).toBe(false)
				const unstored = yield* call("GET", `${path}/${plainId}`)
				expect((unstored.body as CredentialBody).custody).toBe("storing")
				const listed = (yield* call("GET", path)).body as {
					readonly data: ReadonlyArray<CredentialBody>
				}
				expect(listed.data.filter((item) => item.custody === "storing")).toHaveLength(2)
				expect((yield* call("GET", `/v1/vaults/${vault.id}`)).body).toMatchObject({
					custody: { storing: 2, held: 1, erasing: 0 },
				})

				const swapped = yield* call("POST", path, { auth: { ...body.auth, token: ROTATED } }, key)
				expect(swapped.status).toBe(409)
				const moved = yield* call(
					"POST",
					path,
					{
						auth: {
							...body.auth,
							scope: { match: "exact", targets: ["https://mcp.d.example/mcp"] },
						},
					},
					key,
				)
				expect(moved.status).toBe(409)
				const retried = yield* call("POST", path, body, key)
				expect(retried.status).toBe(201)
				const retriedId = (retried.body as CredentialBody).id
				expect((retried.body as CredentialBody).custody).toBe("held")
				expect(vaults.secretOf(retriedId)).toBe(TOKEN)
				expect(yield* vaults.credentialUsable(retriedId)).toBe(true)
				const updated = yield* call("POST", `${path}/${plainId}`, {
					token: ROTATED,
				})
				expect(updated.status).toBe(200)
				expect((updated.body as CredentialBody).custody).toBe("held")
				expect(vaults.secretOf(plainId)).toBe(ROTATED)
				expect(yield* vaults.credentialUsable(plainId)).toBe(true)
				expect((yield* call("GET", `/v1/vaults/${vault.id}`)).body).toMatchObject({
					custody: { storing: 0, held: 3, erasing: 0 },
				})
			}),
		)
		expect(logs.map(String).join("\n")).toContain("Credential secret not put")
		expect(`${logs.map(String).join("\n")}\n${transcript.join("\n")}`).not.toContain(ROTATED)
	})

	it("never puts a secret in a response, stored state, or a log", async () => {
		const { run, logs, transcript } = world()
		const recorded = await run(({ call }) =>
			Effect.gen(function* () {
				const tenants = yield* TenantClient
				const vault = yield* createVault(call)
				const credential = (yield* createCredential(call, vault.id)).body as CredentialBody
				const path = `/v1/vaults/${vault.id}/credentials/${credential.id}`
				yield* call("POST", path, { token: ROTATED })
				yield* call("GET", path)
				yield* call("GET", `/v1/vaults/${vault.id}/credentials`)
				yield* createCredential(call, vault.id)
				yield* call("POST", `${path}/archive`)
				yield* call("DELETE", `/v1/vaults/${vault.id}`)

				const storedVault = yield* tenants.getVaultById(vault.id)
				const storedCredential = yield* tenants.getCredentialByVaultId(vault.id, credential.id)
				expect(storedVault).toMatchObject({ status: "deleted", sealed: true })
				expect(storedCredential).toMatchObject({ status: "deleted", custody: "erased" })
				return JSON.stringify([storedVault, storedCredential])
			}),
		)
		const everything = [recorded, ...transcript, ...logs.map(String)].join("\n")
		expect(everything).not.toContain(TOKEN)
		expect(everything).not.toContain(ROTATED)
	})

	it("holds what it is given and nothing more: the first create, a rotation over it, none after an erase", async () => {
		const { run, vaults } = world()
		await run(() =>
			Effect.gen(function* () {
				const secrets = yield* CredentialSecrets
				const vault_id = VaultId.make("vlt_custody")
				const put = (
					credential_id: CredentialId,
					token: string,
					mode: "create" | "replace" = "create",
				) =>
					secrets.put({
						vault_id,
						credential_id,
						secret: Redacted.make(token),
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: [GITHUB] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
						mode,
					})

				const retried = CredentialId.make("vcrd_retried")
				expect(yield* put(retried, TOKEN)).toEqual({ refused: null })
				expect(yield* put(retried, ROTATED)).toEqual({ refused: null })
				expect(vaults.secretOf(retried)).toBe(TOKEN)
				expect(yield* put(retried, ROTATED, "replace")).toEqual({ refused: null })
				expect(vaults.secretOf(retried)).toBe(ROTATED)
				expect(yield* put(retried, TOKEN)).toEqual({ refused: null })
				expect(vaults.secretOf(retried)).toBe(ROTATED)
				expect(vaults.storedWith(retried)).not.toContain(TOKEN)

				const late = CredentialId.make("vcrd_late")
				expect(vaults.secretOf(late)).toBeNull()
				expect(yield* put(late, ROTATED, "replace")).toEqual({ refused: null })
				expect(yield* put(late, TOKEN)).toEqual({ refused: null })
				expect(vaults.secretOf(late)).toBe(ROTATED)
				expect(vaults.targetOf(late)).toBe(GITHUB)

				yield* secrets.erase({ vault_id, credential_id: retried })
				yield* secrets.erase({ vault_id, credential_id: retried })
				expect(yield* put(retried, ROTATED, "replace")).toEqual({ refused: "erased" })
				expect(yield* put(retried, TOKEN)).toEqual({ refused: "erased" })
				expect(vaults.secretOf(retried)).toBeNull()
				expect(vaults.secretOf(late)).toBe(ROTATED)

				yield* secrets.seal({ vault_id })
				yield* secrets.seal({ vault_id })
				expect(yield* put(late, TOKEN, "replace")).toEqual({ refused: "erased" })
				expect(vaults.secretOf(late)).toBeNull()
				expect(vaults.rowsOf(late)).toMatchObject(SEALED)
			}),
		)
	})
})
