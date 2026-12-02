import type { JsonSession, JsonSessionEvent } from "@checkfu/sdk/client"
import { checkfu } from "./api.ts"
import { sessionDetails } from "./session-details-api.ts"

const MAX_TRACE_BYTES = 16 * 1024 * 1024
const utf8 = new TextEncoder()

export interface SessionTrace {
	readonly type: "session_trace"
	readonly version: 1
	readonly captured_at: string
	readonly session_observed_at: string
	readonly through_seq: number
	readonly session: JsonSession
	readonly events: ReadonlyArray<JsonSessionEvent>
}

export async function loadSessionTrace(
	sessionId: string,
	signal: AbortSignal,
): Promise<SessionTrace> {
	signal.throwIfAborted()
	const session = await checkfu.sessions.retrieve(sessionId, signal)
	const sessionObservedAt = new Date().toISOString()
	const events: Array<JsonSessionEvent> = []
	const cursors = new Set<string>()
	let page: string | undefined
	let through: number | undefined
	let capturedAt: string | undefined
	let bytes = utf8.encode(JSON.stringify(session)).byteLength
	for (;;) {
		signal.throwIfAborted()
		const result = await sessionDetails.events(sessionId, page, signal)
		if (through === undefined && result.data.length > 0) {
			through = result.data.reduce((highest, event) => Math.max(highest, event.seq), 0)
			capturedAt = new Date().toISOString()
		}
		const cutoff = through ?? 0
		const captured = result.data.filter((event) => event.seq <= cutoff)
		bytes += utf8.encode(JSON.stringify(captured)).byteLength
		if (bytes > MAX_TRACE_BYTES) {
			throw new Error(
				"This history exceeds the 16 MiB browser export limit. Read it in pages through the API or CLI.",
			)
		}
		events.push(...captured)
		if (result.next_page === null) {
			break
		}
		if (cursors.has(result.next_page)) {
			throw new Error("The event history repeated a page. Retry loading the session details.")
		}
		cursors.add(result.next_page)
		page = result.next_page
	}
	const trace: SessionTrace = {
		type: "session_trace",
		version: 1,
		captured_at: capturedAt ?? new Date().toISOString(),
		session_observed_at: sessionObservedAt,
		through_seq: through ?? 0,
		session,
		events: events.toSorted((left, right) => left.seq - right.seq),
	}
	if (utf8.encode(JSON.stringify(trace)).byteLength > MAX_TRACE_BYTES) {
		throw new Error(
			"This history exceeds the 16 MiB browser export limit. Read it in pages through the API or CLI.",
		)
	}
	return trace
}

export function downloadSessionTrace(trace: SessionTrace): void {
	const url = URL.createObjectURL(new Blob([JSON.stringify(trace)], { type: "application/json" }))
	const link = document.createElement("a")
	link.href = url
	link.download = `${trace.session.id}-trace.json`
	document.body.append(link)
	link.click()
	link.remove()
	setTimeout(() => URL.revokeObjectURL(url), 0)
}
