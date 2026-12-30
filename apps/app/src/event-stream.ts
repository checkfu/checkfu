import type { SessionEventPreview } from "@checkfu/sdk/Api"
import type { JsonSessionEvent, JsonSessionEventPreview } from "@checkfu/sdk/client"
import { SessionEventFields } from "@checkfu/sdk/Schemas"
import { parseApiJson, parseEventJson } from "./json-boundary.ts"

export interface Source {
	readonly readyState: number
	readonly addEventListener: (
		type: string,
		listener: (message: MessageEvent<string>) => void,
	) => void
	readonly close: () => void
}

export type Connection = "live" | "reconnecting"
export type RetryDecision = "retry" | "signed-out" | "complete"

const parsePreview = (data: string): JsonSessionEventPreview => {
	const event = parseApiJson<typeof SessionEventPreview.Encoded>(data)
	return event.type === "event_delta"
		? { ...event, delta: { ...event.delta, index: event.delta.index ?? 0 } }
		: event
}

const CLOSED = 2
const QUIET_MS = 5000
const RETRY_PROBE_MS = 5000
const BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000] as const

export const follow = ({
	open,
	cursor,
	receive,
	preview,
	mayRetry,
	connection,
	recovered,
	signedOut,
	complete,
}: {
	readonly open: (after: number) => Source
	readonly cursor: () => number
	readonly preview?: (event: JsonSessionEventPreview) => void
	readonly receive: (event: JsonSessionEvent) => void
	readonly mayRetry: (signal: AbortSignal, after: number) => Promise<RetryDecision>
	readonly connection: (state: Connection) => void
	readonly recovered?: () => void
	readonly complete?: () => void
	readonly signedOut?: () => void
}): (() => void) => {
	let source: Source | undefined
	let stopped = false
	let attempt = 0
	let interruptedSinceOpen = false
	let retry: ReturnType<typeof setTimeout> | undefined
	let quiet: ReturnType<typeof setTimeout> | undefined
	let probe: AbortController | undefined
	let probeDeadline: ReturnType<typeof setTimeout> | undefined
	const interrupted = () => {
		interruptedSinceOpen = true
		if (quiet === undefined) {
			quiet = setTimeout(() => connection("reconnecting"), QUIET_MS)
		}
	}
	const stop = () => {
		stopped = true
		clearTimeout(retry)
		clearTimeout(quiet)
		clearTimeout(probeDeadline)
		const last = source
		source = undefined
		const check = probe
		probe = undefined
		check?.abort()
		last?.close()
	}
	const reconnect = () => {
		const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]
		attempt += 1
		retry = setTimeout(connect, delay)
	}
	const closed = (current: Source) => {
		source = undefined
		current.close()
		interrupted()
		const check = new AbortController()
		probe = check
		const finish = (decision: RetryDecision) => {
			if (probe !== check) {
				return
			}
			probe = undefined
			clearTimeout(probeDeadline)
			if (decision === "retry") {
				reconnect()
			} else {
				stop()
				if (decision === "complete") {
					connection("live")
					complete?.()
				} else {
					signedOut?.()
				}
			}
		}
		probeDeadline = setTimeout(() => {
			check.abort()
			finish("retry")
		}, RETRY_PROBE_MS)
		mayRetry(check.signal, cursor()).then(finish, () => finish("retry"))
	}
	function connect() {
		if (stopped) {
			return
		}
		const current = open(cursor())
		source = current
		for (const type of Object.keys(SessionEventFields)) {
			current.addEventListener(type, (message) => {
				if (source !== current) {
					return
				}
				const event = parseEventJson(message.data)
				receive(event)
				if (event.type === "session.archived") {
					stop()
				}
			})
		}
		if (preview !== undefined) {
			for (const type of ["event_start", "event_delta"]) {
				current.addEventListener(type, ({ data }) => {
					if (source === current) {
						preview(parsePreview(data))
					}
				})
			}
		}
		current.addEventListener("open", () => {
			if (source !== current) {
				return
			}
			attempt = 0
			clearTimeout(quiet)
			quiet = undefined
			connection("live")
			if (interruptedSinceOpen) {
				interruptedSinceOpen = false
				recovered?.()
			}
		})
		current.addEventListener("error", () => {
			if (source !== current) {
				return
			}
			if (current.readyState === CLOSED) {
				closed(current)
			} else {
				interrupted()
			}
		})
	}
	connect()
	return stop
}
