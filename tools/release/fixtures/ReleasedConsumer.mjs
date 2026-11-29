import assert from "node:assert/strict"
import { setTimeout as wait } from "node:timers/promises"
import Checkfu from "@checkfu/sdk"

const [baseUrl, apiKey, agentId] = process.argv.slice(2)
const client = new Checkfu({ baseUrl, apiKey, maxRetries: 0 })
const agent = await client.agents.retrieve(agentId)
assert.equal(agent.name, "Released CLI agent")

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
process.stdout.write(JSON.stringify({ agentId, sessionId: session.id, userEventId: sent.id }))
