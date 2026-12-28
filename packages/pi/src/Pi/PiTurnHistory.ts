import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import type { AssistantMessage, Message } from "@earendil-works/pi-ai"
import {
	AssistantEntry,
	CompactionEntry,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	ResetEntry,
	ToolResultEntry,
	UserEntry,
} from "@earendil-works/pi-durable"
import type {
	ContextEdit,
	Conversation,
	Cursor,
	EntryId,
	EntryRecord,
	Harness,
	TaskId,
	Tx,
} from "@earendil-works/pi-durable"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import { keptTailTokens } from "./Compaction.ts"
import { hasAssistantReply } from "./PiRefusals.ts"
import {
	isRepeatableSummaryFailure,
	storedSummaryFailure,
	summaryFailureText,
} from "./SummaryFailure.ts"
import { ActiveUsage, TurnSteers } from "./PiDocRegistry.ts"
import { turnOperationId } from "../Harness/TurnContract.ts"
import type {
	ContextChange,
	ContextChangeResult,
	ConversationCut,
	HarnessTurnRequest,
} from "../Harness/TurnContract.ts"
import {
	entryById,
	submissionOf,
	turnSteers,
	steerEntries,
	TURN_ENTRY_PAGE_SIZE,
	turnEntries,
} from "./PiTurnReading.ts"
import type { InputSubmission } from "./PiTurnReading.ts"
import type { PiDurableBackend } from "./PiDurableEngine.ts"

/**
 * Ends the steers the turn's own run did not take in: those still waiting, and those Pi placed after the turn's
 * answer, in a run of their own whose answer would replace the turn's. Listed as late, each is answered in a turn of
 * its own. Runs under the lock a steer is admitted under, so none is admitted to a turn that has ended.
 */
export const endLateSteers = async (
	pi: Harness,
	operationId: string,
): Promise<ReadonlyArray<string>> => {
	const steered = await pi.snapshot(TurnSteers, operationId, BACKGROUND_CONTEXT)
	if (steered === undefined || steered.steers.length === 0) {
		return steered?.late ?? []
	}
	const turn = await submissionOf(pi, operationId)
	const answer = turn?.type === "input" && turn.status === "done" ? turn.answer : undefined
	// A steer that waited in a turn a reset ended runs after that reset, and settles for a reason of its own.
	const reset = turn?.status === "unanswered" && turn.reason === "reset"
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
				? record.status === "done" || (reset && record.reason !== "reset")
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
	const entry = await entryById(conversation, record.answer)
	const firstMessage = entry?.model?.[0]
	return { answer: firstMessage?.role === "assistant" ? firstMessage : null, conversation }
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

/** Context reference bounding the serialized byte size of history restored when omitting a compacted turn. */
export const RestoredHistoryLimit = Context.Reference<number>("@checkfu/api/RestoredHistoryLimit", {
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

/** A summary cuts between entries, so one must be small beside what a summary keeps in the smallest window. */
const HISTORY_ENTRY_BYTES = 16 * 1024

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

/**
 * A history held by one entry can never be summarized in part: writes it out, with what follows, in entries. Version
 * 0.0.9 and main at 19e0a2143e left it so when they restored the history before a failed turn.
 */
export const splitHeadHistory = async (pi: Harness, limit: number): Promise<void> => {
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

/** Leaves a turn that keeps no answer out of the model's context, once. */
export const omitTurnEntries = async (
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
export const omitLateSteers = async (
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

/** Starts a conversation without history from the turns its session has published, once. */
export const seedPublishedHistory = async (
	pi: Harness,
	request: HarnessTurnRequest,
): Promise<void> => {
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
export const finalizeNewestTurn = async (pi: Harness, restoredLimit: number): Promise<void> => {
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

/**
 * The last turn held by the history this conversation was started from, if it was started from any. Versions up to
 * 0.0.5 did not save that turn: such a history counts as running past every turn.
 */
const seededThrough = async (
	pi: Harness,
	conversation: Conversation,
): Promise<number | undefined> => {
	const seed = await submissionOf(pi, SEEDED_HISTORY_REQUEST)
	if (seed?.type !== "write" || seed.entry === undefined) {
		return undefined
	}
	const data = (await entryById(conversation, seed.entry))?.data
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
				// An empty reset is context. Returning null would restore the published turns.
				return messages.length === 0 && view.head === undefined
					? null
					: newestTurnsWithin(messages, limit)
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
				const agent = await conversation.agent(BACKGROUND_CONTEXT)
				if (agent.model === undefined) {
					return undefined
				}
				if ((await pi.commit(runUnderWay, BACKGROUND_CONTEXT)) !== undefined) {
					return "running" as const
				}
				await finalizeNewestTurn(pi, restoredLimit)
				const model = backend.model?.(agent.model.provider, agent.model.modelId)
				if (model !== undefined) {
					const keepRecentTokens = await keptTailTokens(pi, model.contextWindow)
					await conversation.configure(
						{ compaction: { ...agent.compaction, keepRecentTokens } },
						BACKGROUND_CONTEXT,
					)
				}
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
			const failure =
				outcome.status === "failed" && change._tag === "Compact" && change.explains === true
					? storedSummaryFailure(outcome.error.message)
					: undefined
			if (failure !== undefined) {
				return {
					_tag: "SummaryFailed" as const,
					message: summaryFailureText(failure, "compact"),
					repeatable: isRepeatableSummaryFailure(failure),
				}
			}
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

/**
 * Starts the conversation from `messages`, the context another one had through `turn`. Does nothing once done. The
 * messages start the context, because version 0.0.9 and main at 19e0a2143e could stop with a part of them written.
 */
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
