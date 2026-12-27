import { getCurrentTools } from "@earendil-works/pi-ai"
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

interface Event {
	readonly id: string
	readonly type: string
	readonly name?: string
	readonly input?: unknown
	readonly stop_reason?: { readonly type: string; readonly event_ids?: ReadonlyArray<string> }
}

const call = <A>(
	apiFetch: ApiFetch,
	method: "GET" | "POST",
	path: string,
	body?: unknown,
	key?: string,
) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, {
			method,
			path,
			headers: key === undefined ? AUTH_HEADERS : { ...AUTH_HEADERS, "Idempotency-Key": key },
			...(body === undefined ? {} : { body }),
		})
		return { status: res.status, body: (yield* Effect.promise(() => res.json())) as A }
	})

const QUESTION = {
	question: "Which regions should the release go to?",
	options: [
		{ label: "Europe", value: "eu" },
		{ label: "United States", value: "us" },
		{ label: "Asia", value: "asia" },
	],
	multi_select: true,
}

const toolResults = (context: TranscriptContext): ReadonlyArray<string> =>
	context.messages.flatMap((message) =>
		message.role === "toolResult"
			? message.content.flatMap((block) => (block.type === "text" ? [block.text] : []))
			: [],
	)

describe("ask_user", () => {
	it.each(["header", "event"])(
		"validates answers and replays a %s retry without answering twice",
		async (mode) => {
			const seen: Array<ReadonlyArray<string>> = []
			const { layer, closeAll } = makePiDurableTestLayer(
				(model, context) => {
					const results = toolResults(context)
					seen.push(results)
					if (results.length > 0) {
						return Promise.resolve(
							makeAssistantReply(model, null, `Releasing to ${results[0]}`, 3, 2),
						)
					}
					const asking: AssistantMessage = {
						...makeAssistantReply(model, null, "", 3, 2),
						content: [{ type: "toolCall", id: "ask-1", name: "ask_user", arguments: QUESTION }],
						stopReason: "toolUse",
					}
					return Promise.resolve(asking)
				},
				{ mcpTools: [] },
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
							name: "Releaser",
							model: "gpt-4o-mini",
							tools: [{ type: "agent_toolset", configs: [{ name: "ask_user", enabled: true }] }],
						})
						const env = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/environments", {
							name: "Env",
						})
						const session = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/sessions", {
							agent: agent.body.id,
							environment_id: env.body.id,
						})
						const id = session.body.id
						const events = () =>
							Effect.map(
								call<{ readonly data: ReadonlyArray<Event> }>(
									apiFetch,
									"GET",
									`/v1/sessions/${id}/events`,
								),
								({ body }) => body.data,
							)
						const send = (event: unknown, key?: string) =>
							call<unknown>(apiFetch, "POST", `/v1/sessions/${id}/events`, { events: [event] }, key)

						yield* send({ type: "user.message", content: [{ type: "text", text: "Ship it" }] })
						const paused = yield* events().pipe(
							Effect.repeat({
								until: (all) => all.some((event) => event.stop_reason?.type === "requires_action"),
								schedule: Schedule.spaced("20 millis"),
								times: 200,
							}),
						)
						const asked = paused.find((event) => event.type === "agent.custom_tool_use")
						expect(asked).toMatchObject({ name: "ask_user", input: QUESTION })
						expect(paused.find((event) => event.stop_reason !== undefined)?.stop_reason).toEqual({
							type: "requires_action",
							event_ids: [asked?.id],
						})
						const answer = (selection: ReadonlyArray<string>, text?: string) => ({
							type: "user.answer",
							question_id: asked?.id,
							selection,
							...(text === undefined ? {} : { text }),
						})

						expect((yield* send(answer(["mars"]))).status).toBe(400)
						expect((yield* send(answer(["eu"], "and fast"))).status).toBe(400)
						expect((yield* send(answer([]))).status).toBe(400)
						expect((yield* send({ ...answer(["eu"]), question_id: "nope" })).status).toBe(409)
						const unchecked = yield* send({
							type: "user.custom_tool_result",
							custom_tool_use_id: asked?.id,
							content: [{ type: "text", text: "mars" }],
						})
						expect(unchecked).toMatchObject({
							status: 400,
							body: {
								error: {
									message: `${asked?.id} is a question: answer it with user.answer and the picked values, so the answer is checked against the question.`,
								},
							},
						})
						const chosen = {
							...answer(["eu", "asia"]),
							...(mode === "event" ? { id: "region_answer" } : {}),
						}
						const key = mode === "event" ? undefined : "send-answer"
						const accepted = yield* send(chosen, key)
						expect(accepted.status).toBe(200)
						expect(yield* send(chosen, key)).toEqual(accepted)

						expect((yield* send({ ...chosen, selection: ["us"] }, key)).status).toBe(409)
						expect((yield* send(answer(["eu", "asia"]), "different")).status).toBe(409)
						expect((yield* send(answer(["us"]))).status).toBe(409)
						const refused = yield* call(
							apiFetch,
							"POST",
							`/v1/sessions/${id}/events`,
							{
								events: [
									{ type: "user.message", content: [{ type: "text", text: "Do not send this." }] },
									answer(["us"]),
								],
							},
							"new-batch",
						)
						expect(refused.status).toBe(409)

						const done = yield* events().pipe(
							Effect.repeat({
								until: (all) =>
									all.some(
										(event) =>
											event.type === "session.status_idle" &&
											event.stop_reason?.type === "end_turn",
									),
								schedule: Schedule.spaced("20 millis"),
								times: 200,
							}),
						)
						expect(done.filter((event) => event.type === "user.message")).toHaveLength(1)
						expect(done.filter((event) => event.type === "user.custom_tool_result")).toHaveLength(1)
						expect(seen.at(-1)).toEqual(['{"selection":["eu","asia"]}'])
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		},
	)

	it("refuses a question whose options repeat a value, as a tool error the model reads", async () => {
		const seen: Array<ReadonlyArray<string>> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) => {
				const results = toolResults(context)
				seen.push(results)
				if (results.length > 0) {
					return Promise.resolve(makeAssistantReply(model, null, "Asked again", 3, 2))
				}
				const asking: AssistantMessage = {
					...makeAssistantReply(model, null, "", 3, 2),
					content: [
						{
							type: "toolCall",
							id: "ask-dup",
							name: "ask_user",
							arguments: {
								question: "Which one?",
								options: [
									{ label: "A", value: "a" },
									{ label: "A2", value: "a" },
								],
							},
						},
					],
					stopReason: "toolUse",
				}
				return Promise.resolve(asking)
			},
			{ mcpTools: [] },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Asker",
						model: "gpt-4o-mini",
						tools: [{ type: "agent_toolset", configs: [{ name: "ask_user", enabled: true }] }],
					})
					const env = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/environments", {
						name: "Env",
					})
					const session = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: env.body.id,
					})
					const run = yield* call<{ readonly stop_reason?: { readonly type: string } }>(
						apiFetch,
						"POST",
						`/v1/sessions/${session.body.id}/runs`,
						{ prompt: "Ask me", wait: true, timeout_ms: 10_000 },
					)
					expect(run.status).toBe(201)
					expect(run.body.stop_reason?.type).not.toBe("requires_action")
					expect(seen.at(-1)).toEqual([
						expect.stringContaining(
							'Tool call blocked: The question offers the value "a" twice: give each option its own value.',
						),
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("is not offered unless the agent turns it on", async () => {
		const offered: Array<ReadonlyArray<string>> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) => {
				offered.push(getCurrentTools(context.messages).map(({ name }) => name))
				return Promise.resolve(makeAssistantReply(model, null, "Hi", 1, 1))
			},
			{ mcpTools: [] },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Plain",
						model: "gpt-4o-mini",
						tools: [
							{
								type: "custom",
								name: "lookup",
								description: "Look a key up.",
								input_schema: { type: "object", properties: {} },
							},
						],
					})
					const env = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/environments", {
						name: "Env",
					})
					const session = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: env.body.id,
					})
					yield* call(apiFetch, "POST", `/v1/sessions/${session.body.id}/runs`, {
						prompt: "Hello",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(offered.length).toBeGreaterThan(0)
					expect(offered[0]).toContain("lookup")
					expect(offered[0]).not.toContain("ask_user")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})
