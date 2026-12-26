import { isContextChangeRequest } from "@checkfu/pi/session-protocol"
import { resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import * as Effect from "effect/Effect"
import { isObjectUpdating } from "../Placement.ts"
import type { SessionClientService } from "./SessionClient.ts"
import type { SessionObjectShape } from "./SessionDoDef.ts"
import type { ModelAdmission } from "./SessionState.ts"
import type { SessionSnapshot } from "./SessionStore.ts"
import type { SubagentSpendCheck, SubagentSpendReport } from "./SubagentSpendStore.ts"

/** The metadata key naming the session whose turn started a subagent session. Only Checkfu writes it. */
export const SUBAGENT_PARENT_KEY = "parent_session_id"

/** Starts the ID of the message that starts a subagent. */
export const SUBAGENT_TASK_PREFIX = "subagent_task_"
/** Starts the ID of each later message from its parent. */
export const SUBAGENT_MESSAGE_PREFIX = "subagent_message_"

/** The session that started this one as a subagent. A fork names its parent too, but not in its metadata. */
export const subagentParentOf = ({ meta, details }: SessionSnapshot): string | undefined =>
	meta.parentSessionId !== null &&
	resourceMetadataFields(details.metadata_json).metadata[SUBAGENT_PARENT_KEY] ===
		meta.parentSessionId
		? meta.parentSessionId
		: undefined

/** The turn in which the parent sent this message, when it is one a parent sent. */
export const parentTurnOfSubagentMessage = (eventId: string): number | undefined => {
	const turn = /^subagent_message_(\d+)_/u.exec(eventId)?.[1]
	return turn === undefined ? undefined : Number(turn)
}

/**
 * The turn that decides whether an Automation run that has ended still counts a session's turn: the parent's, when its
 * message started a subagent's turn. A context change, named by a null turn, is no first turn.
 */
export const runBudgetTurn = (
	turn: number | null,
	opener: string | null,
	parentTurn: number | null,
): number => {
	if (turn === null) {
		return 2
	}
	return opener?.startsWith(SUBAGENT_TASK_PREFIX) === true
		? (parentTurn ?? 1)
		: ((opener === null ? undefined : parentTurnOfSubagentMessage(opener)) ?? turn)
}

type SessionStub = ReturnType<SessionClientService["forSession"]>

/** Whether a message of the parent started the turn a subagent's request belongs to. A person can start one too. */
export const startedByParent = (
	subagent: SessionStub,
	request: { readonly request_id: string; readonly turn: number },
): Effect.Effect<boolean> =>
	isContextChangeRequest(request.request_id)
		? Effect.succeed(false)
		: Effect.map(
				subagent.getTurnOpener(request.turn),
				(opener) =>
					opener !== null &&
					(opener.startsWith(SUBAGENT_TASK_PREFIX) || opener.startsWith(SUBAGENT_MESSAGE_PREFIX)),
			)

/** What a subagent settled without telling its parent: fixed once its object runs the code that reports. */
const readUnreported = (
	session_id: string,
	child: SessionStub,
): Effect.Effect<SubagentSpendReport> => {
	const report = (final: boolean) => (micro_usd: number) => ({
		type: "unreported" as const,
		session_id,
		micro_usd,
		final,
	})
	return child.getUnreportedSpend().pipe(
		Effect.map(report(true)),
		// The object's code lags. v0.0.9 has only the whole snapshot to read the amount from.
		Effect.catchDefect((defect) =>
			isObjectUpdating(defect)
				? Effect.map(child.getSnapshot(), (snapshot) =>
						report(false)(snapshot?.state.spend.settledMicroUsd ?? 0),
					)
				: Effect.die(defect),
		),
	)
}

const readHeld = (
	{ session_id, request_id }: SubagentSpendCheck["held"][number],
	child: SessionStub,
): Effect.Effect<SubagentSpendReport | null> =>
	Effect.map(child.getModelRequest(request_id), (request) =>
		request === null
			? { type: "released" as const, session_id, request_id }
			: request.status === "started"
				? null
				: {
						type: "settled" as const,
						session_id,
						request_id,
						cost_micro_usd: request.priced ? request.cost_micro_usd : null,
					},
	)

/** Asks a session whether a request fits its limits, once more after it read from its subagents what it lacked. */
export const admitUnderLimits = (
	sessions: SessionClientService,
	holder: SessionStub,
	ask: (checked: boolean) => Effect.Effect<ModelAdmission | { readonly check: SubagentSpendCheck }>,
): Effect.Effect<ModelAdmission> =>
	Effect.gen(function* () {
		const first = yield* ask(false)
		if (!("check" in first)) {
			return first
		}
		const { unread, held } = first.check
		yield* Effect.forEach(
			[
				...unread.map((id) => readUnreported(id, sessions.forSession(id))),
				...held.map((request) => readHeld(request, sessions.forSession(request.session_id))),
			],
			Effect.flatMap((report) =>
				report === null ? Effect.void : holder.recordSubagentSpend(report),
			),
			{ concurrency: 8, discard: true },
		)
		const second = yield* ask(true)
		return "check" in second
			? yield* Effect.die(new Error("A checked model request was not decided."))
			: second
	})

/**
 * Asks the session that started a subagent whether its limits leave room for the subagent's next request, and holds
 * the most it is expected to cost. A parent object whose code lacks the call lets the request go. Any other failure
 * is the harness's to retry: nothing was sent.
 */
export const admitWithParent = (
	sessions: SessionClientService,
	parentId: string,
	input: Omit<Parameters<SessionObjectShape["admitSubagentRequest"]>[0], "checked">,
): Effect.Effect<ModelAdmission> => {
	const parent = sessions.forSession(parentId)
	return admitUnderLimits(sessions, parent, (checked) =>
		parent
			.admitSubagentRequest({ ...input, checked })
			.pipe(
				Effect.catchDefect((defect) =>
					isObjectUpdating(defect)
						? Effect.succeed({ allowed: true as const })
						: Effect.die(defect),
				),
			),
	)
}

/** Tells the parent what a subagent's request cost. The outbox tells it again with the request's debit. */
export const reportToParent = (
	sessions: SessionClientService,
	parentId: string,
	report: SubagentSpendReport,
): Effect.Effect<void> =>
	sessions
		.forSession(parentId)
		.recordSubagentSpend(report)
		.pipe(
			Effect.catchDefect((defect) =>
				isObjectUpdating(defect)
					? Effect.void
					: Effect.logWarning("Subagent spend not reported", { defect }),
			),
		)
