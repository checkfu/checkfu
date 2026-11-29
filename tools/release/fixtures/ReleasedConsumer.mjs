import assert from "node:assert/strict"
import { setTimeout as wait } from "node:timers/promises"
import Checkfu from "@checkfu/sdk"
import * as Redacted from "effect/Redacted"

const [baseUrl, apiKey, agentId] = process.argv.slice(2)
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
const controller = new AbortController()
const stream = await client.sessions.events.stream(session.id, { signal: controller.signal })
const content = [{ type: "text", text: "Released client message" }]
try {
	await client.sessions.events.send(session.id, { events: [{ type: "user.message", content }] })
	let reply
	for await (const event of stream) {
		if (event.type === "agent.message") {
			reply = event.content
		}
		if (event.type === "session.status_idle") {
			break
		}
	}
	assert.deepEqual(reply, [{ type: "text", text: "Echo: Released client message" }])
} finally {
	controller.abort()
}
const history = await client.sessions.events.list(session.id)
assert.deepEqual(history.data.find((event) => event.type === "user.message")?.content, content)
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
		vaultId: vault.id,
		credentialId: credential.id,
	}),
)
