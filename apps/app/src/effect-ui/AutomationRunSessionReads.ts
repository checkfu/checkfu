import { pageCursor } from "../page-cursor.ts"
import { sessionsEventsList, sessionsRunsList } from "@checkfu/sdk/fetch"
import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { Command, Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { runSessionStopIssue } from "../automation-run-label.ts"
import { budgetStopDescription } from "../budget-stop.ts"
import { captureTurnOf } from "../session-capture.ts"
import { CollectionError, collectionError } from "./Collection.ts"
import { SessionKey } from "./SessionCache.ts"
import type { EventPage } from "./SessionData.ts"

const RunSessionStatus = Schema.Literals([
	"starting",
	"running",
	"waiting",
	"idle",
	"terminated",
	"archived",
])
export const RunSessionActivity = Schema.Struct({
	seq: Schema.Int,
	status: RunSessionStatus,
	captureTurn: Schema.Int,
	review: Schema.optionalKey(Schema.String),
	issue: Schema.optionalKey(Schema.Struct({ turn: Schema.Int, reason: Schema.String })),
})
export const runSessionActivityOf = (
	event: JsonSessionEvent | undefined,
): typeof RunSessionActivity.Type | undefined => {
	switch (event?.type) {
		case "session.status_running":
			return { seq: event.seq, status: "running", captureTurn: 0 }
		case "session.status_idle": {
			const reason = event.stop_reason.type
			const review =
				event.stop_reason.type === "requires_action" ? event.stop_reason.event_ids[0] : undefined
			const issue =
				event.stop_details?.type === "refusal"
					? runSessionStopIssue.refusal
					: runSessionStopIssue[reason]
			return {
				seq: event.seq,
				status: reason === "requires_action" ? "waiting" : "idle",
				captureTurn: captureTurnOf(event) ?? 0,
				...(review === undefined ? {} : { review }),
				...(issue === null ? {} : { issue: { turn: event.turn, reason: issue } }),
			}
		}
		case "session.status_terminated":
			return { seq: event.seq, status: "terminated", captureTurn: 0 }
		case "session.archived":
			return { seq: event.seq, status: "archived", captureTurn: 0 }
		default:
			return undefined
	}
}

export class ReadRunSessionStatus extends Query.Service<ReadRunSessionStatus>()(
	"dashboard/ReadRunSessionStatus",
	{
		args: SessionKey,
		success: RunSessionActivity,
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: async (signal): Promise<typeof RunSessionActivity.Type> => {
				const {
					data: [event],
				} = await apiRequest(sessionsEventsList, {
					path: { session_id: sessionId },
					query: {
						limit: 1,
						order: "desc",
						types: [
							"session.status_running",
							"session.status_idle",
							"session.status_terminated",
							"session.archived",
						],
					},
					signal,
				})
				return runSessionActivityOf(event) ?? { seq: 0, status: "starting", captureTurn: 0 }
			},
			catch: collectionError,
		}),
	)
}

/** Why the first turn of a run's session failed or was stopped, in the words of the session's own page. */
export class ReadFirstTurnError extends Query.Service<ReadFirstTurnError>()(
	"dashboard/ReadFirstTurnError",
	{
		args: SessionKey,
		success: Schema.NullOr(
			Schema.Struct({
				type: Schema.String,
				message: Schema.String,
				/** The workflow run's own budget stopped it, which only its automation can raise. */
				runBudget: Schema.optionalKey(Schema.Literal(true)),
			}),
		),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const {
					data: [first],
				} = await apiRequest(sessionsRunsList, {
					path: { session_id: sessionId },
					query: { limit: 1, order: "asc" },
					signal,
				})
				const stop = first?.budget_stop
				return stop === undefined
					? (first?.error ?? null)
					: {
							type: first?.stop_reason?.type ?? "budget_reached",
							message: budgetStopDescription(stop),
							...(stop.limit === "automation_run" ? { runBudget: true as const } : {}),
						}
			},
			catch: collectionError,
		}),
	)
}

const hasUnconfirmedOutcome = async (
	sessionId: string,
	settled: { readonly seq: number; readonly turn: number },
	signal: AbortSignal,
): Promise<boolean> => {
	let page: string | null = String(settled.seq)
	const advance = pageCursor(page)
	do {
		const result: typeof EventPage.Type = await apiRequest(sessionsEventsList, {
			path: { session_id: sessionId },
			query: {
				page,
				order: "desc",
				types: ["session.status_idle", "agent.mcp_tool_result", "agent.tool_result"],
			},
			signal,
		})
		for (const event of result.data) {
			if (event.seq >= settled.seq) {
				continue
			}
			if (event.type === "session.status_idle") {
				if (event.turn < settled.turn) {
					return false
				}
			} else if (
				(event.type === "agent.mcp_tool_result" || event.type === "agent.tool_result") &&
				event.unconfirmed === true
			) {
				return true
			}
		}
		page = advance(result.next_page)
	} while (page !== null)
	return false
}

const ToolOutcomeKey = { ...SessionKey, seq: Schema.Int, turn: Schema.Int }

export class ReadRunToolOutcome extends Query.Service<ReadRunToolOutcome>()(
	"dashboard/ReadRunToolOutcome",
	{
		args: ToolOutcomeKey,
		success: Schema.Boolean,
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer((args) =>
		Effect.tryPromise({
			try: (signal) => hasUnconfirmedOutcome(args.sessionId, args, signal),
			catch: collectionError,
		}),
	)
}

export class ReloadRunToolOutcome extends Command.Service<ReloadRunToolOutcome>()(
	"dashboard/ReloadRunToolOutcome",
	{
		args: ToolOutcomeKey,
		invalidates: (args) => [ReadRunToolOutcome.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
