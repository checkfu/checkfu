import { resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { isObjectUpdating } from "../Placement.ts"
import type { SessionClientService } from "./SessionClient.ts"
import type { SessionObjectShape } from "./SessionDoDef.ts"
import type { ModelAdmission } from "./SessionState.ts"
import type { SessionSnapshot } from "./SessionStore.ts"
import type { SubagentSpendCheck, SubagentSpendReport } from "./SubagentSpendStore.ts"

/** The metadata key naming the session whose turn started a subagent session. Only Checkfu writes it. */
export const SUBAGENT_PARENT_KEY = "parent_session_id"

/** The session that started this one as a subagent. A fork names its parent too, but not in its metadata. */
export const subagentParentOf = ({ meta, details }: SessionSnapshot): string | undefined =>
	meta.parentSessionId !== null &&
	resourceMetadataFields(details.metadata_json).metadata[SUBAGENT_PARENT_KEY] ===
		meta.parentSessionId
		? meta.parentSessionId
		: undefined

type SessionStub = ReturnType<SessionClientService["forSession"]>

const askedAgain = { times: 2, schedule: Schedule.spaced("100 millis") } as const

const settledSpend = (child: SessionStub): Effect.Effect<number> =>
	child.getSettledSpend().pipe(
		// A session object still on v0.0.9 has only the whole snapshot to read it from.
		Effect.catchDefect((defect) =>
			isObjectUpdating(defect)
				? Effect.map(child.getSnapshot(), (snapshot) => snapshot?.state.spend.settledMicroUsd ?? 0)
				: Effect.die(defect),
		),
	)

/** Reads from the subagents what they never reported. One out of reach keeps what it holds. */
const readSubagents = (
	sessions: SessionClientService,
	parent: SessionStub,
	{ unread, held }: SubagentSpendCheck,
): Effect.Effect<void> => {
	const reports: ReadonlyArray<Effect.Effect<SubagentSpendReport | null>> = [
		...unread.map((session_id) =>
			Effect.map(settledSpend(sessions.forSession(session_id)), (settled_micro_usd) => ({
				session_id,
				settled_micro_usd,
			})),
		),
		...held.map(({ session_id, request_id }) =>
			Effect.map(sessions.forSession(session_id).getModelRequest(request_id), (request) =>
				request?.status === "started"
					? null
					: {
							session_id,
							request_id,
							cost_micro_usd: request?.cost_micro_usd ?? 0,
							priced: request?.priced ?? true,
						},
			),
		),
	]
	return Effect.forEach(
		reports,
		(report) =>
			report.pipe(
				Effect.flatMap((found) =>
					found === null ? Effect.void : parent.recordSubagentSpend(found),
				),
				Effect.catchDefect((defect) =>
					Effect.andThen(
						Effect.logWarning("Subagent spend could not be read", { defect }),
						Effect.fail("unreachable" as const),
					),
				),
				Effect.retry(askedAgain),
				Effect.ignore,
			),
		{ concurrency: 8, discard: true },
	)
}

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
		yield* readSubagents(sessions, holder, first.check)
		const second = yield* ask(true)
		return "check" in second
			? { allowed: false as const, reason: "budget_unavailable" as const }
			: second
	})

/**
 * Asks the session that started a subagent whether its limits leave room for the subagent's next request, and holds
 * the most it may cost. Only a parent whose object still runs v0.0.9, which cannot answer, lets the request go.
 */
export const admitWithParent = (
	sessions: SessionClientService,
	parentId: string,
	input: Omit<Parameters<SessionObjectShape["admitSubagentRequest"]>[0], "checked">,
): Effect.Effect<ModelAdmission> => {
	const parent = sessions.forSession(parentId)
	return admitUnderLimits(sessions, parent, (checked) =>
		parent.admitSubagentRequest({ ...input, checked }),
	).pipe(
		Effect.catchDefect((defect) =>
			isObjectUpdating(defect)
				? Effect.succeed({ allowed: true as const })
				: Effect.fail("unreachable" as const),
		),
		Effect.retry(askedAgain),
		Effect.orElseSucceed(() => ({
			allowed: false as const,
			reason: "budget_unavailable" as const,
		})),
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
