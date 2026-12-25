import { afterEach, expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type {
	FakeOpenAIAction,
	FakeOpenAIResponsesServer,
	RecordedOpenAIRequest,
} from "./FakeOpenAIResponsesServer.ts"

const started: Array<FakeOpenAIResponsesServer> = []

afterEach(async () => {
	await Promise.all(started.splice(0).map((server) => server.close()))
})

const start = async (handler: (request: RecordedOpenAIRequest) => FakeOpenAIAction) => {
	const server = await startFakeOpenAIResponsesServer(handler)
	started.push(server)
	const ask = async (input: ReadonlyArray<unknown>) => {
		const response = await fetch(`${server.baseUrl}/responses`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "gpt-6-luna", input }),
		})
		return { status: response.status, text: await response.text() }
	}
	return { server, ask }
}

const user = { role: "user", content: "Run it." }
const script = { kind: "tool_call", name: "codemode", arguments: { code: "return 1" } } as const

it("reads the result of a tool that came back as a custom call", async () => {
	const { server, ask } = await start(({ toolOutputs }) =>
		toolOutputs.length === 0 ? script : { kind: "reply", text: `read ${toolOutputs.join()}` },
	)
	expect((await ask([user])).status).toBe(200)

	const answered = await ask([
		user,
		{ type: "custom_tool_call", call_id: "call_fake_1", name: "codemode", input: "return 1" },
		{ type: "custom_tool_call_output", call_id: "call_fake_1", output: "1" },
	])

	expect(answered.status).toBe(200)
	expect(answered.text).toContain("read 1")
	expect(server.requests.at(-1)?.toolOutputs).toEqual(["1"])
})

it("refuses at once a call of its own that comes back with no result it reads", async () => {
	let asked = 0
	const { ask } = await start(() => {
		asked += 1
		return script
	})
	expect((await ask([user])).status).toBe(200)

	const refused = await ask([
		user,
		{ type: "function_call", call_id: "call_fake_1", name: "codemode", arguments: "{}" },
		{ type: "later_call_output", call_id: "call_fake_1", output: "1" },
	])

	expect(refused.status).toBe(400)
	expect(refused.text).toContain("came back as function_call and later_call_output")
	expect(asked).toBe(1)
})

it("answers a call made by another server, whatever came back for it", async () => {
	const { ask } = await start(() => ({ kind: "reply", text: "Done." }))

	const answered = await ask([
		user,
		{ type: "function_call", call_id: "call_elsewhere", name: "read", arguments: "{}" },
	])

	expect(answered.status).toBe(200)
	expect(answered.text).toContain("Done.")
})
