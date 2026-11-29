import { createSystemMessage } from "@deepseek-ai/dsh-llm"
import type { MessageId } from "@deepseek-ai/dsh-llm"
import type { Session, SessionEvent, SessionSeq } from "@deepseek-ai/dsh-session"

// Older operation receipts contain only their log offset.
export type DeepSeekOperation = number | { readonly start: number; readonly messageId: MessageId }

export const operationStart = (operation: DeepSeekOperation): number =>
	typeof operation === "number" ? operation : operation.start

export const operationEvents = (
	events: ReadonlyArray<SessionEvent>,
	offset: number,
	operation: DeepSeekOperation,
): ReadonlyArray<SessionEvent> => {
	const start = operationStart(operation) - offset
	const messageId = typeof operation === "number" ? undefined : operation.messageId
	let started = false
	for (let index = start; index < events.length; index++) {
		const event = events[index]
		if (event === undefined) {
			return []
		}
		if (event.type === "turn/end") {
			return events.slice(start, index + 1)
		}
		if (event.type === "turn/start") {
			if (started) {
				return events.slice(start, index)
			}
			started = true
		}
		if (
			messageId !== undefined &&
			event.type === "user/message" &&
			event.data.source.kind === "user" &&
			event.data.id !== messageId
		) {
			// A later turn can reuse the log offset of an operation whose first write failed.
			return []
		}
	}
	return events.slice(start)
}

type Step = { readonly turn: number; readonly step: number }

/** Shadow unpublished turns in DSH's model projection while retaining their log. */
export const omitUnpublishedTurns = (
	session: Session,
	events: ReadonlyArray<SessionEvent>,
	offset: number,
	operations: ReadonlyArray<DeepSeekOperation>,
): void => {
	const omitted = new Map<SessionSeq, Step>()
	for (const operation of operations) {
		const owned = operationEvents(events, offset, operation)
		const step = owned.find((event) => event.type === "step/start")
		if (step === undefined) {
			continue
		}
		for (const event of owned) {
			if (event.surfaceOp !== undefined && session.deriveEventMessage(event) !== null) {
				omitted.set(event.seq, step.data)
			}
		}
	}
	if (omitted.size === 0) {
		return
	}
	const nodes = [...session.surface.nodes]
	let group:
		| { readonly step: Step; readonly start: SessionSeq; readonly nodes: Array<SessionSeq> }
		| undefined
	const replace = () => {
		if (group === undefined) {
			return
		}
		const { step, start, nodes } = group
		// DSH projects an empty system message to no model input. The logged
		// replacement also invalidates the upstream request series.
		session.append(
			"system/message",
			{ ...step, message: createSystemMessage("") },
			{
				surfaceOp: { op: "replace", startSeq: start, endSeq: nodes.at(-1) ?? start },
				sourceEventSeqs: nodes,
			},
		)
		group = undefined
	}
	for (const [index, seq] of nodes.entries()) {
		const step = omitted.get(seq)
		if (step === undefined) {
			replace()
			continue
		}
		group ??= { step, start: seq, nodes: [] }
		group.nodes.push(seq)
		// The protected system prompt at the head permits only a single-node edit.
		if (index === 0) {
			replace()
		}
	}
	replace()
}
