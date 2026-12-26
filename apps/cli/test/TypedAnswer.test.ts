import type { AskUserInput } from "@checkfu/pi/session-protocol"
import { emptySessionFold, foldSessionEvents } from "@checkfu/sdk/SessionFold"
import { describe, expect, it } from "vitest"
import { describeWaitingCall } from "../src/Commands/SessionsConnect.ts"
import { answerForm, readTypedAnswer } from "../src/Commands/SessionsConnectAnswer.ts"
import type { WaitingCall } from "../src/Commands/SessionsConnectAnswer.ts"

const deploy: WaitingCall = {
	awaits: "confirmation",
	name: "deploy",
	server: "docs",
	input: { target: "prod" },
	inputTruncated: false,
}
const lookup: WaitingCall = {
	awaits: "result",
	name: "lookup",
	server: undefined,
	input: { id: 1 },
	inputTruncated: false,
}
const question = (input: Partial<AskUserInput>): WaitingCall => ({
	awaits: "result",
	name: "ask_user",
	server: undefined,
	input: { question: "Which?", ...input },
	inputTruncated: false,
})
const options = [
	{ label: "One", value: "one" },
	{ label: "Two", value: "two" },
]

const read = (line: string, calls: Record<string, WaitingCall>, waiting = Object.keys(calls)) =>
	readTypedAnswer(
		line,
		new Set(waiting),
		new Map(Object.entries(calls).map(([id, call]) => [id, { call, whole: true }])),
	)

describe("answers typed in sessions connect", () => {
	it("leaves other lines to be sent as messages", () => {
		for (const line of ["allow", "/allowed", "please /allow it", "/interrupt"]) {
			expect(read(line, { sevt_a: deploy })).toBeUndefined()
		}
	})

	it("answers the one call that waits", () => {
		expect(read("/allow", { sevt_a: deploy })).toMatchObject({
			event: { type: "user.tool_confirmation", tool_use_id: "sevt_a", result: "allow" },
		})
		expect(read("/deny not on a Friday", { sevt_a: deploy })).toMatchObject({
			event: { tool_use_id: "sevt_a", result: "deny", deny_message: "not on a Friday" },
		})
		expect(read("/answer found it", { sevt_a: lookup })).toMatchObject({
			event: {
				type: "user.custom_tool_result",
				custom_tool_use_id: "sevt_a",
				content: [{ type: "text", text: "found it" }],
			},
		})
	})

	it("needs the id when several calls wait", () => {
		const calls = { sevt_a: deploy, sevt_b: deploy }
		expect(read("/allow", calls)).toMatchObject({
			_tag: "refuse",
			reason: expect.stringContaining("/allow sevt_b (docs: deploy)"),
		})
		expect(read("/deny sevt_b too risky", calls)).toMatchObject({
			event: { tool_use_id: "sevt_b", result: "deny", deny_message: "too risky" },
		})
	})

	it("does not allow a call that replaced the shown one, or one that was never shown", () => {
		expect(read("/allow", { sevt_a: deploy, sevt_b: deploy }, ["sevt_b"])).toMatchObject({
			_tag: "refuse",
		})
		expect(read("/allow sevt_a", { sevt_a: deploy, sevt_b: deploy }, ["sevt_b"])).toMatchObject({
			_tag: "refuse",
		})
		expect(read("/allow", {}, ["sevt_b"])).toMatchObject({ _tag: "refuse" })
		expect(read("/allow sevt_b", {}, ["sevt_b"])).toMatchObject({ _tag: "refuse" })
		expect(read("/allow", {})).toMatchObject({ _tag: "refuse" })
	})

	it("denies a call whose event holds only part of its arguments, but never allows it", () => {
		const call = foldSessionEvents(emptySessionFold("waiting"), [
			{
				type: "agent.mcp_tool_use",
				tool_use_id: "sevt_a",
				mcp_server_name: "docs",
				name: "deploy",
				input: { target: "prod" },
				truncated: true,
				evaluated_permission: "ask",
				seq: 1,
			},
		]).calls.get("sevt_a")!
		expect(read("/allow", { sevt_a: call })).toMatchObject({
			_tag: "refuse",
			reason: expect.stringContaining("/show sevt_a"),
		})
		expect(read("/show", { sevt_a: call })).toMatchObject({ _tag: "show" })
		expect(read("/deny", { sevt_a: call })).toMatchObject({ event: { result: "deny" } })
	})

	it("denies a call whose arguments were cut, but does not allow it", () => {
		const cut = (line: string) =>
			readTypedAnswer(
				line,
				new Set(["sevt_a"]),
				new Map([["sevt_a", { call: deploy, whole: false }]]),
			)
		expect(cut("/allow")).toMatchObject({
			_tag: "refuse",
			reason: expect.stringContaining("/show sevt_a"),
		})
		expect(cut("/show")).toMatchObject({ _tag: "show", toolUseId: "sevt_a" })
		expect(cut("/deny too long")).toMatchObject({ event: { result: "deny" } })
	})

	it("refuses a mistyped id and an answer of the wrong kind", () => {
		expect(read("/deny sevt_typo no", { sevt_a: deploy })).toMatchObject({ _tag: "refuse" })
		expect(read("/allow if it is safe", { sevt_a: deploy })).toMatchObject({ _tag: "refuse" })
		expect(read("/answer yes", { sevt_a: deploy })).toMatchObject({ _tag: "refuse" })
		expect(read("/allow", { sevt_a: lookup })).toMatchObject({ _tag: "refuse" })
	})

	it("answers a server that asks for input with a JSON result, and refuses other text", () => {
		const asks = (...keys: ReadonlyArray<string>): WaitingCall => ({
			awaits: "result",
			name: "deploy",
			server: "docs",
			input: {
				input_requests: Object.fromEntries(
					keys.map((key) => [key, { method: "elicitation/create", params: { message: key } }]),
				),
			},
			inputTruncated: false,
		})
		const shown = describeWaitingCall("sess_1", "sevt_a", asks("region"))
		expect(shown[0]).toBe("[waits] docs asks for input for deploy (sevt_a)")
		expect(shown[1]).toContain('"message":"region"')
		expect(shown[2]).toContain('JSON result: {"action":"accept","content":{}}')
		const accept = { action: "accept", content: { region: "eu west" } }
		for (const text of [
			"",
			" eu",
			' "eu"',
			" {region: eu}",
			' {"region":"eu"}',
			' {"content":{"region":"eu"}}',
		]) {
			expect(read(`/answer${text}`, { sevt_a: asks("region") })).toMatchObject({
				_tag: "refuse",
				reason: expect.stringContaining("not a JSON result for each request"),
			})
		}
		for (const answer of [accept, { region: accept }]) {
			expect(
				read(`/answer ${JSON.stringify(answer)}`, { sevt_a: asks("region", "size") }),
			).toMatchObject({ _tag: "refuse" })
		}
		expect(
			read(`/answer ${JSON.stringify({ region: accept, size: { action: "decline" } })}`, {
				sevt_a: asks("region", "size"),
			}),
		).toMatchObject({ _tag: "send" })
		expect(
			read(`/answer ${JSON.stringify({ region: accept })}`, { sevt_a: asks("region") }),
		).toMatchObject({ _tag: "send" })
		expect(read("/answer eu", { sevt_a: asks("region", "size") })).toMatchObject({
			reason: expect.stringContaining(
				'{"region":{"action":"decline"},"size":{"action":"decline"}}',
			),
		})
		expect(read('/answer {"region":"eu"}', { sevt_a: { ...asks(), input: {} } })).toMatchObject({
			_tag: "send",
		})
		const result = JSON.stringify(accept)
		expect(read(`/answer ${result}`, { sevt_a: asks("region") })).toMatchObject({
			event: {
				type: "user.custom_tool_result",
				custom_tool_use_id: "sevt_a",
				content: [{ type: "text", text: result }],
			},
		})
	})

	it("answers a question with an option or with text, as the question allows", () => {
		expect(read("/answer two", { sevt_q: question({ options }) })).toMatchObject({
			event: { type: "user.answer", question_id: "sevt_q", selection: ["two"] },
		})
		expect(read("/answer three", { sevt_q: question({ options }) })).toMatchObject({
			_tag: "refuse",
			reason: 'The question takes no text. Its options: "one", "two".',
		})
		expect(
			read("/answer one, two", { sevt_q: question({ options, multi_select: true }) }),
		).toMatchObject({ event: { selection: ["one", "two"] } })
		expect(read("/answer blue", { sevt_q: question({}) })).toMatchObject({
			event: { selection: [], text: "blue" },
		})
	})

	it("says what each waiting call takes as its answer", () => {
		expect(
			[
				lookup,
				question({}),
				question({ options }),
				question({ options, multi_select: true }),
				question({ options, allow_text: true }),
				{ ...lookup, server: "docs" },
			].map(answerForm),
		).toEqual(["TEXT", "TEXT", "OPTION", "OPTION[,OPTION]", "OPTION or TEXT", "JSON"])
	})
})
