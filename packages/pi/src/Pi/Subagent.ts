import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { ROOT_CONVERSATION_ID, defineExtension } from "@earendil-works/pi-durable"
import type {
	ConversationId,
	Extension,
	Harness,
	HookApi,
	TaskId,
} from "@earendil-works/pi-durable"
import type { Context } from "@earendil-works/chord/context"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { builtinToolOf } from "../Protocol/BuiltinTools.ts"
import type { BuiltinTools } from "../Protocol/BuiltinTools.ts"
import { SubagentDoc } from "./PiDocRegistry.ts"
import { conversationIdOf } from "./PiBrands.ts"
import { rosterSection } from "../Harness/SubagentPrompt.ts"
import { SUBAGENT_SESSION_TOOLS } from "../Protocol/Subagents.ts"
import type { Subagents } from "../Protocol/Subagents.ts"
import { toolUseId } from "../Protocol/ToolEventBounds.ts"
import type { McpToolOf } from "../Protocol/ToolEventBounds.ts"

const SUBAGENT_EXTENSION = "checkfu.subagent"
/** Task memo key linking an earlier turn's in-turn subagent call to its child conversation ID. */
export const SUBAGENT_MEMO = "checkfu.subagent"

const SubagentMemo = Schema.Struct({ conversation: Schema.Int })
const readMemos = Schema.decodeUnknownOption(Schema.Struct({ [SUBAGENT_MEMO]: SubagentMemo }))

/** The child conversation of an earlier turn's subagent call, once the call had created it. */
export const subagentConversationOf = (memos: unknown): ConversationId | undefined =>
	Option.match(readMemos(memos), {
		onNone: () => undefined,
		onSome: (read) => conversationIdOf(read[SUBAGENT_MEMO].conversation),
	})

/** Builds the deterministic submission request ID for a subagent task's initial child prompt. */
export const subagentRequestId = (taskId: TaskId): string => `subagent:${taskId}`

/** Pi Durable extension rendering the subagent roster for a turn that can start subagent sessions. */
export const subagentExtension = (
	/** The current turn's subagent configuration; undefined leaves the roster out. */
	config: () => Subagents | undefined,
): Extension =>
	defineExtension({
		name: SUBAGENT_EXTENSION,
		sections: [
			{
				key: "subagents",
				render: ({ agent }) => {
					const subagents = config()
					return subagents !== undefined &&
						agent.tools.some(({ name }) => name === SUBAGENT_SESSION_TOOLS[0])
						? rosterSection(subagents)
						: undefined
				},
			},
		],
	})

/**
 * A listed agent's child runs with that agent's built-in tool configuration; everything else uses `base`.
 */
export const subagentToolOf = async <T extends McpToolOf>(
	read: Pick<HookApi, "snapshot" | "conversationId">,
	base: T,
	context: Context,
): Promise<T | McpToolOf> => {
	if (read.conversationId === ROOT_CONVERSATION_ID) {
		return base
	}
	const state = await read.snapshot(SubagentDoc, read.conversationId, context)
	return listedToolOf(state, base)
}

const listedToolOf = <T extends McpToolOf>(
	state: { readonly agent: string; readonly builtins?: BuiltinTools } | undefined,
	base: T,
): T | McpToolOf =>
	state === undefined || state.agent.length === 0
		? base
		: (name) => builtinToolOf(state.builtins ?? {}, name)

/** Descriptor for a child subagent conversation created during a turn, paired with its scoped tool resolver. */
export interface SubagentChild {
	readonly conversation: ConversationId
	readonly owner: TaskId
	/** The tool use ID of the subagent call that owns the child. */
	readonly subagent_id: string
	readonly toolOf: (base: McpToolOf) => McpToolOf
}

/** Children of the root conversation created after `after`, oldest first. */
export const subagentChildren = async (
	pi: Harness,
	turn: number,
	after: number,
): Promise<ReadonlyArray<SubagentChild>> => {
	const records = await pi.commit(
		(tx) =>
			tx.scanConversations({ ownerConversationId: ROOT_CONVERSATION_ID, order: "descending" }, 64),
		BACKGROUND_CONTEXT,
	)
	const children: Array<SubagentChild> = []
	for (const record of records.items) {
		if (record.id <= after) {
			break
		}
		if (record.owner === undefined) {
			continue
		}
		const state = await pi.snapshot(SubagentDoc, record.id, BACKGROUND_CONTEXT)
		children.push({
			conversation: record.id,
			owner: record.owner.taskId,
			subagent_id: toolUseId(turn, record.owner.taskId),
			toolOf: (base) => listedToolOf(state, base),
		})
	}
	return children.reverse()
}
