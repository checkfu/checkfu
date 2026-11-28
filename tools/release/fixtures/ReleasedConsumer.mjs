import assert from "node:assert/strict"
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
process.stdout.write(JSON.stringify({ agentId, sessionId: session.id }))
