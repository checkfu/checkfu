import { segmentKey } from "@checkfu/domain/Session"
import type { SessionId, SessionViewSnapshot } from "@checkfu/domain/Session"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type { PreviewPacket, PreviewRequest } from "@checkfu/pi/session-protocol"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import type { SessionPreviewType } from "@checkfu/sdk/Api"

export const SessionPreviewSource = Context.Reference<
	(id: string, harness: AgentHarness) => Stream.Stream<PreviewPacket>
>("@checkfu/api/SessionPreviewSource", { defaultValue: () => () => Stream.never })

// An isolate reset closes its live subscription while the committed Session stream stays open.
export const keepSessionPreviews = (watch: () => Stream.Stream<PreviewPacket>) =>
	Stream.suspend(watch).pipe(
		Stream.catchCause(() => Stream.empty),
		Stream.concat(Stream.fromEffect(Effect.sleep("250 millis")).pipe(Stream.drain)),
		Stream.forever,
	)

/** Whether an event of this type can change the turn or the request whose preview is open; what an agent says or does cannot. */
export const movesPreview = (type: string): boolean =>
	type.startsWith("session.") || type.startsWith("span.model_request_") || type === "user.interrupt"

export interface SessionPreviewOrder {
	readonly preview: (packet: PreviewPacket) => ReadonlyArray<PreviewPacket["event"]>
	readonly advance: (
		seq: number,
		snapshot: Pick<SessionViewSnapshot, "turn" | "preview"> | null,
	) => ReadonlyArray<PreviewPacket["event"]>
	/** The event a preview led to was sent, so nothing of that preview may follow it. */
	readonly committed: (eventId: string) => void
}

export const sessionPreviewOrder = (
	id: SessionId,
	types: ReadonlyArray<SessionPreviewType>,
): SessionPreviewOrder => {
	let cursor = 0
	let turn = 0
	let state: SessionViewSnapshot["preview"] | undefined
	const offsets = new Map<string, number>()
	const finished = new Set<string>()
	let waiting: Array<PreviewPacket> = []
	const requestId = ({ turn, segment }: PreviewRequest) =>
		`${segmentKey(id, turn, segment)}:req:${segment}`
	const accept = ({ event, offset }: PreviewPacket): ReadonlyArray<PreviewPacket["event"]> => {
		if (event.type === "event_start") {
			const { id, type } = event.event
			if (finished.has(id) || offsets.has(id) || !types.includes(type)) {
				return []
			}
			if (offsets.size >= 32) {
				offsets.clear()
			}
			offsets.set(id, 0)
		} else {
			if (offsets.get(event.event_id) !== offset - 1) {
				offsets.delete(event.event_id)
				return []
			}
			offsets.set(event.event_id, offset)
		}
		return [event]
	}
	return {
		preview: (packet: PreviewPacket) => {
			const request = requestId(packet.request)
			if (request === state?.stopped_request_id || packet.request.turn < turn) {
				return []
			}
			if (request === state?.request_id) {
				return accept(packet)
			}
			if (waiting.length < 128) {
				waiting.push(packet)
			}
			return []
		},
		advance: (seq: number, snapshot: Pick<SessionViewSnapshot, "turn" | "preview"> | null) => {
			// Every entry carries the checkpoint after that event, even when the
			// live subscription reaches it before the cursor lookup returns.
			if (seq <= cursor || snapshot === null) {
				return []
			}
			cursor = seq
			const next = snapshot.preview
			if (next.request_id !== state?.request_id) {
				offsets.clear()
				finished.clear()
			}
			if (
				snapshot.turn === turn &&
				next.request_id === state?.request_id &&
				next.stopped_request_id === state.stopped_request_id
			) {
				state = next
				return []
			}
			turn = snapshot.turn
			state = next
			const ready: Array<PreviewPacket["event"]> = []
			const stillWaiting: Array<PreviewPacket> = []
			for (const packet of waiting) {
				const request = requestId(packet.request)
				if (request === next.stopped_request_id || packet.request.turn < turn) {
					continue
				}
				if (request === next.request_id) {
					ready.push(...accept(packet))
				} else {
					stillWaiting.push(packet)
				}
			}
			waiting = stillWaiting
			return ready
		},
		committed: (eventId: string) => {
			offsets.delete(eventId)
			finished.add(eventId)
		},
	}
}
