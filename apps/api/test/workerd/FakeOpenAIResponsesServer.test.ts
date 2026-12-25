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

const cameBack = (id: string, resultType: string) => [
	{ type: "function_call", call_id: id, name: "codemode", arguments: "{}" },
	{ type: resultType, call_id: id, output: "same" },
]

it("refuses the third same tool call in a row when its handler read nothing new", async () => {
	const { ask } = await start(() => script)
	const first = cameBack("call_fake_1", "later_call_output")
	const second = cameBack("call_fake_2", "later_call_output")
	expect((await ask([user])).status).toBe(200)
	expect((await ask([user, ...first])).status).toBe(200)

	const refused = await ask([user, ...first, ...second])

	expect(refused.status).toBe(400)
	expect(refused.text).toContain("the same tool call 3 times in a row")
	expect(refused.text).toContain("came back as function_call and later_call_output")
})

it("lets a handler repeat a tool call whose results it reads", async () => {
	const { server, ask } = await start(() => script)
	const input: Array<unknown> = [user]
	for (const id of ["call_fake_1", "call_fake_2", "call_fake_3"]) {
		expect((await ask(input)).status).toBe(200)
		input.push(...cameBack(id, "function_call_output"))
	}

	expect((await ask(input)).status).toBe(200)
	expect(server.requests.at(-1)?.toolOutputs).toEqual(["same", "same", "same"])
})
