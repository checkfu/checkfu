import { agentsExperiment } from "@checkfu/sdk/fetch"
import { Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { CollectionError, collectionError } from "./Collection.ts"

export const RunningExperiment = Schema.Struct({
	share: Schema.Finite,
	confirmation: Schema.String,
	baseline: Schema.Finite,
	candidate: Schema.Finite,
})

/** The experiment that splits an agent's new sessions, or null when none runs. */
export class GetRunningExperiment extends Query.Service<GetRunningExperiment>()(
	"dashboard/GetRunningExperiment",
	{
		args: { id: Schema.String },
		success: Schema.NullOr(RunningExperiment),
		error: CollectionError,
		// Steps between an agent's versions share one read. A change the page makes refreshes it at once.
		staleTime: "10 seconds",
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const { state, share, confirmation, baseline, candidate } = await apiRequest(
					agentsExperiment,
					{ path: { agent_id: id }, signal },
				)
				return state === "running"
					? { share, confirmation, baseline: baseline.version, candidate: candidate.version }
					: null
			},
			catch: collectionError,
		}).pipe(
			Effect.catchIf(
				({ unavailable }) => unavailable,
				() => Effect.succeed(null),
			),
		),
	)
}
