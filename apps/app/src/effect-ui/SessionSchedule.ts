import { Command, Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { ScheduleSeed } from "./AutomationDraftData.ts"
import { CollectionError, collectionError } from "./Collection.ts"

const Id = Schema.Struct({ id: Schema.String })

export class SessionSchedule extends Query.Service<SessionSchedule>()("dashboard/SessionSchedule", {
	args: Id,
	success: ScheduleSeed,
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) =>
				(await import("../session-schedule.ts")).loadSessionSchedule(id, signal),
			catch: collectionError,
		}),
	)
}

export class ReloadSessionSchedule extends Command.Service<ReloadSessionSchedule>()(
	"dashboard/ReloadSessionSchedule",
	{
		args: Id,
		invalidates: (args) => [SessionSchedule.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
