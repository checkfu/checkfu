import { shellQuote } from "../ShellQuote.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { SessionId } from "@checkfu/sdk/Schemas"
import {
	TOOL_REJECTIONS,
	emptySessionFold,
	foldSessionEvents,
	outstandingCalls,
} from "@checkfu/sdk/SessionFold"
import type { SessionFold, SessionFoldRetention } from "@checkfu/sdk/SessionFold"
import { MAY_BE_DONE } from "@checkfu/sdk/Transport"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Deferred from "effect/Deferred"
import * as Cause from "effect/Cause"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpClientError from "effect/http/HttpClientError"
import * as Latch from "effect/Latch"
import * as Option from "effect/Option"
import * as Pull from "effect/Pull"
import * as Queue from "effect/Queue"
import * as Ref from "effect/Ref"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as Terminal from "effect/Terminal"
import { followedBy } from "../Client.ts"
import type { CheckfuClient, SessionStreamEvent, UnknownSessionEvent } from "../Client.ts"
import {
	CliFailure,
	actionRequired,
	apiErrorStatus,
	failure,
	formatClientError,
	isApiErrorEnvelope,
	isTransientHttpError,
	isTransientHttpStatus,
	networkFailure,
	usageError,
} from "../Errors.ts"
import { decodePayload } from "../Input.ts"
import { RootCommand, getClient, renderOutput } from "../RootCommand.ts"
import { saysItsOwnStop, withSigintHandler } from "../Signals.ts"
import {
	escapeTerminalControlCharacters,
	stringifyTerminalSafeJson,
	writeStderrLine,
	writeStdoutLine,
} from "../TerminalOutput.ts"
import {
	answerForm,
	callLabel,
	inputResultsOf,
	questionOf,
	readTypedAnswer,
} from "./SessionsConnectAnswer.ts"
import type { ShownCall, WaitingCall } from "./SessionsConnectAnswer.ts"
import {
	applyMessageReceipt,
	applySessionEvent,
	awaitingActionOf,
	beginMessageSend,
	beginTypedLine,
	cancelMessageSend,
	createInitialConnectState,
	describeAwaitedAction,
	evaluateHaltedQueueSnapshot,
	evaluatePipedSettlement,
	extractSubmittedMessageReceipt,
	hasInterruptReceipt,
	hasTurnToInterrupt,
	markCallsShown,
	markSessionEnded,
	observedTurnOf,
	resolveFinalPipedError,
	resolveStreamEndedError,
	shouldInterruptOnCtrlC,
} from "./SessionsConnectState.ts"
import type { ConnectState } from "./SessionsConnectState.ts"

const MAX_SESSION_STATUS_LOOKUP_RETRIES = 2
const SESSION_STATUS_LOOKUP_RETRY_BASE_MS = 100
const MAX_CONNECT_SEND_RETRIES = 2
const CONNECT_SEND_RETRY_BASE_MS = 100
const MAX_QUEUED_TURN_PROJECTION_RETRIES = 5
const QUEUED_TURN_PROJECTION_RETRY_BASE_MS = 50

const isAmbiguousResponseStatus = (status: number): boolean =>
	(status >= 200 && status < 300) || isTransientHttpStatus(status)

const isRetryableLookupError = (err: Parameters<typeof formatClientError>[0]): boolean => {
	if (HttpClientError.isHttpClientError(err)) {
		if (isTransientHttpError(err)) {
			return true
		}
		const reason = err.reason
		if (reason._tag === "DecodeError" || reason._tag === "EmptyBodyError") {
			return isAmbiguousResponseStatus(reason.response.status)
		}
		return false
	}
	if (isApiErrorEnvelope(err)) {
		const status = apiErrorStatus(err)
		return status === 429 || status >= 500
	}
	return false
}

const isUnconfirmedSendError = (err: Parameters<typeof formatClientError>[0]): boolean => {
	if (HttpClientError.isHttpClientError(err)) {
		if (isTransientHttpError(err)) {
			return true
		}
		const reason = err.reason
		if (reason._tag === "DecodeError" || reason._tag === "EmptyBodyError") {
			return isAmbiguousResponseStatus(reason.response.status)
		}
		return false
	}
	if (isApiErrorEnvelope(err)) {
		const status = apiErrorStatus(err)
		return err.unconfirmed_index !== undefined || status >= 500
	}
	return Schema.isSchemaError(err)
}

const isRetryableSendError = (err: Parameters<typeof formatClientError>[0]): boolean =>
	isUnconfirmedSendError(err) || (isApiErrorEnvelope(err) && apiErrorStatus(err) === 429)

const isConfirmedPerMessageRejection = (err: Parameters<typeof formatClientError>[0]): boolean => {
	if (!isApiErrorEnvelope(err) || err.unconfirmed_index !== undefined) {
		return false
	}
	const status = apiErrorStatus(err)
	return status === 400 || status === 409 || status === 413 || status === 429
}

const formatUnconfirmedSendError = (
	err: Parameters<typeof formatClientError>[0],
	idempotencyKey: string,
	hadUnconfirmedAttempt: boolean,
): CliFailure => {
	const formatted = formatClientError(err)
	if (!hadUnconfirmedAttempt && !isUnconfirmedSendError(err)) {
		return formatted
	}
	const message = `${formatted.message.replace(` ${MAY_BE_DONE}`, "")} (delivery unconfirmed; retry safely with Idempotency-Key: ${idempotencyKey})`
	const reason = HttpClientError.isHttpClientError(err) ? err.reason : undefined
	if (
		Schema.isSchemaError(err) ||
		((reason?._tag === "DecodeError" || reason?._tag === "EmptyBodyError") &&
			reason.response.status >= 200 &&
			reason.response.status < 300)
	) {
		return networkFailure(message)
	}
	return new CliFailure({
		message,
		exitCode: formatted.exitCode,
	})
}

interface SendEventsFailure {
	readonly failure: CliFailure
	readonly confirmedPerMessageRejection: boolean
	readonly deliveryUnconfirmed: boolean
}

type ConnectClientError = Parameters<typeof formatClientError>[0]
const interruptTurnChanged = Symbol("interruptTurnChanged")
const unconfirmedInterruptAfterTurn = (key: string) =>
	networkFailure(
		`The turn ended or changed while sending /interrupt (delivery unconfirmed for Idempotency-Key: ${key}). Check the event history for the interrupt receipt.`,
	)

interface ConnectSendOptions {
	readonly priorDeliveryUnconfirmed?: boolean
	readonly canSend?: () => boolean
}

const sendConnectEventsWithRetry = <A>(
	send: Effect.Effect<A, ConnectClientError>,
	idempotencyKey: string,
	options?: ConnectSendOptions,
): Effect.Effect<A, SendEventsFailure> =>
	Effect.gen(function* () {
		let hadUnconfirmedAttempt = options?.priorDeliveryUnconfirmed ?? false
		return yield* Effect.suspend<A, ConnectClientError | typeof interruptTurnChanged, never>(() =>
			options?.canSend?.() === false ? Effect.fail(interruptTurnChanged) : saysItsOwnStop(send),
		).pipe(
			Effect.tapError((err) =>
				Effect.sync(() => {
					hadUnconfirmedAttempt ||= err !== interruptTurnChanged && isUnconfirmedSendError(err)
				}),
			),
			Effect.retry({
				while: (err) => err !== interruptTurnChanged && isRetryableSendError(err),
				times: MAX_CONNECT_SEND_RETRIES,
				schedule: Schedule.exponential(Duration.millis(CONNECT_SEND_RETRY_BASE_MS)),
			}),
			Effect.mapError((err) => ({
				failure:
					err === interruptTurnChanged
						? hadUnconfirmedAttempt
							? unconfirmedInterruptAfterTurn(idempotencyKey)
							: failure("The turn changed before /interrupt could be delivered.")
						: formatUnconfirmedSendError(err, idempotencyKey, hadUnconfirmedAttempt),
				confirmedPerMessageRejection:
					err !== interruptTurnChanged &&
					!hadUnconfirmedAttempt &&
					isConfirmedPerMessageRejection(err),
				deliveryUnconfirmed: hadUnconfirmedAttempt,
			})),
		)
	})

const fetchSessionStatusWithRetry = (client: CheckfuClient, sessionId: SessionId) =>
	client.api.sessions.get({ params: { session_id: sessionId } }).pipe(
		Effect.retry({
			while: isRetryableLookupError,
			schedule: Schedule.exponential(Duration.millis(SESSION_STATUS_LOOKUP_RETRY_BASE_MS)),
			times: MAX_SESSION_STATUS_LOOKUP_RETRIES,
		}),
		Effect.mapError(formatClientError),
	)

interface BoundedLineHooks {
	readonly onChunkParsed?: (lines: ReadonlyArray<string>, pending: string) => void
	readonly onPendingAfterLines?: (pending: string) => Effect.Effect<void>
	readonly onTrailingFlushed?: (line: string) => Effect.Effect<void>
}

const lineTooLongError = (maxLineChars: number) =>
	usageError(`Input line exceeds maximum message length of ${maxLineChars} characters.`)

// CR and LF cannot appear inside a UTF-8 multibyte character. Decode through
// each delimiter before a malformed later line can invalidate the same read.
function* stdinSegments(chunk: Uint8Array): IterableIterator<Uint8Array> {
	const maxSegmentBytes = 8192
	let start = 0
	while (start < chunk.length) {
		const limit = Math.min(start + maxSegmentBytes, chunk.length)
		let end = start
		while (end < limit) {
			const byte = chunk[end++]
			if (byte === 10 || byte === 13) {
				break
			}
		}
		yield chunk.subarray(start, end)
		start = end
	}
}

const splitBoundedLines = (
	stdin: Stdio.Stdio["stdin"],
	maxLineChars: number,
	hooks?: BoundedLineHooks,
): Stream.Stream<string, CliFailure> =>
	Stream.suspend(() => {
		let pending = ""
		let discardLeadingLf = false

		const processChunk = (chunk: string): Stream.Stream<string, CliFailure> =>
			Stream.unwrap(
				Effect.sync(() => {
					const lines: Array<string> = []
					let pos = 0
					const len = chunk.length
					let overflowed = false
					while (pos < len) {
						if (discardLeadingLf) {
							discardLeadingLf = false
							if (chunk.charCodeAt(pos) === 10) {
								pos += 1
								continue
							}
						}
						let lineEnd = pos
						while (lineEnd < len) {
							const code = chunk.charCodeAt(lineEnd)
							if (code === 13 || code === 10) {
								break
							}
							lineEnd += 1
						}
						const segLen = lineEnd - pos
						if (pending.length + segLen > maxLineChars) {
							overflowed = true
							break
						}
						if (lineEnd === len) {
							pending += chunk.slice(pos)
							break
						}
						discardLeadingLf = chunk.charCodeAt(lineEnd) === 13
						lines.push(
							pending.length > 0 ? pending + chunk.slice(pos, lineEnd) : chunk.slice(pos, lineEnd),
						)
						pending = ""
						pos = lineEnd + 1
					}
					hooks?.onChunkParsed?.(lines, pending)
					const emitted =
						lines.length > 0 ? Stream.fromIterable(lines).pipe(Stream.rechunk(1)) : Stream.empty
					if (overflowed) {
						return Stream.concat(emitted, Stream.fail(lineTooLongError(maxLineChars)))
					}
					if (hooks?.onPendingAfterLines !== undefined) {
						const snapshot = pending
						return Stream.concat(
							emitted,
							Stream.unwrap(hooks.onPendingAfterLines(snapshot).pipe(Effect.as(Stream.empty))),
						)
					}
					return emitted
				}),
			)

		const decoder = new TextDecoder("utf-8", { fatal: true })

		const body = stdin.pipe(
			Stream.mapError((err) => usageError(`Failed to read stdin: ${err.message}`)),
			Stream.flatMap((chunk) => Stream.fromIteratorSucceed(stdinSegments(chunk), 1)),
			Stream.mapEffect((chunk) =>
				Effect.try({
					try: () => decoder.decode(chunk, { stream: true }),
					catch: () => usageError("stdin is not valid UTF-8."),
				}),
			),
			Stream.flatMap(processChunk),
		)

		const flushTrailing = Stream.unwrap(
			Effect.gen(function* () {
				const tail = yield* Effect.try({
					try: () => decoder.decode(),
					catch: () => usageError("stdin is not valid UTF-8."),
				})
				const tailStream = tail.length > 0 ? processChunk(tail) : Stream.empty
				const finalStream = Stream.unwrap(
					Effect.gen(function* () {
						if (pending.length === 0) {
							return Stream.empty
						}
						const last = pending
						pending = ""
						if (hooks?.onTrailingFlushed !== undefined) {
							yield* hooks.onTrailingFlushed(last)
						}
						return Stream.make(last)
					}),
				)
				return Stream.concat(tailStream, finalStream)
			}),
		)

		return Stream.concat(body, flushTrailing)
	})

type EndedStdinSignal =
	| { readonly _tag: "eof" }
	| { readonly _tag: "exit" }
	| { readonly _tag: "input"; readonly line: string }

const isExitCommand = (trimmed: string): boolean => trimmed === "/exit" || trimmed === "/quit"

const isExitCommandPrefix = (trimmed: string): boolean =>
	"/exit".startsWith(trimmed) || "/quit".startsWith(trimmed)

const inspectEndedPipedStdin = (stdio: Stdio.Stdio): Effect.Effect<EndedStdinSignal, CliFailure> =>
	Effect.gen(function* () {
		const earlyInput = yield* Deferred.make<EndedStdinSignal>()
		const readLines = Effect.gen(function* () {
			let signal: EndedStdinSignal = { _tag: "eof" }
			yield* splitBoundedLines(stdio.stdin, MAX_MESSAGE_TEXT_LENGTH, {
				onPendingAfterLines: (pending) => {
					const trimmed = pending.trim()
					if (trimmed.length > 0 && !isExitCommandPrefix(trimmed)) {
						return Deferred.succeed(earlyInput, { _tag: "input", line: trimmed }).pipe(
							Effect.asVoid,
						)
					}
					return Effect.void
				},
			}).pipe(
				Stream.takeUntil((line) => line.trim().length > 0),
				Stream.runForEach((line) =>
					Effect.sync(() => {
						const trimmed = line.trim()
						if (trimmed.length === 0) {
							return
						}
						if (isExitCommand(trimmed)) {
							signal = { _tag: "exit" }
						} else {
							signal = { _tag: "input", line: trimmed }
						}
					}),
				),
			)
			return signal
		})
		return yield* Effect.raceFirst(readLines, Deferred.await(earlyInput))
	})

const renderConnectEvent = (
	client: CheckfuClient,
	sessionId: SessionId,
	event: SessionStreamEvent | UnknownSessionEvent,
	stateRef: Ref.Ref<ConnectState>,
	settleDeferredRef: Ref.Ref<Deferred.Deferred<void>>,
	stopConnectDeferred: Deferred.Deferred<void>,
	expectArchivedEvent: boolean,
	rawStructuredMode: boolean,
	inputIsPiped: boolean,
	receipt: Latch.Latch | undefined,
): Effect.Effect<void, CliFailure, Command.CommandContext<"checkfu"> | Stdio.Stdio> =>
	Effect.gen(function* () {
		const eventSeq = event.seq
		const eventType = event.type

		const current = yield* Ref.get(stateRef)
		if (eventSeq <= current.lastProcessedSeq) {
			return
		}

		if (rawStructuredMode) {
			yield* renderOutput(event.type === "unknown_event" ? event.raw : event, { streaming: true })
		}

		switch (event.type) {
			case "system.message":
			case "user.message": {
				const text = event.content
					.flatMap((block) => (block.type === "text" ? [block.text] : []))
					.join("\n")
				if (!rawStructuredMode && text.length > 0) {
					const line = `[${event.type === "system.message" ? "system" : "user"}] ${escapeTerminalControlCharacters(text)}`
					yield* inputIsPiped ? writeStderrLine(line) : writeStdoutLine(line)
				}
				break
			}
			case "agent.tool_use": {
				if (!rawStructuredMode) {
					yield* writeStderrLine(`[tool] ${escapeTerminalControlCharacters(event.name)}`)
				}
				break
			}
			case "agent.mcp_tool_use":
			case "agent.custom_tool_use": {
				const asks = event.type === "agent.custom_tool_use" || event.evaluated_permission === "ask"
				if (!rawStructuredMode) {
					yield* writeStderrLine(
						`[tool] ${escapeTerminalControlCharacters(event.name)}${asks ? ` (${event.tool_use_id} waits)` : ""}`,
					)
				}
				break
			}
			case "agent.tool_result":
			case "agent.mcp_tool_result": {
				if (!rawStructuredMode && event.rejected !== undefined) {
					yield* writeStderrLine(
						`[tool] ${event.tool_use_id} did not run: ${TOOL_REJECTIONS[event.rejected]}`,
					)
				} else if (!rawStructuredMode && event.is_error) {
					const detail = escapeTerminalControlCharacters(
						event.content.map((block) => block.text).join("\n"),
					)
					yield* writeStderrLine(`[tool error] ${event.tool_use_id}: ${shownText(detail)}`)
				}
				break
			}
			case "agent.thinking": {
				if (!rawStructuredMode) {
					yield* writeStderrLine("[thinking]")
				}
				break
			}
			case "agent.message": {
				if (receipt !== undefined) {
					// The stream can deliver a reply before POST returns its assigned turn.
					const submitted = current.sendInFlight
						? yield* receipt.whenOpen(Ref.get(stateRef))
						: current
					if (!submitted.unsettledSubmittedTurns.has(observedTurnOf(current))) {
						break
					}
				}
				const text = event.content.map((block) => block.text).join("")
				if (!rawStructuredMode) {
					if (text.length > 0) {
						yield* writeStdoutLine(escapeTerminalControlCharacters(text))
					}
					if (event.truncated === true) {
						yield* writeStderrLine("The agent reply is incomplete.")
					}
				}
				break
			}
			case "user.interrupt": {
				if (!rawStructuredMode) {
					yield* writeStderrLine("[interrupt]")
				}
				break
			}
			case "user.message_cancelled": {
				if (!rawStructuredMode) {
					yield* writeStderrLine(`[user message taken back] ${event.cancelled_event_id}`)
				}
				break
			}
			case "user.message_steered": {
				if (!rawStructuredMode) {
					yield* writeStderrLine(
						`[user message handed to turn ${event.turn}] ${event.steered_event_id}`,
					)
				}
				break
			}
			case "user.message_requeued": {
				if (!rawStructuredMode) {
					yield* writeStderrLine(
						`[user message waits for turn ${event.turn}] ${event.requeued_event_id}`,
					)
				}
				break
			}
			case "session.agent_updated": {
				if (!rawStructuredMode) {
					yield* writeStderrLine(`[agent version: ${event.from_version} to ${event.to_version}]`)
					for (const { type, name } of event.removed_resources) {
						yield* writeStderrLine(
							`[no longer mounted] ${type} ${escapeTerminalControlCharacters(name)}`,
						)
					}
				}
				break
			}
			case "session.error": {
				if (!rawStructuredMode) {
					yield* writeStderrLine(`[error] ${event.error.type}: ${event.error.message}`)
				}
				break
			}
			case "session.status_queued": {
				if (!rawStructuredMode) {
					yield* writeStderrLine(`[status: queued (${event.reason}), position ${event.position}]`)
				}
				break
			}
			case "session.status_idle": {
				const stopReason = event.stop_reason.type
				if (!rawStructuredMode && (stopReason !== "end_turn" || event.interrupted)) {
					yield* writeStderrLine(
						`[status: idle (${event.interrupted ? "interrupted" : stopReason})]`,
					)
				}
				break
			}
			case "session.status_terminated":
			case "session.archived": {
				if (!rawStructuredMode) {
					yield* writeStderrLine(
						event.type === "session.archived" ? "[session archived]" : "[session terminated]",
					)
				}
				break
			}
			default:
				break
		}

		const transition = yield* Ref.modify(stateRef, (state) => {
			const res = applySessionEvent(state, event)
			return [res, res.state] as const
		})
		if (transition.duplicate) {
			return
		}
		if (
			!rawStructuredMode &&
			event.type === "session.status_idle" &&
			event.stop_reason.type === "requires_action"
		) {
			const { calls } = transition.state
			const printed = yield* showWaitingCalls(sessionId, calls, inputIsPiped)
			yield* Ref.update(stateRef, (state) => markCallsShown(state, printed))
		}
		if (transition.shouldWakeWaiter) {
			const settleDeferred = yield* Ref.get(settleDeferredRef)
			yield* Deferred.succeed(settleDeferred, undefined)
		}

		if (eventType === "session.status_terminated" || eventType === "session.archived") {
			let isLiveArchive = false
			if (eventType === "session.status_terminated") {
				if (expectArchivedEvent) {
					isLiveArchive = true
				} else {
					const latest = yield* fetchSessionStatusWithRetry(client, sessionId)
					isLiveArchive = latest.archived_at !== null
				}
			}
			const shouldStopNow = eventType === "session.archived" || !isLiveArchive

			if (shouldStopNow) {
				yield* Ref.update(stateRef, markSessionEnded)
				const settleDeferred = yield* Ref.get(settleDeferredRef)
				yield* Deferred.succeed(settleDeferred, undefined)
				yield* Deferred.succeed(stopConnectDeferred, undefined)
			}
		}
	})

export const MAX_SHOWN_ARGUMENT_CHARACTERS = 2000

const cutText = (text: string): { readonly text: string; readonly whole: boolean } => {
	const characters = Array.from(text)
	return characters.length <= MAX_SHOWN_ARGUMENT_CHARACTERS
		? { text, whole: true }
		: {
				text: `${characters.slice(0, MAX_SHOWN_ARGUMENT_CHARACTERS).join("")}… (${characters.length - MAX_SHOWN_ARGUMENT_CHARACTERS} more characters)`,
				whole: false,
			}
}

const shownText = (text: string): string => cutText(text).text

const cutArguments = (input: unknown) => cutText(stringifyTerminalSafeJson(input))

export const describeWaitingCall = (
	sessionId: string,
	toolUseId: string,
	call: WaitingCall | undefined,
): ReadonlyArray<string> => {
	if (call === undefined) {
		return [
			`[waits] ${toolUseId}: read its use event before answering`,
			`  show: checkfu sessions:events list --session-id ${shellQuote(sessionId)}`,
			`  ${answerHint(sessionId, toolUseId, undefined)}`,
		]
	}
	const question = questionOf(call)
	if (question !== undefined) {
		const options = question.options ?? []
		return [
			`[waits] question (${toolUseId})`,
			`  question: ${shownText(JSON.stringify(question.question))}`,
			...(options.length === 0
				? []
				: [
						`  options: ${shownText(options.map(({ label, value }) => `${JSON.stringify(value)} (${label})`).join(", "))}`,
					]),
			`  answer: ${questionHint(sessionId, toolUseId, options[0]?.value)}`,
		]
	}
	const results = inputResultsOf(call)
	if (results !== undefined) {
		return [
			`[waits] ${callLabel(call)} (${toolUseId})`,
			`  asked: ${cutArguments(call.input).text}`,
			`  the answer is a JSON result: ${shownText(results.accept)} with your values in content, or ${shownText(results.decline)}`,
			`  answer: ${answerHint(sessionId, toolUseId, "result", "<JSON result>")}`,
		]
	}
	return [
		`[waits] ${callLabel(call)} (${toolUseId})`,
		`  arguments: ${cutArguments(call.input).text}`,
		call.awaits === "confirmation" && call.inputTruncated
			? "  The log keeps only part of these arguments, so the call cannot be allowed here."
			: `  ${call.awaits === "confirmation" ? "allow" : "answer"}: ${answerHint(sessionId, toolUseId, call.awaits)}`,
	]
}

const questionHint = (sessionId: string, toolUseId: string, value: string | undefined): string =>
	`checkfu sessions:events send --session-id ${shellQuote(sessionId)} --event ${shellQuote(
		JSON.stringify({
			type: "user.answer",
			question_id: toolUseId,
			...(value === undefined ? { selection: [], text: "<answer>" } : { selection: [value] }),
		}),
	)}`

export const answerHint = (
	sessionId: string,
	toolUseId: string,
	awaits: "confirmation" | "result" | undefined,
	result = "<result>",
): string => {
	const event =
		awaits === "confirmation"
			? { type: "user.tool_confirmation", tool_use_id: toolUseId, result: "allow" }
			: awaits === "result"
				? {
						type: "user.custom_tool_result",
						custom_tool_use_id: toolUseId,
						content: [{ type: "text", text: result }],
					}
				: undefined
	return event === undefined
		? `${toolUseId} waits: answer it with a user.tool_confirmation, a user.custom_tool_result or, for a question, a user.answer event`
		: `checkfu sessions:events send --session-id ${shellQuote(sessionId)} --event ${shellQuote(JSON.stringify(event))}`
}

const showWaitingCalls = (sessionId: string, calls: SessionFold, inputIsPiped: boolean) =>
	Effect.gen(function* () {
		const waiting = outstandingCalls(calls)
		const printed = new Map<string, ShownCall>()
		for (const toolUseId of waiting) {
			const call = calls.calls.get(toolUseId)
			const whole = call !== undefined && cutArguments(call.input).whole
			const lines = describeWaitingCall(sessionId, toolUseId, call)
			const id = waiting.size > 1 ? ` ${toolUseId}` : ""
			const typed =
				inputIsPiped || call === undefined
					? []
					: [
							call.awaits === "result"
								? `  or type: /answer${id} ${answerForm(call)}`
								: call.inputTruncated
									? `  or type: /show${id} to read the part the log keeps, /deny${id} [REASON]`
									: whole
										? `  or type: /allow${id}, /deny${id} [REASON]`
										: `  or type: /show${id} to read all of it, /deny${id} [REASON]`,
						]
			for (const line of [...lines, ...typed]) {
				yield* writeStderrLine(escapeTerminalControlCharacters(line))
			}
			if (call !== undefined) {
				printed.set(toolUseId, { call, whole })
			}
		}
		if (!inputIsPiped && waiting.size > 0) {
			yield* writeStderrLine(
				`  Any other message, even "yes", cancels the call${waiting.size === 1 ? "" : "s"}.`,
			)
		}
		return printed
	})

type InterruptDelivery =
	| { readonly status: "confirmed" }
	| { readonly status: "refused" | "unconfirmed"; readonly failure: CliFailure }

const sendInterrupt = (
	client: CheckfuClient,
	sessionId: SessionId,
	key: string,
	onInterruptedSend?: (failure: CliFailure) => Effect.Effect<void>,
	options?: ConnectSendOptions,
): Effect.Effect<InterruptDelivery, never, Stdio.Stdio> =>
	Effect.gen(function* () {
		const result = yield* Effect.result(
			sendConnectEventsWithRetry(
				client.api.sessions.sendEvents({
					params: { session_id: sessionId },
					headers: { "idempotency-key": key },
					payload: { events: [{ type: "user.interrupt" }] },
				}),
				key,
				options,
			).pipe(
				Effect.onInterrupt(() => {
					const interrupted =
						options?.canSend?.() === false
							? unconfirmedInterruptAfterTurn(key)
							: networkFailure(
									`Interrupted while sending /interrupt (delivery unconfirmed; retry safely with Idempotency-Key: ${key}).`,
								)
					return Effect.all([
						writeStderrLine(interrupted.message).pipe(Effect.ignore),
						onInterruptedSend?.(interrupted) ?? Effect.void,
					])
				}),
			),
		)
		if (result._tag === "Failure" && !result.failure.deliveryUnconfirmed) {
			return { status: "refused", failure: result.failure.failure }
		}
		if (result._tag === "Success" && hasInterruptReceipt(result.success.data)) {
			return { status: "confirmed" }
		}
		const uncertain =
			options?.canSend?.() === false
				? unconfirmedInterruptAfterTurn(key)
				: result._tag === "Failure"
					? result.failure.failure
					: networkFailure(
							`Interrupt response did not confirm a user.interrupt receipt (delivery unconfirmed; retry safely with Idempotency-Key: ${key})`,
						)
		return { status: "unconfirmed", failure: uncertain }
	})

const reportInterrupt = (delivery: InterruptDelivery, turnToStop: boolean, failOnError = false) =>
	delivery.status === "confirmed"
		? writeStderrLine(
				turnToStop
					? "Interrupt requested."
					: "Interrupt requested. No turn is running: nothing was stopped, and a command left running in the background will not start one.",
			)
		: failOnError
			? Effect.fail(delivery.failure)
			: writeStderrLine(`Interrupt failed: ${delivery.failure.message}`)

/** Answers a waiting call from a typed line; `false` when the line is not an answer. */
const dispatchTypedAnswer = (
	client: CheckfuClient,
	sessionId: SessionId,
	line: string,
	stateRef: Ref.Ref<ConnectState>,
	onInterruptedSend: (failure: CliFailure) => Effect.Effect<void>,
): Effect.Effect<boolean, CliFailure, Stdio.Stdio> =>
	Effect.gen(function* () {
		const { calls, shownCalls } = yield* Ref.modify(stateRef, beginTypedLine)
		const typed = readTypedAnswer(line, outstandingCalls(calls), shownCalls)
		if (typed === undefined) {
			return false
		}
		if (typed._tag === "refuse") {
			yield* writeStderrLine(escapeTerminalControlCharacters(typed.reason))
			return true
		}
		if (typed._tag === "show") {
			const { toolUseId, call } = typed
			yield* writeStderrLine(
				escapeTerminalControlCharacters(
					`${callLabel(call)} (${toolUseId})\n  arguments: ${stringifyTerminalSafeJson(call.input)}${
						call.inputTruncated ? "\n  The log keeps only part of these arguments." : ""
					}`,
				),
			)
			yield* Ref.update(stateRef, (state) =>
				markCallsShown(state, new Map([[toolUseId, { call, whole: true }]])),
			)
			return true
		}
		const key = yield* client.generateIdempotencyKey
		const sent = yield* Effect.result(
			sendConnectEventsWithRetry(
				client.api.sessions.sendEvents({
					params: { session_id: sessionId },
					headers: { "idempotency-key": key },
					payload: { events: [typed.event] },
				}),
				key,
			).pipe(
				Effect.onInterrupt(() => {
					const interrupted = networkFailure(
						`Interrupted while answering ${typed.toolUseId} (delivery unconfirmed; retry safely with Idempotency-Key: ${key}).`,
					)
					return Effect.all([
						writeStderrLine(interrupted.message).pipe(Effect.ignore),
						onInterruptedSend(interrupted),
					])
				}),
			),
		)
		yield* writeStderrLine(
			sent._tag === "Success"
				? `Answer sent for ${typed.toolUseId}.`
				: `Answer failed: ${sent.failure.failure.message}`,
		)
		return true
	})

interface LiveInterruptAttempt {
	readonly turn: number
	key?: string
	status: "pending" | "unconfirmed" | "confirmed"
}

const dispatchUserLine = (
	client: CheckfuClient,
	sessionId: SessionId,
	line: string,
	stateRef: Ref.Ref<ConnectState>,
	options?: {
		readonly failOnInterruptError?: boolean
		readonly reportRecoverableSendErrors?: boolean
		readonly onInterruptedSend?: (failure: CliFailure) => Effect.Effect<void>
		readonly interrupt?: Effect.Effect<void, CliFailure, Stdio.Stdio>
	},
): Effect.Effect<"continue" | "exit", CliFailure, Stdio.Stdio> =>
	Effect.gen(function* () {
		const trimmed = line.trim()
		if (trimmed.length === 0) {
			return "continue" as const
		}
		if (trimmed === "/exit" || trimmed === "/quit") {
			return "exit" as const
		}

		if (trimmed === "/interrupt") {
			if (options?.interrupt !== undefined) {
				yield* options.interrupt
			} else {
				const turnToStop = hasTurnToInterrupt(yield* Ref.get(stateRef))
				const key = yield* client.generateIdempotencyKey
				const result = yield* sendInterrupt(client, sessionId, key, options?.onInterruptedSend)
				yield* reportInterrupt(result, turnToStop, options?.failOnInterruptError)
			}
			return "continue" as const
		}

		const key = yield* client.generateIdempotencyKey
		const sendSnapshot = yield* Ref.modify(stateRef, beginMessageSend)
		const clearSendInFlight = Ref.update(stateRef, cancelMessageSend)
		const res = yield* Effect.result(
			sendConnectEventsWithRetry(
				client.api.sessions.sendEvents({
					params: { session_id: sessionId },
					headers: { "idempotency-key": key },
					payload: {
						events: [{ type: "user.message", content: [{ type: "text", text: line }] }],
					},
				}),
				key,
			).pipe(
				Effect.onInterrupt(() => {
					const msg = `Interrupted while sending message (delivery unconfirmed; retry safely with Idempotency-Key: ${key}).`
					return Effect.all([
						clearSendInFlight,
						writeStderrLine(msg).pipe(Effect.ignore),
						options?.onInterruptedSend !== undefined
							? options.onInterruptedSend(networkFailure(msg))
							: Effect.void,
					])
				}),
			),
		)
		if (res._tag === "Failure") {
			yield* clearSendInFlight
			if (
				options?.reportRecoverableSendErrors === true &&
				res.failure.confirmedPerMessageRejection
			) {
				yield* writeStderrLine(`Send failed: ${res.failure.failure.message}`)
				return "continue" as const
			}
			return yield* res.failure.failure
		}
		const receipt = extractSubmittedMessageReceipt(res.success.data)
		if (receipt === undefined) {
			yield* clearSendInFlight
			return yield* networkFailure(
				`Message response did not confirm a valid turn (delivery unconfirmed; retry safely with Idempotency-Key: ${key})`,
			)
		}
		yield* Ref.update(stateRef, (state) => applyMessageReceipt(state, sendSnapshot, receipt))
		return "continue" as const
	})

type SessionSnapshotResponse = Effect.Success<ReturnType<typeof fetchSessionStatusWithRetry>>

const resolveCursorBaseline = (
	client: CheckfuClient,
	sessionId: SessionId,
	initialSession: SessionSnapshotResponse,
	after: number | undefined,
	headSeq: number,
	retain: SessionFoldRetention,
): Effect.Effect<
	{ readonly calls: SessionFold; readonly latestSession: SessionSnapshotResponse },
	CliFailure
> => {
	if (after === undefined || after === 0) {
		return Effect.succeed({ calls: emptySessionFold(retain), latestSession: initialSession })
	}
	if (after > headSeq) {
		return Effect.fail(
			usageError(
				`--after cursor ${after} is beyond the latest session event sequence (${headSeq}).`,
			),
		)
	}
	return Effect.gen(function* () {
		let pageToken = String(after + 1)
		let ended = false
		let nearestTurn: number | undefined
		const walked: Array<SessionStreamEvent | UnknownSessionEvent> = []
		const baseline = () => ({
			calls: foldSessionEvents(emptySessionFold(retain), walked.toReversed()),
			latestSession: initialSession,
		})
		while (true) {
			const page = yield* client.api.sessions
				.listEvents({
					params: { session_id: sessionId },
					query: { page: pageToken, limit: 100, order: "desc" },
				})
				.pipe(Effect.mapError(formatClientError))
			for (const entry of page.data) {
				if (entry.type === "session.status_terminated" || entry.type === "session.archived") {
					if (nearestTurn !== undefined) {
						return baseline()
					}
					walked.push(entry)
					ended = true
					continue
				}
				if (entry.type === "session.status_running" || entry.type === "session.status_idle") {
					const paused =
						entry.type === "session.status_idle" && entry.stop_reason.type === "requires_action"
					const settled = entry.type === "session.status_idle" && !paused
					if (nearestTurn !== undefined && (settled || entry.turn < nearestTurn)) {
						return baseline()
					}
					nearestTurn ??= entry.turn
					walked.push(entry)
					if (settled || ended) {
						return baseline()
					}
					continue
				}
				if (
					entry.type !== "user.message" &&
					entry.type !== "system.message" &&
					entry.type !== "agent.message"
				) {
					walked.push(entry)
				}
			}
			if (page.next_page === null || Number(page.next_page) >= Number(pageToken)) {
				return baseline()
			}
			pageToken = page.next_page
		}
	})
}

export const sessionsConnectCommand = Command.make(
	"connect",
	{
		sessionIdFlag: Flag.String("session-id").pipe(
			Flag.withMetavar("ID"),
			Flag.withDescription("Session ID to connect to"),
			Flag.optional,
		),
		after: Flag.Int("after").pipe(
			Flag.withMetavar("SEQ"),
			Flag.withDescription("Replay events after this sequence number"),
			Flag.optional,
		),
		sessionIdArg: Argument.String("session-id").pipe(
			Argument.withDescription("Session ID to connect to (alternative to --session-id)"),
			Argument.optional,
		),
	},
	(input) =>
		Effect.gen(function* () {
			let rawSessionId: string
			if (Option.isSome(input.sessionIdFlag) && Option.isSome(input.sessionIdArg)) {
				if (input.sessionIdFlag.value !== input.sessionIdArg.value) {
					return yield* usageError(
						"Conflicting session IDs supplied via --session-id and positional argument.",
					)
				}
				rawSessionId = input.sessionIdFlag.value
			} else if (Option.isSome(input.sessionIdFlag)) {
				rawSessionId = input.sessionIdFlag.value
			} else if (Option.isSome(input.sessionIdArg)) {
				rawSessionId = input.sessionIdArg.value
			} else {
				return yield* usageError("Missing required --session-id (or positional <session-id>).")
			}

			if (Option.isSome(input.after) && input.after.value < 0) {
				return yield* usageError("--after must be a non-negative integer.")
			}

			const sessionId = yield* decodePayload(SessionId, rawSessionId, "--session-id")
			const root = yield* RootCommand
			const stdio = yield* Stdio.Stdio
			const terminal = yield* Terminal.Terminal
			const client = yield* getClient

			const initialSession = yield* fetchSessionStatusWithRetry(client, sessionId)

			const rawStructuredMode =
				root.format !== "auto" || Option.isSome(root.transform) || root.rawOutput

			const isInteractiveTty = yield* stdio.stdinIsTerminal
			const initiallyLive =
				initialSession.status !== "terminated" && initialSession.archived_at === null
			const startsAtEnd = Option.isNone(input.after) && !isInteractiveTty && initiallyLive
			const receipt = startsAtEnd && !rawStructuredMode ? yield* Latch.make(true) : undefined
			let after = Option.getOrUndefined(input.after)
			let headSeq = 0
			if ((after !== undefined && after > 0) || startsAtEnd) {
				const latestPage = yield* client.api.sessions
					.listEvents({
						params: { session_id: sessionId },
						query: { limit: 1, order: "desc" },
					})
					.pipe(Effect.mapError(formatClientError))
				const latestEntry = latestPage.data[0]
				if (latestEntry !== undefined && typeof latestEntry["seq"] === "number") {
					headSeq = latestEntry["seq"]
				}
			}
			if (startsAtEnd && headSeq > 0) {
				after = headSeq
			}

			const retain: SessionFoldRetention = rawStructuredMode ? "none" : "waiting"
			const baseline = yield* resolveCursorBaseline(
				client,
				sessionId,
				initialSession,
				after,
				headSeq,
				retain,
			)
			const session = baseline.latestSession
			const initiallyEnded = session.status === "terminated" || session.archived_at !== null

			yield* writeStderrLine(
				`Connected to ${session.id} (agent ${session.agent.id}@v${session.agent.version}, status: ${session.status}). ${initiallyEnded ? "It takes no more messages." : `Type a message, ${isInteractiveTty && !rawStructuredMode ? "/allow, /deny, /answer, /show, " : ""}/interrupt, or /exit.`}`,
			)
			const printed = rawStructuredMode
				? new Map<string, ShownCall>()
				: yield* showWaitingCalls(sessionId, baseline.calls, !isInteractiveTty)

			const openedState = createInitialConnectState({
				trackPipedTurns: !isInteractiveTty,
				liveStatus: session.status,
				liveTurn: session.turn,
				lastProcessedSeq: after ?? 0,
				ended: initiallyEnded,
				calls: baseline.calls,
			})
			const stateRef = yield* Ref.make<ConnectState>(markCallsShown(openedState, printed))

			const settleDeferredRef = yield* Ref.make(yield* Deferred.make<void>())
			const streamFailedRef = yield* Ref.make<Cause.Cause<CliFailure> | null>(null)
			const streamFailedDeferred = yield* Deferred.make<void>()
			const incompleteTurnRef = yield* Ref.make<CliFailure | null>(null)
			const failedTurnRef = yield* Ref.make<CliFailure | null>(null)
			const streamEndedDeferred = yield* Deferred.make<void>()
			const stopConnectDeferred = yield* Deferred.make<void>()
			const expectArchivedEvent = session.archived_at !== null

			const stdinCheckFiber =
				initiallyEnded && !isInteractiveTty
					? yield* Effect.result(inspectEndedPipedStdin(stdio)).pipe(Effect.forkChild)
					: undefined

			const streamFiber = yield* client
				.streamSessionEvents(sessionId, after === undefined ? undefined : { after })
				.pipe(
					// Piped input would be sent a second time.
					followedBy(isInteractiveTty ? "sessions connect" : "sessions:events stream"),
					Stream.runForEach((event) =>
						renderConnectEvent(
							client,
							sessionId,
							event,
							stateRef,
							settleDeferredRef,
							stopConnectDeferred,
							expectArchivedEvent,
							rawStructuredMode,
							!isInteractiveTty,
							receipt,
						),
					),
					Effect.catchCause((cause) =>
						Effect.gen(function* () {
							if (Cause.hasInterruptsOnly(cause)) {
								return
							}
							yield* Ref.set(streamFailedRef, cause)
							yield* Deferred.succeed(streamFailedDeferred, undefined)
							const settleDeferred = yield* Ref.get(settleDeferredRef)
							yield* Deferred.succeed(settleDeferred, undefined)
						}),
					),
					Effect.ensuring(
						Effect.all([
							Deferred.succeed(streamEndedDeferred, undefined),
							Deferred.succeed(stopConnectDeferred, undefined),
						]),
					),
					Effect.forkChild,
				)

			const runInputLoop = Effect.gen(function* () {
				const initialState = yield* Ref.get(stateRef)
				if (initialState.ended) {
					const replayDone =
						session.archived_at !== null
							? Deferred.await(streamEndedDeferred)
							: !baseline.calls.ended
								? Deferred.await(stopConnectDeferred)
								: Effect.void

					if (stdinCheckFiber === undefined) {
						const endedStatusLabel = session.archived_at !== null ? "archived" : "terminated"
						while (true) {
							const nextEvent = yield* Effect.raceFirst(
								Effect.result(terminal.readLine).pipe(
									Effect.map((outcome) => ({ _tag: "line" as const, outcome })),
								),
								replayDone.pipe(Effect.as({ _tag: "replay_done" as const })),
							)
							if (nextEvent._tag === "replay_done") {
								break
							}
							if (nextEvent.outcome._tag === "Failure") {
								yield* replayDone
								break
							}
							const trimmed = nextEvent.outcome.success.trim()
							if (trimmed === "/exit" || trimmed === "/quit") {
								break
							}
							if (trimmed.length > 0) {
								yield* writeStderrLine(
									`Cannot send input: session ${session.id} is already ${endedStatusLabel}. Type /exit to disconnect.`,
								)
							}
						}
						return
					}

					const unsentInputError = failure(
						`Cannot send input: session ${session.id} is already ${session.archived_at !== null ? "archived" : "terminated"}.`,
					)
					const handleStdinOutcome = (
						outcome:
							| { readonly _tag: "Success"; readonly success: EndedStdinSignal }
							| { readonly _tag: "Failure"; readonly failure: CliFailure },
					): Effect.Effect<"eof" | "exit", CliFailure> => {
						if (outcome._tag === "Failure") {
							return Effect.fail(outcome.failure)
						}
						if (outcome.success._tag === "input") {
							return Effect.fail(unsentInputError)
						}
						return Effect.succeed(outcome.success._tag)
					}

					yield* Effect.gen(function* () {
						const first = yield* Effect.raceFirst(
							Fiber.join(stdinCheckFiber).pipe(
								Effect.map((outcome) => ({ _tag: "stdin" as const, outcome })),
							),
							replayDone.pipe(Effect.as({ _tag: "replay_done" as const })),
						)
						if (first._tag === "stdin") {
							const kind = yield* handleStdinOutcome(first.outcome)
							if (kind === "eof") {
								yield* replayDone
							}
						} else {
							const streamErr = yield* Ref.get(streamFailedRef)
							if (streamErr !== null) {
								return
							}
							const afterReplay = yield* Effect.raceFirst(
								Fiber.join(stdinCheckFiber).pipe(
									Effect.map((outcome) => ({ _tag: "stdin" as const, outcome })),
								),
								Deferred.await(streamFailedDeferred).pipe(
									Effect.as({ _tag: "stream_failed" as const }),
								),
							)
							if (afterReplay._tag === "stdin") {
								yield* handleStdinOutcome(afterReplay.outcome)
							}
						}
					}).pipe(Effect.ensuring(Fiber.interrupt(stdinCheckFiber)))
					return
				}

				if (isInteractiveTty) {
					let activeInterrupt: LiveInterruptAttempt | undefined
					let disconnecting = false
					const interruptQueue = yield* Queue.unbounded<LiveInterruptAttempt, Cause.Done>()
					const beginInterrupt = (turn: number): LiveInterruptAttempt | undefined => {
						if (activeInterrupt?.turn === turn) {
							if (activeInterrupt.status !== "unconfirmed") {
								return
							}
							activeInterrupt.status = "pending"
						} else {
							activeInterrupt = { turn, status: "pending" }
						}
						return activeInterrupt
					}

					const canInterruptTurn = (turn: number) => {
						const current = Ref.getUnsafe(stateRef)
						return (
							!current.ended &&
							current.liveTurn === turn &&
							shouldInterruptOnCtrlC(current, undefined)
						)
					}

					const runInterrupt = (attempt: LiveInterruptAttempt, fromSignal: boolean) =>
						Effect.gen(function* () {
							if (!canInterruptTurn(attempt.turn)) {
								if (activeInterrupt === attempt) {
									activeInterrupt = undefined
								}
								return
							}
							const priorDeliveryUnconfirmed = attempt.key !== undefined
							attempt.key ??= yield* client.generateIdempotencyKey
							const result = yield* sendInterrupt(
								client,
								sessionId,
								attempt.key,
								(error) => Ref.set(incompleteTurnRef, error),
								{
									priorDeliveryUnconfirmed,
									canSend: () => canInterruptTurn(attempt.turn),
								},
							)
							if (activeInterrupt === attempt) {
								const latest = Ref.getUnsafe(stateRef)
								if (
									result.status === "refused" ||
									latest.ended ||
									latest.liveTurn !== attempt.turn
								) {
									activeInterrupt = undefined
								} else {
									attempt.status = result.status
								}
							}
							yield* reportInterrupt(result, true)
							const latest = Ref.getUnsafe(stateRef)
							if (
								fromSignal &&
								!latest.ended &&
								latest.liveTurn === attempt.turn &&
								result.status === "confirmed" &&
								activeInterrupt === attempt &&
								!disconnecting
							) {
								yield* writeStderrLine("Press Ctrl-C again to disconnect.")
							}
						})

					const typedInterrupt = Effect.gen(function* () {
						const current = yield* Ref.get(stateRef)
						if (!shouldInterruptOnCtrlC(current, undefined)) {
							const key = yield* client.generateIdempotencyKey
							yield* reportInterrupt(
								yield* sendInterrupt(client, sessionId, key, (error) =>
									Ref.set(incompleteTurnRef, error),
								),
								hasTurnToInterrupt(current),
							)
							return
						}
						const attempt = beginInterrupt(current.liveTurn)
						if (attempt !== undefined) {
							yield* runInterrupt(attempt, false)
						}
					})

					const interruptWorker = yield* Effect.forever(
						Effect.flatMap(Queue.take(interruptQueue), (attempt) => runInterrupt(attempt, true)),
					).pipe(Effect.forkChild)

					const deliverRequestedInterrupts = Effect.gen(function* () {
						disconnecting = true
						yield* Queue.end(interruptQueue)
						yield* Fiber.await(interruptWorker).pipe(Effect.timeout("10 seconds"), Effect.ignore)
						yield* Fiber.interrupt(interruptWorker)
					})

					const onInterruptedSend = (failure: CliFailure) => Ref.set(incompleteTurnRef, failure)
					const dispatchTypedLine = (line: string) =>
						Effect.flatMap(
							dispatchTypedAnswer(client, sessionId, line, stateRef, onInterruptedSend),
							(answered) =>
								answered
									? Effect.succeed("continue" as const)
									: dispatchUserLine(client, sessionId, line, stateRef, {
											reportRecoverableSendErrors: true,
											onInterruptedSend,
											interrupt: typedInterrupt,
										}),
						)

					const ttyLoop = Effect.gen(function* () {
						while (true) {
							const state = yield* Ref.get(stateRef)
							if (state.ended) {
								break
							}
							const nextEvent = yield* Effect.raceFirst(
								Effect.result(terminal.readLine).pipe(
									Effect.map((outcome) => ({ _tag: "line" as const, outcome })),
								),
								Deferred.await(stopConnectDeferred).pipe(Effect.as({ _tag: "ended" as const })),
							)
							if (nextEvent._tag === "ended") {
								break
							}
							if (nextEvent.outcome._tag === "Failure") {
								break
							}
							const dispatchOutcome = yield* Effect.raceFirst(
								dispatchTypedLine(nextEvent.outcome.success).pipe(
									Effect.map((action) => ({ _tag: "action" as const, action })),
								),
								Deferred.await(stopConnectDeferred).pipe(Effect.as({ _tag: "ended" as const })),
							)
							if (dispatchOutcome._tag === "ended" || dispatchOutcome.action === "exit") {
								break
							}
						}
					})

					yield* withSigintHandler(() => {
						const current = Ref.getUnsafe(stateRef)
						if (current.ended || !shouldInterruptOnCtrlC(current, undefined)) {
							return false
						}
						const attempt = beginInterrupt(current.liveTurn)
						return attempt !== undefined && Queue.offerUnsafe(interruptQueue, attempt)
					}, ttyLoop).pipe(Effect.ensuring(deliverRequestedInterrupts))
					return
				}

				let explicitExit = false
				let stdinReachedEof = false
				let pendingPartial = ""
				let postStopPending: Deferred.Deferred<void> | undefined
				const stdinQueue = yield* Queue.bounded<string, CliFailure | Cause.Done>(64)

				const stdinReaderFiber = yield* splitBoundedLines(stdio.stdin, MAX_MESSAGE_TEXT_LENGTH, {
					onChunkParsed: (_lines, pending) => {
						pendingPartial = pending
					},
					onPendingAfterLines: (pending) => {
						pendingPartial = pending
						if (postStopPending !== undefined && pending.trim().length > 0) {
							return Deferred.succeed(postStopPending, undefined).pipe(Effect.asVoid)
						}
						return Effect.void
					},
					onTrailingFlushed: () =>
						Effect.sync(() => {
							pendingPartial = ""
						}),
				}).pipe(
					Stream.runForEach((line) => Queue.offer(stdinQueue, line)),
					Effect.andThen(
						Effect.sync(() => {
							stdinReachedEof = true
						}),
					),
					Queue.into(stdinQueue),
					Effect.forkChild,
				)

				const takeLine = Queue.take(stdinQueue).pipe(Pull.catchDone(() => Effect.undefined))
				const dispatchLoop = Effect.gen(function* () {
					while (true) {
						const item = yield* takeLine
						if (item === undefined) {
							return "stdin_eof" as const
						}
						if (explicitExit) {
							return "explicit_exit" as const
						}
						const trimmed = item.trim()
						if (trimmed.length === 0) {
							continue
						}
						if (isExitCommand(trimmed)) {
							explicitExit = true
							return "explicit_exit" as const
						}
						const state = yield* Ref.get(stateRef)
						if (state.ended) {
							return yield* failure(`Cannot send input: session ${session.id} has already ended.`)
						}
						const dispatch = dispatchUserLine(client, sessionId, item, stateRef, {
							failOnInterruptError: true,
							onInterruptedSend: (failure) => Ref.set(incompleteTurnRef, failure),
						})
						const action = yield* receipt === undefined
							? dispatch
							: Effect.acquireUseRelease(
									receipt.close,
									() => dispatch,
									() => receipt.open,
								)
						if (action === "exit") {
							explicitExit = true
							return "explicit_exit" as const
						}
					}
				})

				const failUnreadBufferedInput = Effect.gen(function* () {
					const currentState = yield* Ref.get(stateRef)
					return yield* currentState.ended
						? failure(
								`Cannot send input: session ${session.id} ended before buffered input was submitted.`,
							)
						: networkFailure("Event stream ended before buffered input was submitted.")
				})

				const inspectPipedItemAfterStop = (
					item: string | undefined,
				): Effect.Effect<"continue" | "done", CliFailure> => {
					if (item === undefined) {
						stdinReachedEof = true
						return Effect.succeed("done" as const)
					}
					const trimmed = item.trim()
					if (trimmed.length === 0) {
						return Effect.succeed("continue" as const)
					}
					if (isExitCommand(trimmed)) {
						explicitExit = true
						return Effect.succeed("done" as const)
					}
					return failUnreadBufferedInput
				}

				yield* Effect.gen(function* () {
					const inputRaceOutcome = yield* Effect.raceFirst(
						dispatchLoop,
						Deferred.await(stopConnectDeferred).pipe(Effect.as("stopped" as const)),
					)
					if (inputRaceOutcome !== "stopped" || explicitExit) {
						return
					}
					const streamErr = yield* Ref.get(streamFailedRef)
					const existingIncomplete = yield* Ref.get(incompleteTurnRef)
					if (streamErr !== null || existingIncomplete !== null) {
						return
					}

					const bufferedItems = yield* Queue.clear(stdinQueue)
					for (const item of bufferedItems) {
						if ((yield* inspectPipedItemAfterStop(item)) === "done") {
							return
						}
					}
					const trimmedPending = pendingPartial.trim()
					if (trimmedPending.length > 0 && !isExitCommand(trimmedPending)) {
						return yield* failUnreadBufferedInput
					}
					if (stdinReachedEof) {
						return
					}

					const pendingSignal = yield* Deferred.make<void>()
					postStopPending = pendingSignal
					if (pendingPartial.trim().length > 0) {
						yield* Deferred.succeed(pendingSignal, undefined)
					}
					const probeDeadline = yield* Deferred.make<void>()
					const probeTimer = yield* Effect.sleep(Duration.millis(50)).pipe(
						Effect.andThen(Deferred.succeed(probeDeadline, undefined)),
						Effect.forkChild,
					)
					yield* Effect.gen(function* () {
						while (!stdinReachedEof) {
							const probed = yield* Effect.raceFirst(
								takeLine.pipe(Effect.map((item) => ({ _tag: "item" as const, item }))),
								Effect.race(
									Deferred.await(pendingSignal).pipe(Effect.as({ _tag: "pending" as const })),
									Deferred.await(probeDeadline).pipe(Effect.as({ _tag: "idle" as const })),
								),
							)
							if (probed._tag === "item") {
								if ((yield* inspectPipedItemAfterStop(probed.item)) === "done") {
									return
								}
								continue
							}
							const pendingNow = pendingPartial.trim()
							if (probed._tag === "pending") {
								if (pendingNow.length > 0 && !isExitCommandPrefix(pendingNow)) {
									return yield* failUnreadBufferedInput
								}
								const afterPrefix = yield* Effect.raceFirst(
									takeLine.pipe(Effect.map((item) => ({ _tag: "item" as const, item }))),
									Deferred.await(probeDeadline).pipe(Effect.as({ _tag: "idle" as const })),
								)
								if (afterPrefix._tag === "item") {
									if ((yield* inspectPipedItemAfterStop(afterPrefix.item)) === "done") {
										return
									}
									continue
								}
							}
							const finalPending = pendingPartial.trim()
							if (finalPending.length > 0 && !isExitCommand(finalPending)) {
								return yield* failUnreadBufferedInput
							}
							return
						}
					}).pipe(Effect.ensuring(Fiber.interrupt(probeTimer)))
				}).pipe(Effect.ensuring(Fiber.interrupt(stdinReaderFiber)))

				if (!explicitExit) {
					while (true) {
						const waiter = yield* Deferred.make<void>()
						yield* Ref.set(settleDeferredRef, waiter)

						const failed = yield* Ref.get(streamFailedRef)
						if (failed !== null) {
							break
						}
						let currentState = yield* Ref.get(stateRef)
						const settlementAction = evaluatePipedSettlement(currentState)
						if (settlementAction === "ended" || settlementAction === "settled") {
							break
						}
						const pause = awaitingActionOf(currentState)
						if (settlementAction === "awaiting_action" && pause !== undefined) {
							const later = yield* Effect.result(
								client.api.sessions
									.listEvents({
										params: { session_id: sessionId },
										query: {
											...(pause.seq === undefined ? {} : { page: String(pause.seq) }),
											limit: 100,
											order: "asc",
										},
									})
									.pipe(Effect.mapError(formatClientError)),
							)
							if (later._tag === "Failure") {
								yield* Ref.set(incompleteTurnRef, later.failure)
								break
							}
							const since = awaitingActionOf({
								calls: foldSessionEvents(
									currentState.calls,
									later.success.data.filter((entry) => entry.seq > currentState.lastProcessedSeq),
								),
							})
							const stands =
								pause.seq === undefined
									? pause
									: later.success.next_page === null &&
										  since?.seq === pause.seq &&
										  since.toolUseIds.length > 0
										? since
										: undefined
							if (stands !== undefined) {
								yield* Ref.set(incompleteTurnRef, actionRequired(describeAwaitedAction(stands)))
								break
							}
						}
						if (settlementAction === "check_halted_queue") {
							let haltedQueuedTurn = false
							for (let checkAttempt = 0; ; checkAttempt++) {
								const lookupFiber = yield* Effect.result(
									fetchSessionStatusWithRetry(client, sessionId),
								).pipe(Effect.forkChild)
								const lookupRace = yield* Effect.race(
									Fiber.join(lookupFiber).pipe(
										Effect.map((result) => ({ _tag: "lookup" as const, result })),
									),
									Effect.race(
										Deferred.await(waiter).pipe(Effect.as({ _tag: "event" as const })),
										Deferred.await(stopConnectDeferred).pipe(Effect.as({ _tag: "event" as const })),
									),
								).pipe(Effect.ensuring(Fiber.interrupt(lookupFiber)))
								if (lookupRace._tag === "event") {
									break
								}
								const latestRes = lookupRace.result
								const refreshed = yield* Ref.get(stateRef)
								if (latestRes._tag === "Failure") {
									if (evaluatePipedSettlement(refreshed) !== "check_halted_queue") {
										break
									}
									yield* Ref.set(incompleteTurnRef, latestRes.failure)
									haltedQueuedTurn = true
									break
								}
								const decision = evaluateHaltedQueueSnapshot(
									currentState,
									refreshed,
									latestRes.success,
									checkAttempt >= MAX_QUEUED_TURN_PROJECTION_RETRIES,
								)
								if (decision.action === "continue_waiting") {
									break
								}
								if (decision.action === "fail" || decision.action === "unconfirmed") {
									yield* Ref.set(
										incompleteTurnRef,
										decision.action === "unconfirmed"
											? networkFailure(decision.message)
											: failure(decision.message),
									)
									haltedQueuedTurn = true
									break
								}
								const delayMs = QUEUED_TURN_PROJECTION_RETRY_BASE_MS * 2 ** checkAttempt
								const waitRace = yield* Effect.race(
									Effect.sleep(Duration.millis(delayMs)).pipe(Effect.as("retry" as const)),
									Effect.race(
										Deferred.await(waiter).pipe(Effect.as("event" as const)),
										Deferred.await(stopConnectDeferred).pipe(Effect.as("event" as const)),
									),
								)
								if (waitRace === "event") {
									break
								}
							}
							if (haltedQueuedTurn) {
								break
							}
							const failedAfterLookup = yield* Ref.get(streamFailedRef)
							if (failedAfterLookup !== null) {
								break
							}
							currentState = yield* Ref.get(stateRef)
							const afterLookupAction = evaluatePipedSettlement(currentState)
							if (afterLookupAction === "ended" || afterLookupAction === "settled") {
								break
							}
						}
						if (yield* Deferred.isDone(streamEndedDeferred)) {
							const failedAtEnd = yield* Ref.get(streamFailedRef)
							if (failedAtEnd === null) {
								const stateAtEnd = yield* Ref.get(stateRef)
								const streamEndedError = resolveStreamEndedError(stateAtEnd)
								if (streamEndedError !== undefined) {
									yield* Ref.set(incompleteTurnRef, networkFailure(streamEndedError))
								}
							}
							break
						}
						if (currentState.targetTurn === 0) {
							break
						}
						const outcome = yield* Effect.race(
							Deferred.await(waiter).pipe(Effect.as("settled" as const)),
							Deferred.await(stopConnectDeferred).pipe(Effect.as("stopped" as const)),
						)
						if (outcome === "stopped") {
							const failedAfter = yield* Ref.get(streamFailedRef)
							if (failedAfter === null) {
								const afterStream = yield* Ref.get(stateRef)
								const streamEndedError = resolveStreamEndedError(afterStream)
								if (streamEndedError !== undefined) {
									yield* Ref.set(incompleteTurnRef, networkFailure(streamEndedError))
								}
							}
							break
						}
					}

					const finalState = yield* Ref.get(stateRef)
					const finalError = resolveFinalPipedError(finalState)
					if (finalError !== undefined) {
						yield* Ref.set(failedTurnRef, failure(finalError))
					}
				}
			})

			yield* runInputLoop.pipe(Effect.ensuring(Fiber.interrupt(streamFiber)))

			const streamError = yield* Ref.get(streamFailedRef)
			if (streamError !== null) {
				return yield* Effect.failCause(streamError)
			}
			const incompleteError = yield* Ref.get(incompleteTurnRef)
			if (incompleteError !== null) {
				return yield* incompleteError
			}
			const failedTurnError = yield* Ref.get(failedTurnRef)
			if (failedTurnError !== null) {
				return yield* failedTurnError
			}
		}),
).pipe(
	Command.withDescription("Connect interactively to a session to stream events and send messages"),
	Command.withExamples([
		{
			command: "checkfu sessions connect --session-id sess_123",
			description: "Connect to a session interactively",
		},
		{
			command: 'echo "Hello Checkfu!" | checkfu sessions connect --session-id sess_123',
			description: "Send a message non-interactively and print the reply",
		},
	]),
)
