/** The metadata key naming the session whose turn started a subagent session. Only Checkfu writes it. */
export const SUBAGENT_PARENT_KEY = "parent_session_id"

/** Starts the ID of the message that starts a subagent. */
export const SUBAGENT_TASK_PREFIX = "subagent_task_"
/** Starts the ID of each later message from its parent. */
export const SUBAGENT_MESSAGE_PREFIX = "subagent_message_"

/** The turn in which the parent sent this message, when it is one a parent sent. */
export const parentTurnOfSubagentMessage = (eventId: string): number | undefined => {
	const turn = /^subagent_message_(\d+)_/u.exec(eventId)?.[1]
	return turn === undefined ? undefined : Number(turn)
}
