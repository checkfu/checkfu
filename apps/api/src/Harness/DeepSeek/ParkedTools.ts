import { createSystemMessage, createToolResultMessage } from "@deepseek-ai/dsh-llm"
import type { Session, SessionEvent } from "@deepseek-ai/dsh-session"
import type { PiParkedCall } from "../../Pi/PiTurn.ts"
import type { WorkspaceToolCall, WorkspaceToolResult } from "../../Workspace/WorkspaceTools.ts"

export interface ParkedTool {
	readonly call: WorkspaceToolCall
	readonly action: PiParkedCall | null
}

export interface ParkedTools {
	readonly start: number
	readonly tools: ReadonlyArray<ParkedTool>
}

export const toolText = (result: WorkspaceToolResult): string =>
	result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")

export const parkedModelCalls = (
	events: ReadonlyArray<SessionEvent>,
	parked: ParkedTools,
): ReadonlyArray<SessionEvent<"tool/call">> =>
	parked.tools.map(({ call }) => {
		const modelCall = events.findLast(
			(event) =>
				event.seq >= parked.start &&
				event.type === "tool/call" &&
				event.data.callId === call.id &&
				event.data.name === call.name,
		)
		if (modelCall?.type !== "tool/call") {
			throw new Error("A parked DeepSeek tool has no durable model call.")
		}
		return modelCall
	})

export const applyToolResult = (
	session: Session,
	events: ReadonlyArray<SessionEvent>,
	modelCall: SessionEvent<"tool/call">,
	result: WorkspaceToolResult,
): void => {
	const slots = events.filter(
		(event) =>
			event.type === "tool/result" &&
			event.data.message.toolCallId === modelCall.data.callId &&
			event.sourceEventSeqs?.includes(modelCall.seq) === true,
	)
	if (
		slots.some((event) => {
			const meta = event.type === "tool/result" ? event.data.meta : undefined
			return (
				typeof meta === "object" &&
				meta !== null &&
				"checkfu_parked_result" in meta &&
				meta.checkfu_parked_result === true
			)
		})
	) {
		return
	}
	const placeholder = slots.find((event) => session.surface.nodes.includes(event.seq))
	const { turn, step, callId } = modelCall.data
	if (placeholder !== undefined) {
		// A native tool-result rewrite preserves the original error flag. Shadow
		// the placeholder and append the actual grouped result with its own flag.
		session.append(
			"system/message",
			{ turn, step, message: createSystemMessage("") },
			{
				surfaceOp: { op: "replace", startSeq: placeholder.seq, endSeq: placeholder.seq },
				sourceEventSeqs: [placeholder.seq],
			},
		)
	}
	session.append(
		"tool/result",
		{
			turn,
			step,
			message: createToolResultMessage({
				callId,
				content: [{ type: "text", text: toolText(result) }],
				isError: result.isError,
			}),
			meta: { checkfu_parked_result: true },
		},
		{ surfaceOp: "append", sourceEventSeqs: [modelCall.seq] },
	)
}
