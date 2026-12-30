import { automationRunsRecover } from "@checkfu/sdk/fetch"
import { Button, Callout } from "@checkfu/ui/controls"
import { Effect, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { apiRequest } from "../api.ts"
import { AutomationRunsChanged } from "../effect-ui/AutomationCache.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"

const Queued = { run: Schema.Finite }
const Message = UiSchema.TaggedEnum({
	Recover: {},
	Queued,
	Failed: { error: CollectionError },
})
const Events = UiSchema.TaggedEnum({ Queued })

class RecoverRun extends Command.Service<RecoverRun>()("dashboard/RecoverFailedAutomationRun", {
	args: { runId: Schema.String, run: Schema.Finite },
	success: Message,
	invalidates: () => [AutomationRunsChanged],
}) {
	static readonly layer = this.toLayer(({ runId, run }) =>
		Effect.promise(async () => {
			try {
				const queued = await apiRequest(automationRunsRecover, {
					path: { automation_run_id: runId },
					idempotencyKey: `dashboard-recovery-${run}`,
				})
				return Message.Queued({ run: queued.run })
			} catch (error) {
				return Message.Failed({ error: collectionError(error) })
			}
		}),
	)
}

export const AutomationRunRecovery = Html.component({
	name: "AutomationRunRecovery",
	props: Schema.Struct({
		runId: Schema.String,
		run: Schema.Finite,
		node: Schema.String,
		available: Schema.Boolean,
	}),
	model: Schema.Struct({ submitting: Schema.Boolean, error: Schema.NullOr(CollectionError) }),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: () => ({ submitting: false, error: null }),
		update: {
			Recover: ($) =>
				$.model.submitting || !$.props.available
					? $.model
					: $.evolve({ submitting: true, error: null }).run(
							RecoverRun.make({ runId: $.props.runId, run: $.props.run }),
						),
			Queued: ($, { run }) => $.emit(Events.Queued({ run })),
			Failed: ($, { error }) => $.evolve({ submitting: false, error }),
		},
		view: (h, { submitting, error }) =>
			h.div.children(
				Button(h, { variant: "outline", size: "sm" })
					.on("click", Message.Recover())
					.disabled(submitting || !h.props.available)
					.children(submitting ? "Resuming…" : `Resume from ${h.props.node}`),
				error === null ? null : Callout(h, "error", [error.message]),
			),
	})
	.pipe(Component.provide([RecoverRun.layer]))
