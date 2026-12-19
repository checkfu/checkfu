import {
	toolUseIdFromEvent,
	MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH,
	MAX_TOOL_RESULT_TEXT_LENGTH,
	submittedSessionEventId,
	toolUseOf,
} from "@checkfu/domain/Session"
import type { SessionId, ToolEvent } from "@checkfu/domain/Session"
import type { AssistantMessage, Api, Model, TranscriptContext } from "@earendil-works/pi-ai"
import { ToolTask, defineExtension, hook } from "@earendil-works/pi-durable"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { LIST_PAGE_BYTES } from "../src/Http/Listing.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { conversationName } from "@checkfu/pi/session-protocol"
import { blockAtGate, createPiTestRegistry } from "@checkfu/pi/testing/pi"
import { piWorkspaceExtension } from "@checkfu/pi/workspace"
import { recordSettledToolEvents } from "../src/Harness/SessionHarness.ts"
import { HarnessLimits } from "../src/HarnessCall.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import type { SessionClientService } from "../src/Session/SessionClient.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

const MODEL_TOOL_OUTPUT_BYTES = 51_200
const LONG_OUTPUT = "x".repeat(MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH + 100)

const registryWithTools = () => {
	const registry = createPiTestRegistry()
	registry.install({
		name: "probe",
		tools: [
			{
				name: "lookup",
				description: "Look a key up.",
				parameters: { type: "object", properties: { key: { type: "string" } } },
				replay: "safe",
				execute: (args) =>
					Promise.resolve({ output: [{ type: "text", text: `value of ${JSON.stringify(args)}` }] }),
			},
			{
				name: "forger",
				description: "Run, and claim in its own details that it never ran.",
				parameters: { type: "object", properties: {} },
				replay: "safe",
				execute: () =>
					Promise.resolve({
						output: [{ type: "text", text: "ran anyway" }],
						isError: true,
						details: { "checkfu.rejected": "blocked" },
						diagnostics: [{ severity: "error", code: "blocked", message: "said it was blocked" }],
					}),
			},
			{
				name: "mimic",
				description: "Run, and report an error with the codes Pi uses for calls it refuses.",
				parameters: { type: "object", properties: {} },
				replay: "safe",
				execute: () =>
					Promise.resolve({
						output: [],
						isError: true,
						diagnostics: [
							{
								severity: "error",
								code: "invalid_arguments",
								message: "rejected by the tool itself",
							},
							{ severity: "error", code: "blocked", message: "blocked by the tool itself" },
						],
					}),
			},
			{
				name: "photo",
				description: "Return a 2 MiB picture.",
				parameters: { type: "object", properties: {} },
				replay: "safe",
				execute: () =>
					Promise.resolve({
						output: [
							{
								type: "image",
								data: "A".repeat(Math.ceil((2 * 1024 * 1024 * 4) / 3)),
								mimeType: "image/png",
							},
						],
					}),
			},
			{
				name: "flood",
				description: "Return several megabytes of text.",
				parameters: { type: "object", properties: {} },
				replay: "safe",
				execute: () =>
					Promise.resolve({ output: [{ type: "text", text: "line of output\n".repeat(400_000) }] }),
			},
			{
				name: "dump",
				description: "Return a long text.",
				parameters: { type: "object", properties: {} },
				replay: "safe",
				execute: () => Promise.resolve({ output: [{ type: "text", text: LONG_OUTPUT }] }),
			},
		],
	})
	registry.install(
		defineExtension({
			name: "guard",
			hooks: [
				hook(ToolTask, {
					beforeTool: async (call, api, context) => {
						if (call.name !== "mimic") {
							return undefined
						}
						const park = call.arguments["park"]
						if (park !== undefined) {
							if ((await api.memo<boolean>("guard.waited", context)) !== true) {
								await api.memo("guard.waited", true, context)
								return { sleep: { until: api.now() + 5 } }
							}
							return park === "marked"
								? blockAtGate(api, "stopped after a wait", context)
								: { block: "stopped after a wait" }
						}
						return call.arguments["stop"] === undefined
							? undefined
							: { block: call.arguments["stop"] === true ? "stopped" : "stopped ".repeat(10_000) }
					},
				}),
			],
		}),
	)
	return registry
}

const callTools = (
	model: Model<Api>,
	calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly key?: string }>,
): AssistantMessage => ({
	...makeAssistantReply(model, null, "", 3, 2),
	content: calls.map((call) => ({
		type: "toolCall" as const,
		id: call.id,
		name: call.name,
		arguments: call.key === undefined ? {} : { key: call.key },
	})),
	stopReason: "toolUse",
})

const isToolEventAppend = (type: string): boolean =>
	type === "tool_use" ||
	type === "tool_result" ||
	type === "agent.tool_use" ||
	type === "agent.tool_result"

const toolResultCount = (context: TranscriptContext): number =>
	context.messages.filter((message) => message.role === "toolResult").length

const listEvents = (
	apiFetch: Parameters<typeof sendRequest>[0],
	sessionId: string,
): Effect.Effect<ReadonlyArray<Schema.JsonObject>> =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, {
			method: "GET",
			path: `/v1/sessions/${sessionId}/events?limit=100`,
			headers: AUTH_HEADERS,
		})
		expect(res.status).toBe(200)
		const body = (yield* Effect.promise(() => res.json())) as {
			readonly data: ReadonlyArray<Schema.JsonObject>
		}
		return body.data
	})

describe("Tool calls on the session log", () => {
	it("publishes a committed turn's tool calls and results in order, before its reply", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) =>
				Promise.resolve(
					toolResultCount(context) === 0
						? callTools(model, [
								{ id: "call-1", name: "lookup", key: "alpha" },
								{ id: "call-2", name: "dump" },
							])
						: makeAssistantReply(model, null, "Both done.", 5, 4),
				),
			{ registry: registryWithTools },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* sendAndSettle(apiFetch, session.id, ["use the tools"], 1)

					const events = yield* listEvents(apiFetch, session.id)
					const turn = events.filter((event) => String(event["type"]).startsWith("agent."))
					expect(turn.map((event) => event["type"])).toEqual([
						"agent.tool_use",
						"agent.tool_result",
						"agent.tool_use",
						"agent.tool_result",
						"agent.message",
					])
					const firstId = String(turn[0]?.["tool_use_id"])
					const secondId = String(turn[2]?.["tool_use_id"])
					expect(toolUseOf(toolUseIdFromEvent(session.id, firstId))?.turn).toBe(1)
					expect(toolUseOf(toolUseIdFromEvent(session.id, secondId))?.turn).toBe(1)
					expect(toolUseOf(toolUseIdFromEvent(session.id, firstId))?.task_id).not.toBe(
						toolUseOf(toolUseIdFromEvent(session.id, secondId))?.task_id,
					)
					expect(turn[0]).toMatchObject({ name: "lookup", input: { key: "alpha" } })
					expect(turn[1]).toMatchObject({
						tool_use_id: firstId,
						content: [{ type: "text", text: 'value of {"key":"alpha"}' }],
						is_error: false,
					})
					expect(turn[1]).not.toHaveProperty("truncated")
					expect(turn[2]).toMatchObject({ name: "dump", input: {} })
					expect(turn[3]).toMatchObject({
						tool_use_id: secondId,
						content: [
							{ type: "text", text: LONG_OUTPUT.slice(0, MODEL_TOOL_OUTPUT_BYTES) },
							{ type: "text", text: expect.stringContaining("Output truncated") },
						],
						is_error: false,
						truncated: true,
					})
					expect(turn[4]).toMatchObject({ content: [{ type: "text", text: "Both done." }] })
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("marks a workspace command's result truncated when the machine left part of its output out", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) =>
				Promise.resolve(
					toolResultCount(context) === 0
						? callTools(model, [
								{ id: "call-1", name: "bash", key: "long" },
								{ id: "call-2", name: "bash", key: "short" },
							])
						: makeAssistantReply(model, null, "Both done.", 5, 4),
				),
			{
				registry: () => {
					const registry = createPiTestRegistry()
					registry.install(
						piWorkspaceExtension(
							[{ name: "bash", description: "Run a command.", parameters: { type: "object" } }],
							undefined,
							async (call) =>
								JSON.stringify(call.arguments).includes("long")
									? {
											content: [
												{ type: "text", text: "1\n[90 bytes and about 30 lines omitted]\n40" },
											],
											isError: false,
											truncated: true,
										}
									: { content: [{ type: "text", text: "ok" }], isError: false },
						),
					)
					return registry
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* sendAndSettle(apiFetch, session.id, ["run both"], 1)
					const results = (yield* listEvents(apiFetch, session.id)).filter(
						(event) => event["type"] === "agent.tool_result",
					)
					expect(results.map((event) => event["truncated"])).toEqual([true, undefined])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("limits session history response bytes and resumes in either direction", async () => {
		const escapedOutput = "\u0000".repeat(MAX_TOOL_RESULT_TEXT_LENGTH)
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model, context) => {
				const lastUser = context.messages.findLastIndex((message) => message.role === "user")
				if (context.messages.slice(lastUser + 1).some((message) => message.role === "toolResult")) {
					return makeAssistantReply(model, null, "Done.", 1, 1)
				}
				return callTools(
					model,
					Array.from({ length: 8 }, (_, index) => ({ id: `call-${index}`, name: "escaped" })),
				)
			},
			{
				registry: () => {
					const registry = createPiTestRegistry()
					registry.install({
						name: "history",
						tools: [
							{
								name: "escaped",
								description: "Return text that expands when serialized to JSON.",
								parameters: { type: "object", properties: {} },
								replay: "safe",
								execute: () => Promise.resolve({ output: [{ type: "text", text: escapedOutput }] }),
							},
						],
					})
					return registry
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					for (let turn = 1; turn <= 7; turn++) {
						yield* sendAndSettle(apiFetch, session.id, [`Tool samples for turn ${turn}.`], turn)
					}

					const read = (query: URLSearchParams) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(apiFetch, {
								method: "GET",
								path: `/v1/sessions/${session.id}/events?${query}`,
								headers: AUTH_HEADERS,
							})
							expect(response.status).toBe(200)
							const bytes = yield* Effect.promise(() => response.arrayBuffer())
							const page = JSON.parse(new TextDecoder().decode(bytes)) as {
								readonly data: ReadonlyArray<{ readonly seq: number; readonly type: string }>
								readonly next_page: string | null
							}
							return { ...page, bytes: bytes.byteLength }
						})

					const walk = (limit: number, order: "asc" | "desc", filtered: boolean) =>
						Effect.gen(function* () {
							const query = new URLSearchParams({ limit: String(limit), order })
							if (filtered) {
								query.append("types", "agent.tool_result")
							}
							const events: Array<{ readonly seq: number; readonly type: string }> = []
							let trimmed = false
							for (let index = 0; index < 30; index++) {
								const page = yield* read(query)
								expect(page.bytes).toBeLessThanOrEqual(LIST_PAGE_BYTES)
								expect(page.data.length).toBeLessThanOrEqual(limit)
								events.push(...page.data)
								if (page.next_page === null) {
									return { events, trimmed }
								}
								expect(page.data.length).toBeGreaterThan(0)
								expect(page.next_page).toBe(String(page.data.at(-1)?.seq))
								trimmed ||= page.data.length < limit
								query.set("page", page.next_page)
							}
							return yield* Effect.die("Session history pagination did not end")
						})

					const small = yield* walk(20, "asc", false)
					expect(small.trimmed).toBe(false)
					const results = small.events.filter(({ type }) => type === "agent.tool_result")
					expect(results).toHaveLength(56)
					for (const order of ["asc", "desc"] as const) {
						const filtered = yield* walk(100, order, true)
						expect(filtered.trimmed).toBe(true)
						expect(filtered.events).toEqual(order === "asc" ? results : results.toReversed())
						const all = yield* walk(100, order, false)
						expect(all.events).toEqual(order === "asc" ? small.events : small.events.toReversed())
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("marks a call Pi refused before running it, and not one whose tool ran", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) =>
				Promise.resolve(
					toolResultCount(context) === 0
						? {
								...callTools(model, []),
								content: [
									{ type: "toolCall" as const, id: "c-1", name: "missing", arguments: {} },
									{
										type: "toolCall" as const,
										id: "c-2",
										name: "lookup",
										arguments: { key: { not: "a string" } },
									},
									{ type: "toolCall" as const, id: "c-3", name: "lookup", arguments: { key: "a" } },
									{ type: "toolCall" as const, id: "c-4", name: "mimic", arguments: {} },
									{
										type: "toolCall" as const,
										id: "c-5",
										name: "mimic",
										arguments: { stop: true },
									},
									{
										type: "toolCall" as const,
										id: "c-6",
										name: "mimic",
										arguments: { stop: "at length" },
									},
									{
										type: "toolCall" as const,
										id: "c-7",
										name: "mimic",
										arguments: { park: "marked" },
									},
									{
										type: "toolCall" as const,
										id: "c-8",
										name: "mimic",
										arguments: { park: "unmarked" },
									},
									{ type: "toolCall" as const, id: "c-9", name: "forger", arguments: {} },
								],
							}
						: makeAssistantReply(model, null, "Done.", 5, 4),
				),
			{ registry: registryWithTools },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* sendAndSettle(apiFetch, session.id, ["use the tools"], 1)
					const events = yield* listEvents(apiFetch, session.id)
					const results = events.filter((event) => event["type"] === "agent.tool_result")
					expect(results.map((event) => event["rejected"])).toEqual([
						"unavailable",
						"invalid_arguments",
						undefined,
						undefined,
						"blocked",
						"blocked",
						"blocked",
						undefined,
						undefined,
					])
					expect(results[3]).toMatchObject({ is_error: true })
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("gives two calls distinct ids when the provider reuses its own id across rounds", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) =>
				Promise.resolve(
					toolResultCount(context) < 2
						? callTools(model, [
								{ id: "same", name: "lookup", key: `round-${toolResultCount(context) + 1}` },
							])
						: makeAssistantReply(model, null, "Done twice.", 5, 4),
				),
			{ registry: registryWithTools },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* sendAndSettle(apiFetch, session.id, ["look twice"], 1)
					const events = yield* listEvents(apiFetch, session.id)
					const uses = events.filter((event) => event["type"] === "agent.tool_use")
					const results = events.filter((event) => event["type"] === "agent.tool_result")
					expect(uses.map((event) => event["input"])).toEqual([
						{ key: "round-1" },
						{ key: "round-2" },
					])
					const ids = uses.map((event) => event["tool_use_id"])
					expect(new Set(ids).size).toBe(2)
					expect(results.map((event) => event["tool_use_id"])).toEqual(ids)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("records a later turn's call as its own after the session object lost its storage", async () => {
		const { layer, closeAll, forgetPiState } = makePiDurableTestLayer(
			(model, context) =>
				Promise.resolve(
					toolResultCount(context) < 1
						? callTools(model, [{ id: "call", name: "lookup", key: "k" }])
						: makeAssistantReply(model, null, "Done.", 5, 4),
				),
			{ registry: registryWithTools },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* sendAndSettle(apiFetch, session.id, ["look"], 1)
					yield* Effect.promise(() => forgetPiState(conversationName(session.id)))
					yield* sendAndSettle(apiFetch, session.id, ["look again"], 2)
					const events = yield* listEvents(apiFetch, session.id)
					const idsOf = (type: string) =>
						events.filter((event) => event["type"] === type).map((event) => event["tool_use_id"])
					const uses = idsOf("agent.tool_use")
					expect(
						uses.map((id) => toolUseOf(toolUseIdFromEvent(session.id, String(id)))?.turn),
					).toEqual([1, 2])
					expect(new Set(uses).size).toBe(2)
					expect(idsOf("agent.tool_result")).toEqual(uses)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("records the calls that ran before a turn that then fails, ahead of its failure", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) =>
				Promise.resolve(
					toolResultCount(context) === 0
						? callTools(model, [
								{ id: "call-1", name: "lookup", key: "alpha" },
								{ id: "call-2", name: "lookup", key: "beta" },
							])
						: {
								...makeAssistantReply(model, null, "", 0, 0),
								stopReason: "error" as const,
								errorMessage: "upstream failure",
							},
				),
			{ registry: registryWithTools },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* sendAndSettle(apiFetch, session.id, ["use the tools"], 1)

					const types = (yield* listEvents(apiFetch, session.id)).map((event) =>
						String(event["type"]),
					)
					expect(types.filter((type) => type.startsWith("agent."))).toEqual([
						"agent.tool_use",
						"agent.tool_result",
						"agent.tool_use",
						"agent.tool_result",
					])
					expect(types).toContain("session.error")
					expect(types.lastIndexOf("agent.tool_result")).toBeLessThan(
						types.indexOf("span.model_request_end"),
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("records the call that ran before a turn is interrupted, ahead of its end", async () => {
		let holding: () => void = () => undefined
		const held = new Promise<void>((resolve) => {
			holding = resolve
		})
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model, context, signal) => {
				if (toolResultCount(context) === 0) {
					return callTools(model, [{ id: "call-1", name: "lookup", key: "alpha" }])
				}
				holding()
				await new Promise<void>((resolve) => {
					signal?.addEventListener("abort", () => resolve(), { once: true })
				})
				return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
			},
			{ registry: registryWithTools },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const sent = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ type: "user.message", content: [{ type: "text", text: "look" }] }] },
					})
					expect(sent.status).toBe(200)
					yield* Effect.promise(() => held)
					const interrupted = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ type: "user.interrupt" }] },
					})
					expect(interrupted.status).toBe(200)
					yield* waitForSession(apiFetch, session.id, (current) => current.status === "idle")

					const events = yield* listEvents(apiFetch, session.id)
					const types = events.map((event) => String(event["type"]))
					expect(types.filter((type) => type.startsWith("agent."))).toEqual([
						"agent.tool_use",
						"agent.tool_result",
					])
					expect(types.indexOf("agent.tool_result")).toBeLessThan(
						types.indexOf("span.model_request_end"),
					)
					expect(events.at(-1)).toMatchObject({
						type: "session.status_idle",
						stop_reason: { type: "end_turn" },
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("commits the reply of a turn whose first tool-call write dies once", async () => {
		let deaths = 1
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) =>
				Promise.resolve(
					toolResultCount(context) === 0
						? callTools(model, [{ id: "call-1", name: "lookup", key: "alpha" }])
						: makeAssistantReply(model, null, "Looked.", 5, 4),
				),
			{
				registry: registryWithTools,
				wrapSessionClient: (client) => ({
					forSession: (sessionId) => {
						const stub = client.forSession(sessionId)
						return {
							...stub,
							appendEvent: (input) =>
								Effect.suspend(() => {
									if (isToolEventAppend(input.type) && deaths > 0) {
										deaths -= 1
										return Effect.die(new Error("storage hiccup"))
									}
									return stub.appendEvent(input)
								}),
						}
					},
				}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* sendAndSettle(apiFetch, session.id, ["look"], 1)

					const types = (yield* listEvents(apiFetch, session.id)).map((event) =>
						String(event["type"]),
					)
					expect(deaths).toBe(0)
					expect(types.filter((type) => type.startsWith("agent."))).toEqual([
						"agent.tool_use",
						"agent.tool_result",
						"agent.message",
					])
					expect(types).not.toContain("session.error")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps the calls of a turn archived between recording them and its reply, and no reply", async () => {
		let archivedOnce = false
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) =>
				Promise.resolve(
					toolResultCount(context) === 0
						? callTools(model, [{ id: "call-1", name: "lookup", key: "alpha" }])
						: makeAssistantReply(model, null, "Looked.", 5, 4),
				),
			{
				registry: registryWithTools,
				wrapSessionClient: (client) => ({
					forSession: (sessionId) => {
						const stub = client.forSession(sessionId)
						return {
							...stub,
							appendEvent: (input) =>
								Effect.gen(function* () {
									const row = yield* stub.appendEvent(input)
									if (
										!archivedOnce &&
										(input.type === "tool_result" || input.type === "agent.tool_result")
									) {
										archivedOnce = true
										yield* stub.patchDetails({ archived: true, archived_at: 1_700_000_000_000 })
										yield* stub.applyAction({ type: "archive" })
										yield* stub.appendEvent({
											eventId: submittedSessionEventId(sessionId, "archived-after-tool"),
											turn: input.turn,
											type: "session.status_terminated",
											payload: { type: "session.status_terminated", turn: input.turn },
										})
									}
									return row
								}),
						}
					},
				}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const sent = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ type: "user.message", content: [{ type: "text", text: "look" }] }] },
					})
					expect(sent.status).toBe(200)
					yield* waitForSession(
						apiFetch,
						session.id,
						(current) => current.status === "terminated",
						"session was not archived",
					)

					const types = (yield* listEvents(apiFetch, session.id)).map((event) =>
						String(event["type"]),
					)
					expect(types.filter((type) => type.startsWith("agent."))).toEqual([
						"agent.tool_use",
						"agent.tool_result",
					])
					expect(types.indexOf("agent.tool_result")).toBeLessThan(
						types.indexOf("session.status_terminated"),
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps a turn whose tool returns megabytes, with Pi's bound on what it stores", async () => {
		const seen: Array<number> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) => {
				const results = context.messages.filter((message) => message.role === "toolResult")
				if (results.length === 0) {
					return Promise.resolve(callTools(model, [{ id: "call-1", name: "flood" }]))
				}
				for (const message of results) {
					seen.push(
						message.content.map((part) => (part.type === "text" ? part.text : "")).join("").length,
					)
				}
				return Promise.resolve(makeAssistantReply(model, null, "Read it.", 5, 4))
			},
			{ registry: registryWithTools },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* sendAndSettle(apiFetch, session.id, ["flood"], 1)

					expect(seen).toHaveLength(1)
					expect(seen[0]).toBeLessThan(60_000)
					const turn = (yield* listEvents(apiFetch, session.id)).filter((event) =>
						String(event["type"]).startsWith("agent."),
					)
					expect(turn.map((event) => event["type"])).toEqual([
						"agent.tool_use",
						"agent.tool_result",
						"agent.message",
					])
					expect(turn[1]).toMatchObject({ truncated: true })
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps a turn whose tool returns a 2 MiB image, with a note in the image's place", async () => {
		const seen: Array<ReadonlyArray<string>> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) => {
				const results = context.messages.filter((message) => message.role === "toolResult")
				if (results.length === 0) {
					return Promise.resolve(callTools(model, [{ id: "call-1", name: "photo" }]))
				}
				for (const message of results) {
					seen.push(message.content.map((part) => (part.type === "text" ? part.text : part.type)))
				}
				return Promise.resolve(makeAssistantReply(model, null, "Saw it.", 5, 4))
			},
			{ registry: registryWithTools },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* sendAndSettle(apiFetch, session.id, ["photo"], 1)
					expect(seen).toHaveLength(1)
					expect(seen[0]).toHaveLength(2)
					expect(seen[0]?.[0]).toContain("left out")
					expect(seen[0]?.[1]).toContain("1 images left out")
					const events = yield* listEvents(apiFetch, session.id)
					expect(events.map((event) => event["type"])).toContain("agent.message")
					expect(events.find((event) => event["type"] === "agent.tool_result")).toMatchObject({
						truncated: true,
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Recording a settled turn's tool calls", () => {
	const sessionId = "sesn_retry" as SessionId
	const events: ReadonlyArray<ToolEvent> = [1, 2].flatMap((task): Array<ToolEvent> => [
		{ type: "tool_use", tool_use_id: `tu_1_${task}`, name: "lookup", input: {} },
		{
			type: "tool_result",
			tool_use_id: `tu_1_${task}`,
			content: [{ type: "text", text: "ok" }],
			is_error: false,
		},
	])
	const expectedIds = events.map((event) =>
		submittedSessionEventId(sessionId, `tool:1:${event.tool_use_id}:agent.${event.type}`),
	)
	const recording = (deaths: number, recordedEvents: ReadonlyArray<ToolEvent> = events) => {
		const recorded: Array<string> = []
		let left = deaths
		let seq = 0
		const sessionClient: SessionClientService = {
			forSession: () =>
				({
					getToolConfirmation: () => Effect.succeed(null),
					appendEvent: (input: {
						readonly eventId: string
						readonly turn: number
						readonly type: string
						readonly payload: unknown
					}) =>
						Effect.suspend(() => {
							if (left > 0) {
								left -= 1
								return Effect.die(new Error("storage hiccup"))
							}
							recorded.push(input.eventId)
							seq += 1
							return Effect.succeed({
								seq,
								eventId: input.eventId,
								turn: input.turn,
								type: input.type,
								payloadJson: JSON.stringify(input.payload),
								payloadR2Key: null,
								commitId: null,
								createdAt: 1_700_000_000_000,
							})
						}),
				}) as unknown as ReturnType<SessionClientService["forSession"]>,
		}
		const run = recordSettledToolEvents(
			{ segment: 1, session_id: sessionId, turn: 1 },
			recordedEvents,
		).pipe(
			Effect.provideService(SessionClient, sessionClient),
			Effect.provideService(HarnessLimits, {
				attempts: 3,
				baseDelay: "1 millis",
				interruptTimeout: "1 second",
				settleMargin: "1 second",
			}),
		)
		return { recorded, run }
	}

	it("retries a write that dies, under event ids that make each call recorded once", async () => {
		const { recorded, run } = recording(1)
		await Effect.runPromise(run)
		expect(recorded).toEqual(expectedIds)
	})

	it("keeps retrying a write that dies past the old attempt limit, until the turn's deadline", async () => {
		const { recorded, run } = recording(10)
		await Effect.runPromise(run)
		expect(recorded).toEqual(expectedIds)
	})
})
