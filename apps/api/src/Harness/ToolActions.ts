import type { DurableObjectState } from "@alchemy.run/cloudflare"
import {
	MAX_ACTION_INPUT_JSON_LENGTH,
	MAX_TOOL_RESULT_TEXT_LENGTH,
	ResourceId,
} from "@checkfu/domain/Session/SessionTypes"
import { truncateText } from "@checkfu/domain/Session/TextBounds"
import { boundToolEvents, toolUseId } from "@checkfu/domain/Session/ToolEventBounds"
import type { TurnCalls } from "@checkfu/domain/Session/ToolEventBounds"
import type { ToolEvent } from "@checkfu/domain/Session/SessionTypes"
import * as Schema from "effect/Schema"
import type { PiActionAnswer, PiParkedCall, PiTurnRequest } from "../Pi/PiTurn.ts"
import type { WorkspaceToolCall, WorkspaceToolResult } from "../Workspace/WorkspaceTools.ts"
import type { HarnessToolOutcome } from "./HarnessTools.ts"

type Storage = DurableObjectState["Service"]["raw"]["storage"]
type ActionStorage = Pick<Storage, "sync" | "transactionSync"> & {
	readonly kv: Pick<Storage["kv"], "get" | "put">
}

export interface ManagedTool {
	readonly name: string
	readonly server: string
	readonly awaits: PiParkedCall["awaits"] | null
	readonly execute?: (
		arguments_: Schema.JsonObject,
		signal: AbortSignal,
	) => Promise<WorkspaceToolResult>
}

interface Action {
	readonly operation: string
	readonly providerName: string
	readonly tool: Pick<ManagedTool, "name" | "server" | "awaits">
	readonly input: Schema.JsonObject
	readonly answer?: typeof PiActionAnswer.Type
}

type ActionRow =
	| (Action & { readonly state: "pending" })
	| (Action & { readonly state: "running" })
	| (Action & { readonly state: "finished"; readonly result: WorkspaceToolResult })

export const toolError = (text: string): WorkspaceToolResult => ({
	content: [{ type: "text", text }],
	isError: true,
})

const actionKey = (id: string) => `harness-action:${id}`
const reservationKey = (operation: string, providerCallId: string) =>
	`harness-tool:${JSON.stringify([operation, providerCallId])}`
const validActionName = Schema.is(ResourceId)
const isJsonObject = Schema.is(Schema.JsonObject)

export const makeHarnessToolActions = (
	storage: ActionStorage,
	isCancelled: (operation: string) => boolean,
	callsFor: (turn: number) => TurnCalls,
) => {
	const { kv } = storage
	const action = (id: string) => kv.get<ActionRow>(actionKey(id))
	const save = (id: string, row: ActionRow) => kv.put(actionKey(id), row)

	// Call inside the transaction that records admission, before any workspace or remote effect.
	const reserve = (request: PiTurnRequest, providerCallId: string) => {
		if (isCancelled(request.operationId)) {
			return undefined
		}
		const key = reservationKey(request.operationId, providerCallId)
		const existing = kv.get<number>(key)
		if (existing !== undefined) {
			return { taskId: existing, fresh: false }
		}
		const nextKey = `harness-next-task:${request.operationId}`
		const taskId = (kv.get<number>(nextKey) ?? 0) + 1
		if (!callsFor(request.turn).admit(taskId)) {
			return undefined
		}
		kv.put(nextKey, taskId)
		kv.put(key, taskId)
		return { taskId, fresh: true }
	}

	// The turn coordinator records delivery and the previous event receipt together.
	const answerCall = (id: string, answer: typeof PiActionAnswer.Type): "delivered" | "gone" => {
		const row = action(id)
		if (row === undefined || row.tool.awaits !== answer.type || isCancelled(row.operation)) {
			return "gone"
		}
		if (row.answer !== undefined) {
			return JSON.stringify(row.answer) === JSON.stringify(answer) ? "delivered" : "gone"
		}
		if (row.state !== "pending") {
			return "gone"
		}
		save(id, { ...row, answer })
		return "delivered"
	}

	const ready = (id: string): boolean => action(id)?.answer !== undefined

	const invoke = async (
		request: PiTurnRequest,
		call: WorkspaceToolCall,
		tool: ManagedTool,
		signal: AbortSignal,
	): Promise<HarnessToolOutcome> => {
		const result = (value: WorkspaceToolResult, taskId?: number): HarnessToolOutcome => ({
			kind: "result",
			result: value,
			managed: true,
			...(taskId === undefined ? {} : { taskId }),
		})
		const input = call.arguments
		if (!isJsonObject(input)) {
			return result(toolError("Tool arguments must be a JSON object."))
		}
		if (
			tool.awaits !== null &&
			(!validActionName(tool.name) || JSON.stringify(input).length > MAX_ACTION_INPUT_JSON_LENGTH)
		) {
			return result(toolError("The tool call is too large to ask a person about."))
		}
		if (request.unattended !== undefined && tool.awaits === "confirmation") {
			return result(toolError("This tool needs a person's approval and the Session is unattended."))
		}
		if (request.unattended?.custom_tools === "refuse" && tool.awaits === "result") {
			return result(
				toolError("This tool needs a result from the owner and the Session is unattended."),
			)
		}

		signal.throwIfAborted()
		const reserved = storage.transactionSync(() => {
			const slot = reserve(request, call.id)
			if (slot === undefined) {
				return undefined
			}
			const id = toolUseId(request.turn, slot.taskId)
			if (slot.fresh) {
				save(id, {
					state: "pending",
					operation: request.operationId,
					providerName: call.name,
					tool: { name: tool.name, server: tool.server, awaits: tool.awaits },
					input,
				})
			}
			const row = action(id)
			if (
				row === undefined ||
				row.operation !== request.operationId ||
				row.providerName !== call.name ||
				row.tool.name !== tool.name ||
				row.tool.server !== tool.server ||
				row.tool.awaits !== tool.awaits ||
				JSON.stringify(row.input) !== JSON.stringify(input)
			) {
				return undefined
			}
			return { id, taskId: slot.taskId, row }
		})
		if (reserved === undefined) {
			return result(toolError("This turn cannot accept the tool call."))
		}
		const { id, taskId, row } = reserved
		if (row.state === "finished") {
			return result(row.result, taskId)
		}
		if (row.state === "running") {
			return result(toolError("The tool was already attempted. Its result is unavailable."), taskId)
		}
		if (row.tool.awaits !== null && row.answer === undefined) {
			return {
				kind: "paused",
				action: {
					tool_use_id: id,
					awaits: row.tool.awaits,
					name: row.tool.name,
					mcp_server_name: row.tool.server,
					input: row.input,
				},
			}
		}

		let output: WorkspaceToolResult
		if (row.answer?.type === "result") {
			output = {
				content: [{ type: "text", text: row.answer.text }],
				isError: row.answer.is_error,
			}
		} else if (row.answer?.type === "confirmation" && !row.answer.allow) {
			const message = row.answer.deny_message
			output = toolError(
				message === "" ? "The user denied this call." : `The user denied this call: ${message}`,
			)
		} else if (tool.execute === undefined) {
			output = toolError("This tool is no longer available.")
		} else {
			save(id, { ...row, state: "running" })
			await storage.sync()
			signal.throwIfAborted()
			if (isCancelled(request.operationId)) {
				return result(toolError("The tool was interrupted before it ran."), taskId)
			}
			output = await tool
				.execute(row.input, signal)
				.catch(() => toolError("The tool could not complete."))
		}
		const text = output.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
		const bounded = {
			content: [{ type: "text" as const, text: truncateText(text, MAX_TOOL_RESULT_TEXT_LENGTH) }],
			isError: output.isError,
		}
		save(id, { ...row, state: "finished", result: bounded })
		return result(bounded, taskId)
	}

	const events = (request: PiTurnRequest): ReadonlyArray<ToolEvent> => {
		const calls = callsFor(request.turn)
		const bounds = boundToolEvents(
			request.turn,
			(name) => {
				const row = action(name)
				return row === undefined
					? undefined
					: {
							server: row.tool.server,
							tool: row.tool.name,
							permission: row.tool.awaits === "confirmation" ? "ask" : "allow",
						}
			},
			calls,
		)
		for (const taskId of calls.admitted()) {
			const id = toolUseId(request.turn, taskId)
			const row = action(id)
			if (row?.state !== "finished" || row.tool.awaits === "result") {
				continue
			}
			bounds.use({ id, name: id, input: row.input })
			bounds.result({
				id,
				task_id: taskId,
				content: row.result.content.flatMap((part) => (part.type === "text" ? [part] : [])),
				is_error: row.result.isError,
				...(row.tool.awaits === "confirmation" ? { use_published: true } : {}),
			})
		}
		return bounds.events()
	}
	return { reserve, invoke, answerCall, ready, events }
}
