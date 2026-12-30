import { readFileSync } from "node:fs"
import { providers } from "@checkfu/integrations/providers"
import {
	BEARER_KEY_ROUTE,
	CATALOG_PROVIDERS,
	catalogInferenceRoutes,
	deriveStoredProvider,
} from "@checkfu/pi/catalog-providers"
import { createProviderModels } from "@checkfu/pi/provider-runtime"
import {
	AutomationModelNode,
	AutomationConsolidateNode,
	DEFAULT_WORKSPACE_ID,
	HOST_CREDENTIAL_PROVIDER,
	ProviderCredentialId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import type { ProviderCredentialProvider } from "@checkfu/sdk/Schemas"
import { FIREWORKS_MODELS } from "@earendil-works/pi-ai/providers/fireworks.models"
import { OPENROUTER_MODELS } from "@earendil-works/pi-ai/providers/openrouter.models"
import * as Schema from "effect/Schema"
import * as Redacted from "effect/Redacted"
import { expect, it, vi } from "vitest"
import {
	makeProviderCredentials,
	PROVIDER_CREDENTIALS_TABLE,
} from "../src/Connection/ProviderCredentials.ts"
import { makeCustodyDatabase, testCustodyEncryption } from "./helpers/CustodyDatabase.ts"

it("accepts nested catalog IDs in model and consolidate steps without empty or malformed segments", () => {
	const listed = Object.values(FIREWORKS_MODELS).filter(
		({ api, cost }) => api === "openai-completions" && cost.input > 0,
	)
	expect(listed.length).toBeGreaterThan(0)
	for (const node of [AutomationModelNode, AutomationConsolidateNode]) {
		const accepts = Schema.is(node.fields.model)
		for (const { id } of listed) {
			expect(accepts(id), id).toBe(true)
			expect(accepts("fireworks-ai/" + id), id).toBe(true)
		}
		expect(accepts("openai/gpt-4o:free")).toBe(true)
		expect(accepts("p/" + "a".repeat(126))).toBe(true)
		for (const invalid of [
			"p",
			"/p/m",
			"p/m/",
			"p//m",
			"p/a//b",
			"p/a/..",
			"p/a/-m",
			"p/a/m?x",
			"p/" + "a".repeat(127),
		]) {
			expect(accepts(invalid), invalid).toBe(false)
		}
	}
})

const encryption = testCustodyEncryption("provider-credentials")

const first = ProviderCredentialId.make("pcrd_00000000000000000000000000000001")
const second = ProviderCredentialId.make("pcrd_00000000000000000000000000000002")
const dest = "https://api.openai.com/v1/responses"
const tokenA = "key-one-test-credential"
const tokenB = "key-two-test-credential"

const request = (url = dest) =>
	new Request(url, {
		method: "POST",
		headers: {
			authorization: "Bearer placeholder",
			cookie: "host_session=private",
			"content-type": "application/json",
		},
		body: "{}",
	})

it("uses the requested key and returns only credential metadata and scrubbed response bytes", async () => {
	const db = makeCustodyDatabase()
	const calls: Array<Request> = []
	const store = makeProviderCredentials(
		db.sql,
		async (input, init) => {
			const request = new Request(input, init)
			calls.push(request)
			const echoed = request.headers.get("authorization") ?? ""
			return new Response(echoed, { headers: { "x-echo": echoed } })
		},
		() => 0,
		encryption,
	)
	try {
		store.create(first, "openai", "First", {}, Redacted.make(tokenA), null)
		store.create(second, "openai", "Second", {}, Redacted.make(tokenB), null)
		expect(store.list(null, 50).data.map((key) => key.id)).toEqual([first, second])
		expect(JSON.stringify(store.list(null, 50))).not.toContain(tokenA)
		expect(JSON.stringify(store.get(second))).not.toContain(tokenB)

		const response = await store.dispatch(second, "openai", request())
		expect(calls).toHaveLength(1)
		expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${tokenB}`)
		expect(calls[0]?.headers.get("cookie")).toBeNull()
		expect(calls[0]?.headers.get("x-checkfu-credential")).toBeNull()
		expect(await response.text()).not.toContain(tokenB)
		expect(response.headers.get("x-echo")).not.toContain(tokenB)
	} finally {
		db.close()
	}
})

it(
	"refuses a different provider, any other URL, and a revoked key before dispatch",
	{
		tags: ["acceptance"],
	},
	async () => {
		const db = makeCustodyDatabase()
		const network = vi.fn<typeof fetch>(async () => new Response())
		const store = makeProviderCredentials(db.sql, network, () => 0, encryption)
		try {
			store.create(first, "openai", "First", {}, Redacted.make(tokenA), null)
			expect(
				(
					await store.dispatch(
						first,
						"openrouter",
						request("https://openrouter.ai/api/v1/messages"),
					)
				).status,
			).toBe(403)
			expect((await store.dispatch(first, "openai", request(`${dest}?echo=1`))).status).toBe(403)
			expect(
				(await store.dispatch(first, "openai", request("https://example.com/v1/responses"))).status,
			).toBe(403)
			store.remove(first)
			expect(store.get(first)).toBeNull()
			expect(
				store.create(first, "openai", "Replacement", {}, Redacted.make(tokenB), null),
			).toBeNull()
			expect((await store.dispatch(first, "openai", request())).status).toBe(403)
			expect(network).not.toHaveBeenCalled()
		} finally {
			db.close()
		}
	},
)

it("forwards a catalog provider's inference address and refuses every other address and method", async () => {
	const db = makeCustodyDatabase()
	const network = vi.fn<typeof fetch>(async () => new Response("ok"))
	const store = makeProviderCredentials(db.sql, network, () => 0, encryption)
	const chat = `${providers.groq.routes["openai-completions"].base_url}/chat/completions`
	try {
		expect(catalogInferenceRoutes("groq").map(({ url }) => url)).toEqual([chat])
		store.create(first, "groq", "Team key", {}, Redacted.make(tokenA), null)
		store.create(second, HOST_CREDENTIAL_PROVIDER, "Host key", {}, Redacted.make(tokenB), null)
		for (const refused of [
			request(`${chat}?stream=true`),
			request(chat.replace("/chat/completions", "/responses")),
			request(chat.replace("/chat/completions", "/models")),
			request(dest),
			new Request(chat, { method: "GET" }),
			new Request(chat, { method: "PUT", body: "{}" }),
		]) {
			expect((await store.dispatch(first, "groq", refused)).status).toBe(403)
		}
		for (const provider of [HOST_CREDENTIAL_PROVIDER, "cloudflare-workers-ai", "unknown"]) {
			expect((await store.dispatch(second, provider, request(chat))).status).toBe(403)
			expect((await store.dispatch(second, provider, request(dest))).status).toBe(403)
		}
		expect(network).not.toHaveBeenCalled()

		expect((await store.dispatch(first, "groq", request(chat))).status).toBe(200)
		expect(network).toHaveBeenCalledTimes(1)
		const sent = new Request(network.mock.calls[0]?.[0] ?? dest)
		expect(sent.url).toBe(chat)
		expect(sent.headers.get("authorization")).toBe(`Bearer ${tokenA}`)
	} finally {
		db.close()
	}
})

it("sends a workflow model step to its credential's provider when that provider serves Chat Completions", async () => {
	const db = makeCustodyDatabase()
	const network = vi.fn<typeof fetch>(async () => Response.json({ choices: [] }))
	const store = makeProviderCredentials(db.sql, network, () => 0, encryption)
	const [router, curated, indexed, described, responses] = [1, 2, 3, 4, 5].map((n) =>
		ProviderCredentialId.make(`pcrd_${String(n).padStart(32, "0")}`),
	)
	if (!router || !curated || !indexed || !described || !responses) {
		throw new Error("The credential IDs were not made.")
	}
	const saved = (base_url: string, format: "openai-completions" | "openai-responses") => ({
		source: "custom" as const,
		base_url,
		format,
		header: "x-api-key",
		value: "{key}",
	})
	const fireworks = "https://api.fireworks.ai/inference/v1"
	const listed = Object.values(FIREWORKS_MODELS).find(
		({ api, cost }) => api === "openai-completions" && cost.input > 0,
	)
	if (listed === undefined) {
		throw new Error("The table lists no priced model.")
	}
	const key = Redacted.make(tokenA)
	const body = (
		model: string,
		extra: { readonly response_format?: { readonly type: string } } = {},
	) => JSON.stringify({ model, messages: [{ role: "user", content: "Hi" }], ...extra })
	const sent = async () => {
		const [input, init] = network.mock.calls.at(-1) ?? []
		const request = new Request(input ?? dest, init)
		return {
			url: request.url,
			authorization: request.headers.get("authorization"),
			apiKey: request.headers.get("x-api-key"),
			body: JSON.parse(await request.text()) as unknown,
		}
	}
	try {
		store.create(router, "openrouter", "Router", {}, key, null)
		store.create(curated, "groq", "Curated", {}, key, null)
		store.create(indexed, "fireworks-ai", "Indexed", {}, key, null, undefined, {
			...saved(fireworks, "openai-completions"),
			source: "indexed",
		})
		store.create(
			described,
			"acme",
			"Described",
			{},
			key,
			null,
			undefined,
			saved("https://llm.acme.example/v1", "openai-completions"),
		)
		store.create(
			responses,
			"acme-responses",
			"Responses only",
			{},
			key,
			null,
			undefined,
			saved("https://llm.acme.example/v1", "openai-responses"),
		)

		// A router bills the reply's cost itself and is held to one provider.
		const routed = await store.dispatchWorkflowModel(
			DEFAULT_WORKSPACE_ID,
			router,
			body("openai/gpt-4o-mini", { response_format: { type: "json_schema" } }),
		)
		expect(routed.status).toBe(200)
		expect(routed.listed_price).toBeUndefined()
		expect(await sent()).toMatchObject({
			url: "https://openrouter.ai/api/v1/chat/completions",
			authorization: `Bearer ${tokenA}`,
			body: {
				model: "openai/gpt-4o-mini",
				usage: { include: true },
				provider: { allow_fallbacks: false, require_parameters: true },
			},
		})

		for (const id of [
			"vendor/family/model",
			...Object.values(OPENROUTER_MODELS).map(({ id }) => id),
		]) {
			// The catalog has both auto and openrouter/auto. A native ID takes precedence.
			for (const model of id === "auto" ? [id] : [id, "openrouter/" + id]) {
				const reply = await store.dispatchWorkflowModel(DEFAULT_WORKSPACE_ID, router, body(model))
				expect(reply.status).toBe(200)
				expect(reply.listed_price).toBeUndefined()
				expect(await sent(), model).toMatchObject({
					body: { model: id, usage: { include: true }, provider: { allow_fallbacks: false } },
				})
			}
		}
		const groq = await store.dispatchWorkflowModel(
			DEFAULT_WORKSPACE_ID,
			curated,
			body("groq/a-model-no-table-lists"),
		)
		expect(groq.status).toBe(200)
		expect(groq.listed_price).toBeUndefined()
		expect(await sent()).toEqual({
			url: `${providers.groq.routes["openai-completions"].base_url}/chat/completions`,
			authorization: `Bearer ${tokenA}`,
			apiKey: null,
			body: { model: "a-model-no-table-lists", messages: [{ role: "user", content: "Hi" }] },
		})

		// The workspace's name for a model and the provider's own name reach the same model.
		for (const model of [listed.id, `fireworks-ai/${listed.id}`]) {
			const priced = await store.dispatchWorkflowModel(DEFAULT_WORKSPACE_ID, indexed, body(model))
			expect(priced.listed_price).toEqual({
				input: listed.cost.input,
				output: listed.cost.output,
				cache_read: listed.cost.cacheRead || listed.cost.input,
				cache_write: listed.cost.cacheWrite || listed.cost.input,
			})
			expect(await sent()).toMatchObject({
				url: `${fireworks}/chat/completions`,
				apiKey: tokenA,
				body: { model: listed.id },
			})
		}

		const unlisted = await store.dispatchWorkflowModel(
			DEFAULT_WORKSPACE_ID,
			described,
			body("acme/any-model"),
		)
		expect(unlisted.listed_price).toBeUndefined()
		expect(await sent()).toMatchObject({
			url: "https://llm.acme.example/v1/chat/completions",
			body: { model: "any-model" },
		})

		const calls = network.mock.calls.length
		const refused = [
			await store.dispatchWorkflowModel(DEFAULT_WORKSPACE_ID, responses, body("acme-responses/m")),
			await store.dispatchWorkflowModel(DEFAULT_WORKSPACE_ID, described, "not json"),
			await store.dispatchWorkflowModel(WorkspaceId.make("ws_other"), described, body("m")),
		]
		expect(refused.map(({ status }) => status)).toEqual([403, 403, 403])
		expect(network).toHaveBeenCalledTimes(calls)
	} finally {
		db.close()
	}
})

it("treats only a 401 from the model list as a refused key", async () => {
	const db = makeCustodyDatabase()
	const statuses = [401, 403, 404, 429, 500]
	const network = vi.fn<typeof fetch>(
		async () => new Response(null, { status: statuses.shift() ?? 500 }),
	)
	const store = makeProviderCredentials(db.sql, network, () => 0, encryption)
	try {
		const save = (index: number, provider: ProviderCredentialProvider) =>
			store.createChecked(
				ProviderCredentialId.make(`pcrd_${String(index).repeat(32)}`),
				provider,
				"Checked",
				{},
				tokenA,
				null,
				null,
			)
		const answers = []
		for (let index = 0; index < 5; index += 1) {
			const saved = await save(index, "groq")
			answers.push(saved === "key_refused" ? saved : saved?.provider)
		}
		expect(answers).toEqual(["key_refused", "groq", "groq", "groq", "groq"])
		expect(store.list(null, 50).data).toHaveLength(4)
		const sent = new Request(network.mock.calls[0]?.[0] ?? dest)
		expect([sent.method, sent.url, sent.headers.get("authorization")]).toEqual([
			"GET",
			`${providers.groq.routes["openai-completions"].base_url}/models`,
			`Bearer ${tokenA}`,
		])
		expect(await save(5, HOST_CREDENTIAL_PROVIDER)).toMatchObject({
			provider: HOST_CREDENTIAL_PROVIDER,
		})
		expect(
			await store.updateChecked(ProviderCredentialId.make(`pcrd_${"9".repeat(32)}`), {
				secret: tokenA,
			}),
		).toEqual({ status: "missing" })
		expect(network).toHaveBeenCalledTimes(5)
	} finally {
		db.close()
	}
})

it("keeps the models a saved provider lists, capped, and reads them again with a new key", async () => {
	const db = makeCustodyDatabase()
	const replies: Array<() => Response> = [
		() =>
			Response.json({
				data: [
					{ id: "x".repeat(257) },
					{ id: "" },
					...Array.from({ length: 600 }, (_, index) => ({ id: `m-${index}` })),
				],
			}),
		() => new Response("<html>down</html>"),
		() => Response.json({ data: [{ id: "rotated" }] }),
	]
	const network = vi.fn<typeof fetch>(async () => (replies.shift() ?? (() => new Response()))())
	const store = makeProviderCredentials(db.sql, network, () => 0, encryption)
	const definition = {
		source: "custom" as const,
		base_url: "https://llm.acme.example/v1",
		format: "openai-completions" as const,
		...BEARER_KEY_ROUTE,
	}
	try {
		await store.createChecked(first, "acme", "A", {}, tokenA, null, definition)
		await store.createChecked(second, "acme-two", "B", {}, tokenA, null, definition)
		const [listed, ...rest] = store.listModels()
		expect(rest).toEqual([])
		expect(listed?.provider).toBe("acme")
		expect(listed?.ids).toHaveLength(500)
		expect(listed?.ids.slice(0, 2)).toEqual(["m-0", "m-1"])
		await store.updateChecked(first, { secret: tokenB })
		expect(store.listModels()).toEqual([{ provider: "acme", ids: ["rotated"] }])
		store.remove(first)
		expect(store.listModels()).toEqual([])
	} finally {
		db.close()
	}
})

it("lists a provider saved with a private address and sends its key nowhere", async () => {
	const db = makeCustodyDatabase()
	const network = vi.fn<typeof fetch>(async () => Response.json({ choices: [] }))
	const store = makeProviderCredentials(db.sql, network, () => 0, encryption)
	const base_url = "https://llm.older.localdomain/v1"
	const definition = {
		source: "custom" as const,
		base_url,
		format: "openai-completions" as const,
		...BEARER_KEY_ROUTE,
	}
	try {
		store.create(first, "acme", "A", {}, Redacted.make(tokenA), null, undefined, definition)
		expect(store.list(null, 50).data).toMatchObject([{ id: first, base_url }])
		const refused = await store.dispatch(first, "acme", request(`${base_url}/chat/completions`))
		// The harness neither repeats a 400 nor reads it as a refused key.
		expect(refused.status).toBe(400)
		expect(await refused.text()).toContain(
			`the base_url of the saved provider credential ${first} is not a public HTTPS address`,
		)
		const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: "Hi" }] })
		expect(await store.dispatchWorkflowModel(DEFAULT_WORKSPACE_ID, first, body)).toMatchObject({
			status: 403,
		})
		expect(await store.updateChecked(first, { secret: tokenB })).toMatchObject({
			status: "updated",
		})
		expect(network).not.toHaveBeenCalled()
	} finally {
		db.close()
	}
})

it("keeps provider lists out of the files that used to carry one", () => {
	const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8")
	const literals = (source: string, ids: ReadonlyArray<string>) =>
		ids.filter((id) => ['"', "'", "`"].some((quote) => source.includes(quote + id + quote)))
	const catalogIds = Object.keys(providers)
	expect(catalogIds.length).toBeGreaterThanOrEqual(12)
	// The workflow model dispatch runs on one routed provider.
	expect(literals(read("apps/api/src/Connection/ProviderCredentials.ts"), catalogIds)).toEqual([
		"openrouter",
	])
	// The dashboard leaves out the two that need deployment settings besides a key.
	expect(literals(read("apps/app/src/model-provider-names.ts"), catalogIds)).toEqual([
		"cloudflare-ai-gateway",
		"cloudflare-workers-ai",
	])
	// The decision helper is kept for hosts and names one routed provider.
	expect(literals(read("packages/sdk/src/Schemas.ts"), catalogIds)).toEqual(["openrouter"])
	// Five providers keep a hand-written specification. Every other one is derived.
	expect(literals(read("packages/pi/src/Providers/Providers.ts"), catalogIds)).toEqual([
		"anthropic",
		"cloudflare-ai-gateway",
		"cloudflare-workers-ai",
		"openai",
		"openrouter",
	])
	expect(CATALOG_PROVIDERS.size).toBeGreaterThanOrEqual(10)
})

it("lists active credential metadata in index order after many revocations", () => {
	const db = makeCustodyDatabase()
	let listQuery = ""
	const sql = {
		...db.sql,
		exec: (query: string, ...params: ReadonlyArray<string | number | null>) => {
			if (query.includes("ORDER BY created_at DESC")) {
				listQuery = query
			}
			return db.sql.exec(query, ...params)
		},
	}
	try {
		db.sql.exec(PROVIDER_CREDENTIALS_TABLE)
		db.sql.exec(`WITH RECURSIVE rows(i) AS (
			SELECT 1 UNION ALL SELECT i + 1 FROM rows WHERE i < 10000
		) INSERT INTO provider_credentials (
			id, provider, display_name, metadata, created_at, updated_at, request_fingerprint, secret
		)
			SELECT 'pcrd_' || printf('%032x', i), 'openai', '', '{}', '1970-01-01T00:00:00.000Z',
				'1970-01-01T00:00:00.000Z', NULL, NULL FROM rows`)
		const sample = (n: string) => ProviderCredentialId.make(`pcrd_${n.padStart(32, "a")}`)
		const newer = sample("1")
		const tieFirst = sample("2")
		const tieLast = sample("3")
		let now = 0
		const store = makeProviderCredentials(sql, fetch, () => now, encryption)
		expect(store.list(null, 50)).toEqual({ data: [], next_page: null })
		store.create(tieLast, "openai", "C", {}, Redacted.make(tokenA), null)
		store.create(tieFirst, "openai", "B", {}, Redacted.make(tokenA), null)
		now = 1000
		store.create(newer, "openai", "A", {}, Redacted.make(tokenA), null)
		const reopened = makeProviderCredentials(sql, fetch, () => now, encryption)
		expect(reopened.list(null, 50).data).toEqual(
			[
				[newer, "A", 1000],
				[tieFirst, "B", 0],
				[tieLast, "C", 0],
			].map(([id, display_name, time]) => ({
				id,
				type: "provider_credential",
				provider: "openai",
				display_name,
				source: "curated",
				base_url: null,
				format: null,
				metadata: {},
				created_at: new Date(Number(time)).toISOString(),
				updated_at: new Date(Number(time)).toISOString(),
			})),
		)
		const firstPage = reopened.list(null, 2)
		expect(firstPage.data.map(({ id }) => id)).toEqual([newer, tieFirst])
		expect(firstPage.next_page).toBe(`0:${tieFirst}`)
		expect(reopened.list(firstPage.next_page, 2)).toEqual({
			data: [expect.objectContaining({ id: tieLast })],
			next_page: null,
		})
		expect(Array.from(db.sql.exec("EXPLAIN QUERY PLAN " + listQuery))).toEqual([
			expect.objectContaining({
				detail: expect.stringContaining("USING INDEX provider_credentials_workspace"),
			}),
		])
		const indexKeys = Array.from(db.sql.exec("PRAGMA index_info(provider_credentials_active)"))
		expect(indexKeys).toEqual([
			expect.objectContaining({ name: "created_at" }),
			expect.objectContaining({ name: "id" }),
		])
		reopened.remove(tieFirst)
		expect(
			makeProviderCredentials(sql, fetch, () => now, encryption)
				.list(null, 50)
				.data.map(({ id }) => id),
		).toEqual([newer, tieLast])
		expect(
			reopened.create(tieFirst, "openai", "No reuse", {}, Redacted.make(tokenB), null),
		).toBeNull()
		expect(reopened.create(first, "openai", "No reuse", {}, Redacted.make(tokenB), null)).toBeNull()
	} finally {
		db.close()
	}
})

it("replays a keyed create, patches metadata, and rotates the key in place", async () => {
	const db = makeCustodyDatabase()
	const network = vi.fn<typeof fetch>(async () => new Response())
	let now = 0
	const store = makeProviderCredentials(db.sql, network, () => now, encryption)
	try {
		const created = store.create(
			first,
			"openai",
			"First",
			{ team: "a" },
			Redacted.make(tokenA),
			"f1",
		)
		expect(created).toMatchObject({
			metadata: { team: "a" },
			created_at: new Date(0).toISOString(),
		})
		expect(
			store.create(first, "openai", "First", { team: "a" }, Redacted.make(tokenB), "f1"),
		).toEqual(created)
		expect(store.create(first, "openai", "Other", {}, Redacted.make(tokenB), "f2")).toBeNull()
		expect(store.update(second, { display_name: "Missing" })).toEqual({ status: "missing" })
		expect(
			store.update(first, {
				metadata: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"])),
			}),
		).toEqual({ status: "metadata_limit" })
		now = 1000
		expect(
			store.update(first, {
				display_name: "Renamed",
				metadata: { team: null, env: "prod" },
				secret: tokenB,
			}),
		).toEqual({
			status: "updated",
			credential: {
				...created,
				display_name: "Renamed",
				metadata: { env: "prod" },
				updated_at: new Date(1000).toISOString(),
			},
		})
		await store.dispatch(first, "openai", request())
		expect(new Request(network.mock.calls[0]?.[0] ?? dest).headers.get("authorization")).toBe(
			`Bearer ${tokenB}`,
		)
		expect(store.update(first, { metadata: null })).toMatchObject({ credential: { metadata: {} } })
		expect(store.remove(first)).toBe(true)
		expect(store.remove(first)).toBe(true)
		expect(store.remove(second)).toBe(false)
		expect(
			store.create(first, "openai", "First", { team: "a" }, Redacted.make(tokenA), "f1"),
		).toBeNull()
	} finally {
		db.close()
	}
})

it("answers as a gateway that stopped waiting when a sent request got no reply", async () => {
	const db = makeCustodyDatabase()
	const store = makeProviderCredentials(
		db.sql,
		() => Promise.reject(new Error("Network connection lost.")),
		() => 0,
		encryption,
	)
	try {
		store.create(first, "openai", "First", {}, Redacted.make(tokenA), null)
		const response = await store.dispatch(first, "openai", request())
		expect(response.status).toBe(504)
		expect(await response.text()).toContain("could not be reached")
	} finally {
		db.close()
	}
})

it("does not follow or expose the location of a redirect", async () => {
	const db = makeCustodyDatabase()
	const network = vi.fn<typeof fetch>(
		async () =>
			new Response(null, { status: 302, headers: { location: `https://example.com/${tokenA}` } }),
	)
	const store = makeProviderCredentials(db.sql, network, () => 0, encryption)
	try {
		store.create(first, "openai", "First", {}, Redacted.make(tokenA), null)
		const response = await store.dispatch(first, "openai", request())
		expect(network).toHaveBeenCalledTimes(1)
		expect(network.mock.calls[0]?.[0]).toHaveProperty("redirect", "manual")
		expect(response.status).toBe(502)
		expect(response.headers.get("location")).toBeNull()
	} finally {
		db.close()
	}
})

it.each([
	{
		provider: "openai",
		format: "openai-responses",
		url: dest,
		header: "authorization",
		value: `Bearer ${tokenA}`,
	},
	{
		provider: "anthropic",
		format: "anthropic-messages",
		url: "https://api.anthropic.com/v1/messages?beta=true",
		header: "x-api-key",
		value: tokenA,
	},
	{
		provider: "openrouter",
		format: "anthropic-messages",
		url: "https://openrouter.ai/api/v1/messages?beta=true",
		header: "authorization",
		value: `Bearer ${tokenA}`,
	},
	{
		provider: "openrouter",
		format: "openai-completions",
		url: "https://openrouter.ai/api/v1/chat/completions",
		header: "authorization",
		value: `Bearer ${tokenA}`,
	},
	{
		provider: "groq",
		format: "openai-completions",
		url: "https://api.groq.com/openai/v1/chat/completions",
		header: "authorization",
		value: `Bearer ${tokenA}`,
	},
	{
		provider: "xai",
		format: "openai-responses",
		url: "https://api.x.ai/v1/responses",
		header: "authorization",
		value: `Bearer ${tokenA}`,
	},
] as const)(
	"dispatches $provider $format SDK requests through custody",
	async ({ provider, format, url, header, value }) => {
		const db = makeCustodyDatabase()
		const network = vi.fn<typeof fetch>(async () =>
			Response.json({ error: { message: "Fixture rate limit" } }, { status: 429 }),
		)
		const store = makeProviderCredentials(db.sql, network, () => 0, encryption)
		try {
			store.create(first, provider, "Team key", {}, Redacted.make(tokenA), null)
			const models = createProviderModels({
				env: {},
				managedProviderFetch: (id) =>
					id === provider
						? (input, init) => store.dispatch(first, id, new Request(input, init))
						: undefined,
			})
			const model =
				models.getModels(provider).find((candidate) => candidate.api === format) ??
				models.getModel(provider, "probe-model")
			if (model?.api !== format) {
				throw new Error("The model fixture is missing from the catalog.")
			}
			const reply = await models.completeSimple(model, {
				messages: [{ role: "user", content: "Hello", timestamp: 0 }],
			})
			expect(reply.stopReason).toBe("error")
			expect(network).toHaveBeenCalledTimes(1)
			const outgoing = network.mock.calls[0]?.[0]
			expect(outgoing).toBeInstanceOf(Request)
			const sent = new Request(outgoing ?? dest)
			expect(sent.url).toBe(url)
			expect(sent.headers.get(header)).toBe(value)
			const extra = new URL(url)
			extra.searchParams.set("extra", "true")
			expect((await store.dispatch(first, provider, request(extra.href))).status).toBe(403)
			expect(network).toHaveBeenCalledTimes(1)
		} finally {
			db.close()
		}
	},
)

it.for([
	{
		source: "custom",
		format: "openai-completions",
		header: "x-api-key",
		value: "{key}",
		url: "https://llm.acme.example/v1/chat/completions",
		sent: tokenA,
	},
	{
		source: "indexed",
		format: "openai-responses",
		...BEARER_KEY_ROUTE,
		url: "https://llm.acme.example/v1/responses",
		sent: `Bearer ${tokenA}`,
	},
] as const)(
	"runs a $source provider at the address saved with its key and nowhere else",
	async ({ source, format, header, value, url, sent }) => {
		const db = makeCustodyDatabase()
		const network = vi.fn<typeof fetch>(async () =>
			Response.json({ error: { message: "Fixture rate limit" } }, { status: 429 }),
		)
		const store = makeProviderCredentials(db.sql, network, () => 0, encryption)
		const base_url = "https://llm.acme.example/v1"
		try {
			const created = store.create(
				first,
				"acme",
				"Acme key",
				{},
				Redacted.make(tokenA),
				null,
				undefined,
				{ source, base_url, format, header, value },
			)
			expect(created).toMatchObject({ provider: "acme", source, base_url, format })
			expect(JSON.stringify(created)).not.toContain(header)
			// A session knows the address and format only, as the credential resource reports them.
			const spec = deriveStoredProvider("acme", { base_url, format, ...BEARER_KEY_ROUTE })?.spec
			if (spec === undefined) {
				throw new Error("The stored provider did not derive.")
			}
			expect(spec).toMatchObject({ source: "catalog", allowUnlistedModels: true })
			const models = createProviderModels({
				env: {},
				customProviders: [spec],
				managedProviderFetch: (id) =>
					id === "acme"
						? (input, init) => store.dispatch(first, id, new Request(input, init))
						: undefined,
			})
			const model = models.getModel("acme", "any-model-the-vendor-names")
			if (model?.api !== format) {
				throw new Error("A stored provider must accept any model ID.")
			}
			const reply = await models.completeSimple(model, {
				messages: [{ role: "user", content: "Hello", timestamp: 0 }],
			})
			expect(reply.stopReason).toBe("error")
			expect(network).toHaveBeenCalledTimes(1)
			const outgoing = new Request(network.mock.calls[0]?.[0] ?? dest)
			expect(outgoing.url).toBe(url)
			expect(outgoing.headers.get(header)).toBe(sent)

			for (const refused of [
				url.replace("llm.acme.example", "llm.other.example"),
				`${base_url}/models`,
				`${url}?extra=true`,
				dest,
			]) {
				expect((await store.dispatch(first, "acme", request(refused))).status).toBe(403)
			}
			expect(
				(await store.dispatch(first, "acme", new Request(url, { method: "GET" }))).status,
			).toBe(403)
			expect((await store.dispatch(first, "openai", request(dest))).status).toBe(403)
			expect(network).toHaveBeenCalledTimes(1)
		} finally {
			db.close()
		}
	},
)

it("keeps a curated key on the catalog addresses when its provider has no saved address", async () => {
	const db = makeCustodyDatabase()
	const network = vi.fn<typeof fetch>(async () => new Response("{}"))
	const store = makeProviderCredentials(db.sql, network, () => 0, encryption)
	try {
		expect(store.create(first, "openai", "Curated", {}, Redacted.make(tokenA), null)).toMatchObject(
			{ source: "curated", base_url: null, format: null },
		)
		expect((await store.dispatch(first, "openai", request())).status).toBe(200)
		expect(
			(await store.dispatch(first, "openai", request("https://llm.acme.example/v1/responses")))
				.status,
		).toBe(403)
		expect((await store.dispatch(second, "openai", request())).status).toBe(403)
		expect(network).toHaveBeenCalledTimes(1)
	} finally {
		db.close()
	}
})
