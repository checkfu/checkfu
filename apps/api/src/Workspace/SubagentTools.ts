import { SUBAGENT_SESSION_TOOLS } from "@checkfu/pi/session-protocol"
import type { SubagentSessionToolName } from "@checkfu/pi/session-protocol"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { SubagentWorkspace } from "./SubagentFiles.ts"
import { failed } from "./ToolText.ts"
import type { WorkspaceTool, WorkspaceToolResult } from "./WorkspaceTools.ts"
import { toolParameters } from "./WorkspaceTools.ts"

/** The most sessions one session's subagent tools may start. */
export const MAX_SUBAGENT_SESSIONS = 64
/** How long `subagent_wait` waits when the model names no timeout. */
export const DEFAULT_SUBAGENT_WAIT_SECONDS = 60
/** The longest `subagent_wait` waits in one call. */
export const MAX_SUBAGENT_WAIT_SECONDS = 600
const MAX_SUBAGENT_TEXT_LENGTH = 16_384
const MAX_SUBAGENT_AGENT_NAME_LENGTH = 200

const subagentId = () =>
	Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
		description: "The subagent's ID, as subagent_start or subagent_list gave it.",
	})
const text = () =>
	Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_SUBAGENT_TEXT_LENGTH))

/** The arguments of a tool that takes one subagent and nothing else. */
export const OneSubagent = Schema.Struct({ subagent_id: subagentId() })

/** The arguments of each subagent tool. */
export const SubagentToolArguments = {
	subagent_start: Schema.Struct({
		task: text().annotate({
			description:
				"Everything the subagent needs to do the task; it does not see this conversation.",
		}),
		agent: Schema.optionalKey(
			Schema.String.check(
				Schema.isMinLength(1),
				Schema.isMaxLength(MAX_SUBAGENT_AGENT_NAME_LENGTH),
			).annotate({
				description:
					"The name of one of the agents listed for your subagents, to run it instead of a copy of you.",
			}),
		),
	}),
	subagent_read: Schema.Struct({
		subagent_id: subagentId(),
		after_seq: Schema.optionalKey(
			Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
				description: "Read only events after this seq, as an earlier read named it.",
			}),
		),
	}),
	subagent_message: Schema.Struct({ subagent_id: subagentId(), text: text() }),
	subagent_wait: Schema.Struct({
		subagent_ids: Schema.Array(subagentId()).check(
			Schema.isMinLength(1),
			Schema.isMaxLength(MAX_SUBAGENT_SESSIONS),
		),
		timeout_seconds: Schema.optionalKey(
			Schema.Int.check(
				Schema.isGreaterThanOrEqualTo(0),
				Schema.isLessThanOrEqualTo(MAX_SUBAGENT_WAIT_SECONDS),
			).annotate({
				description: `How long to wait, ${DEFAULT_SUBAGENT_WAIT_SECONDS} seconds when left out.`,
			}),
		),
	}),
	subagent_diff: OneSubagent,
	subagent_merge: OneSubagent,
	subagent_stop: OneSubagent,
	subagent_list: Schema.Struct({}),
} satisfies Record<SubagentSessionToolName, Schema.Top>

const descriptions: Record<SubagentSessionToolName, string> = {
	subagent_start:
		"Start a subagent: a session of its own with your agent, or the listed agent you name, and your environment and resources, working on its own copy of the workspace as you last saved it. It runs while you keep working. Returns its ID.",
	subagent_read: "Read a subagent's events, oldest first, to follow its progress.",
	subagent_message:
		"Send a subagent a message. It reads it after its current model call, or starts a turn with it if it is idle. If a tool call of its turn waits for an approval or an answer, the message ends that turn and drops the call.",
	subagent_wait:
		"Wait until each named subagent's turn ends, or the timeout passes. Returns each one's status and last reply.",
	subagent_diff:
		"Read what a subagent changed under /workspace in its own copy, as it last saved it: since it started, or since you last merged it. Git data is left out.",
	subagent_merge:
		"Bring a subagent's file changes under /workspace into your workspace, as one commit that workspace_restore can undo. A text file you both changed is merged by lines. Where you both changed the same lines, your version stays and the subagent's is written beside it. The files come over, not its git commits. The machine is put to sleep, so running processes stop.",
	subagent_stop: "Stop a subagent's running turn.",
	subagent_list: "List the subagents this session started, with each one's status.",
}

/** The subagent tools a turn offers when its agent allows subagents. */
export const SUBAGENT_SESSION_TOOL_DECLARATIONS: ReadonlyArray<WorkspaceTool> =
	SUBAGENT_SESSION_TOOLS.map((name) => ({
		name,
		description: descriptions[name],
		// An empty struct describes any value, so the tool without arguments states its object itself.
		parameters:
			name === "subagent_list"
				? { type: "object", properties: {}, additionalProperties: false }
				: toolParameters(SubagentToolArguments[name]),
	}))

const isSubagentTool = (name: string): name is SubagentSessionToolName =>
	SUBAGENT_SESSION_TOOLS.some((tool) => tool === name)

/** The request a subagent tool call sends to the API, or undefined when its arguments do not fit. */
export const subagentRequestOf = (name: string, args: unknown): string | undefined => {
	if (!isSubagentTool(name)) {
		return undefined
	}
	const decoded = Schema.decodeUnknownOption(SubagentToolArguments[name])(args)
	return Option.isNone(decoded)
		? undefined
		: JSON.stringify({ op: name.slice("subagent_".length), ...decoded.value })
}

interface SubagentAnswer {
	readonly text: string
	readonly is_error: boolean
	readonly subagent_session_id?: string
	/** The subagent whose saved files the caller's workspace reads itself. */
	readonly workspace?: { readonly subagent_id: string; readonly ref_name: string }
}

/** Runs one subagent tool call through `ask`, which reaches the API. */
export const runSubagentTool = async (
	name: string,
	args: unknown,
	ask: (body: string) => Promise<SubagentAnswer>,
	files: (subagent: SubagentWorkspace) => Promise<WorkspaceToolResult>,
): Promise<WorkspaceToolResult> => {
	const body = subagentRequestOf(name, args)
	if (body === undefined) {
		return failed(`The arguments of ${name} do not fit its parameters.`)
	}
	const reply = await ask(body)
	if (reply.workspace !== undefined) {
		const { subagent_id, ref_name } = reply.workspace
		return files({ id: subagent_id, refName: ref_name, note: reply.text })
	}
	return {
		content: [{ type: "text", text: reply.text }],
		isError: reply.is_error,
		...(reply.subagent_session_id === undefined
			? {}
			: { subagentSessionId: reply.subagent_session_id }),
	}
}
