import { client, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import assert from "node:assert/strict"
import { it } from "node:test"
import { runAcpProcess } from "../src/AcpProcess.ts"

const fixture = `
	import { createInterface } from "node:readline"

	const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n")
	const input = createInterface({ input: process.stdin })
	input.on("line", (line) => {
		const message = JSON.parse(line)
		if (message.method === "initialize") {
			send({ id: message.id, result: { protocolVersion: 1 } })
		}
		if (message.method === "session/prompt") {
			send({
				method: "session/update",
				params: {
					sessionId: message.params.sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "observed" } },
				},
			})
			if (message.params.sessionId !== "held-session") {
				send({ id: message.id, result: { stopReason: "end_turn" } })
			}
		}
	})
`

const processOptions = {
	executable: process.execPath,
	args: ["--input-type=module", "--eval", fixture],
	cwd: process.cwd(),
	env: {},
}

await it("reads streamed ACP updates and the turn result from a subprocess", async () => {
	const chunks: Array<string> = []
	const app = client().onNotification("session/update", ({ params: { update } }) => {
		if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
			chunks.push(update.content.text)
		}
	})
	const outcome = await runAcpProcess(
		{ ...processOptions, signal: AbortSignal.timeout(5000) },
		app,
		async (agent) => {
			const initialized = await agent.request("initialize", { protocolVersion: PROTOCOL_VERSION })
			assert.equal(initialized.protocolVersion, PROTOCOL_VERSION)
			return agent.request("session/prompt", { sessionId: "new-session", prompt: [] })
		},
	)
	assert.equal(outcome.stopReason, "end_turn")
	assert.deepEqual(chunks, ["observed"])
})

await it("terminates the engine when the host aborts a pending ACP request", async () => {
	const controller = new AbortController()
	const app = client().onNotification("session/update", () => {
		controller.abort(new Error("cancelled by test"))
	})
	const outcome = runAcpProcess(
		{ ...processOptions, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) },
		app,
		(agent) => agent.request("session/prompt", { sessionId: "held-session", prompt: [] }),
	)
	await assert.rejects(outcome, /cancelled by test/u)
})
