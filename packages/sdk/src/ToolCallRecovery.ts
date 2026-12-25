import type { SessionToolChannel } from "./SessionSocket.ts"
import type { Checkfu, JsonSessionEvent } from "./Checkfu.ts"
import { isAPIStatusError } from "./ErrorClasses.ts"
import { MAX_CUSTOM_TOOL_RESULT_LENGTH } from "./Limits.ts"

export type ApplicationToolOutcome =
	| { readonly status: "succeeded" | "failed"; readonly text: string }
	| { readonly status: "unknown" }

export type ApplicationToolRecord =
	| { readonly state: "claimed" }
	| { readonly state: "recorded"; readonly outcome: ApplicationToolOutcome }

export interface ApplicationToolStore {
	read(invocationId: string): Promise<ApplicationToolRecord | undefined>
	/** Atomically claim an absent ID. A successful claim must survive a process restart. */
	claim(invocationId: string): Promise<boolean>
	/** Write the outcome for a claimed ID before submitting a result to Checkfu. */
	save(invocationId: string, outcome: ApplicationToolOutcome): Promise<void>
}

type CustomCall = Extract<JsonSessionEvent, { readonly type: "agent.custom_tool_use" }>

export interface ApplicationToolContext {
	readonly invocationId: string
	readonly sessionId: string
	readonly callId: string
	readonly name: string
	readonly input: CustomCall["input"]
	readonly signal: AbortSignal | undefined
}

export type ApplicationToolHandler = (
	context: ApplicationToolContext,
) => ApplicationToolOutcome | Promise<ApplicationToolOutcome>

export interface ApplicationToolPause {
	readonly sessionId: string
	readonly seq: number
}

export interface ResumeToolCallsOptions {
	/** Submit stored outcomes over this session socket. */
	readonly channel?: SessionToolChannel | undefined
	readonly handlers: Readonly<Record<string, ApplicationToolHandler | undefined>>
	readonly store: ApplicationToolStore
	/** Limit an event-triggered resume to the Session and pause that were observed. */
	readonly expectedPause?: ApplicationToolPause | undefined
	readonly signal?: AbortSignal | undefined
}

export interface ResumedToolCall {
	readonly invocationId: string
	readonly callId: string
	readonly name: string
	readonly status: "submitted" | "stale" | "unhandled" | "needs_recovery" | "submission_pending"
	readonly resultEventId?: string
	/** A send failed and its committed result could not be confirmed. The saved outcome can be reused. */
	readonly submissionError?: unknown
}

export interface ResumeToolCallsResult {
	readonly pause: ApplicationToolPause | null
	readonly calls: ReadonlyArray<ResumedToolCall>
}

type Client = Pick<Checkfu, "baseURL" | "sessions">

const readPause = async (client: Client, sessionId: string, signal: AbortSignal | undefined) => {
	const session = await client.sessions.retrieve(sessionId, { signal })
	if (session.id !== sessionId || session.status !== "idle" || session.archived_at !== null) {
		return undefined
	}
	const {
		data: [latest],
	} = await client.sessions.events.list(
		sessionId,
		{
			limit: 1,
			order: "desc",
			types: [
				"session.status_idle",
				"session.status_running",
				"session.status_terminated",
				"session.archived",
			],
		},
		{ signal },
	)
	return latest?.type === "session.status_idle" &&
		latest.turn === session.turn &&
		latest.stop_reason.type === "requires_action"
		? { seq: latest.seq, turn: latest.turn, ids: latest.stop_reason.event_ids }
		: undefined
}

type PendingPause = NonNullable<Awaited<ReturnType<typeof readPause>>>

const findCustomCalls = async (
	client: Client,
	sessionId: string,
	pause: PendingPause,
	signal: AbortSignal | undefined,
) => {
	const pending = new Set(pause.ids)
	const found = new Map<string, CustomCall>()
	for await (const event of client.sessions.events.list(
		sessionId,
		{
			order: "desc",
			types: ["agent.custom_tool_use", "agent.mcp_tool_use"],
		},
		{ signal },
	)) {
		if (
			event.seq < pause.seq &&
			pending.delete(event.id) &&
			event.type === "agent.custom_tool_use"
		) {
			found.set(event.id, event)
		}
		if (pending.size === 0) {
			break
		}
	}
	return pause.ids.flatMap((id) => {
		const call = found.get(id)
		return call === undefined ? [] : [call]
	})
}

const stableInvocationId = async (baseUrl: string, sessionId: string, callId: string) => {
	const bytes = new TextEncoder().encode(JSON.stringify([baseUrl, sessionId, callId]))
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
	return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

const resultText = (outcome: Exclude<ApplicationToolOutcome, { readonly status: "unknown" }>) =>
	outcome.text.length <= MAX_CUSTOM_TOOL_RESULT_LENGTH
		? outcome.text
		: outcome.status === "succeeded"
			? "The application tool succeeded. Its response exceeded the text limit."
			: "The application tool failed. Its response exceeded the text limit."

const committedAnswer = async (
	client: Client,
	sessionId: string,
	callId: string,
	pauseSeq: number,
	text: string,
	isError: boolean,
	signal: AbortSignal | undefined,
) => {
	for await (const event of client.sessions.events.list(
		sessionId,
		{
			order: "desc",
			types: ["user.custom_tool_result"],
		},
		{ signal },
	)) {
		if (event.seq <= pauseSeq) {
			break
		}
		if (event.type === "user.custom_tool_result" && event.custom_tool_use_id === callId) {
			return event.content.length === 1 &&
				event.content[0]?.type === "text" &&
				event.content[0].text === text &&
				(event.is_error === true) === isError
				? event.id
				: undefined
		}
	}
	return undefined
}

async function resumeCall(
	client: Client,
	sessionId: string,
	pause: PendingPause,
	call: CustomCall,
	stillPending: () => Promise<boolean>,
	{ handlers, store, signal, channel }: ResumeToolCallsOptions,
): Promise<ResumedToolCall> {
	const invocationId = await stableInvocationId(client.baseURL, sessionId, call.id)
	const common = { invocationId, callId: call.id, name: call.name }
	if (!(await stillPending())) {
		return { ...common, status: "stale" }
	}
	let record = await store.read(invocationId)
	if (record === undefined) {
		// A call with a server's name asks a person for the input that MCP server needs.
		const handler =
			call.mcp_server_name === undefined && Object.hasOwn(handlers, call.name)
				? handlers[call.name]
				: undefined
		if (handler === undefined) {
			return { ...common, status: "unhandled" }
		}
		if (await store.claim(invocationId)) {
			if (!(await stillPending())) {
				return { ...common, status: "stale" }
			}
			let outcome: ApplicationToolOutcome
			try {
				signal?.throwIfAborted()
				outcome = await handler({ ...common, sessionId, input: call.input, signal })
			} catch {
				outcome = { status: "unknown" }
			}
			if (outcome.status !== "unknown") {
				outcome = { ...outcome, text: resultText(outcome) }
			}
			await store.save(invocationId, outcome)
			record = { state: "recorded", outcome }
		} else {
			record = await store.read(invocationId)
		}
	}
	if (record?.state !== "recorded" || record.outcome.status === "unknown") {
		return { ...common, status: "needs_recovery" }
	}
	if (!(await stillPending())) {
		return { ...common, status: "stale" }
	}
	const text = resultText(record.outcome)
	const isError = record.outcome.status === "failed"
	const eventId = "result-" + invocationId
	try {
		const answer = {
			id: eventId,
			type: "user.custom_tool_result",
			custom_tool_use_id: call.id,
			content: [{ type: "text", text }],
			is_error: isError,
		} as const
		if (channel) {
			signal?.throwIfAborted()
			return { ...common, status: "submitted", resultEventId: await channel.submit(answer) }
		}
		const receipt = await client.sessions.events.send(sessionId, { events: [answer] }, { signal })
		const result = receipt.data.find(
			(event) => event.type === "user.custom_tool_result" && event.custom_tool_use_id === call.id,
		)
		if (result !== undefined) {
			return { ...common, status: "submitted", resultEventId: result.id }
		}
		return { ...common, status: "submission_pending" }
	} catch (submissionError: unknown) {
		if (
			isAPIStatusError(submissionError) &&
			[400, 401, 403, 413, 422].includes(submissionError.status)
		) {
			return { ...common, status: "submission_pending", submissionError }
		}
		const resultEventId = await committedAnswer(
			client,
			sessionId,
			call.id,
			pause.seq,
			text,
			isError,
			signal,
		).catch(() => undefined)
		return resultEventId !== undefined
			? { ...common, status: "submitted", resultEventId }
			: { ...common, status: "submission_pending", submissionError }
	}
}

/**
 * Reconcile one committed application-tool pause. Use a durable store for the
 * claim and outcome, and pass the invocation ID to side-effecting providers.
 * An incomplete claim or unknown outcome requires recovery by the application.
 */
export async function resumeToolCalls(
	client: Client,
	sessionId: string,
	options: ResumeToolCallsOptions,
): Promise<ResumeToolCallsResult> {
	const { expectedPause, signal } = options
	if (options.channel && options.channel.sessionId !== sessionId) {
		throw new Error("Tool channel belongs to a different session.")
	}
	if (expectedPause !== undefined && expectedPause.sessionId !== sessionId) {
		return { pause: null, calls: [] }
	}
	const pause = await readPause(client, sessionId, signal)
	if (pause === undefined || (expectedPause !== undefined && expectedPause.seq !== pause.seq)) {
		return { pause: null, calls: [] }
	}
	let current = pause
	let ended = false
	const stillPending = async (id: string) => {
		const latest = await readPause(client, sessionId, signal)
		if (
			latest === undefined ||
			latest.turn !== pause.turn ||
			(latest.seq > current.seq &&
				(latest.ids.length >= current.ids.length ||
					latest.ids.some((id) => !current.ids.includes(id))))
		) {
			ended = true
			return false
		}
		if (latest.seq < current.seq) {
			return false
		}
		current = latest
		return latest.ids.includes(id)
	}
	const calls: Array<ResumedToolCall> = []
	for (const call of await findCustomCalls(client, sessionId, pause, signal)) {
		calls.push(
			await resumeCall(client, sessionId, pause, call, () => stillPending(call.id), options),
		)
		if (ended) {
			break
		}
	}
	return { pause: { sessionId, seq: pause.seq }, calls }
}
