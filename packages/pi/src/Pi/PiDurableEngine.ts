import { boundToolEvents, turnCalls } from "../Protocol/ToolEventBounds.ts"
import type { TurnTimingLog } from "../Harness/TurnTiming.ts"
import type { McpToolOf, TurnCalls } from "../Protocol/ToolEventBounds.ts"
import type { ModelUsage, ToolEvent } from "../Protocol/SessionFields.ts"
import type { CredentialReference } from "../Providers/Credentials.ts"
import { providerFailureStatus } from "../Providers/ProviderFailures.ts"
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context"
import { clampThinkingLevel } from "@earendil-works/pi-ai"
import type {
	Api,
	AssistantMessage,
	Message,
	Model,
	ModelThinkingLevel,
} from "@earendil-works/pi-ai"
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate"
import {
	AssistantEntry,
	CompactionEntry,
	DEFAULT_COMPACTION_POLICY,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	ResetEntry,
	ToolResultEntry,
	UserEntry,
} from "@earendil-works/pi-durable"
import type {
	AgentChange,
	ContextEdit,
	Conversation,
	Cursor,
	EntryId,
	EntryRecord,
	Harness,
	SignalResult,
	SignalToken,
	SubmissionRecord,
	TaskId,
	Tx,
	UserInput,
} from "@earendil-works/pi-durable"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Latch from "effect/Latch"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import { checkCatalogProviderCredentials } from "./PiCatalog.ts"
import { compactionTailBudgetTokens } from "./Compaction.ts"
import { PI_HARNESS_SETTINGS } from "./PiContextBudget.ts"
import { isContinuationPrompt, userText } from "./RunValidation.ts"
import {
	deliverAnswer,
	mayHaveParkedActions,
	parkedActions,
	RUNS_MEMO,
	waitedOnAnAnswer,
} from "./PiActions.ts"
import type { ActionAnswer, ParkedAction } from "./PiActions.ts"
import {
	hasAssistantReply,
	mapAssistantMessageToOutcome,
	mapUnansweredToError,
} from "./PiRefusals.ts"
import {
	ActiveUsage,
	OperationTurn,
	SessionSystemContext,
	TurnOutputDoc,
	TurnSteers,
} from "./PiDocRegistry.ts"
import { MCP_UNCONFIRMED_KEY, publishedIn } from "./PiMcpTypes.ts"
import { machineTimeIn, outputCutIn, subagentSessionIn } from "../Workspace/PiWorkspace.ts"
import { isTurnOverMessage } from "./PiModelUsage.ts"
import { detailsWereCut } from "./PiResultBounds.ts"
import { filteredTool } from "./PiBrands.ts"
import { REQUEST_CONNECTION_TOOL, disabledBuiltinTools } from "../Protocol/BuiltinTools.ts"
import { canReadAgentTools, decodeAgentTools } from "../Protocol/Connectors.ts"
import { rejectionIn } from "./PiRejection.ts"
import {
	beginTurnUsage,
	enterTurnUsageSegment,
	lastReported,
	pauseTurnUsage,
	settleTurnUsage,
} from "./PiTurnUsage.ts"
import { failedHarnessTurn, unavailableModelCredential } from "../Harness/HarnessTurn.ts"
import { REPEATED_CALLS_MESSAGE, toolLimitMessage } from "../Harness/ToolLimit.ts"
import {
	HarnessAnswerRefused,
	mcpServerErrorKey,
	turnOperationId,
} from "../Harness/TurnContract.ts"
import type {
	AgentEffort,
	ContextChange,
	ContextChangeResult,
	ConversationCut,
	McpServerError,
	ModelFallback,
	HarnessTurnOutcome,
	HarnessTurnRequest,
} from "../Harness/TurnContract.ts"
import { hasImages, imageRefusal, userInput } from "./PiImages.ts"
import {
	contractOf,
	correctionNumber,
	correctionsSent,
	outputInstruction,
} from "./PiOutputSchema.ts"
import { gradeReply } from "./ReplyGrade.ts"
import type { TurnOutput } from "../Protocol/TurnOutput.ts"
import { SUBAGENT_SESSION_TOOLS, SUBAGENT_TOOL_NAME } from "../Protocol/Subagents.ts"
import { subagentChildren, subagentRequestId } from "./Subagent.ts"

/** Host backend contract supplying locking, harness access, workspace entry, and MCP hooks for durable turns. */
export interface PiDurableBackend {
	readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
	readonly hasApiKey: (provider: string) => boolean
	readonly hasModelCredential?: (id: CredentialReference, provider: string) => Promise<boolean>
	readonly model?: (provider: string, modelId: string) => Model<Api> | undefined
	readonly missingCredentialsMessage?: (provider: string) => string
	readonly isCancelled: (operationId: string) => boolean
	readonly enterWorkspace: (
		turn: number,
		operationId: string,
		repliesOnly?: boolean,
	) => Promise<boolean>
	readonly enterPreviewSegment?: (operationId: string, segment: number) => void
	readonly pi: () => Promise<Harness>
	readonly ensureRoot: (agent: AgentChange) => Promise<void>
	readonly submit: (input: UserInput, operationId: string) => Promise<void>
	/** Steers the conversation's live run with `input`, or answers `idle` and admits nothing when no run is live. */
	readonly steer: (input: UserInput, operationId: string) => Promise<"steered" | "idle">
	readonly wait: (
		operationId: string,
		signal?: AbortSignal,
	) => Promise<
		{ readonly status: "done" } | { readonly status: "unanswered"; readonly reason?: string }
	>
	readonly abort: (operationId: string) => Effect.Effect<boolean>
	readonly signal: <T>(
		taskId: TaskId,
		token: SignalToken<T>,
		key: string,
		value: T,
	) => Promise<SignalResult>
	readonly reset: Effect.Effect<never>
	readonly turnCalls?: (turn: number) => TurnCalls
	readonly toolLimitReached?: (operationId: string) => boolean
	readonly repeatedCallsReached?: (operationId: string) => boolean
	readonly turnTiming?: TurnTimingLog
	readonly publishMcp?: (request: HarnessTurnRequest) => Promise<boolean>
	readonly discoverMcp?: (request: HarnessTurnRequest, signal: AbortSignal) => Promise<void>
	readonly untilCancelled?: <A>(
		operationId: string,
		work: (cancelled: AbortSignal) => Promise<A>,
	) => Promise<A>
	readonly mcpToolOf?: McpToolOf
	readonly mcpErrors?: (turn: number) => ReadonlyArray<McpServerError>
	/** The moves to a backup model the operation made in its current segment. */
	readonly modelFallbacks?: (operationId: string) => ReadonlyArray<ModelFallback>
	/** The saved credential the operation's requests to `provider` use, or null for the deployment's own key. */
	readonly savedCredential?: (operationId: string, provider: string) => string | null | undefined
}

type InputSubmission = Extract<SubmissionRecord, { readonly type: "input" }>

interface AssistantTurn {
	readonly answer: AssistantMessage
	readonly thinkingMessages: ReadonlyArray<AssistantMessage>
}

type TurnSnapshotMode = "paused" | "done" | "model-error" | "unanswered" | "limited"

/** A limit of the harness's own that ended the turn: too many tool calls, or one call repeated too often. */
/** The reply of a turn one of its limits ended. */
interface TurnLimit {
	readonly text: string
	readonly stop_reason: { readonly type: "tool_limit" | "refusal" }
}

interface TurnSnapshot {
	readonly record: InputSubmission | undefined
	readonly conversation: Conversation | undefined
	readonly toolEvents: Array<ToolEvent>
	readonly assistantTurn: AssistantTurn | null
	readonly failedAssistant: AssistantMessage | undefined
	readonly ownEntries: ReadonlyArray<EntryId> | undefined
}

const submissionOf = (pi: Harness, operationId: string) =>
	pi.commit((tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, operationId), BACKGROUND_CONTEXT)

const operationTurn = async (pi: Harness, operationId: string) =>
	(await pi.snapshot(OperationTurn, operationId, BACKGROUND_CONTEXT))?.turn

/** Whether `error` is Pi's refusal of a `whenIdle: "reject"` input sent to a conversation with no live run. */
export const isConversationIdle = (error: unknown): boolean =>
	Predicate.hasProperty(error, "name") && error.name === "ConversationIdle"

const turnSteers = async (pi: Harness, operationId: string): Promise<ReadonlyArray<string>> =>
	(await pi.snapshot(TurnSteers, operationId, BACKGROUND_CONTEXT))?.steers ?? []

/**
 * Ends the steers the turn's own run did not take in: those still waiting, and those Pi placed after the turn's
 * answer, in a run of their own whose answer would replace the turn's. Listed as late, each is answered in a turn of
 * its own. Runs under the lock a steer is admitted under, so none is admitted to a turn that has ended.
 */
const endLateSteers = async (pi: Harness, operationId: string): Promise<ReadonlyArray<string>> => {
	const steered = await pi.snapshot(TurnSteers, operationId, BACKGROUND_CONTEXT)
	if (steered === undefined || steered.steers.length === 0) {
		return steered?.late ?? []
	}
	const turn = await submissionOf(pi, operationId)
	const answer = turn?.type === "input" && turn.status === "done" ? turn.answer : undefined
	const ended: Array<string> = []
	for (const steer of steered.steers) {
		const record = await submissionOf(pi, steer)
		if (record?.type !== "input") {
			continue
		}
		if (record.status === "queued" || record.status === "placed") {
			await abortOperation(pi, steer)
			ended.push(steer)
		} else if (
			answer === undefined
				? record.status === "done"
				: record.entry !== undefined && record.entry > answer
		) {
			ended.push(steer)
		}
	}
	if (ended.length === 0) {
		return steered.late
	}
	return pi.commit(async (tx) => {
		const doc = await tx.doc(TurnSteers, operationId, null)
		doc.steers = doc.steers.filter((steer) => !ended.includes(steer))
		doc.late.push(...ended.filter((steer) => !doc.late.includes(steer)))
		return [...doc.late]
	}, BACKGROUND_CONTEXT)
}

/** The user entries this turn's own steers placed: the turn runs on past them. */
const steerEntries = async (pi: Harness, operationId: string): Promise<ReadonlySet<EntryId>> => {
	const entries = new Set<EntryId>()
	for (const steer of await turnSteers(pi, operationId)) {
		const record = await submissionOf(pi, steer)
		if (record?.type === "input" && record.entry !== undefined) {
			entries.add(record.entry)
		}
	}
	return entries
}

const readAssistantMessage = async (
	pi: Harness,
	record: Extract<InputSubmission, { readonly status: "done" }>,
): Promise<{
	readonly answer: AssistantMessage | null
	readonly conversation: Conversation | undefined
}> => {
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	if (conversation === undefined) {
		return { answer: null, conversation: undefined }
	}
	const page = await conversation.entries(
		{ minEntryId: record.answer, maxEntryId: record.answer },
		1,
		undefined,
		BACKGROUND_CONTEXT,
	)
	const entry = page.items[0]
	const firstMessage = entry?.model?.[0]
	return { answer: firstMessage?.role === "assistant" ? firstMessage : null, conversation }
}

const TURN_ENTRY_PAGE_SIZE = 8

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

async function* turnEntries(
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

interface TurnEntries {
	readonly ids: ReadonlyArray<EntryId>
	/** The newest compaction whose summary holds nothing of the turn itself. */
	readonly published: EntryRecord | undefined
}

/** Tests whether a compaction made in the turn of `userEntryId` summarizes only what came before that turn. */
const endsBefore = (compaction: EntryRecord, userEntryId: EntryId): boolean =>
	compaction.head !== undefined && compaction.head <= userEntryId

/**
 * Whether the entry that starts the context was made after the turn of `userEntryId` began and may hold it. A reset
 * holds nothing of it, and neither does a summary that ends before it.
 */
const holdsTurn = (start: EntryRecord, userEntryId: EntryId): boolean =>
	start.id > userEntryId &&
	!ResetEntry.is(start) &&
	!(CompactionEntry.is(start) && endsBefore(start, userEntryId))

/** Whether the context was reset between two entries. What starts it after that holds nothing from before. */
const resetBetween = async (
	conversation: Conversation,
	minEntryId: EntryId,
	maxEntryId: EntryId,
): Promise<boolean> => {
	let cursor: Cursor | undefined
	do {
		const page = await conversation.entries(
			{ minEntryId, maxEntryId },
			TURN_ENTRY_PAGE_SIZE,
			cursor,
			BACKGROUND_CONTEXT,
		)
		if (page.items.some((entry) => ResetEntry.is(entry))) {
			return true
		}
		cursor = page.next
	} while (cursor !== undefined)
	return false
}

/** Collects assistant and tool-result entry IDs and the newest usable summary for a single turn. */
const readTurnEntries = async (
	conversation: Conversation,
	userEntryId: EntryId,
	steered?: ReadonlySet<EntryId>,
): Promise<TurnEntries> => {
	const ids: Array<EntryId> = [userEntryId]
	let published: EntryRecord | undefined
	for await (const entry of turnEntries(conversation, userEntryId, undefined, steered)) {
		if (CompactionEntry.is(entry)) {
			published = endsBefore(entry, userEntryId) ? entry : published
		} else if (UserEntry.is(entry) || AssistantEntry.is(entry) || ToolResultEntry.is(entry)) {
			ids.push(entry.id)
		}
	}
	return { ids, published }
}

const cutBeforeStored = (entry: EntryRecord): boolean =>
	ToolResultEntry.is(entry) &&
	entry.data.diagnostics.some((diagnostic) => diagnostic.code === "truncated")

const readTurnSnapshot = async (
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
const readTurnToolEvents = async (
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

/** Context reference bounding the serialized byte size of history restored when omitting a compacted turn. */
const RestoredHistoryLimit = Context.Reference<number>("@checkfu/api/RestoredHistoryLimit", {
	defaultValue: () => 1024 * 1024,
})

const EARLIER_HISTORY_GONE = "[Earlier messages of this conversation are no longer available.]"

const byteLength = (message: Message): number =>
	new TextEncoder().encode(JSON.stringify(message)).byteLength

const newestTurnsWithin = (
	messages: ReadonlyArray<Message>,
	limit: number,
): ReadonlyArray<Message> => {
	const sizes = messages.map(byteLength)
	if (sizes.reduce((total, size) => total + size, 0) <= limit) {
		return messages
	}
	let start = messages.length
	let kept = 0
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		kept += sizes[index] ?? 0
		if (kept > limit) {
			break
		}
		if (messages[index]?.role === "user") {
			start = index
		}
	}
	return [
		{ role: "user", content: EARLIER_HISTORY_GONE, timestamp: messages[start]?.timestamp ?? 0 },
		...messages.slice(start),
	]
}

/**
 * What takes the place of a summary that holds the failed turn's own work: the turn's earlier summary of the published
 * history, if it made one, and the published messages after that.
 */
const publishedBefore = async (
	conversation: Conversation,
	userEntryId: EntryId,
	summary: EntryRecord | undefined,
	limit: number,
): Promise<ReadonlyArray<Message>> => {
	const page = await conversation.entries(
		{ maxEntryId: userEntryId },
		2,
		undefined,
		BACKGROUND_CONTEXT,
	)
	const last = page.items.find((entry) => entry.id < userEntryId)
	if (last === undefined) {
		return []
	}
	const view = await conversation.context(BACKGROUND_CONTEXT, { at: last.id })
	const from = summary?.head
	const messages = view.entries.flatMap((entry, index) =>
		from === undefined || (entry.head === undefined && entry.id >= from)
			? (view.contributions[index] ?? []).filter((message) => message.role !== "system")
			: [],
	)
	return newestTurnsWithin([...(summary?.model ?? []), ...messages], limit)
}

const OMISSION_KIND = "checkfu.omit_unanswered"
const HISTORY_KIND = "checkfu.published-history"
const HISTORY_ENTRY_BYTES = 128 * 1024

/** Messages as entries small enough to summarize one by one. Each question and each answer can be the first one kept. */
const entriesOf = (messages: ReadonlyArray<Message>): ReadonlyArray<ReadonlyArray<Message>> => {
	const entries: Array<Array<Message>> = []
	let bytes = 0
	for (const message of messages) {
		const size = byteLength(message)
		const open = entries.at(-1)
		if (
			open === undefined ||
			bytes + size > HISTORY_ENTRY_BYTES ||
			(open[0]?.role === "toolResult" && message.role !== "toolResult")
		) {
			entries.push([message])
			bytes = size
		} else {
			open.push(message)
			bytes += size
		}
	}
	return entries
}

/** The entry that starts the context, unless the conversation's first one does. */
const startOf = (tx: Tx) => tx.latestHeadMarker(ROOT_CONVERSATION_ID)

const runUnderWay = async (tx: Tx): Promise<TaskId | undefined> =>
	(await tx.doc(LiveDoc, ROOT_CONVERSATION_ID)).run?.taskId

/**
 * Commits `write` once under `requestId`, while no run is under way. `write` answers the entry it wrote, or
 * nothing when it found that it must be decided anew.
 */
const commitOnce = async (
	pi: Harness,
	requestId: string,
	write: (tx: Tx) => Promise<EntryId | undefined>,
): Promise<boolean> => {
	for (;;) {
		const written = await pi.commit(async (tx) => {
			if ((await tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId)) !== undefined) {
				return true
			}
			const task = await runUnderWay(tx)
			if (task !== undefined) {
				return task
			}
			const entry = await write(tx)
			if (entry === undefined) {
				return false
			}
			await tx.createSubmission({
				conversationId: ROOT_CONVERSATION_ID,
				requestId,
				type: "write",
				status: "done",
				entry,
			})
			return true
		}, BACKGROUND_CONTEXT)
		if (typeof written === "boolean") {
			return written
		}
		await pi.waitForTask(written, BACKGROUND_CONTEXT)
	}
}

/**
 * Appends `messages` as entries of their own. Those that `start` the context replace everything before them. In one
 * commit, no reader finds a part of them, or finds them beside what they replace.
 */
const appendHistory = async (
	tx: Tx,
	messages: ReadonlyArray<Message>,
	options: { readonly start: boolean; readonly data?: { readonly turn: number } },
): Promise<EntryId> => {
	let first: EntryId | undefined
	for (const model of entriesOf(messages)) {
		const { id } = await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: HISTORY_KIND, model })
		first ??= id
	}
	const marker = await tx.appendEntry(ROOT_CONVERSATION_ID, {
		kind: HISTORY_KIND,
		...(options.start ? { head: first ?? "self" } : {}),
		...(options.data === undefined ? {} : { data: options.data }),
	})
	return marker.id
}

/** A history held by one entry can never be summarized in part: writes it out, with what follows, in entries. */
const splitHeadHistory = async (pi: Harness, limit: number): Promise<void> => {
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	const view = await conversation?.context(BACKGROUND_CONTEXT)
	if (view?.head === undefined || (view.contributions[0]?.length ?? 0) < 2) {
		return
	}
	const messages = view.contributions.flat().filter((message) => message.role !== "system")
	const { id } = view.head
	await commitOnce(pi, `split:${id}`, async (tx) =>
		(await startOf(tx))?.id === id
			? appendHistory(tx, newestTurnsWithin(messages, limit), { start: true })
			: undefined,
	)
}

const untilSettled = async (pi: Harness, operationId: string): Promise<void> => {
	const record = await submissionOf(pi, operationId)
	if (record !== undefined) {
		await (await pi.submission(record.id, BACKGROUND_CONTEXT))?.wait(BACKGROUND_CONTEXT)
	}
}

/**
 * Ends the steers of a turn that keeps no answer, and waits for a run that Pi gave one of them: that run would hold up
 * the next input.
 */
const endSteers = async (pi: Harness, operationId: string): Promise<void> => {
	for (const steer of await turnSteers(pi, operationId)) {
		await abortOperation(pi, steer)
		await untilSettled(pi, steer)
	}
}

/**
 * Places the writes that wait in the conversation. Version 0.0.9 could leave out a turn while a late message was being
 * answered: Pi keeps such a write waiting when that run fails, until the next input or write.
 */
const placeQueued = async (pi: Harness, conversation: Conversation): Promise<void> => {
	for (;;) {
		const task = await pi.commit(runUnderWay, BACKGROUND_CONTEXT)
		if (task === undefined) {
			break
		}
		await pi.waitForTask(task, BACKGROUND_CONTEXT)
	}
	const write = await conversation.submit(
		{ type: "write", entry: { kind: OMISSION_KIND, edits: [] } },
		BACKGROUND_CONTEXT,
	)
	await write.wait(BACKGROUND_CONTEXT)
}

const omitTurnEntries = async (
	pi: Harness,
	operationId: string,
	restoredLimit: number,
	preloaded?: {
		readonly record: InputSubmission | undefined
		readonly conversation?: Conversation | undefined
		readonly ids?: ReadonlyArray<EntryId> | undefined
	},
): Promise<void> => {
	const record = preloaded === undefined ? await submissionOf(pi, operationId) : preloaded.record
	if (record?.type !== "input" || (record.status !== "unanswered" && record.status !== "done")) {
		return
	}
	// The conversation's next input or write wakes it, and Pi would answer a steer that still waits.
	await endSteers(pi, operationId)
	if (record.entry === undefined) {
		return
	}
	const requestId = `omit:${operationId}`
	const conversation =
		preloaded?.conversation ?? (await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT))
	if (conversation === undefined) {
		return
	}
	const written = await submissionOf(pi, requestId)
	if (written !== undefined) {
		if (written.status === "queued") {
			await placeQueued(pi, conversation)
		}
		return
	}
	const { entry } = record
	const read = async () => readTurnEntries(conversation, entry, await steerEntries(pi, operationId))
	const ids = preloaded?.ids ?? (await read()).ids
	const edits = ids.map((target): ContextEdit => ({ target, action: "omit" }))
	let omitted = false
	while (!omitted) {
		const start = await pi.commit(startOf, BACKGROUND_CONTEXT)
		const restored =
			start !== undefined &&
			holdsTurn(start, entry) &&
			!(await resetBetween(conversation, entry, start.id))
				? await publishedBefore(conversation, entry, (await read()).published, restoredLimit)
				: undefined
		omitted = await commitOnce(pi, requestId, async (tx) => {
			if ((await startOf(tx))?.id !== start?.id) {
				return undefined
			}
			return restored === undefined
				? (await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: OMISSION_KIND, edits })).id
				: appendHistory(tx, restored, { start: true })
		})
	}
}

/** Leaves out messages that reached a turn too late, the newest first: what is restored for one holds those before it. */
const omitLateSteers = async (
	pi: Harness,
	late: ReadonlyArray<string>,
	restoredLimit: number,
): Promise<void> => {
	for (const steer of late.toReversed()) {
		await omitTurnEntries(pi, steer, restoredLimit)
	}
}

/** The request that starts a conversation from history it did not produce. Its entry's data names the last turn held. */
const SEEDED_HISTORY_REQUEST = "checkfu:published-history"

const seedPublishedHistory = async (pi: Harness, request: HarnessTurnRequest): Promise<void> => {
	if (request.published === undefined) {
		return
	}
	const messages = request.published.flatMap<Message>(({ user, assistant }) => [
		{ role: "user", content: user, timestamp: 0 },
		{
			role: "assistant",
			api: "openai-responses",
			provider: request.provider,
			model: request.modelId,
			content: [{ type: "text", text: assistant }],
			stopReason: "stop",
			timestamp: 0,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	])
	await commitOnce(pi, SEEDED_HISTORY_REQUEST, (tx) =>
		appendHistory(tx, messages, { start: false, data: { turn: request.turn - 1 } }),
	)
}

const ZERO_MODEL_USAGE: ModelUsage = { input_tokens: 0, output_tokens: 0 }

const finalizeSettledTurn = async (
	pi: Harness,
	operationId: string,
	restoredLimit: number,
): Promise<void> => {
	const record = await submissionOf(pi, operationId)
	if (record?.type !== "input") {
		return
	}
	if (record.status === "unanswered") {
		await omitTurnEntries(pi, operationId, restoredLimit, { record })
		return
	}
	if (record.status === "done") {
		const { answer, conversation } = await readAssistantMessage(pi, record)
		if (answer === null || !hasAssistantReply(answer)) {
			await omitTurnEntries(pi, operationId, restoredLimit, { record, conversation })
		}
	}
}

/** Context reference bounding the serialized byte size of the context one conversation hands to another. */
export const InheritedContextLimit = Context.Reference<number>(
	"@checkfu/api/InheritedContextLimit",
	{ defaultValue: () => 8 * 1024 * 1024 },
)

/** Leaves out what the newest turn must not leave behind, when it has ended and nobody has done so yet. */
const finalizeNewestTurn = async (pi: Harness, restoredLimit: number): Promise<void> => {
	const operation = (await pi.snapshot(ActiveUsage, BACKGROUND_CONTEXT))?.operation
	if (operation === undefined || operation === null) {
		return
	}
	const status = (await submissionOf(pi, operation))?.status
	if (status === "done" || status === "unanswered") {
		const late = await endLateSteers(pi, operation)
		for (const steer of late) {
			await untilSettled(pi, steer)
		}
		await omitLateSteers(pi, late, restoredLimit)
		await finalizeSettledTurn(pi, operation, restoredLimit)
	}
}

const userEntryOf = async (pi: Harness, operationId: string): Promise<EntryId | undefined> => {
	const record = await submissionOf(pi, operationId)
	return record?.type === "input" ? record.entry : undefined
}

/** The user entry of the first turn after the cut that reached the conversation. */
const firstEntryAfter = async (pi: Harness, cut: ConversationCut): Promise<EntryId | undefined> => {
	const newest = (await pi.snapshot(ActiveUsage, BACKGROUND_CONTEXT))?.turn ?? 0
	for (let turn = cut.turn + 1; turn <= newest; turn += 1) {
		const entry = await userEntryOf(pi, turnOperationId(turn))
		if (entry !== undefined) {
			return entry
		}
	}
	return undefined
}

/** The last turn held by the history this conversation was started from, if it was started from any. */
const seededThrough = async (
	pi: Harness,
	conversation: Conversation,
): Promise<number | undefined> => {
	const seed = await submissionOf(pi, SEEDED_HISTORY_REQUEST)
	if (seed?.type !== "write" || seed.entry === undefined) {
		return undefined
	}
	const page = await conversation.entries(
		{ minEntryId: seed.entry, maxEntryId: seed.entry },
		1,
		undefined,
		BACKGROUND_CONTEXT,
	)
	const data = page.items[0]?.data
	return Predicate.hasProperty(data, "turn") && typeof data.turn === "number"
		? data.turn
		: Number.POSITIVE_INFINITY
}

/**
 * The model's context as it stood after the cut's turn: what the next turn started from, or the present context when
 * no later turn has run. `null` when there is none, or when the conversation began from history that runs past the cut.
 */
export const exportPiContext = (
	backend: PiDurableBackend,
	cut: ConversationCut,
): Effect.Effect<ReadonlyArray<Message> | null> =>
	Effect.gen(function* () {
		const restoredLimit = yield* RestoredHistoryLimit
		const limit = yield* InheritedContextLimit
		return yield* backend.withLock(
			Effect.promise(async () => {
				const pi = await backend.pi()
				const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
				if (conversation === undefined) {
					return null
				}
				const seeded = await seededThrough(pi, conversation)
				if (seeded !== undefined && seeded > cut.turn) {
					return null
				}
				const next = await firstEntryAfter(pi, cut)
				let at: EntryId | undefined
				if (next === undefined) {
					for (const unpublished of cut.unpublishedOperationIds) {
						await omitTurnEntries(pi, unpublished, restoredLimit)
					}
					await finalizeNewestTurn(pi, restoredLimit)
				} else {
					const page = await conversation.entries(
						{ maxEntryId: next },
						2,
						undefined,
						BACKGROUND_CONTEXT,
					)
					at = page.items.find((entry) => entry.id < next)?.id
					if (at === undefined) {
						return null
					}
				}
				const view = await conversation.context(
					BACKGROUND_CONTEXT,
					at === undefined ? undefined : { at },
				)
				const messages = view.contributions.flatMap((contribution) =>
					contribution.filter((message) => message.role !== "system"),
				)
				return messages.length === 0 ? null : newestTurnsWithin(messages, limit)
			}),
		)
	})

/**
 * Summarizes the older part of the root conversation's context, or starts it over from `summary`. Called between turns:
 * a compaction is refused while a turn runs, and waited for until its summary is placed, outside the lock, so the
 * conversation stays readable.
 */
export const changePiContext = (
	backend: PiDurableBackend,
	change: ContextChange,
): Effect.Effect<ContextChangeResult> =>
	Effect.gen(function* () {
		const restoredLimit = yield* RestoredHistoryLimit
		const admitted = yield* backend.withLock(
			Effect.promise(async () => {
				const pi = await backend.pi()
				const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
				if (conversation === undefined) {
					return undefined
				}
				if (change._tag === "Reset") {
					await conversation.reset(change.summary, BACKGROUND_CONTEXT)
					return null
				}
				// A fork gets its model with its first turn.
				if ((await conversation.agent(BACKGROUND_CONTEXT)).model === undefined) {
					return undefined
				}
				if ((await pi.commit(runUnderWay, BACKGROUND_CONTEXT)) !== undefined) {
					return "running" as const
				}
				await finalizeNewestTurn(pi, restoredLimit)
				return { pi, task: await conversation.compact(change.instructions, BACKGROUND_CONTEXT) }
			}),
		)
		if (admitted === undefined) {
			return "no_context" as const
		}
		if (admitted === null) {
			return "changed" as const
		}
		if (admitted === "running") {
			return admitted
		}
		return yield* Effect.promise(async () => {
			const settled = await admitted.pi.waitForTask(admitted.task, BACKGROUND_CONTEXT)
			const outcome = settled.state.outcome
			if (outcome.status !== "completed") {
				throw new Error(`The compaction ended ${outcome.status}.`)
			}
			if (outcome.result.submissionId !== undefined) {
				const placed = await (
					await admitted.pi.submission(outcome.result.submissionId, BACKGROUND_CONTEXT)
				)?.wait(BACKGROUND_CONTEXT)
				// A reset during the summary dropped it.
				if (placed?.status === "unanswered") {
					return "unchanged" as const
				}
			}
			return outcome.result.submissionId === undefined && outcome.result.entryId === undefined
				? ("unchanged" as const)
				: ("changed" as const)
		})
	})

/** Starts the conversation from `messages`, the context another one had through `turn`. Does nothing once done. */
export const importPiContext = (
	backend: PiDurableBackend,
	turn: number,
	messages: ReadonlyArray<Message>,
): Effect.Effect<void> =>
	backend.withLock(
		Effect.promise(async () => {
			const pi = await backend.pi()
			if ((await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) === undefined) {
				await backend.ensureRoot({})
			}
			await commitOnce(pi, SEEDED_HISTORY_REQUEST, (tx) =>
				appendHistory(tx, messages, { start: true, data: { turn } }),
			)
		}),
	)

/** Aborts a queued or active submission for `operationId` in the root conversation. */
export const abortOperation = async (pi: Harness, operationId: string): Promise<boolean> => {
	const record = await submissionOf(pi, operationId)
	if (record === undefined || record.status === "done" || record.status === "unanswered") {
		return true
	}
	const outcome = await pi.abortSubmission(record.id, BACKGROUND_CONTEXT, ROOT_CONVERSATION_ID)
	if (outcome !== "already_placed") {
		return outcome === "aborted"
	}
	const live = await pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	const run = live?.run
	if (run !== undefined && run.inputs.includes(record.id)) {
		await pi.abortTask(run.taskId, BACKGROUND_CONTEXT)
	}
	return true
}

const PAUSE_POLL_MS = 100

const checkPaused = async (
	pi: Harness,
	operationId: string,
	turn: number,
): Promise<ReadonlyArray<ParkedAction> | undefined> => {
	const record = await submissionOf(pi, operationId)
	if (record?.type === "input" && record.status === "placed") {
		const calls = await parkedActions(pi, turn)
		// Inspecting live tasks can race with settlement and a successor's submission.
		if (calls !== undefined && (await submissionOf(pi, operationId))?.status === "placed") {
			return calls
		}
	}
	return undefined
}

const observePause = (backend: PiDurableBackend, operationId: string, turn: number) =>
	Effect.gen(function* () {
		const pi = yield* Effect.promise(() => backend.pi())
		const signal = yield* Effect.abortSignal
		const wake = Latch.makeUnsafe(false)
		let ended = typeof pi.observeTaskGraph !== "function"
		const end = () => {
			ended = true
			wake.openUnsafe()
		}
		const attach = async () => {
			const observation = await pi.observeTaskGraph(
				{
					advance(call) {
						if (call.kind === "value" && mayHaveParkedActions(call.value)) {
							wake.openUnsafe()
						}
					},
					end,
				},
				withAbortSignal(signal, BACKGROUND_CONTEXT),
			)
			// A backend may finish registration after the race has interrupted this fiber.
			if (signal.aborted) {
				observation.detach()
				return
			}
			signal.addEventListener("abort", () => observation.detach(), { once: true })
			if (mayHaveParkedActions(observation.value)) {
				wake.openUnsafe()
			}
		}
		if (!ended) {
			void attach().catch(end)
		}
		while (true) {
			if (!ended) {
				yield* wake.await
				wake.closeUnsafe()
			}
			const current = ended ? yield* Effect.promise(() => backend.pi()) : pi
			const calls = yield* Effect.promise(() => checkPaused(current, operationId, turn))
			if (calls !== undefined) {
				return { status: "paused" as const, calls }
			}
			if (ended) {
				yield* Effect.sleep(PAUSE_POLL_MS)
			}
		}
	})

/** Snapshots partial turn usage and reported tool/MCP keys when a turn pauses on parked actions. */
export const pausePiDurableTurn = (
	backend: PiDurableBackend,
	operationId: string,
	pause: string,
	segment: number,
): Effect.Effect<ModelUsage> =>
	backend.withLock(
		Effect.promise(async () => {
			const pi = await backend.pi()
			return pauseTurnUsage(pi, operationId, segment, async () => {
				const turn = await operationTurn(pi, operationId)
				if (turn === undefined) {
					return
				}
				const matchesPause = async () =>
					(await parkedActions(pi, turn))?.map((call) => call.tool_use_id).join(",") === pause
				if (!(await matchesPause())) {
					return
				}
				const events = await readTurnToolEvents(
					pi,
					operationId,
					turn,
					backend.mcpToolOf,
					backend.turnCalls?.(turn),
				)
				const mcpErrors = backend.mcpErrors?.(turn) ?? []
				if (await matchesPause()) {
					return {
						tools: [...new Set(events.map((event) => event.tool_use_id))],
						mcpErrors: mcpErrors.map(mcpServerErrorKey),
					}
				}
			})
		}),
	)

/** Reads the tool calls of a turn that have ended, leaving out those the segment before already reported. */
export const readPiDurableToolEvents = (
	backend: PiDurableBackend,
	operationId: string,
	segment?: number,
): Effect.Effect<ReadonlyArray<ToolEvent>> =>
	Effect.promise(async () => {
		const pi = await backend.pi()
		const turn = await operationTurn(pi, operationId)
		if (turn === undefined) {
			return []
		}
		const reported = new Set((await lastReported(pi, operationId, segment)).tools)
		const events = await readTurnToolEvents(
			pi,
			operationId,
			turn,
			backend.mcpToolOf,
			backend.turnCalls?.(turn),
			true,
		)
		return events.filter((event) => !reported.has(event.tool_use_id))
	})

const answerImageRefusal = async (
	backend: PiDurableBackend,
	pi: Harness,
	answer: ActionAnswer,
): Promise<HarnessAnswerRefused | undefined> => {
	if (answer.type !== "result" || !hasImages(answer.images)) {
		return undefined
	}
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	const model = (await conversation?.agent(BACKGROUND_CONTEXT))?.model
	const refusal = imageRefusal(
		model === undefined ? undefined : backend.model?.(model.provider, model.modelId),
		model?.provider ?? "unknown",
		model?.modelId ?? "unknown",
		answer,
	)
	return refusal === undefined ? undefined : new HarnessAnswerRefused(refusal)
}

/** Validates image attachments and delivers a confirmation or custom tool answer to a parked call. */
export const answerPiDurableCall = (
	backend: PiDurableBackend,
	tool_use_id: string,
	answer: ActionAnswer,
): Effect.Effect<"delivered" | "gone", HarnessAnswerRefused> =>
	Effect.flatMap(
		Effect.promise(async () => {
			const pi = await backend.pi()
			const refused = await answerImageRefusal(backend, pi, answer)
			return refused === undefined
				? Result.succeed(await deliverAnswer(pi, backend.signal, tool_use_id, answer))
				: Result.fail(refused)
		}),
		Effect.fromResult,
	)

/** Context reference defining how long `abortPiDurableTurn` waits before forcing a backend reset. */
export const AbortGrace = Context.Reference<Duration.Input>("@checkfu/api/AbortGrace", {
	defaultValue: () => "10 seconds",
})

/** Aborts a durable turn operation, falling back to `backend.reset` if the abort grace period elapses. */
export const abortPiDurableTurn = (
	backend: PiDurableBackend,
	operationId: string,
): Effect.Effect<boolean> =>
	Effect.gen(function* () {
		const grace = yield* AbortGrace
		const watched = yield* Effect.forkDetach(
			Effect.gen(function* () {
				const aborting = yield* Effect.forkDetach(
					Effect.tap(backend.abort(operationId), () =>
						Effect.flatMap(
							Effect.promise(async () => turnSteers(await backend.pi(), operationId)),
							(steers) => Effect.forEach(steers, backend.abort, { discard: true }),
						),
					),
				)
				return yield* Fiber.join(aborting).pipe(
					Effect.timeoutOrElse({ duration: grace, orElse: () => backend.reset }),
				)
			}),
		)
		return yield* Fiber.join(watched)
	})

const admitting = new WeakMap<PiDurableBackend, Map<string, Set<Deferred.Deferred<void>>>>()

const admissionsOf = (backend: PiDurableBackend) => {
	const existing = admitting.get(backend)
	if (existing !== undefined) {
		return existing
	}
	const created = new Map<string, Set<Deferred.Deferred<void>>>()
	admitting.set(backend, created)
	return created
}

/** Clamps an agent effort setting to the thinking level supported by the resolved model. */
export const turnThinkingLevel = (
	effort: AgentEffort | undefined,
	model: Model<Api> | undefined,
): ModelThinkingLevel | null =>
	effort === undefined ? null : model === undefined ? effort : clampThinkingLevel(model, effort)

type PiTurnAdmission = boolean | "missing_key" | "missing_model_credential" | "turn_conflict"

const admitPiTurn = (
	backend: PiDurableBackend,
	request: HarnessTurnRequest,
): Effect.Effect<PiTurnAdmission> =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const done = Deferred.makeUnsafe<void>()
			const admissions = admissionsOf(backend)
			const active = admissions.get(request.operationId) ?? new Set()
			active.add(done)
			admissions.set(request.operationId, active)
			return done
		}),
		() => admitPiTurnUnderWay(backend, request),
		(done) =>
			Effect.andThen(
				Effect.sync(() => {
					const admissions = admissionsOf(backend)
					const active = admissions.get(request.operationId)
					active?.delete(done)
					if (active?.size === 0) {
						admissions.delete(request.operationId)
					}
				}),
				Deferred.succeed(done, undefined),
			),
	)

const toolFilter = (names: ReadonlyArray<string>): NonNullable<AgentChange["tools"]> | null =>
	names.length === 0 ? null : { remove: names.map(filteredTool) }

const admitPiTurnUnderWay = (
	backend: PiDurableBackend,
	request: HarnessTurnRequest,
): Effect.Effect<PiTurnAdmission> => {
	const operationId = request.operationId
	const system = request.systemContext
	const resolvedModel = backend.model?.(request.provider, request.modelId)
	const agent: AgentChange = {
		tools:
			request.repliesOnly === true
				? []
				: toolFilter([
						...disabledBuiltinTools(
							request.builtins,
							decodeAgentTools(request.tools ?? "[]").flatMap((tool) =>
								tool.type === "custom" ? [tool.name] : [],
							),
						),
						...(request.subagents === undefined ? SUBAGENT_SESSION_TOOLS : []),
						...(request.connectionRequests === true ? [] : [REQUEST_CONNECTION_TOOL]),
					]),
		model: { provider: request.provider, modelId: request.modelId },
		thinkingLevel: turnThinkingLevel(request.effort, resolvedModel),
		instructions: request.system !== null && request.system.length > 0 ? request.system : null,
		compaction: {
			...PI_HARNESS_SETTINGS.compaction,
			reserveTokens: DEFAULT_COMPACTION_POLICY.reserveTokens + estimateTextTokens(system ?? ""),
			...(resolvedModel === undefined
				? {}
				: { keepRecentTokens: compactionTailBudgetTokens(resolvedModel.contextWindow) }),
		},
	}
	return Effect.gen(function* () {
		const inheritedLimit = yield* InheritedContextLimit
		const restoredLimit = yield* RestoredHistoryLimit
		let finalizedPrevious: string | undefined
		let discovered = false
		backend.turnTiming?.start(operationId)
		while (true) {
			const admitted = yield* backend.withLock(
				Effect.promise(async () => {
					const pi = await backend.pi()
					const submitted = (await submissionOf(pi, operationId)) !== undefined
					if (!submitted) {
						if (backend.isCancelled(operationId)) {
							return false
						}
						const credential = request.modelCredentialId
						if (credential === undefined) {
							if (!backend.hasApiKey(request.provider)) {
								return "missing_key"
							}
						} else {
							const available = await backend.hasModelCredential?.(credential, request.provider)
							if (available !== true || backend.isCancelled(operationId)) {
								const active = await pi.snapshot(ActiveUsage, BACKGROUND_CONTEXT)
								if (active?.operation === operationId && active.turn === request.turn) {
									await settleTurnUsage(pi, operationId)
								}
								return backend.isCancelled(operationId) ? false : "missing_model_credential"
							}
						}
					}
					const savedTurn = await operationTurn(pi, operationId)
					if (savedTurn !== undefined && savedTurn !== request.turn) {
						return "turn_conflict" as const
					}
					if (submitted) {
						return true
					}
					const hasRoot =
						(await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) !== undefined
					if (!hasRoot) {
						await backend.ensureRoot(agent)
					}
					if (backend.isCancelled(operationId)) {
						return false
					}
					while (true) {
						const turnState = await beginTurnUsage(
							pi,
							operationId,
							request.turn,
							savedTurn,
							finalizedPrevious,
						)
						if (turnState.status === "stale") {
							return false
						}
						if (turnState.status === "conflict") {
							return "turn_conflict" as const
						}
						if (turnState.status === "waiting") {
							return { waitingFor: turnState.operationId }
						}
						if (turnState.status === "finalize") {
							await finalizeNewestTurn(pi, restoredLimit)
							finalizedPrevious = turnState.operationId
							continue
						}
						break
					}
					if (hasRoot) {
						await backend.ensureRoot(agent)
					}
					if (backend.isCancelled(operationId)) {
						await settleTurnUsage(pi, operationId)
						return false
					}
					if (
						!(await backend.enterWorkspace(request.turn, request.operationId, request.repliesOnly))
					) {
						await settleTurnUsage(pi, operationId)
						return false
					}
					if ((await backend.publishMcp?.(request)) === true && !discovered) {
						return "discover" as const
					}
					for (const unpublished of request.unpublishedOperationIds) {
						await omitTurnEntries(pi, unpublished, restoredLimit)
					}
					if (request.unpublishedOperationIds.length > 0) {
						await splitHeadHistory(pi, inheritedLimit)
					}
					if (backend.isCancelled(operationId)) {
						return false
					}
					if (system !== undefined) {
						await pi.commit(async (tx) => {
							const stored = await tx.doc(SessionSystemContext)
							if (stored.text !== system) {
								stored.text = system
								stored.updated_at = Date.now()
							}
						}, BACKGROUND_CONTEXT)
					}
					const output = request.output
					if (output !== undefined) {
						await pi.commit(async (tx) => {
							const stored = await tx.doc(TurnOutputDoc)
							stored.operation = operationId
							stored.schema = JSON.stringify(output.schema)
							stored.retries = output.retries
						}, BACKGROUND_CONTEXT)
					}
					await seedPublishedHistory(pi, request)
					if (backend.isCancelled(operationId)) {
						return false
					}
					await backend.submit(
						userInput(
							output === undefined ? request.text : request.text + outputInstruction(output.schema),
							request.images,
						),
						operationId,
					)
					return true
				}),
			)
			if (admitted === "discover") {
				const discover = backend.discoverMcp
				const untilCancelled = backend.untilCancelled
				if (discover !== undefined) {
					yield* Effect.promise((interrupted) =>
						untilCancelled === undefined
							? discover(request, interrupted)
							: untilCancelled(operationId, (cancelled) =>
									discover(request, AbortSignal.any([interrupted, cancelled])),
								),
					)
				}
				discovered = true
				continue
			}
			if (typeof admitted !== "object") {
				return admitted
			}
			yield* abortPiDurableTurn(backend, admitted.waitingFor)
			yield* Effect.promise((signal) => backend.wait(admitted.waitingFor, signal))
		}
	})
}

const observeAdmittedPiTurn = Effect.fn("PiDurableEngine.observeAdmittedTurn")(function* (
	backend: PiDurableBackend,
	operationId: string,
	providerForLog: string,
	segment?: number,
): Effect.fn.Return<HarnessTurnOutcome> {
	const turn = yield* Effect.promise(async () => operationTurn(await backend.pi(), operationId))
	if (turn === undefined) {
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "missing_turn_admission",
				message: "The submitted operation has no recorded turn.",
				terminal: true,
			},
		}
	}
	const settled = yield* Effect.scoped(
		Effect.raceFirst(
			Effect.promise((signal) => backend.wait(operationId, signal)),
			observePause(backend, operationId, turn),
		),
	)
	const late =
		settled.status === "paused"
			? []
			: yield* backend.withLock(
					Effect.promise(async () => endLateSteers(await backend.pi(), operationId)),
				)
	if (late.length > 0) {
		const restoredLimit = yield* RestoredHistoryLimit
		yield* Effect.promise(async (signal) => {
			const pi = await backend.pi()
			for (const steer of late) {
				await backend.wait(steer, signal)
			}
			await omitLateSteers(pi, late, restoredLimit)
		})
	}
	return yield* Effect.uninterruptible(
		Effect.gen(function* () {
			const pi = yield* Effect.promise(() => backend.pi())
			const limit: TurnLimit | undefined =
				settled.status === "paused"
					? undefined
					: backend.toolLimitReached?.(operationId) === true
						? {
								text: toolLimitMessage((backend.turnCalls?.(turn) ?? turnCalls()).limit),
								stop_reason: { type: "tool_limit" },
							}
						: backend.repeatedCallsReached?.(operationId) === true
							? { text: REPEATED_CALLS_MESSAGE, stop_reason: { type: "refusal" } }
							: undefined
			const mode: TurnSnapshotMode =
				settled.status === "paused"
					? "paused"
					: limit !== undefined && settled.status === "done"
						? "limited"
						: settled.status === "done"
							? "done"
							: settled.reason === "model_error"
								? "model-error"
								: "unanswered"
			const { snapshot, tool_events, mcp_errors } = yield* Effect.promise(async () => {
				const reported = await lastReported(pi, operationId, segment)
				const reportedTools = new Set(reported.tools)
				const reportedErrors = new Set(reported.mcpErrors)
				const snapshot = await readTurnSnapshot(pi, operationId, turn, {
					mode,
					...(backend.mcpToolOf === undefined ? {} : { mcpToolOf: backend.mcpToolOf }),
					...(backend.turnCalls === undefined ? {} : { calls: backend.turnCalls(turn) }),
				})
				return {
					snapshot,
					tool_events: snapshot.toolEvents.filter((event) => !reportedTools.has(event.tool_use_id)),
					mcp_errors: (backend.mcpErrors?.(turn) ?? []).filter(
						(error) => !reportedErrors.has(mcpServerErrorKey(error)),
					),
				}
			})
			const timing = backend.turnTiming?.report(operationId)
			const model_fallbacks = (backend.modelFallbacks?.(operationId) ?? []).map(
				({ from, to, error_type }) => ({ from, to, error_type }),
			)
			const reports = {
				...(model_fallbacks.length === 0 ? {} : { model_fallbacks }),
				...(tool_events.length === 0 ? {} : { tool_events }),
				...(mcp_errors.length === 0 ? {} : { mcp_errors }),
				...(timing === undefined ? {} : { timing }),
			}
			if (settled.status === "paused") {
				return { ok: "paused" as const, calls: settled.calls, ...reports }
			}
			const outcome = yield* settledOutcome(
				pi,
				operationId,
				settled,
				providerForLog,
				limit,
				snapshot,
				(provider) => backend.savedCredential?.(operationId, provider),
			)
			return outcome.ok === true && late.length > 0
				? { ...outcome, ...reports, reply: { ...outcome.reply, late_steers: late } }
				: { ...outcome, ...reports }
		}),
	)
})

const gradeTurnOutput = async (
	pi: Harness,
	operationId: string,
	snapshot: TurnSnapshot,
	text: string,
): Promise<TurnOutput | undefined> => {
	const contract = contractOf(await pi.snapshot(TurnOutputDoc, BACKGROUND_CONTEXT), operationId)
	if (contract === null) {
		return undefined
	}
	const conversation = snapshot.conversation
	const answer = snapshot.record?.status === "done" ? snapshot.record.answer : undefined
	const corrections =
		conversation === undefined
			? 0
			: await correctionsSent(
					(query, limit, cursor, context) => conversation.entries(query, limit, cursor, context),
					BACKGROUND_CONTEXT,
					answer,
				)
	return { ...gradeReply(text, contract.schema), attempts: corrections + 1 }
}

const settledOutcome = (
	pi: Harness,
	operationId: string,
	settled:
		| { readonly status: "done" }
		| { readonly status: "unanswered"; readonly reason?: string },
	providerForLog: string,
	limit: TurnLimit | undefined,
	snapshot: TurnSnapshot,
	savedCredential: (provider: string) => string | null | undefined,
): Effect.Effect<HarnessTurnOutcome> =>
	Effect.gen(function* () {
		const restoredLimit = yield* RestoredHistoryLimit
		const preloadedOmit = {
			record: snapshot.record,
			conversation: snapshot.conversation,
			ids: snapshot.ownEntries,
		}
		if (limit !== undefined && settled.status === "done") {
			const usage = yield* Effect.promise(() => settleTurnUsage(pi, operationId))
			return {
				ok: true,
				reply: {
					thinking: null,
					...limit,
					...usage,
				},
			}
		}
		if (settled.status === "unanswered") {
			const failed = settled.reason === "model_error" ? snapshot.failedAssistant : undefined
			if (
				settled.reason === "aborted" ||
				settled.reason === "interrupted" ||
				settled.reason === "restart_limit" ||
				(failed !== undefined && isTurnOverMessage(failed))
			) {
				yield* Effect.promise(() => omitTurnEntries(pi, operationId, restoredLimit, preloadedOmit))
				const usage = yield* Effect.promise(() => settleTurnUsage(pi, operationId))
				return { ok: false, error: { _tag: "TurnInterrupted", model_usage: usage } }
			}
			yield* Effect.promise(() => omitTurnEntries(pi, operationId, restoredLimit, preloadedOmit))
			const usage = yield* Effect.promise(() => settleTurnUsage(pi, operationId))
			const error = mapUnansweredToError(
				settled.reason,
				failed,
				snapshot.toolEvents.length > 0,
				savedCredential,
			)
			const status = failed === undefined ? undefined : providerFailureStatus(failed)
			yield* Effect.logWarning("pi turn unanswered").pipe(
				Effect.annotateLogs({
					operationId,
					provider: providerForLog,
					reason: settled.reason ?? "unknown",
					...(failed === undefined
						? {}
						: {
								...(status === undefined ? {} : { status }),
								error_type: error.error_type,
								message: error.message,
							}),
				}),
			)
			return {
				ok: false,
				error: { ...error, model_usage: usage },
			}
		}

		const assistantTurn = snapshot.assistantTurn
		if (assistantTurn === null) {
			yield* Effect.promise(() => omitTurnEntries(pi, operationId, restoredLimit, preloadedOmit))
			const usage = yield* Effect.promise(() => settleTurnUsage(pi, operationId))
			return {
				ok: false,
				error: {
					_tag: "TurnFailed",
					error_type: "empty_model_reply",
					message: "Pi durable completed without an assistant entry.",
					model_usage: usage,
					terminal: false,
				},
			}
		}
		const { answer: assistantMessage, thinkingMessages } = assistantTurn
		const outcome = mapAssistantMessageToOutcome(
			assistantMessage,
			ZERO_MODEL_USAGE,
			thinkingMessages,
		)
		if (!outcome.ok) {
			yield* Effect.promise(() => omitTurnEntries(pi, operationId, restoredLimit, preloadedOmit))
		}
		const output = outcome.ok
			? yield* Effect.promise(() => gradeTurnOutput(pi, operationId, snapshot, outcome.reply.text))
			: undefined
		const usage = yield* Effect.promise(() => settleTurnUsage(pi, operationId))
		return outcome.ok
			? {
					...outcome,
					reply: {
						...outcome.reply,
						...usage,
						response_started_at: assistantMessage.timestamp,
						...(output === undefined ? {} : { output }),
					},
				}
			: { ...outcome, error: { ...outcome.error, model_usage: usage } }
	})

/**
 * Steers the running turn `operationId` with a message: Pi places it before the run's next model call. One that comes
 * after the run's last model call is ended with the turn and listed in its reply's `late_steers`. Answers `idle`,
 * admitting nothing, when the turn is not running in Pi. Either way the caller queues the message for the next turn.
 */
export const steerPiDurableTurn = (
	backend: PiDurableBackend,
	operationId: string,
	steerOperationId: string,
	text: string,
): Effect.Effect<"steered" | "idle"> =>
	backend.withLock(
		Effect.promise(async () => {
			const pi = await backend.pi()
			if ((await submissionOf(pi, steerOperationId)) !== undefined) {
				return "steered" as const
			}
			const record = await submissionOf(pi, operationId)
			const running =
				record?.type === "input" && (record.status === "queued" || record.status === "placed")
			if (!running || backend.isCancelled(operationId)) {
				return "idle" as const
			}
			// Recorded before it is submitted, so the turn never misses a steer its run did not take in.
			await pi.commit(async (tx) => {
				const steers = await tx.doc(TurnSteers, operationId, null)
				if (!steers.steers.includes(steerOperationId)) {
					steers.steers.push(steerOperationId)
				}
			}, BACKGROUND_CONTEXT)
			return backend.steer(text, steerOperationId)
		}),
	)

/** Reattaches to an admitted, paused, or cancelled turn operation after restart or reconnect. */
export const recoverPiDurableTurn = Effect.fn("PiDurableEngine.recoverTurn")(function* (
	backend: PiDurableBackend,
	operationId: string,
	segment?: number,
): Effect.fn.Return<HarnessTurnOutcome | null> {
	let underWay = admissionsOf(backend).get(operationId)
	while (underWay !== undefined && underWay.size > 0) {
		yield* Effect.forEach([...underWay], Deferred.await, { discard: true })
		underWay = admissionsOf(backend).get(operationId)
	}
	const probe = yield* backend.withLock(
		Effect.promise(async () => {
			const pi = await backend.pi()
			if (segment !== undefined) {
				const usage = await enterTurnUsageSegment(pi, operationId, segment)
				if (usage !== undefined) {
					return usage
				}
			}
			if ((await submissionOf(pi, operationId)) !== undefined) {
				if (segment !== undefined && !backend.isCancelled(operationId)) {
					backend.enterPreviewSegment?.(operationId, segment)
				}
				return "submitted" as const
			}
			return backend.isCancelled(operationId) ? ("cancelled" as const) : ("absent" as const)
		}),
	)
	if (typeof probe === "object") {
		return { ok: "paused", calls: [], pause_usage: probe }
	}
	if (probe === "absent") {
		return null
	}
	if (probe === "cancelled") {
		return { ok: false, error: { _tag: "TurnInterrupted" } }
	}
	return yield* observeAdmittedPiTurn(backend, operationId, "unknown", segment)
})

/** Validates, admits, submits, and observes a Pi durable turn through pause or settlement. */
export const runPiDurableTurn = Effect.fn("PiDurableEngine.runTurn")(function* (
	backend: PiDurableBackend,
	request: HarnessTurnRequest,
): Effect.fn.Return<HarnessTurnOutcome> {
	const operationId = request.operationId
	if (hasImages(request.images)) {
		const refusal = imageRefusal(
			backend.model?.(request.provider, request.modelId),
			request.provider,
			request.modelId,
			userInput(request.text, request.images),
		)
		if (refusal !== undefined) {
			return failedHarnessTurn(refusal.error_type, refusal.message, true)
		}
	}
	if (request.tools !== undefined && !canReadAgentTools(request.tools)) {
		return failedHarnessTurn(
			"agent_tools_unreadable",
			"This release cannot read the agent's tools, so the turn did not start without them.",
		)
	}
	const admitted = yield* admitPiTurn(backend, request)
	if (admitted === "missing_model_credential") {
		return unavailableModelCredential()
	}
	if (admitted === "missing_key") {
		const fallbackCheck = checkCatalogProviderCredentials(request.provider, { env: {} })
		const message =
			backend.missingCredentialsMessage?.(request.provider) ??
			(fallbackCheck.ok
				? `Missing credentials for provider "${request.provider}".`
				: fallbackCheck.message)
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "missing_api_key_error",
				message,
				terminal: false,
			},
		}
	}
	if (!admitted) {
		return { ok: false, error: { _tag: "TurnInterrupted" } }
	}
	if (admitted === "turn_conflict") {
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "turn_operation_conflict",
				message: "Each turn has one operation. Retry using the original turn and operation ID.",
				terminal: true,
			},
		}
	}

	return yield* observeAdmittedPiTurn(backend, operationId, request.provider)
})
