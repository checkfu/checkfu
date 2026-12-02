import { accumulateSessionEvent } from "@checkfu/sdk/client"
import type { JsonSessionEvent, SessionMessagePreview } from "@checkfu/sdk/client"
import type { IdleStopReason, SessionEventType } from "@checkfu/sdk/Schemas"
import type { EventBatch } from "./event-tail.ts"
import { follow } from "./event-stream.ts"
import type { Connection, RetryDecision, Source } from "./event-stream.ts"

const REFRESH_MS = 250

const CHANGES_SNAPSHOT: ReadonlySet<SessionEventType> = new Set([
	"session.status_running",
	"span.model_request_end",
	"session.status_idle",
	"session.status_terminated",
	"session.archived",
])

const CAPTURES_OUTPUTS = {
	end_turn: true,
	interrupted: false,
	retries_exhausted: false,
	budget_reached: true,
	budget_unavailable: true,
	refusal: true,
	requires_action: false,
} satisfies Record<IdleStopReason["type"], boolean>

export const captureTurnOf = (event: JsonSessionEvent) =>
	event.type === "session.status_idle" && CAPTURES_OUTPUTS[event.stop_reason.type] === true
		? event.turn
		: undefined

interface SessionActivity {
	readonly batch: EventBatch
	readonly open: (after: number) => Source
	readonly storedCursor: () => number
	readonly mayRetry: (signal: AbortSignal) => Promise<RetryDecision>
	readonly onPreview: (preview: SessionMessagePreview | undefined) => void
	readonly onConnection: (connection: Connection) => void
	readonly onSnapshotChange: () => void
	readonly onCapture: () => void
	readonly onRecovery: () => void
	readonly onSignedOut?: () => void
}

export function watchSessionActivity({
	batch,
	open,
	storedCursor,
	mayRetry,
	onPreview,
	onConnection,
	onSnapshotChange,
	onCapture,
	onRecovery,
	onSignedOut,
}: SessionActivity): () => void {
	let preview: SessionMessagePreview | undefined
	let refresh: ReturnType<typeof setTimeout> | undefined
	const changePreview = (next: SessionMessagePreview | undefined) => {
		if (preview !== next) {
			preview = next
			onPreview(next)
		}
	}
	const resync = () => {
		if (refresh === undefined) {
			refresh = setTimeout(() => {
				refresh = undefined
				onSnapshotChange()
			}, REFRESH_MS)
		}
	}
	const stop = follow({
		open,
		cursor: () => Math.max(storedCursor(), batch.newestSeq()),
		preview: (event) => changePreview(accumulateSessionEvent(preview, event)),
		receive: (event) => {
			batch.add([event])
			if (
				event.type === "agent.message" ||
				event.type === "span.model_request_end" ||
				event.type === "user.tool_confirmation" ||
				event.type === "user.custom_tool_result" ||
				event.type === "session.status_idle" ||
				event.type === "session.status_terminated" ||
				event.type === "session.archived"
			) {
				batch.flush()
			}
			changePreview(
				event.type === "span.model_request_end" ||
					(event.type === "agent.message" && preview?.id === event.id)
					? undefined
					: event.type === "agent.message"
						? preview
						: accumulateSessionEvent(preview, event),
			)
			if (CHANGES_SNAPSHOT.has(event.type)) {
				resync()
			}
			if (captureTurnOf(event) !== undefined) {
				onCapture()
			}
		},
		mayRetry,
		connection: (state) => {
			onConnection(state)
			changePreview(undefined)
			if (state === "live") {
				resync()
			}
		},
		recovered: onRecovery,
		...(onSignedOut === undefined ? {} : { signedOut: onSignedOut }),
	})
	return () => {
		stop()
		clearTimeout(refresh)
		batch.dispose()
	}
}
