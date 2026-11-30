import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"

const [baseUrl, apiKey, operation] = process.argv.slice(2)
const chunks = []
for await (const chunk of process.stdin) {
	chunks.push(chunk)
}
const input = JSON.parse(Buffer.concat(chunks).toString())
const client = new Checkfu({ baseUrl, apiKey, maxRetries: 0 })
const operations = {
	createAgent: async () => client.waitForPending(await client.agents.create(input)),
	upload: () =>
		client.files.upload({ filename: input.filename, body: Buffer.from(input.bytes, "base64") }),
	create: async () => client.waitForPending(await client.sessions.create(input)),
	send: () =>
		client.sessions.events.send(input.id, {
			events: [{ type: "user.message", content: [{ type: "text", text: input.text }] }],
		}),
	sendEvents: () => client.sessions.events.send(input.id, input.body),
	outputs: () => client.sessions.outputs.retrieve(input.id),
	history: () => client.sessions.outputs.history(input.id, input.query),
	usage: () => client.sessions.usage.retrieve(input.id),
	usageRequests: () => client.sessions.usage.requests.list(input.id),
	download: async () => ({
		bytes: Buffer.from(await client.files.content(input.id)).toString("base64"),
	}),
	remove: () => client.files.delete(input.id),
	archive: () => client.sessions.archive(input.id),
	archiveMcpAccess: () =>
		input.target === "vault"
			? client.vaults.archive(input.vault)
			: client.vaults.credentials.archive(input.vault, input.credential),
	createAutomation: async () =>
		client.waitForPending(
			await client.automations.create(input.body, { idempotencyKey: input.idempotencyKey }),
		),
	editAutomation: async () =>
		client.waitForPending(await client.automations.update(input.id, input.body)),
	runAutomation: () => client.automations.run(input.id, { idempotencyKey: input.idempotencyKey }),
}
if (operation === "stream") {
	try {
		const events = await client.sessions.events.stream(input.id, undefined, {
			event_deltas: ["agent.message"],
			maxReconnectAttempts: 0,
		})
		for await (const event of events) {
			process.stdout.write(JSON.stringify(event) + "\n")
		}
	} finally {
		await client.close()
	}
} else {
	assert.ok(Object.hasOwn(operations, operation), "Unknown coding operation")
	process.stdout.write(JSON.stringify(await operations[operation]()))
}
