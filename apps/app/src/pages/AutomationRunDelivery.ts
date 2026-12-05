import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { readAutomationScope, scopedAutomationClient } from "../automation-write-scope.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const styles = stylex.create({
	panel: { marginBlock: space.lg },
	actions: { display: "flex", flexWrap: "wrap", gap: space.sm },
	delivery: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
})
const RunId = { run: Schema.String }
const Message = UiSchema.TaggedEnum({
	Toggle: { open: Schema.Boolean },
	Review: { confirming: Schema.Boolean },
	Delete: {},
	Deleted: {},
	Failed: { error: Schema.String },
})

class ReadDelivery extends Query.Service<ReadDelivery>()("dashboard/ReadAutomationDelivery", {
	args: RunId,
	success: Schema.Struct({ body: Schema.Json, scope: Schema.String }),
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ run }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const scope = await readAutomationScope(signal)
				const { body } = await scopedAutomationClient(scope)("automationRuns.delivery", {
					path: { automation_run_id: run },
					signal,
				})
				return { body, scope }
			},
			catch: collectionError,
		}),
	)
}

class DeleteDelivery extends Command.Service<DeleteDelivery>()(
	"dashboard/DeleteAutomationDelivery",
	{
		args: { ...RunId, scope: Schema.String },
		success: Message,
		invalidates: ({ run }) => [ReadDelivery.entry({ run })],
	},
) {
	static readonly layer = this.toLayer(({ run, scope }) =>
		Effect.promise(async (signal) => {
			try {
				await scopedAutomationClient(scope)("automationRuns.deleteDelivery", {
					path: { automation_run_id: run },
					signal,
				})
				return Message.Deleted()
			} catch (error) {
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

export const AutomationRunDelivery = Html.component({
	name: "AutomationRunDelivery",
	props: Schema.Struct({ ...RunId, finished: Schema.Boolean }),
	model: Schema.Struct({
		open: Schema.Boolean,
		confirming: Schema.Boolean,
		pending: Schema.Boolean,
		deleted: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		delivery: {
			query: ReadDelivery,
			args: ({ model, props }) => (model.open && !model.deleted ? { run: props.run } : undefined),
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({ open: false, confirming: false, pending: false, deleted: false, error: null }),
		update: {
			Toggle: ($, { open }) => $.evolve({ open, confirming: open && $.model.confirming }),
			Review: ($, { confirming }) => $.evolve({ confirming, error: null }),
			Delete: ($) => {
				const delivery = valueOf($.queries.delivery)
				return delivery === undefined || !$.model.confirming || $.model.pending || !$.props.finished
					? $.model
					: $.evolve({ pending: true, error: null }).run(
							DeleteDelivery.make({ run: $.props.run, scope: delivery.scope }),
						)
			},
			Deleted: ($) => $.evolve({ pending: false, confirming: false, deleted: true }),
			Failed: ($, { error }) => $.evolve({ pending: false, error }),
		},
		view: (h, model) => {
			const delivery = valueOf(h.queries.delivery)
			const problem = errorOf(h.queries.delivery)
			return h.details
				.attrs({ "aria-label": "Delivery input", open: model.open ? "" : undefined })
				.on("toggle", ({ open }) => Message.Toggle({ open }))
				.children(
					h.summary.children("Delivery input"),
					!model.open
						? null
						: h.div.attrs(sx(styles.panel)).children(
								model.deleted
									? h.p.attr("role", "status").children("Stored delivery deleted.")
									: problem?.unavailable
										? h.p.children("No stored delivery.")
										: delivery === undefined
											? problem === undefined
												? h.p.attr("role", "status").children("Loading delivery…")
												: Callout(h, "error", [problem.message])
											: [
													h.pre
														.attrs(sx(ui.code, styles.delivery))
														.children(JSON.stringify(delivery.body, null, 2)),
													!h.props.finished
														? null
														: model.confirming
															? h.div.children(
																	h.p.children(
																		"Delete this run’s stored input? The run will remain in history, and its delivery can no longer be replayed.",
																	),
																	h.div.attrs(sx(styles.actions)).children(
																		Button(h, { size: "sm", variant: "outline" })
																			.disabled(model.pending)
																			.on("click", Message.Review({ confirming: false }))
																			.children("Keep delivery"),
																		Button(h, { size: "sm", variant: "destructive" })
																			.disabled(model.pending)
																			.on("click", Message.Delete())
																			.children(model.pending ? "Deleting…" : "Delete delivery"),
																	),
																)
															: Button(h, { size: "sm", variant: "outline" })
																	.on("click", Message.Review({ confirming: true }))
																	.children("Delete stored delivery"),
												],
								model.error === null ? null : Callout(h, "error", [model.error]),
							),
				)
		},
	})
	.pipe(Component.provide([ReadDelivery.layer, DeleteDelivery.layer]))
