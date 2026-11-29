import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { setTimeout as wait } from "node:timers/promises"
import Checkfu from "@checkfu/sdk"
import * as Redacted from "effect/Redacted"

const [baseUrl, apiKey, agentId, receiptsPath] = process.argv.slice(2)

// Exercise the released transport and decoder against receipts encoded by the candidate server.
for (const { content, wire } of JSON.parse(await readFile(receiptsPath, "utf8"))) {
	let requests = 0
	const probe = new Checkfu({
		baseUrl,
		apiKey,
		maxRetries: 0,
		fetch: async (input, init) => {
			const request = new Request(input, init)
			assert.equal(new URL(request.url).pathname, "/v1/sessions/receipt-probe/events")
			assert.equal(request.method, "POST")
			assert.deepEqual((await request.json()).events[0].content, content)
			requests++
			return Response.json(wire)
		},
	})
	const result = await probe.sessions.events.send("receipt-probe", {
		events: [{ type: "user.custom_tool_result", custom_tool_use_id: "use", content }],
	})
	assert.equal(requests, 1)
	assert.deepEqual(result.data[0].content ?? [], content)
	assert.equal(result.data[0].processed_at, wire.data[0].processed_at)
}

const client = new Checkfu({ baseUrl, apiKey, maxRetries: 0 })
const agent = await client.agents.retrieve(agentId)
assert.equal(agent.name, "Released CLI agent")

const vault = await client.waitForPending(
	await client.vaults.create({ display_name: "Released SDK vault" }),
)
const auth = {
	type: "static_bearer",
	mcp_server_url: "https://mcp.example.test/connector?tenant=retained",
}
const originalSecret = "fixture-released-sdk-secret"
const replacementSecret = "fixture-released-sdk-replacement"
const credential = await client.waitForPending(
	await client.vaults.credentials.create(vault.id, {
		display_name: "Released SDK credential",
		auth: { ...auth, token: Redacted.make(originalSecret) },
	}),
)
const retrieved = await client.vaults.credentials.retrieve(vault.id, credential.id)
let listed
for await (const entry of client.vaults.credentials.list(vault.id)) {
	if (entry.id === credential.id) {
		listed = entry
		break
	}
}
assert.ok(listed)
const rotated = await client.waitForPending(
	await client.vaults.credentials.update(vault.id, credential.id, {
		display_name: "Released SDK credential rotated",
		auth: { type: "static_bearer", token: Redacted.make(replacementSecret) },
	}),
)
assert.equal(rotated.display_name, "Released SDK credential rotated")
assert.equal(rotated.custody, "held")
const archived = await client.waitForPending(
	await client.vaults.credentials.archive(vault.id, credential.id),
)
assert.ok(archived.archived_at)
assert.equal(archived.custody, "erased")
for (const entry of [credential, retrieved, listed, rotated, archived]) {
	assert.equal(entry.id, credential.id)
	assert.deepEqual(entry.auth, auth)
	const json = JSON.stringify(entry)
	assert.ok(!json.includes(originalSecret))
	assert.ok(!json.includes(replacementSecret))
}

const environment = await client.waitForPending(
	await client.environments.create({ name: "Released SDK environment" }),
)
const session = await client.waitForPending(
	await client.sessions.create({ agent: agent.id, environment_id: environment.id }),
)
const readUntil = async (type, after) => {
	const controller = new AbortController()
	const seen = []
	try {
		const stream = await client.sessions.events.stream(session.id, {
			after,
			signal: controller.signal,
		})
		for await (const event of stream) {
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
	{ type: "text", text: "Released client" },
	{ type: "text", text: "message" },
]
await client.sessions.events.send(session.id, { events: [{ type: "user.message", content }] })
const first = await readUntil("user.message")
const sent = first.at(-1)
assert.deepEqual(sent.content, content)
const resumed = await readUntil("session.status_idle", sent.seq)
const reply = resumed.find((event) => event.type === "agent.message")
assert.deepEqual(reply?.content, [{ type: "text", text: "Echo: Released client\nmessage" }])
assert.equal(resumed.at(-1).stop_reason.type, "end_turn")
const history = await client.sessions.events.list(session.id)
assert.deepEqual(history.data.find((event) => event.id === sent.id)?.content, content)
for (const event of [...first, ...resumed]) {
	assert.ok(
		history.data.some((row) => row.id === event.id && row.seq === event.seq),
		event.id,
	)
}
const secondSession = await client.waitForPending(
	await client.sessions.create({ agent: agent.id, environment_id: environment.id }),
)
let firstPage = await client.sessions.list({ agent_id: agent.id, limit: 1 })
for (let attempt = 0; !firstPage.hasNextPage() && attempt < 40; attempt++) {
	await wait(25)
	firstPage = await client.sessions.list({ agent_id: agent.id, limit: 1 })
}
const nextPage = await firstPage.getNextPage()
assert.deepEqual(
	new Set([...firstPage.data, ...nextPage.data].map(({ id }) => id)),
	new Set([session.id, secondSession.id]),
)
process.stdout.write(
	JSON.stringify({
		agentId,
		sessionId: session.id,
		userEventId: sent.id,
		vaultId: vault.id,
		credentialId: credential.id,
	}),
)
