import { createProviderModels } from "@checkfu/harnesses/provider-runtime"
import { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import * as Redacted from "effect/Redacted"
import { expect, it, vi } from "vitest"
import {
	makeProviderCredentials,
	PROVIDER_CREDENTIALS_TABLE,
} from "../src/Connection/ProviderCredentials.ts"
import { makeCustodyDatabase } from "./helpers/CustodyDatabase.ts"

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
		const store = makeProviderCredentials(db.sql, network, () => 0)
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
		const store = makeProviderCredentials(sql, fetch, () => now)
		expect(store.list(null, 50)).toEqual({ data: [], next_page: null })
		store.create(tieLast, "openai", "C", {}, Redacted.make(tokenA), null)
		store.create(tieFirst, "openai", "B", {}, Redacted.make(tokenA), null)
		now = 1000
		store.create(newer, "openai", "A", {}, Redacted.make(tokenA), null)
		const reopened = makeProviderCredentials(sql, fetch, () => now)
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
			makeProviderCredentials(sql, fetch, () => now)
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
	const store = makeProviderCredentials(db.sql, network, () => now)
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

it("does not follow or expose the location of a redirect", async () => {
	const db = makeCustodyDatabase()
	const network = vi.fn<typeof fetch>(
		async () =>
			new Response(null, { status: 302, headers: { location: `https://example.com/${tokenA}` } }),
	)
	const store = makeProviderCredentials(db.sql, network, () => 0)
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
] as const)(
	"dispatches $provider $format SDK requests through custody",
	async ({ provider, format, url, header, value }) => {
		const db = makeCustodyDatabase()
		const network = vi.fn<typeof fetch>(async () =>
			Response.json({ error: { message: "Fixture rate limit" } }, { status: 429 }),
		)
		const store = makeProviderCredentials(db.sql, network, () => 0)
		try {
			store.create(first, provider, "Team key", {}, Redacted.make(tokenA), null)
			const models = createProviderModels({
				env: {},
				managedProviderFetch: (id) =>
					id === provider
						? (input, init) => store.dispatch(first, id, new Request(input, init))
						: undefined,
			})
			const model = models.getModels(provider).find((candidate) => candidate.api === format)
			if (model === undefined) {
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
