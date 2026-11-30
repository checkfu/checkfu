import { segmentKey } from "@checkfu/domain/Session/RunTurn.saga"
import type { SessionId } from "@checkfu/domain/Session/Session.id"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type { PreviewPacket, PreviewRequest } from "../Harness/TurnPreviews.ts"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import type { SessionPreviewType } from "@checkfu/sdk/Api"
import type { DomainSessionEvent, SessionEventEntry } from "./SessionsHandlers.ts"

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

export const previewBoundaries = [
	{ _tag: "span.model_request_start" },
	{ _tag: "span.model_request_end" },
	{ _tag: "session.status_running" },
	{ _tag: "user.interrupt" },
	{ _tag: "session.error" },
	{ _tag: "session.status_idle" },
	{ _tag: "session.status_terminated" },
	{ _tag: "session.archived" },
	{ _tag: "agent.message" },
	{ _tag: "agent.thinking" },
] as const

export const sessionPreviewOrder = (
	id: SessionId,
	types: ReadonlyArray<SessionPreviewType>,
	turnKnown: boolean,
) => {
	let active: string | undefined
	let stopped: string | undefined
	let turn = 0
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
	const close = () => {
		active = undefined
		offsets.clear()
		finished.clear()
	}
	const stop = (request: string) => {
		stopped = request
		waiting = waiting.filter((packet) => requestId(packet.request) !== request)
	}
	const preview = (packet: PreviewPacket) => {
		const request = requestId(packet.request)
		if (request === stopped) {
			return []
		}
		if (request === active) {
			return accept(packet)
		}
		if (packet.request.turn >= turn && waiting.length < 128) {
			waiting.push(packet)
		}
		return []
	}
	const committed = (event: DomainSessionEvent, eventId: string) => {
		switch (event._tag) {
			case "session.status_running":
				turnKnown = true
				turn = event.turn
				close()
				break
			case "span.model_request_start": {
				close()
				const request = event.model_request_start_id
				active = turnKnown && request !== stopped ? request : undefined
				const ready: Array<PreviewPacket["event"]> = []
				for (const packet of waiting.splice(0)) {
					if (requestId(packet.request) === request) {
						if (active !== undefined) {
							ready.push(...accept(packet))
						}
					} else if (packet.request.turn >= turn) {
						waiting.push(packet)
					}
				}
				return ready
			}
			case "span.model_request_end":
				stop(event.model_request_start_id)
				if (event.model_request_start_id === active) {
					close()
				}
				break
			case "session.status_idle":
				turn = event.turn
				close()
				break
			case "user.interrupt":
				if (event.turn !== null) {
					stop(requestId({ turn: event.turn, segment: event.segment }))
				}
				close()
				break
			case "session.error":
			case "session.status_terminated":
			case "session.archived":
				close()
				break
			case "agent.message":
			case "agent.thinking":
				offsets.delete(eventId)
				if (finished.size >= 32) {
					finished.delete(finished.values().next().value ?? "")
				}
				finished.add(eventId)
				break
			case "agent.custom_tool_use":
			case "agent.mcp_tool_result":
			case "agent.mcp_tool_use":
			case "agent.tool_result":
			case "agent.tool_use":
			case "system.message":
			case "user.custom_tool_result":
			case "user.message":
			case "user.tool_confirmation":
				break
		}
		return []
	}
	return {
		preview,
		committed,
		seed: (
			entries: ReadonlyArray<SessionEventEntry>,
			eventId: (entry: SessionEventEntry) => string,
		) => {
			const queued = waiting
			waiting = []
			for (const entry of entries) {
				committed(entry.event, eventId(entry))
			}
			return queued.flatMap(preview)
		},
	}
}
