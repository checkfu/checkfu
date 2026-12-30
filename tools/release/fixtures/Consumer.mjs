import assert from "node:assert/strict"
import Checkfu, { NotFoundError, secret } from "@checkfu/sdk"
import { CheckfuClient } from "@checkfu/sdk/effect"
import * as Effect from "effect/Effect"

const [baseUrl, apiKey, cliAgentId, cliSessionId] = process.argv.slice(2)
const client = new Checkfu({ baseURL: baseUrl, apiKey, maxRetries: 0 })
const retryClient = new Checkfu({ baseURL: baseUrl, apiKey, maxRetries: 0 })
try {
	assert.equal((await client.agents.retrieve(cliAgentId)).name, "Installed CLI")
	const piped = await client.sessions.retrieve(cliSessionId)
	assert.equal(piped.status, "terminated")
	assert.equal(piped.turn, 2)
	const pipedEvents = []
	for await (const event of client.sessions.events.list(cliSessionId, { limit: 2 })) {
		pipedEvents.push(event)
	}
	assert.deepEqual(
		pipedEvents.flatMap((event) => (event.type === "user.message" ? [event.content[0].text] : [])),
		["First piped message", "Last message without newline"],
	)
	const replies = pipedEvents.filter((event) => event.type === "agent.message")
	assert.equal(replies.length, 2)
	assert(replies.at(-1).content[0].text.includes("Last message without newline"))
	assert.equal(new Set(pipedEvents.map((event) => event.id)).size, pipedEvents.length)
	const body = { name: "Installed SDK", model: "gpt-4o-mini", system: "Original instructions" }
	const options = { idempotencyKey: "npm-sdk-create-retry" }
	const first = await client.agents.create(body, options)
	const retry = await retryClient.agents.create(body, options)
	assert.equal(retry.id, first.id)
	await assert.rejects(retryClient.agents.create({ ...body, name: "Conflicting retry" }, options), {
		status: 409,
	})
	const updated = await client.agents.update(first.id, {
		description: "New description",
		version: first.version,
	})
	assert.equal(updated.version, 2)
	await assert.rejects(
		client.agents.update(first.id, {
			version: first.version,
			description: "Stale SDK edit must never be saved",
		}),
		{ status: 409 },
	)
	const independentlyRead = await fetch(`${baseUrl}/v1/agents/${first.id}`, {
		headers: { authorization: `Bearer ${apiKey}` },
	})
	assert.equal(independentlyRead.status, 200)
	const saved = await independentlyRead.json()
	assert.equal(saved.version, 2)
	assert.equal(saved.description, "New description")
	assert.equal((await client.agents.retrieve(first.id, { version: 1 })).description, null)
	const history = []
	for await (const version of client.agents.versions.list(first.id, { limit: 1 })) {
		history.push(version.version)
	}
	assert.deepEqual(history, [2, 1])
	await assert.rejects(
		client.agents.retrieve("agent_missing"),
		(error) =>
			error instanceof NotFoundError && error.status === 404 && error._tag === "NotFoundError",
	)
	const effectId = await Effect.runPromise(
		Effect.gen(function* () {
			const effectClient = yield* CheckfuClient
			return (yield* effectClient.agents.retrieve(first.id)).id
		}).pipe(Effect.provide(CheckfuClient.layerFetch({ apiKey, baseURL: baseUrl }))),
	)
	assert.equal(effectId, first.id)

	const webhook = await client.webhooks.create({
		url: "https://hooks.example.com/reading",
		event_types: ["session.status_idled"],
	})
	await client.webhooks.pause(webhook.id)
	await assert.rejects(
		client.webhooks.update(webhook.id, { url: "http://events.example.org/reading" }),
		{ status: 400 },
	)
	assert.equal((await client.webhooks.retrieve(webhook.id)).url, webhook.url)
	const newDestination = "https://events.example.org/reading"
	await client.webhooks.update(webhook.id, { url: newDestination })
	const persistedWebhook = await fetch(`${baseUrl}/v1/webhooks/${webhook.id}`, {
		headers: { authorization: `Bearer ${apiKey}` },
	})
	assert.equal(persistedWebhook.status, 200)
	const moved = await persistedWebhook.json()
	assert.equal(moved.id, webhook.id)
	assert.equal(moved.url, newDestination)
	assert.equal(moved.status, "paused")
	assert.deepEqual(moved.event_types, webhook.event_types)
	assert.equal(moved.secret_revision, webhook.secret_revision)
	assert.equal("signing_secret" in moved, false)

	const vault = await client.vaults.create({ display_name: "Installed SDK vault" })
	const scopedAuth = {
		type: "static_secret",
		scope: { match: "prefix", targets: ["https://mcp.example.test/connector"] },
		send: { type: "header", name: "X-Api-Key", value: "{token}" },
	}
	const credential = await client.vaults.credentials.create(vault.id, {
		auth: { ...scopedAuth, token: secret("fixture-installed-sdk-secret") },
	})
	assert.deepEqual(credential.auth, scopedAuth)
	const effectCredential = await Effect.runPromise(
		Effect.gen(function* () {
			const effectClient = yield* CheckfuClient
			return yield* effectClient.vaults.credentials.retrieve(credential.id, { vault_id: vault.id })
		}).pipe(Effect.provide(CheckfuClient.layerFetch({ apiKey, baseURL: baseUrl }))),
	)
	assert.deepEqual(effectCredential.auth, scopedAuth)
	const rawCredential = await fetch(
		`${baseUrl}/v1/vaults/${vault.id}/credentials/${credential.id}`,
		{
			headers: { authorization: `Bearer ${apiKey}` },
		},
	)
	assert.equal(rawCredential.status, 200)
	assert.deepEqual((await rawCredential.json()).auth, scopedAuth)
	const bearerUrl = "https://mcp.example.test/bearer"
	const bearerAuth = {
		type: "static_secret",
		scope: { match: "exact", targets: [bearerUrl] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	}
	const bearer = await client.vaults.credentials.create(vault.id, {
		auth: {
			type: "static_secret",
			scope: { match: "exact", targets: [bearerUrl] },
			send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			token: secret("fixture-installed-sdk-bearer"),
		},
	})
	assert.deepEqual(bearer.auth, bearerAuth)
	assert.ok(!JSON.stringify(bearer).includes("fixture-installed-sdk-bearer"))
	const originalSecret = "fixture-installed-sdk-secret"
	const replacementSecret = "fixture-installed-sdk-replacement"
	let listed
	for await (const entry of client.vaults.credentials.list(vault.id)) {
		if (entry.id === credential.id) {
			listed = entry
			break
		}
	}
	assert.ok(listed)
	const rotated = await client.vaults.credentials.update(credential.id, {
		vault_id: vault.id,
		display_name: "Installed SDK credential rotated",
		token: secret(replacementSecret),
	})
	assert.equal(rotated.display_name, "Installed SDK credential rotated")
	assert.equal(rotated.custody, "held")
	const archivedCredential = await client.vaults.credentials.archive(credential.id, {
		vault_id: vault.id,
	})
	assert.ok(archivedCredential.archived_at)
	assert.ok(["erasing", "erased"].includes(archivedCredential.custody))
	for (const entry of [credential, effectCredential, listed, rotated, archivedCredential]) {
		assert.equal(entry.id, credential.id)
		assert.deepEqual(entry.auth, scopedAuth)
		const json = JSON.stringify(entry)
		assert.ok(!json.includes(originalSecret))
		assert.ok(!json.includes(replacementSecret))
	}
	const binary = new Uint8Array([0, 127, 255, 128])
	const uploaded = await client.files.upload({
		filename: "fixture.bin",
		content_type: "application/octet-stream",
		body: binary,
	})
	const downloaded = await Effect.runPromise(
		Effect.gen(function* () {
			const effectClient = yield* CheckfuClient
			return yield* effectClient.files.content(uploaded.id, { withResponse: true })
		}).pipe(Effect.provide(CheckfuClient.layerFetch({ apiKey, baseURL: baseUrl }))),
	)
	assert.equal(downloaded.status, 200)
	assert.equal(downloaded.headers["content-type"], "application/octet-stream")
	assert.deepEqual(downloaded.data, binary)
	const fileResponse = await client.files.content(uploaded.id)
	assert.equal(fileResponse.headers.get("content-type"), "application/octet-stream")
	assert.deepEqual(new Uint8Array(await fileResponse.arrayBuffer()), binary)
	const pinnedFile = "assets/résumé #1.bin"
	const originalBytes = Uint8Array.of(0, 127, 255)
	const original = await client.artifacts.create({
		name: "Pinned binary asset",
		files: [
			{
				path: pinnedFile,
				content: Buffer.from(originalBytes).toString("base64"),
				encoding: "base64",
			},
		],
	})
	const newer = await client.artifacts.versions.create(original.id, {
		version: original.version,
		files: [{ path: pinnedFile, content: "new content" }],
	})
	assert.equal(newer.version, 2)
	const pinned = await client.artifacts.versions.bytes(original.id, 1, { file: pinnedFile })
	assert.deepEqual(pinned, originalBytes)
	const pinnedEffect = await Effect.runPromise(
		Effect.gen(function* () {
			const sdk = yield* CheckfuClient
			return yield* sdk.artifacts.versions.content(
				original.id,
				1,
				{ file: pinnedFile },
				{ withResponse: true },
			)
		}).pipe(Effect.provide(CheckfuClient.layerFetch({ apiKey, baseURL: baseUrl }))),
	)
	assert.equal(pinnedEffect.status, 200)
	assert.deepEqual(pinnedEffect.data, originalBytes)
	await assert.rejects(
		client.artifacts.deleteIfVersion(original.id, { expected_version: original.version }),
		{ status: 409 },
	)
	assert.equal((await client.artifacts.retrieve(original.id)).version, newer.version)
	assert.deepEqual(
		await client.artifacts.deleteIfVersion(original.id, { expected_version: newer.version }),
		{ id: original.id, type: "artifact_deleted" },
	)
	const environment = await client.environments.create({ name: "Installed SDK environment" })
	const session = await client.sessions.create({ agent: first.id, environment_id: environment.id })
	const selectedRuntime = await client.sessions.selectRuntime(session.id, {
		model: "claude-sonnet-4-6",
	})
	assert.deepEqual(selectedRuntime.runtime, {
		model: { id: "claude-sonnet-4-6" },
		generation: 1,
	})
	const repeatedSelection = await Effect.runPromise(
		Effect.gen(function* () {
			const sdk = yield* CheckfuClient
			return yield* sdk.sessions.selectRuntime(session.id, {
				model: "claude-sonnet-4-6",
			})
		}).pipe(Effect.provide(CheckfuClient.layerFetch({ apiKey, baseURL: baseUrl }))),
	)
	assert.deepEqual(repeatedSelection.runtime, selectedRuntime.runtime)
	await client.sessions.events.send(session.id, {
		events: [
			{ type: "user.message", content: [{ type: "text", text: "Hello from installed SDK" }] },
		],
	})
	let events = []
	for (let i = 0; i < 100; i++) {
		events = []
		for await (const event of client.sessions.events.list(session.id, { limit: 2 })) {
			events.push(event)
		}
		if (events.some((event) => event.type === "agent.message")) {
			break
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 20)
		})
	}
	assert.equal(events.filter((event) => event.type === "agent.message").length, 1)
	assert.equal(new Set(events.map((event) => event.id)).size, events.length)
	assert.equal(
		events.find((event) => event.type === "agent.message").content[0].text,
		"Echo: Hello from installed SDK",
	)
	await client.sessions.archive(session.id)
	const outputHistory = await client.sessions.outputs.history(session.id, {
		limit: 1,
		order: "desc",
	})
	assert.deepEqual(outputHistory.data, [])
	assert.equal(outputHistory.next_page, null)
	assert.equal(outputHistory.hasNextPage(), false)
	const effectHistory = await Effect.runPromise(
		Effect.gen(function* () {
			const effectClient = yield* CheckfuClient
			return yield* effectClient.sessions.outputs.history(session.id, { limit: 1, order: "desc" })
		}).pipe(Effect.provide(CheckfuClient.layerFetch({ apiKey, baseURL: baseUrl }))),
	)
	assert.deepEqual(effectHistory.data, outputHistory.data)
	assert.equal(effectHistory.next_page, outputHistory.next_page)
	const recorded = await client.sessions.usage.retrieve(session.id)
	assert.equal(recorded.scope, "recorded_requests")
	assert.equal(recorded.requests_started, 0)
	assert.equal(recorded.known_cost_micro_usd, null)
	assert.equal(recorded.recorded_since, null)
	const requests = await client.sessions.usage.requests.list(session.id, { limit: 1 })
	assert.deepEqual(requests.data, [])
	assert.equal(requests.hasNextPage(), false)
	const effectUsage = await Effect.runPromise(
		Effect.gen(function* () {
			const sdk = yield* CheckfuClient
			return yield* sdk.sessions.usage.retrieve(session.id)
		}).pipe(Effect.provide(CheckfuClient.layerFetch({ apiKey, baseURL: baseUrl }))),
	)
	assert.equal(effectUsage.known_cost_micro_usd, null)
	assert.equal(effectUsage.requests_started, recorded.requests_started)
	const stream = await client.sessions.events.stream(session.id)
	const streamed = []
	for await (const event of stream) {
		streamed.push(event)
	}
	assert.equal(streamed.filter((event) => event.type === "agent.message").length, 1)
	const blocks = await client.sessions.create({ agent: first.id, environment_id: environment.id })
	const readUntil = async (type, after) => {
		const controller = new AbortController()
		const seen = []
		try {
			const resumed = await client.sessions.events.stream(
				blocks.id,
				{ after },
				{ signal: controller.signal },
			)
			for await (const event of resumed) {
				assert.ok(event.seq > (seen.at(-1)?.seq ?? after ?? 0))
				seen.push(event)
				if (event.type === type) {
					return seen
				}
			}
			throw new Error(`The stream ended before ${type}`)
		} finally {
			controller.abort()
		}
	}
	const content = [
		{ type: "text", text: "Installed client" },
		{ type: "text", text: "message" },
	]
	await client.sessions.events.send(blocks.id, { events: [{ type: "user.message", content }] })
	const sentEvents = await readUntil("user.message")
	const sent = sentEvents.at(-1)
	assert.deepEqual(sent.content, content)
	const resumedEvents = await readUntil("session.status_idle", sent.seq)
	const reply = resumedEvents.find((event) => event.type === "agent.message")
	assert.deepEqual(reply?.content, [{ type: "text", text: "Echo: Installed client\nmessage" }])
	assert.equal(resumedEvents.at(-1).stop_reason.type, "end_turn")
	const blockHistory = await client.sessions.events.list(blocks.id)
	assert.deepEqual(blockHistory.data.find((event) => event.id === sent.id)?.content, content)
	for (const event of [...sentEvents, ...resumedEvents]) {
		assert.ok(
			blockHistory.data.some((row) => row.id === event.id && row.seq === event.seq),
			event.id,
		)
	}
	const opened = Promise.withResolvers()
	const direct = new Checkfu({
		baseURL: baseUrl,
		apiKey,
		maxRetries: 0,
		fetch: async (input, init) => {
			const request = new Request(input, init)
			if (!new URL(request.url).pathname.endsWith("/events/stream")) {
				return fetch(request)
			}
			request.headers.set("x-checkfu-fixture", "direct-event-stream")
			const response = await fetch(request)
			assert.equal(response.status, 200)
			assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/u)
			opened.resolve()
			return response
		},
	})
	try {
		const quiet = direct.sessions.events.stream(blocks.id, { after: resumedEvents.at(-1).seq })
		const iterator = quiet[Symbol.asyncIterator]()
		const pending = iterator.next()
		const deadline = new Promise((_, reject) => {
			AbortSignal.timeout(5000).addEventListener(
				"abort",
				() => {
					reject(new Error("The installed SDK did not close its directly iterated event stream."))
				},
				{ once: true },
			)
		})
		await Promise.race([opened.promise, deadline])
		const steps = await Promise.race([Promise.all([pending, iterator.return()]), deadline])
		assert.deepEqual(
			steps.map(({ done }) => done),
			[true, true],
		)
		const observed = await Promise.race([
			fetch(new URL("/__fixture/direct-event-stream", baseUrl)).then((response) => response.json()),
			deadline,
		])
		assert.deepEqual(observed, { opened: 1, closed: 1 })
		assert.equal((await direct.sessions.retrieve(blocks.id)).status, "idle")
	} finally {
		await direct.close()
	}
	const newest = await client.sessions.create({ agent: first.id, environment_id: environment.id })
	const listSessionIds = async () =>
		(await client.sessions.list({ agent_id: first.id, limit: 100 })).data.map(({ id }) => id)
	let ids = await listSessionIds()
	for (let attempt = 0; attempt < 40; attempt++) {
		if (ids.includes(blocks.id) && ids.includes(newest.id)) {
			break
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 25)
		})
		ids = await listSessionIds()
	}
	const firstSessionPage = await client.sessions.list({
		agent_id: first.id,
		limit: 1,
		order: "desc",
	})
	assert.ok(firstSessionPage.hasNextPage())
	const nextSessionPage = await firstSessionPage.getNextPage()
	assert.deepEqual(
		new Set([...firstSessionPage.data, ...nextSessionPage.data].map(({ id }) => id)),
		new Set([blocks.id, newest.id]),
	)
	process.stdout.write(
		JSON.stringify({
			agent_id: first.id,
			session_id: session.id,
			versions: history,
			events: events.length,
			streamed: streamed.length,
		}),
	)
} finally {
	await retryClient.close()
	await client.close()
}
