import assert from "node:assert/strict"
import { Checkfu, secret } from "@checkfu/sdk"

const [baseUrl, apiKey, operation] = process.argv.slice(2)
const chunks = []
for await (const chunk of process.stdin) {
	chunks.push(chunk)
}
const input = JSON.parse(Buffer.concat(chunks).toString())
const client = new Checkfu({ baseURL: baseUrl, apiKey, maxRetries: 0 })
const operations = {
	createAgent: () => client.agents.create(input),
	upload: () =>
		client.files.upload({ filename: input.filename, body: Buffer.from(input.bytes, "base64") }),
	create: () => client.sessions.create(input),
	send: () =>
		client.sessions.events.send(input.id, {
			events: [{ type: "user.message", content: [{ type: "text", text: input.text }] }],
		}),
	sendEvents: () => client.sessions.events.send(input.id, input.body),
	resumeApplicationTools: async () =>
		(await import("./ApplicationToolConsumer.mjs")).runApplicationToolConsumer(
			baseUrl,
			apiKey,
			input,
		),
	sessionEvents: () => client.sessions.events.list(input.id),
	listMcpResults: () => client.sessions.events.list(input.id, { types: ["agent.mcp_tool_result"] }),
	outputs: () => client.sessions.outputs.retrieve(input.id),
	history: () => client.sessions.outputs.history(input.id, input.query),
	usage: () => client.sessions.usage.retrieve(input.id),
	setSpendLimit: () => client.sessions.usage.setLimit(input.id, input.body),
	usageRequests: () => client.sessions.usage.requests.list(input.id),
	download: async () => ({
		bytes: Buffer.from(await client.files.bytes(input.id)).toString("base64"),
	}),
	remove: () => client.files.delete(input.id),
	archive: () => client.sessions.archive(input.id),
	searchSessions: async () => {
		const matches = []
		for await (const session of client.sessions.list(input)) {
			matches.push(session)
		}
		return matches
	},
	inspectSkill: () => client.artifacts.inspectSkill(input.id, { version: input.version }),
	searchFiles: async () => {
		const matches = []
		for await (const file of client.files.list(input)) {
			matches.push(file)
		}
		return matches
	},
	archiveMcpAccess: () =>
		input.target === "vault"
			? client.vaults.archive(input.vault)
			: client.vaults.credentials.archive(input.vault, input.credential),
	createAutomation: () =>
		client.automations.create(input.body, { idempotencyKey: input.idempotencyKey }),
	listAutomations: () => client.automations.list(input),
	listArtifacts: () => client.artifacts.list(input),
	editAutomation: () => client.automations.update(input.id, input.body),
	runAutomation: () => client.automations.run(input.id, { idempotencyKey: input.idempotencyKey }),
	checkWorkflowTools: () => client.automations.testTools(input),
	previewWorkflow: () => client.automations.test(input),
	runWorkflow: () => client.automations.runWithInput(input.id, { input: input.delivery }),
	deleteDelivery: () => client.automationRuns.deleteDelivery(input.id),
	cancelWorkflow: () => client.automationRuns.cancel(input.id),
	replayWorkflow: () =>
		client.automationRuns.rerun(input.id, { start: input.start }, { idempotencyKey: input.key }),
	listAutomationRuns: () => client.automations.runs.list(input.id, { outcome: input.outcome }),
	automationRun: () => client.automationRuns.retrieve(input.id),
	createInboundBinding: () => client.inboundBindings.create(input),
	setInboundSigningSecret: async () => {
		const request = client.inboundBindings.setSigningSecret(input.id, {
			signing_secret: secret(input.value),
		})
		const { response } = await request.withResponse()
		assert.equal(response.status, 204)
		return null
	},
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
