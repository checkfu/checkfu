/** How both stream clients reconnect. No imports: the Promise client ships without Effect. */

const MAX_SSE_RECONNECTS_BEFORE_OPEN = 5
/** With the default delay the waits add up to about a minute. */
const MAX_SSE_RECONNECTS_ONCE_OPEN = 8
export const DEFAULT_SSE_RECONNECT_DELAY_MS = 250
export const DEFAULT_SSE_ERROR_BODY_TIMEOUT_MS = 2000
export const DEFAULT_SSE_HEALTHY_IDLE_DURATION_MS = 5000
export const DEFAULT_SSE_OPEN_TIMEOUT_MS = 60_000
export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 60_000
const MAX_SSE_NO_PROGRESS_DELAY_MS = 5000
const MAX_SSE_ID_LINE_LENGTH = 10 * 1024 * 1024

/** How many reconnects in a row may fail. A stream that never opened has a wrong address more often than a bad network. */
export const maxSseReconnects = (asked: number | undefined, hasOpened: boolean): number =>
	Math.max(0, asked ?? (hasOpened ? MAX_SSE_RECONNECTS_ONCE_OPEN : MAX_SSE_RECONNECTS_BEFORE_OPEN))

export const resumeCall = (sessionId: string, seq: string): string =>
	`To go on after the last event, call client.sessions.events.stream(${JSON.stringify(sessionId)}, { after: ${seq} }).`

export const noProgressBackoffMs = (baseDelayMs: number, streak: number): number =>
	Math.min(Math.max(baseDelayMs, 1) * 2 ** Math.min(streak, 16), MAX_SSE_NO_PROGRESS_DELAY_MS)

/** No wait between two connections is longer, however many attempts failed and whatever `retry:` asks. */
const MAX_SSE_RECONNECT_DELAY_MS = 60_000

/** The wait a server's `retry:` field asks for, in whole milliseconds. */
export const serverRetryDelayMs = (millis: number): number =>
	Math.min(Math.max(0, Math.trunc(millis)), MAX_SSE_RECONNECT_DELAY_MS)

export const retryDisconnectDelayMs = (
	baseDelayMs: number,
	retryDelayMs: number | undefined,
	attempt: number,
): number => {
	const base = retryDelayMs !== undefined && retryDelayMs > 0 ? retryDelayMs : baseDelayMs
	return Math.min(base * 2 ** Math.min(attempt, 16), MAX_SSE_RECONNECT_DELAY_MS)
}

type TrackerFrame = { readonly _tag: "Data" } | { readonly _tag: "IdOnly"; readonly id: string }

interface SseFrameHealthTracker {
	readonly feed: (chunk: string) => ReadonlyArray<TrackerFrame>
	readonly hasIncompleteFrame: () => boolean
	readonly sawCompletedKeepalive: () => boolean
}

export const makeSseFrameHealthTracker = (): SseFrameHealthTracker => {
	let isFirstChunk = true
	let discardLf = false
	let inLine = false
	let lineIsComment = false
	let lineBuf = ""
	let hasPendingFrameField = false
	let frameHasData = false
	let frameIdUpdate: string | undefined
	let completedKeepalive = false

	const finishLine = (
		line: string,
		isComment: boolean,
		completedFrames: Array<TrackerFrame>,
	): void => {
		if (line.length === 0) {
			if (frameHasData) {
				completedFrames.push({ _tag: "Data" })
			} else if (frameIdUpdate !== undefined) {
				completedFrames.push({ _tag: "IdOnly", id: frameIdUpdate })
			}
			hasPendingFrameField = false
			frameHasData = false
			frameIdUpdate = undefined
			return
		}
		if (isComment) {
			completedKeepalive = true
			return
		}
		const colon = line.indexOf(":")
		const field = colon >= 0 ? line.slice(0, colon) : line
		if (field === "data") {
			frameHasData = true
			hasPendingFrameField = true
			return
		}
		if (field === "id") {
			const rawValue = colon >= 0 ? line.slice(colon + 1) : ""
			const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue
			if (!value.includes("\0")) {
				frameIdUpdate = value
			}
			hasPendingFrameField = true
			return
		}
		if (field !== "retry") {
			hasPendingFrameField = true
		}
	}

	const feed = (rawChunk: string): ReadonlyArray<TrackerFrame> => {
		const completedFrames: Array<TrackerFrame> = []
		if (rawChunk.length === 0) {
			return completedFrames
		}
		let chunk = rawChunk
		if (isFirstChunk && chunk.startsWith("\uFEFF")) {
			chunk = chunk.slice(1)
		}
		isFirstChunk = false
		for (let i = 0; i < chunk.length; i++) {
			const code = chunk.charCodeAt(i)
			if (discardLf) {
				discardLf = false
				if (code === 10) {
					continue
				}
			}
			if (code === 13 || code === 10) {
				discardLf = code === 13
				finishLine(lineBuf, lineIsComment, completedFrames)
				lineBuf = ""
				inLine = false
				lineIsComment = false
				continue
			}
			if (!inLine) {
				inLine = true
				lineIsComment = code === 58
			}
			if (
				lineBuf.length < 16 ||
				(lineBuf.startsWith("id:") && lineBuf.length < MAX_SSE_ID_LINE_LENGTH)
			) {
				lineBuf += chunk[i]
			}
		}
		return completedFrames
	}

	return {
		feed,
		hasIncompleteFrame: () => hasPendingFrameField || (inLine && !lineIsComment),
		sawCompletedKeepalive: () => completedKeepalive,
	}
}

export const encodeEventId = (id: string): string => {
	// Fetch accepts a ByteString header value. Each code unit carries one UTF-8 byte.
	const bytes = new TextEncoder().encode(id)
	let header = ""
	for (let offset = 0; offset < bytes.length; offset += 8192) {
		header += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
	}
	return header
}
