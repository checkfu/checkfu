import type { SessionId } from "@checkfu/domain/Session"
import type { ChannelAddress } from "@checkfu/integrations/channel-messages"
import type * as Callback from "alchemy/Callback"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import type { ObjectStorage } from "alchemy/Workers/ObjectHost"
import * as Clock from "effect/Clock"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type { ChannelSendOutcome } from "./InboundChannelVault.ts"
import { reschedule } from "./Reschedule.ts"

export interface ReplyJob {
	readonly session: SessionId
	readonly thread: string
	readonly turn: number
	readonly receivedAt: number
	/** Earlier releases wrote what a finished one ended as; it reads as `done`, since it is neither of the others. */
	readonly state: "pending" | "sending" | "done"
	readonly address?: ChannelAddress
	/** The part of a long reply to send next. */
	readonly part?: number
	/** How many times the vendor has put that part off. */
	readonly attempts?: number
	/** The inbound message that started the turn. */
	readonly messageId?: string
	/** The tool calls the conversation was asked about, or is to be by one of `requests`. */
	readonly asked?: ReadonlyArray<string>
	/** The approval requests that are not sent yet, in order. */
	readonly requests?: ReadonlyArray<ApprovalRequest>
	/** The earlier reply of the conversation that is still being sent, which this one waits for. */
	readonly behind?: string
	/** When a press last let the turn go on, so its end is looked for quickly again. */
	readonly resumedAt?: number
	/** A text for a message that no turn answers, sent once every reply of the session's turns was. */
	readonly notice?: { readonly message: string; readonly text: string }
}

/** The turn of a notice: it comes after every turn a session has. */
const NOTICE_TURN = Number.MAX_SAFE_INTEGER

/**
 * A message the channel sent into a turn, with what a reply to it needs. It is kept under the turn it is in,
 * for two days: a turn answers the chat only for a message of the chat that is still in it.
 */
interface SentMessage {
	/** Its place in the session's events, which a move to another turn does not change. */
	readonly seq: number
	readonly receivedAt: number
	readonly address?: ChannelAddress
	readonly messageId?: string
}
const sentPrefix = (session: SessionId, turn: number) => `sent:${session}:${turn}:`

/** A message its session took: the wait for its turn's reply, and the message to keep under that turn. */
export interface Admitted {
	readonly wait: ReplyJob
	readonly id: string
	readonly sent: SentMessage
}

/** A message that asks a person to approve calls, until the vendor has taken it. */
export interface ApprovalRequest {
	/** The one call its buttons answer, or every call a text names. */
	readonly calls: ReadonlyArray<string>
	/** The token of its buttons, the same in every try, so those of a try that did arrive work too. */
	readonly token?: string
	/** The vendor refused its buttons, so it goes as text. */
	readonly text?: true
	/** How many times the vendor has put it off. */
	readonly attempts: number
	/** When to send it next. */
	readonly at: number
	/** Set during the send, whose receipt can be lost. */
	readonly sending?: true
}

/** How long a turn may take, waits for approval included, before its reply is dropped. */
export const REPLY_MS = 24 * 60 * 60 * 1000
const QUICK_REPLY_MS = 10 * 60 * 1000
const MAX_REPLY_POLL_MS = 5 * 60 * 1000
/** How long until a running turn is looked at again: 2 seconds at first, then 30 seconds growing to 5 minutes. */
const replyPollMs = (waitedMs: number) =>
	waitedMs < QUICK_REPLY_MS ? 2000 : Math.min(MAX_REPLY_POLL_MS, Math.round(waitedMs / 20))
/** Why a reply was not sent, or what it says instead of an answer, as the webhook event names it. */
export type ReplyFailure =
	| "reply_refused"
	| "reply_throttled"
	| "reply_unavailable"
	| "reply_unconfirmed"
	| "credential_unavailable"
	| "message_expired"
	| "turn_failed"
const REPLY_FAILURES = {
	refused: "reply_refused",
	throttled: "reply_throttled",
	unavailable: "reply_unavailable",
	uncertain: "reply_unconfirmed",
	credential: "credential_unavailable",
} as const satisfies Record<Exclude<ChannelSendOutcome["status"], "sent">, ReplyFailure>
const MAX_ASKED = 64
const MAX_PROMPTS = 5
/** With the doubling waits, about 18 minutes. */
const MAX_REPLY_ATTEMPTS = 10
const PROMPT_REPLY_ATTEMPTS = 5
const REPLY_BACKOFF_MS = 2000
const MAX_REPLY_BACKOFF_MS = 5 * 60_000
/**
 * The wait before a part the vendor put off is sent again. The vendor's own wait replaces a doubling
 * one at first, and later only lengthens it, so short ones do not use up every try in an outage.
 */
const replyWaitMs = (attempts: number, asked: number | undefined) => {
	const doubling = Math.min(MAX_REPLY_BACKOFF_MS, REPLY_BACKOFF_MS * 2 ** attempts)
	return attempts < PROMPT_REPLY_ATTEMPTS ? (asked ?? doubling) : Math.max(asked ?? 0, doubling)
}
/**
 * When to try again what the vendor put off after `attempts` tries; undefined when the tries, or the time
 * since the message, are used up.
 */
const nextTry = Effect.fnUntraced(function* (
	receivedAt: number,
	attempts: number,
	asked: number | undefined,
) {
	const wait = replyWaitMs(attempts, asked)
	const at = (yield* Clock.currentTimeMillis) + wait
	return attempts < MAX_REPLY_ATTEMPTS && at < receivedAt + REPLY_MS ? { at, wait } : undefined
})
const replyKey = (session: SessionId, turn: number | "") => `reply:${session}:${turn}`

/** The calls of a turn that wait for a person, and how its chat is asked about them. */
interface Approvals {
	readonly waiting: ReadonlySet<string>
	/** Whether each call is asked about with buttons of its own; one text names them all otherwise. */
	readonly buttons: boolean
	/** Stores what a press of the call's buttons answers, and gives the token they carry. */
	readonly prompt: (call: string) => Effect.Effect<string, Callback.CallbackError, RuntimeContext>
	readonly forget: (token: string) => Effect.Effect<void>
	/** Sends the buttons of the request's token, or a text when it has none. */
	readonly send: (request: ApprovalRequest, callId: string) => Effect.Effect<ChannelSendOutcome>
}

/** The chat a reply goes to, once its channel can send there. */
interface OpenChat {
	readonly approvals: (job: ReplyJob) => Effect.Effect<Approvals>
	readonly typing: (job: ReplyJob, callId: string) => Effect.Effect<void>
	/** Whether the reply can still be sent after it waited for an earlier one. */
	readonly mayWait: (job: ReplyJob) => boolean
	/** The messages a text goes as. The last one says so when a rest is missing, which `cut` says of the text itself. */
	readonly split: (text: string, cut: boolean) => Effect.Effect<ReadonlyArray<string>>
	readonly send: (
		job: ReplyJob,
		part: number,
		piece: string,
		callId: string,
	) => Effect.Effect<ChannelSendOutcome>
}

export interface ReplyChat {
	/**
	 * Logs a failure together with `ended`, which stores that it is over, so a stop leaves both or neither.
	 * Queues its webhook event with them, whose ID comes from `at` and the reason.
	 */
	readonly report: (
		job: ReplyJob,
		at: string,
		reason: ReplyFailure,
		ended: Effect.Effect<unknown>,
	) => Effect.Effect<void>
	/** Logs an answer together with `ended`. */
	readonly replied: (job: ReplyJob, ended: Effect.Effect<unknown>) => Effect.Effect<void>
	/** `closed` takes no reply any more, `ended` lost its credential, `unavailable` is asked again later. */
	readonly open: (now: number) => Effect.Effect<OpenChat | "closed" | "ended" | "unavailable">
}

type TurnReply =
	| {
			readonly type: "reply"
			readonly text: string
			readonly failed: boolean
			/** The text is the start of a longer answer. */
			readonly cut?: boolean
			/** The session ended in this turn, so no later turn runs. */
			readonly sessionEnded?: boolean
	  }
	| { readonly type: "requires_action" | "silent" }

/**
 * The replies a channel owes: what is sent when, how often and in which order. It alone writes the `reply:`
 * and `sent:` rows, and its caller runs one call at a time.
 */
export const makeChannelReplies = (given: {
	readonly storage: Pick<ObjectStorage, "get" | "list" | "delete" | "transaction"> & {
		readonly put: <T>(key: string, value: T) => Effect.Effect<void>
	}
	/** Runs `run` with its key. */
	readonly reply: Callback.Callback<string>
	/** Deletes the row with its key. */
	readonly forget: Callback.Callback<string>
	readonly turnReply: (session: SessionId, turn: number) => Effect.Effect<TurnReply | undefined>
	/** The turn each of these messages is in now, by its place in the session's events. */
	readonly messageTurns: (
		session: SessionId,
		seqs: ReadonlyArray<number>,
	) => Effect.Effect<ReadonlyMap<number, number>>
	/** Undefined once the channel is gone. */
	readonly chat: Effect.Effect<ReplyChat | undefined>
}) => {
	const { storage, reply, forget, turnReply, messageTurns } = given

	/**
	 * Asks in the chat for approval of the turn's waiting calls. A request the vendor puts off is sent again
	 * like a reply, while a call it asks about still waits. Returns when the next one is due.
	 */
	const askInChat = Effect.fnUntraced(function* (
		chat: ReplyChat,
		open: OpenChat,
		job: ReplyJob,
		key: string,
	) {
		const approvals = yield* open.approvals(job)
		const { waiting, buttons } = approvals
		const known = job.asked ?? []
		const fresh = [...waiting].filter((id) => !known.includes(id))
		const told = buttons ? fresh.slice(0, MAX_PROMPTS) : fresh
		const asked = [...known, ...told].slice(-MAX_ASKED)
		const groups = buttons ? told.map((id) => [id]) : [told]
		let requests: ReadonlyArray<ApprovalRequest> = [
			...(job.requests ?? []),
			...groups.map((calls) => ({ calls, attempts: 0, at: 0 })),
		].filter(({ calls }) => calls.some((id) => waiting.has(id)))
		const keep = (next: typeof requests) =>
			Effect.suspend(() => {
				requests = next
				return storage.put(key, { ...job, asked, requests } satisfies ReplyJob)
			})
		for (;;) {
			const [request, ...others] = requests
			const now = yield* Clock.currentTimeMillis
			if (request === undefined || request.at > now) {
				return request?.at
			}
			const [first = ""] = request.calls
			const call = request.calls.find((id) => waiting.has(id))
			const report = (status: keyof typeof REPLY_FAILURES) =>
				chat.report(job, `${key}:approval:${first}`, REPLY_FAILURES[status], keep(others))
			if (request.sending) {
				// The channel stopped during this send. It may have arrived, so it is not repeated.
				yield* report("uncertain")
				continue
			}
			let token = request.token
			if (buttons && call !== undefined && request.text !== true) {
				token ??= yield* approvals.prompt(call)
			}
			const { token: _, ...plain } = request
			const current = token === undefined ? plain : { ...plain, token }
			yield* keep([{ ...current, sending: true }, ...others])
			const callId = `${key}:approval:${first}:${request.attempts}`
			const outcome = yield* approvals.send(current, callId)
			if (token !== undefined && outcome.status === "refused") {
				// An earlier try that failed may have shown its buttons, so they still work.
				if (request.attempts === 0) {
					yield* approvals.forget(token)
				}
				yield* keep([{ calls: request.calls, text: true, attempts: 0, at: now }, ...others])
				continue
			}
			if (outcome.status === "throttled" || outcome.status === "unavailable") {
				const next = yield* nextTry(job.receivedAt, request.attempts, outcome.retryAfterMs)
				if (next !== undefined) {
					yield* keep([{ ...current, attempts: request.attempts + 1, at: next.at }, ...others])
					return next.at
				}
			}
			yield* outcome.status === "sent" ? keep(others) : report(outcome.status)
		}
	})

	// Stores what is owed under a key, unless something is.
	const store = Effect.fnUntraced(function* (key: string, wait: ReplyJob) {
		if ((yield* storage.get<ReplyJob>(key)) === undefined) {
			yield* storage.put(key, wait)
			yield* reply.schedule(key, { after: "1 second", payload: key })
			yield* forget.schedule(key, { after: "2 days", payload: key })
		}
	})
	const awaitReply = (wait: ReplyJob) => store(replyKey(wait.session, wait.turn), wait)

	const keepSent = Effect.fnUntraced(function* ({ wait, id, sent }: Admitted) {
		const key = `${sentPrefix(wait.session, wait.turn)}${id}`
		yield* storage.put(key, sent)
		yield* forget.schedule(key, { after: "2 days", payload: key })
	})

	/** Stores a taken message and the wait for its reply, also inside the caller's transaction. */
	const owe = (taken: Admitted) => Effect.andThen(awaitReply(taken.wait), keepSent(taken))

	// A message the turn ended without reading was moved to a later turn, and one that a person steered to the
	// running turn. The turn it is in now answers it, and is followed in the same way. A turn that no message of
	// the chat is in any more owes the chat nothing, so its wait ends here. Returns whether the wait goes on; one
	// without messages, as an earlier release leaves it, does. The last turn of a session that ended also answers
	// a message it handed on, since no turn after it runs.
	const followMoved = Effect.fnUntraced(function* (job: ReplyJob, sessionEnded: boolean) {
		const prefix = sentPrefix(job.session, job.turn)
		const sent = yield* storage.list<SentMessage>({ prefix })
		if (sent.size === 0) {
			return true
		}
		const turns = yield* messageTurns(
			job.session,
			[...sent.values()].map(({ seq }) => seq),
		)
		const left = [...sent].filter(([, { seq }]) => {
			const turn = turns.get(seq) ?? 0
			return sessionEnded ? turn < job.turn : turn !== job.turn
		})
		const holds = left.length < sent.size
		if (left.length === 0) {
			return holds
		}
		yield* storage.transaction(
			Effect.gen(function* () {
				for (const [key, message] of left) {
					const { seq, ...from } = message
					const turn = turns.get(seq)
					// A message that was dropped is in turn 0.
					if (turn !== undefined && turn > 0) {
						const { session, thread } = job
						yield* owe({
							wait: { session, thread, turn, state: "pending", ...from },
							id: key.slice(prefix.length),
							sent: message,
						})
					}
					yield* storage.delete(key)
				}
				if (!holds) {
					yield* storage.delete(replyKey(job.session, job.turn))
				}
			}),
		)
		return holds
	})

	// A wait that is over follows nothing, so a message sent into its turn waits where it is now.
	const placed = Effect.fnUntraced(function* (taken: Admitted) {
		const { wait, sent } = taken
		const waiting = yield* storage.get<ReplyJob>(replyKey(wait.session, wait.turn))
		if (waiting === undefined || waiting.state === "pending") {
			return taken
		}
		const turn = (yield* messageTurns(wait.session, [sent.seq])).get(sent.seq)
		return turn === undefined || turn <= wait.turn ? taken : { ...taken, wait: { ...wait, turn } }
	})

	/**
	 * The key of an earlier reply that is ready but not sent, so a conversation reads in order. Replies run one
	 * at a time, so one found in the middle of a send was cut off there. It is never sent again.
	 */
	const replyAhead = Effect.fnUntraced(function* (job: ReplyJob) {
		if (job.behind !== undefined) {
			const known = yield* storage.get<ReplyJob>(job.behind)
			if (known?.state === "pending") {
				return job.behind
			}
		}
		const waits = yield* storage.list<ReplyJob>({ prefix: replyKey(job.session, "") })
		for (const [key, wait] of waits) {
			if (
				wait.thread === job.thread &&
				wait.turn < job.turn &&
				wait.state === "pending" &&
				(yield* turnReply(job.session, wait.turn))?.type === "reply"
			) {
				return key
			}
		}
		return undefined
	})

	/** Keeps the row of a reply that is over, so a later message of its turn does not send the answer again. */
	const finish = (key: string, { part: _, attempts: __, ...job }: ReplyJob) =>
		storage.put(key, { ...job, state: "done" } satisfies ReplyJob)

	const runReply = Effect.fnUntraced(function* (key: string) {
		const job = yield* storage.get<ReplyJob>(key)
		if (job === undefined || (job.state !== "pending" && job.state !== "sending")) {
			return
		}
		const chat = yield* given.chat
		if (chat === undefined) {
			yield* storage.delete(key)
			return
		}
		if (job.state === "sending") {
			// The channel stopped during this send. It may have arrived, so it is not repeated.
			yield* chat.report(job, key, REPLY_FAILURES.uncertain, finish(key, job))
			return
		}
		const now = yield* Clock.currentTimeMillis
		if (now - job.receivedAt >= REPLY_MS) {
			yield* chat.report(job, key, "message_expired", storage.delete(key))
			return
		}
		const waited = now - (job.resumedAt ?? job.receivedAt)
		const later = Duration.millis(replyPollMs(waited))
		const open = yield* chat.open(now)
		if (open === "closed") {
			yield* storage.delete(key)
			return
		}
		if (open === "ended") {
			yield* chat.report(job, key, "credential_unavailable", storage.delete(key))
			return
		}
		if (open === "unavailable") {
			yield* reschedule(reply, key, key, later)
			return
		}
		const turn: TurnReply | undefined =
			job.notice === undefined
				? yield* turnReply(job.session, job.turn)
				: { type: "reply", text: job.notice.text, failed: false }
		const sessionEnded = turn?.type === "reply" && turn.sessionEnded === true
		if (turn !== undefined && !(yield* followMoved(job, sessionEnded))) {
			return
		}
		if (turn?.type === "requires_action") {
			const due = yield* askInChat(chat, open, job, key)
			const wait =
				due === undefined ? undefined : Duration.millis(due - (yield* Clock.currentTimeMillis))
			yield* reschedule(reply, key, key, wait === undefined ? later : Duration.min(later, wait))
			return
		}
		if (turn?.type === "silent") {
			yield* storage.delete(key)
			return
		}
		if (turn?.type !== "reply") {
			// While it is polled every two seconds, an indication every other poll keeps it showing.
			const polls = (yield* reply.getStatus(key))?.progress ?? 0
			if (waited < QUICK_REPLY_MS && polls % 2 === 0) {
				yield* open
					.typing(job, `${key}:typing:${polls}`)
					.pipe(Effect.catchDefect(() => Effect.void))
			}
			yield* reschedule(reply, key, key, later)
			return
		}
		const { text } = turn
		const behind = open.mayWait(job) ? yield* replyAhead(job) : undefined
		if (behind !== undefined) {
			if (behind !== job.behind) {
				yield* storage.put(key, { ...job, behind } satisfies ReplyJob)
			}
			yield* reschedule(reply, key, key, later)
			return
		}
		const parts = yield* open.split(text, turn.cut === true)
		let attempts = job.attempts ?? 0
		for (let part = job.part ?? 0; part < parts.length; part++) {
			// Keep this durable fence before an external POST whose receipt can be lost.
			yield* storage.put(key, { ...job, part, attempts, state: "sending" } satisfies ReplyJob)
			const piece = parts[part] ?? ""
			const callId = `${key}:${part}:${attempts}`
			const outcome = yield* open.send(job, part, piece, callId)
			if (outcome.status === "sent") {
				attempts = 0
				continue
			}
			if (outcome.status === "throttled" || outcome.status === "unavailable") {
				const next = yield* nextTry(job.receivedAt, attempts, outcome.retryAfterMs)
				if (next !== undefined) {
					yield* storage.put(key, {
						...job,
						part,
						attempts: attempts + 1,
						state: "pending",
					} satisfies ReplyJob)
					yield* reschedule(reply, key, key, Duration.millis(next.wait))
					return
				}
			}
			yield* chat.report(job, key, REPLY_FAILURES[outcome.status], finish(key, job))
			return
		}
		if (job.notice !== undefined) {
			// The log has the message as failed already.
			yield* finish(key, job)
		} else if (turn.failed) {
			yield* chat.report(job, key, "turn_failed", finish(key, job))
		} else {
			yield* chat.replied(job, finish(key, job))
		}
	})

	return {
		placed,
		owe,
		/** Stores a notice to whoever wrote a message, one for each message. */
		notify: (
			notice: NonNullable<ReplyJob["notice"]>,
			to: Pick<ReplyJob, "session" | "thread" | "receivedAt" | "address" | "messageId">,
		) =>
			store(`${replyKey(to.session, "")}notice:${notice.message}`, {
				...to,
				turn: NOTICE_TURN,
				state: "pending",
				notice,
			}),
		/** Looks for a turn's end soon, after a person let it go on. */
		resume: Effect.fnUntraced(function* (session: SessionId, turn: number) {
			const waiting = replyKey(session, turn)
			const waitingJob = yield* storage.get<ReplyJob>(waiting)
			if (waitingJob !== undefined) {
				yield* storage.put(waiting, {
					...waitingJob,
					resumedAt: yield* Clock.currentTimeMillis,
				} satisfies ReplyJob)
				yield* reschedule(reply, waiting, waiting)
			}
		}),
		run: runReply,
	}
}
