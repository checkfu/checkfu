import { boundToolEvents, turnCalls } from "../Protocol/ToolEventBounds.ts"
import type { McpToolOf, TurnCalls } from "../Protocol/ToolEventBounds.ts"
import type { ToolEvent } from "../Protocol/SessionFields.ts"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import {
	AssistantEntry,
	ROOT_CONVERSATION_ID,
	ResetEntry,
	ToolResultEntry,
	UserEntry,
} from "@earendil-works/pi-durable"
import type {
	Conversation,
	Cursor,
	EntryId,
	EntryRecord,
	Harness,
	SubmissionRecord,
	TaskId,
} from "@earendil-works/pi-durable"
import * as Predicate from "effect/Predicate"
import { isContinuationPrompt, userText } from "./RunValidation.ts"
import { RUNS_MEMO, waitedOnAnAnswer } from "./PiActions.ts"
import { OperationTurn, TurnSteers } from "./PiDocRegistry.ts"
import { MCP_UNCONFIRMED_KEY, publishedIn } from "./PiMcpTypes.ts"
import { machineTimeIn, outputCutIn, subagentSessionIn } from "../Workspace/PiWorkspace.ts"
import { isTurnOverMessage } from "./PiModelUsage.ts"
import { detailsWereCut } from "./PiResultBounds.ts"
import { rejectionIn } from "./PiRejection.ts"
import { correctionNumber } from "./PiOutputSchema.ts"
import { SUBAGENT_TOOL_NAME } from "../Protocol/Subagents.ts"
import { subagentChildren, subagentRequestId } from "./Subagent.ts"

/** A submission that carries a message, as Pi records it. */
export type InputSubmission = Extract<SubmissionRecord, { readonly type: "input" }>

interface AssistantTurn {
	readonly answer: AssistantMessage
	readonly thinkingMessages: ReadonlyArray<AssistantMessage>
}

/** How a turn stands or ended, which decides what a snapshot of it collects. */
export type TurnSnapshotMode = "paused" | "done" | "model-error" | "unanswered" | "limited"

/** What one pass over a turn's entries found. */
export interface TurnSnapshot {
	readonly record: InputSubmission | undefined
	readonly conversation: Conversation | undefined
	readonly toolEvents: Array<ToolEvent>
	readonly assistantTurn: AssistantTurn | null
	readonly failedAssistant: AssistantMessage | undefined
	readonly ownEntries: ReadonlyArray<EntryId> | undefined
}

/** The root conversation's submission for `operationId`, if it was made. */
export const submissionOf = (pi: Harness, operationId: string) =>
	pi.commit((tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, operationId), BACKGROUND_CONTEXT)

/** The turn number recorded for `operationId` when it was admitted. */
export const operationTurn = async (pi: Harness, operationId: string) =>
	(await pi.snapshot(OperationTurn, operationId, BACKGROUND_CONTEXT))?.turn

/** The operations of the messages that steer the turn or may still do so. */
export const turnSteers = async (
	pi: Harness,
	operationId: string,
): Promise<ReadonlyArray<string>> =>
	(await pi.snapshot(TurnSteers, operationId, BACKGROUND_CONTEXT))?.steers ?? []

/** The user entries this turn's own steers placed: the turn runs on past them. */
export const steerEntries = async (
	pi: Harness,
	operationId: string,
): Promise<ReadonlySet<EntryId>> => {
	const entries = new Set<EntryId>()
	for (const steer of await turnSteers(pi, operationId)) {
		const record = await submissionOf(pi, steer)
		if (record?.type === "input" && record.entry !== undefined) {
			entries.add(record.entry)
		}
	}
	return entries
}

/** How many entries one read of a turn asks for. */
export const TURN_ENTRY_PAGE_SIZE = 8

const handedOff = (entry: EntryRecord, runTasks: ReadonlySet<TaskId>): boolean =>
	ResetEntry.is(entry) &&
	(entry.model?.length ?? 0) > 0 &&
	entry.byTaskId !== undefined &&
	runTasks.has(entry.byTaskId)

/** Whether the run sent a user message itself, to continue a cut-off reply or correct one, so its turn goes on. */
const sentByRun = (entry: EntryRecord): boolean => {
	const text = userText(entry)
	return isContinuationPrompt(text) || correctionNumber(text) > 0
}

/** The entries of the turn that `userEntryId` began, up to the next turn's message or a reset. */
export async function* turnEntries(
	conversation: Conversation,
	userEntryId: EntryId,
	upTo?: EntryId,
	steered: ReadonlySet<EntryId> = new Set(),
): AsyncGenerator<EntryRecord> {
	const runTasks = new Set<TaskId>()
	let cursor: Cursor | undefined
	do {
		const page = await conversation.entries(
			{
				minEntryId: userEntryId,
				...(upTo === undefined ? {} : { maxEntryId: upTo }),
				order: "ascending",
			},
			TURN_ENTRY_PAGE_SIZE,
			cursor,
			BACKGROUND_CONTEXT,
		)
		for (const entry of page.items) {
			if (entry.id <= userEntryId) {
				continue
			}
			if (UserEntry.is(entry) && (steered.has(entry.id) || sentByRun(entry))) {
				yield entry
				continue
			}
			if (UserEntry.is(entry) || (ResetEntry.is(entry) && !handedOff(entry, runTasks))) {
				return
			}
			if (AssistantEntry.is(entry) && entry.byTaskId !== undefined) {
				runTasks.add(entry.byTaskId)
			}
			yield entry
		}
		cursor = page.next
	} while (cursor !== undefined)
}

const cutBeforeStored = (entry: EntryRecord): boolean =>
	ToolResultEntry.is(entry) &&
	entry.data.diagnostics.some((diagnostic) => diagnostic.code === "truncated")

/** Reads a turn's tool events, and what `mode` asks for beside them, in one pass over its entries. */
export const readTurnSnapshot = async (
	pi: Harness,
	operationId: string,
	turn: number,
	options: {
		readonly mode: TurnSnapshotMode
		readonly mcpToolOf?: McpToolOf
		readonly calls?: TurnCalls
		/** Also shows the calls still running, as a tool_use with no result yet. */
		readonly openCalls?: true
	},
): Promise<TurnSnapshot> => {
	const empty: TurnSnapshot = {
		record: undefined,
		conversation: undefined,
		toolEvents: [],
		assistantTurn: null,
		failedAssistant: undefined,
		ownEntries: undefined,
	}
	const record = await submissionOf(pi, operationId)
	if (record?.type !== "input") {
		return empty
	}
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	if (conversation === undefined) {
		return { ...empty, record }
	}

	const collectAssistant = options.mode === "done" && record.status === "done"
	const collectFailed = options.mode === "model-error"
	const collectOmit =
		(options.mode === "model-error" || options.mode === "unanswered") &&
		record.status === "unanswered"

	const base: McpToolOf = options.mcpToolOf ?? (() => undefined)
	let scoped = base
	const delegations = new Set<string>()
	const delegatedBy = new Set<TaskId>()
	// The event reader must not reserve execution slots for old transcripts or policy refusals.
	const projected = turnCalls(options.calls?.limit)
	for (const taskId of options.calls?.admitted() ?? []) {
		projected.admit(taskId)
	}
	const bounds = boundToolEvents(turn, (name) => scoped(name), projected)
	const running = options.openCalls === true ? await runningToolCalls(pi) : undefined
	const showOpenCalls = () =>
		running === undefined
			? undefined
			: bounds.open((call) =>
					call.assistant === undefined ? undefined : running.get(`${call.assistant}:${call.id}`),
				)
	const makeEntryVisitor = (subagent_id: string | undefined) => {
		const askedBy = new Map<string, TaskId | undefined>()
		return (entry: EntryRecord) => {
			for (const message of entry.model ?? []) {
				if (message.role === "assistant") {
					if (message.stopReason !== "toolUse") {
						continue
					}
					bounds.round()
					for (const block of message.content) {
						if (block.type === "toolCall") {
							if (subagent_id === undefined && block.name === SUBAGENT_TOOL_NAME) {
								delegations.add(block.id)
							}
							askedBy.set(block.id, entry.byTaskId)
							bounds.use({
								id: block.id,
								name: block.name,
								input: block.arguments,
								assistant: String(entry.id),
								...(subagent_id === undefined ? {} : { subagent_id }),
							})
						}
					}
				} else if (
					message.role === "toolResult" &&
					entry.byTaskId !== undefined &&
					entry.byTaskId !== askedBy.get(message.toolCallId)
				) {
					if (subagent_id === undefined && delegations.has(message.toolCallId)) {
						delegatedBy.add(entry.byTaskId)
					}
					const rejected = rejectionIn(message.details)
					const published = publishedIn(message.details)
					const machine = machineTimeIn(message.details)
					const subagentSession = subagentSessionIn(message.details)
					const truncated =
						published === undefined
							? cutBeforeStored(entry) ||
								detailsWereCut(message.details) ||
								outputCutIn(message.details) ||
								message.content.some((block) => block.type !== "text")
							: published.truncated === true
					bounds.result({
						id: message.toolCallId,
						name: message.toolName,
						task_id: entry.byTaskId,
						content:
							published?.content ??
							message.content.map((block) => ({
								type: "text",
								text: block.type === "text" ? block.text : `[${block.mimeType} image]`,
							})),
						is_error: message.isError,
						...(truncated ? { truncated: true as const } : {}),
						...(Predicate.hasProperty(message.details, MCP_UNCONFIRMED_KEY) &&
						message.details[MCP_UNCONFIRMED_KEY] === true
							? { unconfirmed: true as const }
							: {}),
						...(rejected === undefined ? {} : { rejected }),
						...(machine === undefined ? {} : { machine }),
						...(subagentSession === undefined ? {} : { subagent_session_id: subagentSession }),
						...(waitedOnAnAnswer(message.details) ? { use_published: true as const } : {}),
					})
				}
			}
		}
	}
	const visitAll = async (
		entries: AsyncIterable<EntryRecord>,
		subagent_id: string | undefined,
	): Promise<boolean> => {
		const visit = makeEntryVisitor(subagent_id)
		for await (const entry of entries) {
			if (AssistantEntry.is(entry) || ToolResultEntry.is(entry)) {
				visit(entry)
				if (bounds.complete()) {
					return true
				}
			}
		}
		return false
	}

	let toolBoundsDone = false
	let answerEntry: EntryRecord | undefined
	let sawAnswer = false
	const thinkingMessages: Array<AssistantMessage> = []
	let failedAssistant: AssistantMessage | undefined
	let ownEntries: ReadonlyArray<EntryId> | undefined

	if (record.entry !== undefined) {
		let upTo: EntryId | undefined
		let skipRootScan = false
		// A run ended at a limit answers with its last tool round, whose results follow the answer entry.
		if (record.status === "done" && options.mode !== "limited") {
			upTo = record.answer
		} else if (record.status === "placed" || options.mode === "limited") {
			const head = (await conversation.entries({}, 1, undefined, BACKGROUND_CONTEXT)).items[0]?.id
			if (head === undefined) {
				skipRootScan = true
			} else {
				upTo = head
			}
		}
		if (!skipRootScan) {
			const visitRootTool = makeEntryVisitor(undefined)
			const omitIds: Array<EntryId> = [record.entry]
			let brokeEarly = false

			const steered = await steerEntries(pi, operationId)
			for await (const entry of turnEntries(conversation, record.entry, upTo, steered)) {
				if (!toolBoundsDone && (AssistantEntry.is(entry) || ToolResultEntry.is(entry))) {
					visitRootTool(entry)
					if (bounds.complete()) {
						toolBoundsDone = true
					}
				}
				if (collectAssistant) {
					if (entry.id === record.answer) {
						answerEntry = entry
					}
					if (AssistantEntry.is(entry)) {
						for (const message of entry.model ?? []) {
							if (
								message.role === "assistant" &&
								message.stopReason !== "error" &&
								message.stopReason !== "aborted"
							) {
								thinkingMessages.push(message)
							}
						}
						if (entry.id === record.answer) {
							sawAnswer = true
						}
					}
				}
				if (collectFailed) {
					for (const message of entry.model ?? []) {
						if (
							message.role === "assistant" &&
							(message.stopReason === "error" || isTurnOverMessage(message))
						) {
							failedAssistant = message
						}
					}
				}
				if (collectOmit) {
					if (UserEntry.is(entry) || AssistantEntry.is(entry) || ToolResultEntry.is(entry)) {
						omitIds.push(entry.id)
					}
				}
				if (toolBoundsDone && !collectAssistant && !collectFailed && !collectOmit) {
					brokeEarly = true
					break
				}
			}

			if (collectOmit && !brokeEarly) {
				ownEntries = omitIds
			}

			showOpenCalls()
			if (!toolBoundsDone && delegations.size > 0) {
				for (const child of await subagentChildren(pi, turn, record.entry)) {
					// A settled turn's children all answered into it; a later turn's children are not this turn's.
					if (record.status !== "placed" && !delegatedBy.has(child.owner)) {
						continue
					}
					const [input, childConversation] = await Promise.all([
						pi.commit(
							(tx) => tx.submissionByRequest(child.conversation, subagentRequestId(child.owner)),
							BACKGROUND_CONTEXT,
						),
						pi.conversation(child.conversation, BACKGROUND_CONTEXT),
					])
					if (
						input?.type !== "input" ||
						input.entry === undefined ||
						childConversation === undefined
					) {
						continue
					}
					scoped = child.toolOf(base)
					bounds.round()
					const done = await visitAll(
						turnEntries(childConversation, input.entry),
						child.subagent_id,
					)
					showOpenCalls()
					if (done) {
						break
					}
				}
			}
		}
	}

	let assistantTurn: AssistantTurn | null = null
	if (collectAssistant) {
		if (answerEntry === undefined) {
			const page = await conversation.entries(
				{ minEntryId: record.answer, maxEntryId: record.answer },
				1,
				undefined,
				BACKGROUND_CONTEXT,
			)
			answerEntry = page.items[0]
		}
		const answer = answerEntry?.model?.[0]
		if (answer?.role === "assistant") {
			if (record.entry === undefined) {
				assistantTurn = { answer, thinkingMessages: [answer] }
			} else {
				if (!sawAnswer && answer.stopReason !== "error" && answer.stopReason !== "aborted") {
					thinkingMessages.push(answer)
				}
				assistantTurn = { answer, thinkingMessages }
			}
		}
	}

	return {
		record,
		conversation,
		toolEvents: bounds.events(),
		assistantTurn,
		failedAssistant,
		ownEntries,
	}
}

/** The task of each model tool call still running, by its assistant entry and call id. */
const runningToolCalls = async (pi: Harness): Promise<ReadonlyMap<string, number>> => {
	const running = new Map<string, number>()
	for (const { record } of (await pi.inspect(BACKGROUND_CONTEXT)).tasks) {
		const input = record.input
		if (
			record.kind === "pi.tool" &&
			record.memos?.[RUNS_MEMO] !== undefined &&
			Predicate.isObject(input) &&
			Predicate.hasProperty(input, "kind") &&
			input.kind === "model" &&
			Predicate.hasProperty(input, "assistant") &&
			Predicate.hasProperty(input, "callId") &&
			typeof input.callId === "string"
		) {
			running.set(`${String(input.assistant)}:${input.callId}`, record.id)
		}
	}
	return running
}

/** Projects bounded tool-use and tool-result events for a turn, including delegated subagent calls. */
export const readTurnToolEvents = async (
	pi: Harness,
	operationId: string,
	turn: number,
	mcpToolOf?: McpToolOf,
	calls?: TurnCalls,
	openCalls?: true,
): Promise<Array<ToolEvent>> =>
	(
		await readTurnSnapshot(pi, operationId, turn, {
			mode: "paused",
			...(mcpToolOf === undefined ? {} : { mcpToolOf }),
			...(calls === undefined ? {} : { calls }),
			...(openCalls === undefined ? {} : { openCalls }),
		})
	).toolEvents
