import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buffer } from "node:stream/consumers"
import { promisify } from "node:util"
import Checkfu, { CheckfuClient, secret } from "@checkfu/sdk"
import { createFetchClient } from "@checkfu/sdk/fetch"
import openapi from "@checkfu/sdk/openapi.json" with { type: "json" }
import provenance from "@checkfu/sdk/provenance.json" with { type: "json" }
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"

const baseUrl = "https://checkfu.example.com"
const apiKey = "fixture-key"
const input = { type: "webhook", automation_id: "aut_fixture" }
const id = "inb_0123456789abcdef01234567"
const notionId = "inb_111111111111111111111111"
const linearId = "inb_222222222222222222222222"
const token = "inb_000000000000000000000000"
const collection = "/v1/inbound_bindings"
const path = (binding_id) => ({ binding_id })
const summary = { ...input, id, path: `/v1/incoming/${id}` }
const signingSecret = "fixture-signing-secret"
const verificationToken = "fixture-verification-token"
const page = { data: [summary], next_page: null }
const receipt = { ...summary, signing_secret: signingSecret }
const setup = { status: "awaiting_confirmation", verification_token: verificationToken }
const confirm = { verification_token: verificationToken }
const setSecret = { signing_secret: signingSecret }
const expected = [
	[`GET ${collection}?page=${token}`, undefined, 200, page],
	[`POST ${collection}`, input, 201, receipt],
	[`GET ${collection}/${notionId}/setup`, undefined, 200, setup],
	[`POST ${collection}/${notionId}/confirm`, confirm, 204],
	[`PUT ${collection}/${linearId}/signing_secret`, setSecret, 204],
	[`DELETE ${collection}/${id}`, undefined, 204],
]

assert.match(provenance.openapi.sha256, /^[a-f0-9]{64}$/u)
assert.equal(openapi.paths[collection].get["x-checkfu-mcp"].name, "inbound_bindings_listBindings")
for (const [url, method] of [
	[collection, "post"],
	[`${collection}/{binding_id}/setup`, "get"],
	[`${collection}/{binding_id}/confirm`, "post"],
	[`${collection}/{binding_id}/signing_secret`, "put"],
]) {
	assert.equal(openapi.paths[url][method]["x-checkfu-mcp"], false)
}

let calls = 0
const fetch = async (request, init) => {
	const input = typeof request === "string" ? new URL(request, baseUrl) : request
	const sent = new Request(input, init)
	const url = new URL(sent.url)
	const [route, body, status, answer] = expected[calls++ % expected.length]
	assert.equal(url.origin, baseUrl)
	assert.equal(`${sent.method} ${url.pathname}${url.search}`, route)
	assert.equal(sent.headers.get("authorization"), `Bearer ${apiKey}`)
	assert.equal(sent.headers.get("idempotency-key"), null)
	assert.deepEqual(sent.body === null ? undefined : await sent.json(), body)
	return status === 204 ? new Response(null, { status }) : Response.json(answer, { status })
}

const client = new Checkfu({ baseURL: baseUrl, apiKey, fetch, maxRetries: 0 })
try {
	const bindings = client.inboundBindings
	const listed = await bindings.list({ page: token })
	assert.deepEqual({ data: listed.data, next_page: listed.next_page }, page)
	assert.deepEqual(await bindings.create(input), receipt)
	assert.deepEqual(await bindings.setup(notionId), setup)
	assert.equal(
		await bindings.confirm(notionId, { verification_token: secret(verificationToken) }),
		undefined,
	)
	assert.equal(
		await bindings.setSigningSecret(linearId, { signing_secret: secret(signingSecret) }),
		undefined,
	)
	assert.equal((await bindings.revoke(id).withResponse()).response.status, 204)
} finally {
	await client.close()
}

await Effect.runPromise(
	Effect.gen(function* () {
		const { inboundBindings: bindings } = yield* CheckfuClient
		assert.deepEqual(yield* bindings.list({ page: token }), page)
		assert.deepEqual(yield* bindings.create(input), receipt)
		assert.deepEqual(yield* bindings.setup(notionId), setup)
		assert.equal(
			yield* bindings.confirm(notionId, { verification_token: secret(verificationToken) }),
			undefined,
		)
		assert.equal(
			yield* bindings.setSigningSecret(linearId, { signing_secret: secret(signingSecret) }),
			undefined,
		)
		assert.equal(yield* bindings.revoke(id), undefined)
	}).pipe(
		Effect.provide(CheckfuClient.layerFetch({ baseURL: baseUrl, apiKey, fetch, maxRetries: 0 })),
	),
)

const request = createFetchClient({ fetch, headers: { authorization: `Bearer ${apiKey}` } })
assert.deepEqual(await request("inboundBindings.list", { query: { page: token } }), page)
assert.deepEqual(await request("inboundBindings.create", { body: input }), receipt)
assert.deepEqual(await request("inboundBindings.setup", { path: path(notionId) }), setup)
assert.equal(
	await request("inboundBindings.confirm", { path: path(notionId), body: confirm }),
	undefined,
)
assert.equal(
	await request("inboundBindings.setSigningSecret", { path: path(linearId), body: setSecret }),
	undefined,
)
assert.equal(await request("inboundBindings.revoke", { path: path(id) }), undefined)
assert.equal(calls, expected.length * 3)

const openingPage = { data: [], next_page: token }
for (const repeats of [false, true]) {
	const pages = []
	const options = {
		baseURL: baseUrl,
		apiKey,
		maxRetries: 0,
		fetch: async (input, init) => {
			const url = new URL(new Request(input, init).url)
			assert.equal(url.pathname, collection)
			const requested = url.searchParams.get("page")
			pages.push(requested)
			if (requested === null) {
				return Response.json(openingPage)
			}
			assert.equal(requested, token)
			return Response.json(repeats ? { ...page, next_page: token } : page)
		},
	}
	const promise = new Checkfu(options)
	try {
		const iterate = async () => {
			const items = []
			for await (const item of promise.inboundBindings.list()) {
				items.push(item)
			}
			return items
		}
		if (repeats) {
			await assert.rejects(iterate, { name: "PaginationCursorCycleError" })
		} else {
			const first = await promise.inboundBindings.list()
			assert.deepEqual(first.data, [])
			assert.equal(first.hasNextPage(), true)
			assert.deepEqual((await first.getNextPage()).data, [summary])
			assert.deepEqual(await iterate(), [summary])
		}
	} finally {
		await promise.close()
	}
	await Effect.runPromise(
		Effect.gen(function* () {
			const { inboundBindings } = yield* CheckfuClient
			if (repeats) {
				const result = yield* Effect.result(Stream.runCollect(inboundBindings.listPages()))
				assert.equal(Result.isFailure(result) && result.failure._tag, "PaginationCursorCycleError")
			} else {
				assert.deepEqual(yield* Stream.runCollect(inboundBindings.listPages()), [openingPage, page])
				assert.deepEqual(yield* Stream.runCollect(inboundBindings.listStream()), [summary])
			}
		}).pipe(Effect.provide(CheckfuClient.layerFetch(options))),
	)
	assert.deepEqual(pages, Array.from({ length: repeats ? 2 : 4 }, () => [null, token]).flat())
}

const unexpectedEmpty = createFetchClient({
	fetch: async () => new Response(null, { status: 204 }),
})
await assert.rejects(unexpectedEmpty("inboundBindings.list"), /empty body/u)

const cli = process.argv[2]
const config = await mkdtemp(join(tmpdir(), "checkfu-inbound-cli-"))
const server = createServer((request, response) => {
	void (async () => {
		try {
			const body = await buffer(request)
			const result = await fetch(new URL(request.url, baseUrl), {
				method: request.method,
				headers: request.headers,
				...(body.length === 0 ? {} : { body }),
			})
			response.writeHead(result.status, Object.fromEntries(result.headers))
			response.end(Buffer.from(await result.arrayBuffer()))
		} catch (error) {
			response.writeHead(500).end(String(error))
		}
	})()
})
try {
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	assert.ok(address && typeof address !== "string")
	await writeFile(
		join(config, "config.json"),
		JSON.stringify({
			url: `http://127.0.0.1:${address.port}`,
			api_key: apiKey,
		}),
	)
	const execute = promisify(execFile)
	const commands = []
	const run = async (args, payload) => {
		const running = execute(
			process.execPath,
			[cli, "--format", "json", "inbound-bindings", ...args],
			{
				env: { ...process.env, CHECKFU_CONFIG_DIR: config },
				timeout: 5000,
			},
		)
		running.child.stdin.end(payload === undefined ? "" : JSON.stringify(payload))
		const { stdout } = await running
		commands.push(`inbound-bindings ${args[0]}`)
		return stdout
	}
	assert.deepEqual(JSON.parse(await run(["list", "--page", token])), page)
	assert.deepEqual(JSON.parse(await run(["create"], input)), receipt)
	assert.deepEqual(JSON.parse(await run(["setup", "--binding-id", notionId])), setup)
	assert.equal(await run(["confirm", "--binding-id", notionId], confirm), "")
	assert.equal(await run(["set-signing-secret", "--binding-id", linearId], setSecret), "")
	assert.equal(await run(["revoke", "--binding-id", id]), "")
	assert.equal(calls, expected.length * 4)
	process.stdout.write(JSON.stringify({ commands }) + "\n")
} finally {
	server.close()
	await rm(config, { recursive: true, force: true })
}
