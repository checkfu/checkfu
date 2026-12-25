import { isContextChangeRequest } from "@checkfu/pi/session-protocol"
import { TraceParent } from "@checkfu/sdk/Schemas"
import type { SessionTurnTrace, TraceAttribute, TraceSpan } from "@checkfu/sdk/Traces"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { SessionModelRequestRecord } from "./SessionRuntimeStore.ts"
import type { SessionObjectShape } from "./SessionDoDef.ts"
import type { SessionEventRow } from "./SessionStore.ts"

const SERVER = 2
const CLIENT = 3
const UNSET = { code: 0 } as const
const OK = { code: 1 } as const

/** What a tool call's and its result's stored payloads say that a span needs. */
const ToolPayload = Schema.fromJsonString(
	Schema.Struct({
		tool_use_id: Schema.optionalKey(Schema.String),
		custom_tool_use_id: Schema.optionalKey(Schema.String),
		name: Schema.optionalKey(Schema.String),
		mcp_server_name: Schema.optionalKey(Schema.String),
		subagent_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
		is_error: Schema.optionalKey(Schema.Boolean),
	}),
)
const decodeToolPayload = Schema.decodeUnknownOption(ToolPayload)

/** The events a tool call starts as, and those its result comes back as. */
const TOOL_CALLS = new Set(["agent.tool_use", "agent.mcp_tool_use", "agent.custom_tool_use"])
const TOOL_RESULTS = new Set([
	"agent.tool_result",
	"agent.mcp_tool_result",
	"user.custom_tool_result",
])
const TRACE_PAYLOAD_TYPES = ["user.message", ...TOOL_CALLS, ...TOOL_RESULTS]
const ENDS_TURN = new Set(["session.status_idle", "session.status_terminated"])

const nanos = (ms: number): string => (BigInt(Math.trunc(ms)) * 1_000_000n).toString()
const text = (key: string, value: string): TraceAttribute => ({
	key,
	value: { stringValue: value },
})
const whole = (key: string, value: number): TraceAttribute => ({
	key,
	value: { intValue: String(Math.trunc(value)) },
})

const OpeningMessage = Schema.fromJsonString(
	Schema.Struct({ traceparent: Schema.optionalKey(TraceParent) }),
)
const decodeOpeningMessage = Schema.decodeUnknownOption(OpeningMessage)

/** The trace and span the turn's first message named as its parent, if it named one. */
const callerParent = (events: ReadonlyArray<SessionEventRow>) => {
	const opening = events.find((row) => row.type === "user.message")
	const traceparent =
		opening === undefined
			? undefined
			: Option.getOrUndefined(decodeOpeningMessage(opening.payloadJson))?.traceparent
	const [, traceId, spanId] = traceparent?.split("-") ?? []
	return traceId === undefined || spanId === undefined ? undefined : { traceId, spanId }
}

/** The trace a turn is in and what makes its span ids, from the message that started it. */
const turnIds = (
	digest: Digest.Digest["Service"],
	sessionId: string,
	turn: number,
	events: ReadonlyArray<SessionEventRow>,
) =>
	Effect.gen(function* () {
		const utf8 = new TextEncoder()
		// the caller's own trace, when the message that started the turn named one
		const parent = callerParent(events)
		const traceId =
			parent?.traceId ??
			(yield* digest.digestHex(Digest.sha256, utf8.encode(`trace:${sessionId}:${turn}`))).slice(
				0,
				32,
			)
		const spanScope = parent === undefined ? traceId : `${traceId}:${sessionId}:${turn}`
		const spanId = (key: string) =>
			Effect.map(digest.digestHex(Digest.sha256, utf8.encode(`${spanScope}:${key}`)), (hex) =>
				hex.slice(0, 16),
			)
		return { parent, traceId, spanId }
	})

const payloadOf = (row: SessionEventRow) =>
	Option.getOrUndefined(decodeToolPayload(row.payloadJson))

/**
 * One turn of a session as a trace: the turn is the root span, and each model request and tool
 * call a span under it. The ids come from the session, the turn and each thing's own id, so the
 * same turn always reads as the same trace.
 */
const turnTrace = (
	digest: Digest.Digest["Service"],
	input: {
		readonly sessionId: string
		readonly turn: number
		readonly events: ReadonlyArray<SessionEventRow>
		readonly requests: ReadonlyArray<SessionModelRequestRecord>
	},
): Effect.Effect<SessionTurnTrace> =>
	Effect.gen(function* () {
		const { parent, traceId, spanId } = yield* turnIds(
			digest,
			input.sessionId,
			input.turn,
			input.events,
		)
		const times = [
			...input.events.map((row) => row.createdAt),
			...input.requests.flatMap((request) => [request.started_at, request.settled_at ?? 0]),
		].filter((at) => at > 0)
		const start = Math.min(...times)
		const end = Math.max(...times)
		const last = input.events.at(-1)
		const failed = input.events.some((row) => row.type === "session.error")
		const root = yield* spanId("turn")
		const span = (
			key: string,
			fields: Omit<TraceSpan, "traceId" | "spanId" | "parentSpanId">,
		): Effect.Effect<TraceSpan> =>
			Effect.map(spanId(key), (id) => ({ traceId, spanId: id, parentSpanId: root, ...fields }))

		const models = yield* Effect.forEach(input.requests, (request) =>
			span(`model:${request.request_id}`, {
				name: request.request_id.startsWith("compact_")
					? `compact ${request.model}`
					: `chat ${request.model}`,
				kind: CLIENT,
				startTimeUnixNano: nanos(request.started_at),
				endTimeUnixNano: nanos(request.settled_at ?? end),
				attributes: [
					text("gen_ai.provider.name", request.provider),
					text("gen_ai.request.model", request.model),
					whole("gen_ai.usage.input_tokens", request.input_tokens),
					whole("gen_ai.usage.output_tokens", request.output_tokens),
					...(request.status === "settled" && request.priced
						? [whole("checkfu.cost_micro_usd", request.cost_micro_usd)]
						: []),
				],
				status:
					request.status === "failed" ? { code: 2 } : request.status === "settled" ? OK : UNSET,
			}),
		)

		const results = new Map(
			input.events.flatMap((row) => {
				const payload = TOOL_RESULTS.has(row.type) ? payloadOf(row) : undefined
				const id = payload?.tool_use_id ?? payload?.custom_tool_use_id
				return id === undefined || payload === undefined ? [] : [[id, { row, payload }] as const]
			}),
		)
		const tools = yield* Effect.forEach(
			input.events.flatMap((row) => {
				const payload = TOOL_CALLS.has(row.type) ? payloadOf(row) : undefined
				return payload?.tool_use_id === undefined ? [] : [{ row, payload, id: payload.tool_use_id }]
			}),
			({ row, payload, id }) => {
				const result = results.get(id)
				const name = payload.name ?? "tool"
				return span(`tool:${id}`, {
					name: `execute_tool ${name}`,
					kind: CLIENT,
					startTimeUnixNano: nanos(row.createdAt),
					endTimeUnixNano: nanos(result?.row.createdAt ?? end),
					attributes: [
						text("gen_ai.tool.name", name),
						text("gen_ai.tool.call.id", id),
						text("checkfu.event_type", row.type),
						...(payload.mcp_server_name === undefined
							? []
							: [text("checkfu.mcp_server_name", payload.mcp_server_name)]),
						...(payload.subagent_id === undefined || payload.subagent_id === null
							? []
							: [text("checkfu.subagent_id", payload.subagent_id)]),
					],
					status:
						result === undefined ? UNSET : result.payload.is_error === true ? { code: 2 } : OK,
				})
			},
		)

		const turnSpan: TraceSpan = {
			traceId,
			spanId: root,
			...(parent === undefined ? {} : { parentSpanId: parent.spanId }),
			name: `turn ${input.turn}`,
			kind: SERVER,
			startTimeUnixNano: nanos(start),
			endTimeUnixNano: nanos(end),
			attributes: [text("checkfu.session_id", input.sessionId), whole("checkfu.turn", input.turn)],
			status: failed ? { code: 2 } : last !== undefined && ENDS_TURN.has(last.type) ? OK : UNSET,
		}
		return {
			resourceSpans: [
				{
					resource: { attributes: [text("service.name", "checkfu")] },
					scopeSpans: [{ scope: { name: "checkfu" }, spans: [turnSpan, ...models, ...tools] }],
				},
			],
		}
	})

/** The span of one tool call of a turn, for work the call starts elsewhere to join its trace. */
export const toolTraceparent = (
	digest: Digest.Digest["Service"],
	session: Pick<SessionObjectShape, "readTurnEvents">,
	sessionId: string,
	turn: number,
	toolUseId: string,
): Effect.Effect<string> =>
	Effect.gen(function* () {
		const events = yield* session.readTurnEvents(turn, ["user.message"])
		const { traceId, spanId } = yield* turnIds(digest, sessionId, turn, events)
		return `00-${traceId}-${yield* spanId(`tool:${toolUseId}`)}-01`
	})

/** An absent turn has no trace. Retry attempts read the latest persisted requests. */
export const readTurnTrace = (
	digest: Digest.Digest["Service"],
	session: Pick<SessionObjectShape, "readTurnEvents" | "listModelRequests">,
	sessionId: string,
	turn: number,
): Effect.Effect<SessionTurnTrace | null> =>
	Effect.gen(function* () {
		const events = yield* session.readTurnEvents(turn, TRACE_PAYLOAD_TYPES)
		if (events.length === 0) {
			return null
		}
		const requests: Array<SessionModelRequestRecord> = []
		let after: number | undefined
		for (;;) {
			const page = yield* session.listModelRequests({
				turn,
				limit: 200,
				...(after === undefined ? {} : { after }),
			})
			requests.push(...page.data.filter((request) => !isContextChangeRequest(request.request_id)))
			if (page.next_cursor === null) {
				break
			}
			after = Number(page.next_cursor)
		}
		return yield* turnTrace(digest, { events, requests, sessionId, turn })
	})
