import { readFileSync } from "node:fs"
import { actionDocument, apiSetup, openApi } from "@checkfu/integrations/api"
import { catalog } from "@checkfu/integrations/catalog"
import { indexedConnectors } from "@checkfu/integrations/index"
import { MAX_VAULT_CREDENTIALS } from "@checkfu/domain/Vault"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { vi } from "vitest"
import {
	catalogCredentialCheckable,
	checkCatalogCredential,
} from "../src/Connection/CatalogCredential.ts"
import { makeMachineFetch } from "../src/Connection/MachineFetch.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { CatalogCredentialNetwork } from "../src/Http/VaultsHandlers.ts"
import { CREDENTIAL_HEADER } from "../src/Workspace/MachineCredentials.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

const TOKEN = "catalog_SECRET_do_not_leak_4f9a"
const WRONG = "catalog_WRONG_do_not_leak_77c1"

interface Summary {
	readonly id: string
	readonly type: string
	readonly name: string
	readonly domain: string | null
	readonly kinds: ReadonlyArray<string>
	readonly tier: "curated" | "indexed"
	readonly categories: ReadonlyArray<string>
}
interface Page {
	readonly data: ReadonlyArray<Summary>
	readonly next_page: string | null
}
interface CatalogAuthFields {
	readonly service?: string
	readonly credential?: string
	readonly settings?: Readonly<Record<string, string>>
	readonly scope?: { readonly match: "prefix"; readonly targets: ReadonlyArray<string> }
}
interface Credential {
	readonly id: string
	readonly auth: unknown
	readonly display_name: string | null
}

const stripe = vi.fn<typeof fetch>(async (input) => {
	const request = new Request(input)
	return request.headers.get("authorization") === "Bearer " + TOKEN
		? Response.json({ object: "account", id: "acct_fixture" })
		: Response.json({ error: { message: "Invalid API key " + WRONG } }, { status: 401 })
})

const world = (network: typeof fetch = stripe) => {
	const vaults = makeVaultsTestLayer()
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "unused", 1, 1),
		{ vaults: vaults.layer },
	)
	const transcript: Array<string> = []
	const run = async <A, E>(
		body: (
			call: (
				method: string,
				path: string,
				payload?: unknown,
				headers?: Record<string, string>,
			) => Effect.Effect<{ readonly status: number; readonly body: unknown }>,
		) => Effect.Effect<A, E>,
	): Promise<A> => {
		try {
			return await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(CatalogCredentialNetwork, network),
					)
					return yield* body((method, path, payload, headers = AUTH_HEADERS) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								headers,
								...(payload === undefined ? {} : { body: payload }),
							})
							const text = yield* Effect.promise(() => res.text())
							transcript.push(text, JSON.stringify([...res.headers]))
							return { status: res.status, body: text.length === 0 ? null : JSON.parse(text) }
						}),
					)
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	}
	return { vaults, transcript, run }
}

const curatedIds = new Set(catalog.map(({ id }) => id))
const expectedIndexed = indexedConnectors.filter(
	({ id, status }) => status === "active" && !curatedIds.has(id),
)

describe("Catalog", () => {
	it("lists curated entries before indexed ones by name, a page at a time, with no gaps or duplicates", async () => {
		await world().run((call) =>
			Effect.gen(function* () {
				expect((yield* call("GET", "/v1/catalog_entries", undefined, {})).status).toBe(401)
				const all: Array<Summary> = []
				let path = "/v1/catalog_entries?limit=100"
				for (;;) {
					const res = yield* call("GET", path)
					expect(res.status).toBe(200)
					const page = res.body as Page
					expect(page.data.length).toBeLessThanOrEqual(100)
					all.push(...page.data)
					if (page.next_page === null) {
						break
					}
					path = "/v1/catalog_entries?limit=100&page=" + page.next_page
				}
				expect(new Set(all.map(({ id }) => id)).size).toBe(all.length)
				const curated = all.filter(({ tier }) => tier === "curated")
				const indexed = all.filter(({ tier }) => tier === "indexed")
				expect(all).toEqual([...curated, ...indexed])
				expect(indexed.map(({ id }) => id).toSorted()).toEqual(
					expectedIndexed.map(({ id }) => id).toSorted(),
				)
				expect(
					indexed.every(({ id, kinds }) => !curatedIds.has(id) && kinds.join() === "mcp"),
				).toBe(true)
				expect(curated.length).toBeGreaterThan(400)
				expect(curated.every(({ id, kinds }) => curatedIds.has(id) && kinds.length > 0)).toBe(true)
				for (const tier of [curated, indexed]) {
					const keys = tier.map(({ name, id }) => [name.toLowerCase(), id] as const)
					expect(
						keys.every(([name, id], index) => {
							const before = keys[index - 1]
							return (
								before === undefined || before[0] < name || (before[0] === name && before[1] < id)
							)
						}),
					).toBe(true)
				}
				const first = (yield* call("GET", "/v1/catalog_entries")).body as Page
				expect(first.data).toEqual(all.slice(0, 50))
				expect(Object.keys(first.data[0] ?? {}).toSorted()).toEqual(
					["categories", "domain", "id", "kinds", "name", "tier", "type"].toSorted(),
				)
				expect(first.data[0]?.type).toBe("catalog_entry")
			}),
		)
	})

	it("filters by text, kind and tier, and refuses limits and page tokens it did not issue", async () => {
		await world().run((call) =>
			Effect.gen(function* () {
				const list = (query: string) =>
					Effect.map(call("GET", "/v1/catalog_entries?" + query), (res) => {
						expect(res.status).toBe(200)
						return res.body as Page
					})
				const byText = yield* list("query=STRIPE&tier=curated")
				expect(byText.data.map(({ id }) => id)).toContain("stripe")
				expect(
					byText.data.every(({ id, name, domain }) =>
						[id, name, domain ?? ""].some((value) => value.toLowerCase().includes("stripe")),
					),
				).toBe(true)
				const byDomain = yield* list("query=stripe.com&kind=api")
				expect(byDomain.data.map(({ id }) => id)).toEqual(["stripe"])
				for (const kind of ["api", "mcp", "provider", "channel"]) {
					const page = yield* list(`kind=${kind}&limit=100`)
					expect(page.data.length).toBeGreaterThan(0)
					expect(page.data.every(({ kinds }) => kinds.includes(kind))).toBe(true)
				}
				expect((yield* list("kind=provider&tier=indexed")).data).toEqual([])
				expect((yield* list("tier=indexed&limit=3")).data.map(({ tier }) => tier)).toEqual([
					"indexed",
					"indexed",
					"indexed",
				])
				expect((yield* list("kind=provider&limit=1")).data).toHaveLength(1)
				const head = yield* list("kind=provider&limit=5")
				expect(head.next_page).toBeTypeOf("string")
				const tail = yield* list(`kind=provider&limit=5&page=${head.next_page}`)
				expect(tail.data.map(({ id }) => id)).not.toEqual(head.data.map(({ id }) => id))
				for (const refused of [
					`kind=api&limit=5&page=${head.next_page}`,
					"page=bm90LWEtY3Vyc29y",
					"limit=0",
					"limit=101",
					"kind=trigger",
					"tier=other",
					"query=" + "a".repeat(101),
				]) {
					expect((yield* call("GET", "/v1/catalog_entries?" + refused)).status).toBe(400)
				}
			}),
		)
	})

	it("describes an entry's settings, credentials, MCP server and provider without vendor knowledge", async () => {
		await world().run((call) =>
			Effect.gen(function* () {
				const read = (id: string) => call("GET", "/v1/catalog_entries/" + encodeURIComponent(id))
				expect((yield* call("GET", "/v1/catalog_entries/stripe", undefined, {})).status).toBe(401)
				const service = yield* read("stripe")
				expect(service.status).toBe(200)
				expect(service.body).toMatchObject({
					id: "stripe",
					type: "catalog_entry",
					name: "Stripe",
					domain: "stripe.com",
					tier: "curated",
					kinds: ["api", "mcp"],
					api: {
						settings: [],
						credentials: expect.arrayContaining([
							{ id: "api_key", label: expect.any(String), checkable: true },
						]),
					},
					mcp: {
						url: expect.stringMatching(/^https:\/\//u),
						settings: [],
						authentication: expect.arrayContaining([
							expect.objectContaining({ kind: "oauth", label: expect.any(String) }),
						]),
					},
				})
				expect(service.body).not.toHaveProperty("provider")
				const configured = yield* read("meilisearch")
				expect(configured.body).toMatchObject({
					api: {
						settings: [
							{ id: "host", label: expect.any(String), placeholder: expect.any(String) },
							{ id: "index_uid", label: expect.any(String) },
						],
						credentials: [{ id: "api_key", checkable: true }],
					},
				})
				const provider = yield* read("openrouter")
				expect(provider.body).toMatchObject({
					kinds: ["provider"],
					provider: { formats: expect.arrayContaining(["openai-completions"]), settings: [] },
				})
				expect(provider.body).not.toHaveProperty("api")
				const record = expectedIndexed[0]
				expect(record?.id).toContain("/")
				const indexed = yield* read(record?.id ?? "")
				expect(indexed).toEqual({
					status: 200,
					body: {
						id: record?.id,
						type: "catalog_entry",
						name: record?.name,
						domain: record?.domain,
						kinds: ["mcp"],
						tier: "indexed",
						categories: [],
						mcp: {
							url: record?.url,
							registration: record?.registration,
							checked: record?.checked,
							status: "active",
						},
					},
				})
				expect((yield* read("no-such-service")).status).toBe(404)
				expect((yield* read("nobody.example/absent")).status).toBe(404)
			}),
		)
	})

	it("returns an entry's API as an openapi_toolset an agent accepts: named actions, read actions, or the service's own document", async () => {
		await world().run((call) =>
			Effect.gen(function* () {
				const toolset = (id: string, query = "") =>
					call("GET", `/v1/catalog_entries/${id}/openapi_document${query}`)
				expect(
					(yield* call("GET", "/v1/catalog_entries/github/openapi_document", undefined, {})).status,
				).toBe(401)

				const action = yield* toolset("github", "?action=create_issue")
				expect(action).toEqual({
					status: 200,
					body: {
						type: "openapi_toolset",
						name: "github",
						document: actionDocument("github", {}, { action: "create_issue" }),
					},
				})
				const reads = yield* toolset("stripe")
				expect(reads.body).toEqual({
					type: "openapi_toolset",
					name: "stripe",
					document: actionDocument("stripe"),
				})
				const whole = yield* toolset("github")
				expect(whole).toEqual({
					status: 200,
					body: {
						type: "openapi_toolset",
						name: "github",
						document_url: apiSetup("github")?.documentUrl,
						base_url: "https://api.github.com/",
						include: { operations: ["issues_list_for_repo"] },
					},
				})
				const agent = yield* call("POST", "/v1/agents", {
					name: "Catalog tools",
					model: "gpt-4o-mini",
					tools: [
						{
							...(action.body as object),
							default_config: { permission_policy: { type: "always_allow" } },
						},
						reads.body,
					],
				})
				expect(agent).toMatchObject({
					status: 201,
					body: {
						tools: [
							{
								type: "openapi_toolset",
								name: "github",
								base_url: "https://api.github.com/",
								operations: [{ name: "create_issue", method: "post" }],
							},
							{
								type: "openapi_toolset",
								name: "stripe",
								operations: [{ name: "list_customers" }, { name: "get_customer" }],
							},
						],
					},
				})

				const settings = (values: unknown) =>
					`?settings=${encodeURIComponent(JSON.stringify(values))}`
				const placed = yield* toolset("bamboohr", settings({ subdomain: "acme" }))
				expect(placed.status).toBe(200)
				expect(placed.body).toEqual({
					type: "openapi_toolset",
					name: "bamboohr",
					document: actionDocument("bamboohr", { subdomain: "acme" }),
				})
				expect(JSON.stringify(placed.body)).toContain("acme")
				const site = yield* toolset("confluence", settings({ site: "acme" }))
				expect(site.body).toMatchObject({
					document_url: apiSetup("confluence")?.documentUrl,
					base_url: openApi("confluence", { site: "acme" })?.baseUrl,
				})
				expect((site.body as { readonly base_url: string }).base_url).toContain("acme")

				const indexed = encodeURIComponent(expectedIndexed[0]?.id ?? "")
				for (const [id, query, status, message] of [
					["no-such-service", "", 404, "Catalog entry no-such-service not found."],
					[indexed, "", 400, "has no API in the catalog."],
					["github", "?action=delete_everything", 400, "GitHub has no action delete_everything."],
					["adyen", "?action=get_test_merchant", 400, "has no OpenAPI description."],
					["ably", "", 400, "has no OpenAPI document. Name one of its actions."],
					["github", settings({ subdomain: "acme" }), 400, "GitHub has no setting subdomain."],
					["bamboohr", "", 400, "Missing setting: subdomain"],
					["bamboohr", settings({ subdomain: "acme.example" }), 400, "Invalid setting: subdomain"],
					["confluence", settings({ site: "a/b" }), 400, "Invalid setting: site"],
				] as const) {
					const refused = yield* toolset(id, query)
					expect(refused, `${id}${query}`).toMatchObject({
						status,
						body: { error: { message: expect.stringContaining(message) } },
					})
				}
				for (const malformed of [
					"?settings=subdomain",
					`?settings=${encodeURIComponent('{"subdomain":1}')}`,
					"?action=",
				]) {
					expect((yield* toolset("bamboohr", malformed)).status, malformed).toBe(400)
				}
			}),
		)
	})

	it("projects the library: no handler source names a service", () => {
		const ids = new Set([...curatedIds, ...indexedConnectors.map(({ id }) => id)])
		for (const file of ["../src/Http/CatalogHandlers.ts", "../src/Connection/Catalog.ts"]) {
			const source = readFileSync(new URL(file, import.meta.url), "utf8")
			const literals = [...source.matchAll(/"([^"\n]*)"|'([^'\n]*)'/gu)].map(
				(match) => match[1] ?? match[2] ?? "",
			)
			expect(literals.length).toBeGreaterThan(5)
			expect(literals.filter((literal) => ids.has(literal))).toEqual([])
		}
	})
})

describe("Catalog credentials", () => {
	const body = (token: string, extra: CatalogAuthFields = {}) => ({
		service: "stripe",
		credential: "api_key",
		token,
		...extra,
	})
	const createVault = (call: Parameters<Parameters<ReturnType<typeof world>["run"]>[0]>[0]) =>
		Effect.map(call("POST", "/v1/vaults", { display_name: "Keys" }), (res) => {
			expect(res.status).toBe(201)
			return (res.body as { readonly id: string }).id
		})

	it("checks the token with the service, then stores what a caller would have stored by hand", async () => {
		const { run, vaults, transcript } = world()
		await run((call) =>
			Effect.gen(function* () {
				const derived = yield* Effect.promise(() =>
					checkCatalogCredential(
						{ service: "stripe", credential: "api_key", token: TOKEN },
						stripe,
					),
				)
				if (!derived.ok) {
					return expect.unreachable(derived.message)
				}
				stripe.mockClear()
				const vault = yield* createVault(call)
				const path = `/v1/vaults/${vault}/credentials`
				const check = `/v1/vaults/${vault}/catalog_credentials`
				const key = { ...AUTH_HEADERS, "idempotency-key": "catalog-key-1" }
				const created = yield* call("POST", check, body(TOKEN), key)
				expect(created.status).toBe(201)
				const credential = created.body as Credential
				expect(credential).toMatchObject({
					type: "vault_credential",
					auth: derived.auth,
					display_name: "Stripe (acct_fixture)",
					metadata: {},
				})
				expect(stripe).toHaveBeenCalledTimes(1)
				expect((yield* call("GET", `${path}/${credential.id}`)).body).toEqual(credential)

				const again = yield* call("POST", check, body(TOKEN), key)
				expect(again).toEqual(created)
				const byHand = yield* call(
					"POST",
					path,
					{ auth: { ...derived.auth, token: TOKEN }, display_name: "Stripe (acct_fixture)" },
					key,
				)
				expect(byHand).toEqual(created)
				const swapped = yield* call(
					"POST",
					check,
					{ ...body(TOKEN), display_name: "Another name" },
					key,
				)
				expect(swapped.status).toBe(409)
				expect(swapped.body).toMatchObject({ error: { code: "idempotency_key_reused" } })
				expect(vaults.calls.filter(({ operation }) => operation === "put")).toHaveLength(1)

				const sent: Array<Request> = []
				const outgoing = new Request("https://api.stripe.com/v1/balance")
				outgoing.headers.set(CREDENTIAL_HEADER, credential.id)
				const answer = yield* Effect.promise(() =>
					makeMachineFetch(vaults.custodyOf(vault), async (input) => {
						sent.push(new Request(input))
						return new Response("ok")
					})(outgoing),
				)
				expect(answer.status).toBe(200)
				expect(sent.map((request) => request.headers.get("authorization"))).toEqual([
					"Bearer " + TOKEN,
				])

				const named = yield* call("POST", check, {
					...body(TOKEN),
					display_name: "Billing",
					metadata: { team: "billing" },
				})
				expect(named).toMatchObject({
					status: 201,
					body: { display_name: "Billing", metadata: { team: "billing" } },
				})
				expect(transcript.join("\n")).not.toContain(TOKEN)
			}),
		)
	})

	it("stores nothing for a token the service rejects, an unknown reference, or a credential it cannot check", async () => {
		const { run, vaults, transcript } = world()
		await run((call) =>
			Effect.gen(function* () {
				stripe.mockClear()
				const vault = yield* createVault(call)
				const path = `/v1/vaults/${vault}/credentials`
				const check = `/v1/vaults/${vault}/catalog_credentials`
				const rejected = yield* call("POST", check, body(WRONG))
				expect(rejected).toMatchObject({
					status: 400,
					body: {
						error: {
							code: "credential_refused",
							message: expect.stringContaining("Invalid API key"),
						},
					},
				})
				expect(stripe).toHaveBeenCalledTimes(1)
				stripe.mockRejectedValueOnce(new TypeError("fetch failed"))
				const unreachable = yield* call("POST", check, body(WRONG))
				expect(unreachable).toMatchObject({
					status: 400,
					body: { error: { message: expect.stringContaining("could not be reached") } },
				})
				expect(unreachable.body).not.toHaveProperty("error.code")
				stripe.mockClear()
				const unavailable = "This catalog credential cannot be checked with a single secret."
				const uncheckable = catalog
					.flatMap(({ id }) =>
						(apiSetup(id)?.credentials ?? []).map((option) => ({
							service: id,
							credential: option.id,
						})),
					)
					.find(({ service, credential }) => !catalogCredentialCheckable(service, credential))
				if (uncheckable === undefined) {
					return expect.unreachable("Expected a catalog credential that is not one header secret.")
				}
				expect(
					(yield* call("GET", "/v1/catalog_entries/" + uncheckable.service)).body,
				).toMatchObject({
					api: {
						credentials: expect.arrayContaining([
							expect.objectContaining({ id: uncheckable.credential, checkable: false }),
						]),
					},
				})
				for (const auth of [
					{ service: "no-such-service", credential: "api_key" },
					{ service: "stripe", credential: "no_such_credential" },
					uncheckable,
				]) {
					expect(yield* call("POST", check, body(WRONG, auth))).toMatchObject({
						status: 400,
						body: { error: { message: unavailable } },
					})
				}
				for (const invalid of [
					body(WRONG, { service: "Not/An-Id" }),
					body(WRONG, { settings: { host: "x".repeat(513) } }),
					body("short"),
					body(WRONG, { scope: { match: "prefix", targets: ["https://api.example.com/"] } }),
				]) {
					expect((yield* call("POST", check, invalid)).status).toBe(400)
				}
				const absent = yield* call(
					"POST",
					"/v1/vaults/vault_absent/catalog_credentials",
					body(TOKEN),
				)
				expect(absent.status).toBe(404)
				const asAuth = yield* call("POST", path, { auth: { type: "catalog", ...body(TOKEN) } })
				expect(asAuth.status).toBe(400)
				expect(stripe).not.toHaveBeenCalled()
				expect(vaults.calls).toEqual([])
				expect((yield* call("GET", path)).body).toEqual({ data: [], next_page: null })
				expect(transcript.join("\n")).not.toContain(WRONG)
			}),
		)
	})

	it("counts toward the vault's credential limit like any other credential", async () => {
		const { run } = world()
		await run((call) =>
			Effect.gen(function* () {
				const vault = yield* createVault(call)
				const check = `/v1/vaults/${vault}/catalog_credentials`
				for (let index = 0; index < MAX_VAULT_CREDENTIALS; index++) {
					expect((yield* call("POST", check, body(TOKEN))).status).toBe(201)
				}
				const over = yield* call("POST", check, body(TOKEN))
				expect(over.status).toBe(409)
				expect(JSON.stringify(over.body)).toContain(String(MAX_VAULT_CREDENTIALS))
			}),
		)
	})
})
