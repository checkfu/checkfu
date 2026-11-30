import { timingSafeEqual } from "node:crypto"
import { CustomHarnessRequest, CustomHarnessResponse } from "@checkfu/sdk/CustomHarness"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import * as Schema from "effect/Schema"
import { afterEach, expect, it, vi } from "vitest"
import worker from "../../../examples/custom-harness/worker.mjs"

const encodeStep = Schema.encodeSync(Schema.fromJsonString(CustomHarnessRequest))
const decodeResponse = Schema.decodeUnknownSync(Schema.fromJsonString(CustomHarnessResponse), {
	onExcessProperty: "error",
})
const token = "fixture-harness-token"
const tool = {
	name: "read_report",
	description: "Read the report.",
	parameters: { type: "object" },
}
const text = 'Report text with a marker like "truncated": false.\n'
const result = {
	id: "read-once",
	name: tool.name,
	arguments: { section: 7 },
	text,
	is_error: false,
}

const providerAnswer = (finish_reason, message) =>
	Response.json({ choices: [{ finish_reason, message }] })

const step = async (tool_results = [], number = 1) => {
	const response = await worker.fetch(
		new Request("https://harness.example.test/step", {
			method: "POST",
			headers: { authorization: "Bearer " + token },
			body: encodeStep({
				version: 1,
				session_id: "session_fixture",
				operation_id: "turn:1",
				step: number,
				model: "fixture-model",
				system: null,
				input: "Read the report.",
				history: [],
				tools: [tool],
				tool_results,
			}),
		}),
		{ CHECKFU_CUSTOM_HARNESS_TOKEN: token, OPENAI_API_KEY: "fixture-provider-token" },
	)
	expect(response.status).toBe(200)
	return decodeResponse(await response.text())
}

const example = (answer) => {
	vi.stubGlobal("crypto", { subtle: { timingSafeEqual } })
	const requests = []
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url, init) => {
			const request = JSON.parse(init.body)
			requests.push(request)
			return answer(request)
		}),
	)
	return { requests, step }
}

afterEach(() => vi.unstubAllGlobals())

it("preserves tool result status and text in the original order", async () => {
	const { requests, step } = example(() => providerAnswer("stop", { content: "Done." }))
	const results = [
		{ ...result, id: "success" },
		{ ...result, id: "failure", is_error: true },
		{ ...result, id: "partial", truncated: true },
		{ ...result, id: "partial-failure", is_error: true, truncated: true },
	]
	await expect(step(results, 5)).resolves.toEqual({ version: 1, type: "reply", text: "Done." })
	expect(requests).toHaveLength(1)
	expect(requests[0].messages.slice(1)).toEqual(
		results.flatMap(({ id, name, arguments: args, is_error, truncated }) => [
			{
				role: "assistant",
				tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
			},
			{
				role: "tool",
				tool_call_id: id,
				content: JSON.stringify({ text, is_error, truncated: truncated === true }),
			},
		]),
	)
})

it.each([false, true])(
	"continues an authenticated tool call with partial result %s",
	async (truncated) => {
		const { step } = example(({ messages }) => {
			const latest = messages.at(-1)
			if (latest?.role !== "tool") {
				return providerAnswer("tool_calls", {
					tool_calls: [
						{
							id: result.id,
							type: "function",
							function: { name: tool.name, arguments: JSON.stringify(result.arguments) },
						},
					],
				})
			}
			const report = JSON.parse(latest.content)
			expect(latest.tool_call_id).toBe(result.id)
			expect(report).toEqual({ text, is_error: false, truncated })
			return providerAnswer("stop", {
				content: report.truncated ? "Request the rest of the report." : "The report is complete.",
			})
		})
		await expect(step()).resolves.toEqual({
			version: 1,
			type: "tool_call",
			id: result.id,
			name: tool.name,
			arguments: result.arguments,
		})
		await expect(step([truncated ? { ...result, truncated } : result], 2)).resolves.toEqual({
			version: 1,
			type: "reply",
			text: truncated ? "Request the rest of the report." : "The report is complete.",
		})
	},
)

const withinLimit = "a".repeat(MAX_MESSAGE_TEXT_LENGTH - 2)
const highAtLimit = withinLimit + "a"
it.each([
	["short multiline text", "First line.\nSecond line. 📎", "First line.\nSecond line. 📎"],
	["a pair ending at the limit", withinLimit + "📎", withinLimit + "📎"],
	["a pair crossing the limit", highAtLimit + "📎", highAtLimit],
	["more text following an exact pair", withinLimit + "📎 and more", withinLimit + "📎"],
	["an exact ASCII reply", highAtLimit + "a", highAtLimit + "a"],
	["an unpaired high surrogate", "Keep this.\uD800tail", "Keep this."],
	["an unpaired low surrogate", "Keep this.\uDC00tail", "Keep this."],
	["an unpaired high surrogate at the limit", highAtLimit + "\uD800x", highAtLimit],
])("emits the well-formed bounded prefix of %s", async (_name, content, expected) => {
	const { step } = example(() => providerAnswer("stop", { content }))
	const reply = await step()
	expect(reply).toEqual({ version: 1, type: "reply", text: expected })
	expect(reply.text.isWellFormed()).toBe(true)
	expect(reply.text.length).toBeLessThanOrEqual(MAX_MESSAGE_TEXT_LENGTH)
})

it("decodes the endpoint error for an empty provider reply", async () => {
	const { step } = example(() => Response.json({ choices: [] }))
	await expect(step()).resolves.toEqual({ version: 1, type: "error" })
})

it("rejects an endpoint reply whose text is not a string", () => {
	expect(() => decodeResponse(JSON.stringify({ version: 1, type: "reply", text: 123 }))).toThrow(
		"Expected string",
	)
})
