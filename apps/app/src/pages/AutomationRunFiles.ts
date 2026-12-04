import { Component, Query } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { LatestOutputs, SessionKey, SessionOutputsChanged } from "../effect-ui/SessionData.ts"
import type { JsonSessionOutputs } from "../session-details-api.ts"
import { SessionOutput } from "./SessionOutput.ts"

class ReadRunOutputs extends Query.Service<ReadRunOutputs>()("dashboard/ReadRunOutputs", {
	args: SessionKey,
	success: LatestOutputs,
	error: CollectionError,
	staleTime: 0,
	tags: [SessionOutputsChanged],
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: async (signal): Promise<JsonSessionOutputs> => {
				const {
					data: [capture],
				} = await apiRequest("sessions.outputs.history", {
					path: { session_id: sessionId },
					query: { order: "asc", limit: 1 },
					signal,
				})
				return capture?.turn === 1
					? { ...capture, type: "session_outputs" }
					: {
							type: "session_outputs",
							session_id: sessionId,
							turn: 0,
							status: "none",
							reason: null,
							files: [],
							skipped: [],
							recorded_at: null,
						}
			},
			catch: collectionError,
		}),
	)
}

export const AutomationRunFiles = Html.component({
	name: "AutomationRunFiles",
	props: Schema.Struct({ ...SessionKey, expectCapture: Schema.Boolean }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
	queries: {
		output: {
			query: ReadRunOutputs,
			args: ({ props: { sessionId } }) => ({ sessionId }),
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => null,
		update: {},
		view: (h) =>
			SessionOutput(h, {
				props: {
					sessionId: h.props.sessionId,
					turn: h.props.expectCapture ? 1 : 0,
					recovery: 0,
					output: valueOf(h.queries.output),
					problem: errorOf(h.queries.output),
					waiting: h.queries.output.waiting,
					heading: null,
					showHistory: false,
				},
			}),
	})
	.pipe(Component.provide(ReadRunOutputs.layer))
