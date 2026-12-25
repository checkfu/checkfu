import type * as Schema from "effect/Schema"
import {
	MAX_IDENTIFIER_LENGTH,
	MAX_TOOL_CALLS_PER_TURN,
	MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH,
	MAX_TOOL_INPUT_JSON_LENGTH,
	MAX_TOOL_TITLE_LENGTH,
	MAX_TURN_PUBLISHED_TOOL_TEXT_LENGTH,
	classifyToolKind,
} from "./SessionFields.ts"
import type {
	MachineTime,
	McpServerView,
	PermissionRule,
	PermissionSource,
	TextBlock,
	ToolAnnotations,
	ToolEvent,
	ToolRejection,
} from "./SessionFields.ts"
import { truncateText } from "./TextBounds.ts"
import { isJsonObject } from "./Json.ts"

const TOOL_USE_ID_PREFIX = "tu"

const idNumber = (text: string | undefined): number | undefined => {
	const value = Number(text)
	return text !== undefined && Number.isSafeInteger(value) && value >= 0 && String(value) === text
		? value
		: undefined
}

export const toolUseId = (turn: number, taskId: number): string =>
	`${TOOL_USE_ID_PREFIX}_${turn}_${taskId}`

export const toolUseOf = (
	id: string,
): { readonly turn: number; readonly task_id: number } | undefined => {
	const [prefix, turnText, taskText, ...rest] = id.split("_")
	const turn = idNumber(turnText)
	const task_id = idNumber(taskText)
	return prefix === TOOL_USE_ID_PREFIX &&
		rest.length === 0 &&
		turn !== undefined &&
		task_id !== undefined
		? { turn, task_id }
		: undefined
}

export interface TranscriptToolUse {
	readonly id: string
	readonly name: string
	readonly input: Schema.Json
	readonly truncated?: true
	/** The tool use ID of the subagent call whose child made this call. */
	readonly subagent_id?: string
	/** The entry of the assistant message that asked for this call. */
	readonly assistant?: string
}

export interface TranscriptToolResult {
	readonly id: string
	/** The tool that ran, which tells apart calls that share an id. */
	readonly name?: string
	readonly task_id: number
	readonly content: ReadonlyArray<TextBlock>
	readonly is_error: boolean
	readonly truncated?: true
	readonly rejected?: ToolRejection
	readonly unconfirmed?: true
	readonly machine?: MachineTime
	readonly ui?: McpServerView
	readonly subagent_session_id?: string
	readonly use_published?: true
}

export interface ToolDisplay {
	readonly title?: string
	readonly annotations?: ToolAnnotations
	readonly permissionSource?: PermissionSource
	readonly permissionRule?: PermissionRule
}

export const clampToolTitle = (title: string): string =>
	Array.from(title).slice(0, MAX_TOOL_TITLE_LENGTH).join("")

export const toolUseDisplay = (display: ToolDisplay | undefined) => ({
	...(display?.title === undefined ? {} : { tool_title: display.title }),
	...(display?.annotations === undefined ? {} : { tool_annotations: display.annotations }),
	...(display?.permissionRule === undefined ? {} : { permission_rule: display.permissionRule }),
	...(display?.permissionSource === undefined
		? {}
		: { permission_source: display.permissionSource }),
})

export type McpToolOf = (name: string) =>
	| (ToolDisplay & {
			readonly server: string
			readonly tool: string
			readonly permission?: "allow" | "ask"
	  })
	| undefined

export interface TurnCalls {
	/** How many calls the turn may make. */
	readonly limit: number
	readonly admit: (taskId: number) => boolean
	readonly admitted: () => ReadonlyArray<number>
}

export const turnCalls = (limit: number = MAX_TOOL_CALLS_PER_TURN): TurnCalls => {
	const places = new Set<number>()
	return {
		limit,
		admit: (taskId) => {
			if (!places.has(taskId) && places.size < limit) {
				places.add(taskId)
			}
			return places.has(taskId)
		},
		admitted: () => [...places],
	}
}

export interface ToolEventBounds {
	readonly round: () => void
	readonly use: (call: TranscriptToolUse) => void
	readonly result: (result: TranscriptToolResult) => void
	/** Shows each call of the last round that has no result yet and whose running task `taskOf` names. */
	readonly open: (taskOf: (call: TranscriptToolUse) => number | undefined) => void
	readonly complete: () => boolean
	readonly events: () => Array<ToolEvent>
}

const clampName = (value: string): string =>
	value.length === 0 ? "unknown" : truncateText(value, MAX_IDENTIFIER_LENGTH)

const asObject = (input: Schema.Json): Schema.JsonObject =>
	isJsonObject(input) ? input : { value: input }

export const boundToolEvents = (
	turn: number,
	mcpToolOf: McpToolOf = () => undefined,
	calls: TurnCalls = turnCalls(),
): ToolEventBounds => {
	let budget = MAX_TURN_PUBLISHED_TOOL_TEXT_LENGTH
	const pending = new Map<string, { readonly slot: number; readonly call: TranscriptToolUse }>()
	const settled = new Set<number>()
	let placed: ReadonlyArray<number> | undefined
	const slots: Array<ReadonlyArray<ToolEvent>> = []
	const ambiguous = new Map<string, { readonly open: number; readonly call: TranscriptToolUse }>()
	const toolUseEvent = (call: TranscriptToolUse, tool_use_id: string, fits: boolean): ToolEvent => {
		const mcp = mcpToolOf(call.name)
		return {
			type: "tool_use",
			tool_use_id,
			name: clampName(mcp?.tool ?? call.name),
			tool_kind: classifyToolKind(mcp?.tool ?? call.name, mcp?.server),
			input: fits ? asObject(call.input) : {},
			...(fits && call.truncated !== true ? {} : { truncated: true as const }),
			...(mcp === undefined ? {} : { mcp_server_name: mcp.server }),
			...toolUseDisplay(mcp),
			...(mcp?.permission === "allow" ? { evaluated_permission: "allow" as const } : {}),
			...(call.subagent_id === undefined ? {} : { subagent_id: call.subagent_id }),
		}
	}
	return {
		round: () => {
			pending.clear()
			ambiguous.clear()
		},
		use: (call) => {
			const twin = ambiguous.get(call.id)
			const first = twin?.call ?? pending.get(call.id)?.call
			if (first !== undefined) {
				pending.delete(call.id)
				ambiguous.set(call.id, { open: (twin?.open ?? 1) + 1, call: first })
				return
			}
			pending.set(call.id, { slot: slots.push([]) - 1, call })
		},
		result: (result) => {
			const twin = ambiguous.get(result.id)
			if (twin !== undefined) {
				if (twin.open > 1) {
					ambiguous.set(result.id, { ...twin, open: twin.open - 1 })
				} else {
					ambiguous.delete(result.id)
				}
				if (result.machine === undefined) {
					return
				}
				// Machine time is counted from the published result. Whose arguments these were is unknown.
				const name = result.name ?? twin.call.name
				pending.set(result.id, {
					slot: slots.push([]) - 1,
					call: { ...twin.call, name, input: {}, truncated: true },
				})
			}
			const reserved = pending.get(result.id)
			if (reserved === undefined) {
				return
			}
			pending.delete(result.id)
			const waited = result.use_published === true
			if (!waited && !calls.admit(result.task_id)) {
				return
			}
			settled.add(result.task_id)
			const { slot, call } = reserved
			const input = asObject(call.input)
			const size = JSON.stringify(input).length
			const fits = !waited && size <= Math.min(MAX_TOOL_INPUT_JSON_LENGTH, budget)
			budget -= fits ? size : 0
			let room = Math.min(MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH, budget)
			let truncated = result.truncated === true
			const content: Array<TextBlock> = []
			for (const block of result.content) {
				const text = truncateText(block.text, room)
				truncated ||= text.length < block.text.length
				room -= text.length
				budget -= text.length
				if (text.length > 0) {
					content.push({ type: "text", text })
				}
			}
			const tool_use_id = toolUseId(turn, result.task_id)
			const mcp = mcpToolOf(call.name)
			const subagent = call.subagent_id === undefined ? {} : { subagent_id: call.subagent_id }
			const resultEvent: ToolEvent = {
				type: "tool_result",
				tool_use_id,
				content,
				is_error: result.is_error,
				...(truncated ? { truncated: true as const } : {}),
				...(result.unconfirmed === true ? { unconfirmed: true as const } : {}),
				...(result.rejected === undefined ? {} : { rejected: result.rejected }),
				...(result.machine === undefined ? {} : { machine: result.machine }),
				...(result.ui === undefined ? {} : { ui: result.ui }),
				...(result.subagent_session_id === undefined
					? {}
					: { subagent_session_id: result.subagent_session_id }),
				...(mcp === undefined ? {} : { mcp: true as const }),
				...subagent,
			}
			slots[slot] = waited ? [resultEvent] : [toolUseEvent(call, tool_use_id, fits), resultEvent]
		},
		open: (taskOf) => {
			for (const { slot, call } of pending.values()) {
				const taskId = taskOf(call)
				if (taskId === undefined || !calls.admit(taskId)) {
					continue
				}
				slots[slot] = [
					toolUseEvent(
						call,
						toolUseId(turn, taskId),
						JSON.stringify(asObject(call.input)).length <= MAX_TOOL_INPUT_JSON_LENGTH,
					),
				]
			}
		},
		complete: () => {
			if (pending.size > 0) {
				return false
			}
			if (placed === undefined) {
				const places = calls.admitted()
				placed = places.length >= calls.limit ? places : undefined
			}
			return placed !== undefined && placed.every((taskId) => settled.has(taskId))
		},
		events: () => nestSubagentEvents(slots.flat()),
	}
}

/** Puts the calls a subagent made before the result of the `subagent` call that started it. */
const nestSubagentEvents = (events: ReadonlyArray<ToolEvent>): Array<ToolEvent> => {
	const children = new Map<string, Array<ToolEvent>>()
	for (const event of events) {
		if (event.subagent_id !== undefined) {
			children.set(event.subagent_id, [...(children.get(event.subagent_id) ?? []), event])
		}
	}
	const settledParents = new Set(
		events.flatMap((event) =>
			event.type === "tool_result" &&
			event.subagent_id === undefined &&
			children.has(event.tool_use_id)
				? [event.tool_use_id]
				: [],
		),
	)
	return events.flatMap((event) => {
		if (event.subagent_id !== undefined) {
			return settledParents.has(event.subagent_id) ? [] : [event]
		}
		return event.type === "tool_result" && settledParents.has(event.tool_use_id)
			? [...(children.get(event.tool_use_id) ?? []), event]
			: [event]
	})
}
