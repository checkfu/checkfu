import { automationRunsDeleteDelivery, automationRunsDelivery } from "@checkfu/sdk/fetch"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { ApiError, errorMessage } from "../api.ts"
import { readAutomationScope, scopedAutomationClient } from "../automation-write-scope.ts"
import {
	AutomationRunsChanged,
	AutomationStoredOutputsChanged,
} from "../effect-ui/AutomationCache.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const styles = stylex.create({
	panel: { marginBlock: space.lg },
	actions: { display: "flex", flexWrap: "wrap", gap: space.sm },
	delivery: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
})
const RunId = { run: Schema.String }
const RetainedData = Schema.Literals(["delivery", "outputs"])
const Message = UiSchema.TaggedEnum({
	Toggle: { open: Schema.Boolean },
	Review: { confirming: Schema.Boolean },
	Delete: {},
	Deleted: { data: RetainedData },
	Failed: { error: Schema.String },
})

class ReadDelivery extends Query.Service<ReadDelivery>()("dashboard/ReadAutomationDelivery", {
	args: RunId,
	success: Schema.Struct({ body: Schema.optionalKey(Schema.Json), scope: Schema.String }),
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ run }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const scope = await readAutomationScope(signal)
				try {
					const { body } = await scopedAutomationClient(scope)(automationRunsDelivery, {
						path: { automation_run_id: run },
						signal,
					})
					return { body, scope }
				} catch (error) {
					if (error instanceof ApiError && error.status === 404) {
						return { scope }
					}
					throw error
				}
			},
			catch: collectionError,
		}),
	)
}

class DeleteDelivery extends Command.Service<DeleteDelivery>()(
	"dashboard/DeleteAutomationDelivery",
	{
		args: { ...RunId, scope: Schema.String, data: RetainedData },
		success: Message,
		invalidates: ({ run }) => [
			ReadDelivery.entry({ run }),
			AutomationRunsChanged,
			AutomationStoredOutputsChanged,
		],
	},
) {
	static readonly layer = this.toLayer(({ run, scope, data }) =>
		Effect.promise(async (signal) => {
			try {
				await scopedAutomationClient(scope)(automationRunsDeleteDelivery, {
					path: { automation_run_id: run },
					signal,
				})
				return Message.Deleted({ data })
			} catch (error) {
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

export const AutomationRunDelivery = Html.component({
	name: "AutomationRunDelivery",
	props: Schema.Struct({ ...RunId, finished: Schema.Boolean, retainedOutputs: Schema.Boolean }),
	model: Schema.Struct({
		open: Schema.Boolean,
		confirming: Schema.Boolean,
		pending: Schema.Boolean,
		deleted: Schema.NullOr(RetainedData),
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		delivery: {
			query: ReadDelivery,
			args: ({ model, props }) =>
				model.open && model.deleted === null ? { run: props.run } : undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({
			open: false,
			confirming: false,
			pending: false,
			deleted: null,
			error: null,
		}),
		update: {
			Toggle: ($, { open }) => $.evolve({ open, confirming: open && $.model.confirming }),
			Review: ($, { confirming }) => $.evolve({ confirming, error: null }),
			Delete: ($) => {
				const delivery = valueOf($.queries.delivery)
				return delivery === undefined ||
					(delivery.body === undefined && !$.props.retainedOutputs) ||
					!$.model.confirming ||
					$.model.pending ||
					!$.props.finished
					? $.model
					: $.evolve({ pending: true, error: null }).run(
							DeleteDelivery.make({
								run: $.props.run,
								scope: delivery.scope,
								data: delivery.body === undefined ? "outputs" : "delivery",
							}),
						)
			},
			Deleted: ($, { data }) => $.evolve({ pending: false, confirming: false, deleted: data }),
			Failed: ($, { error }) => $.evolve({ pending: false, error }),
		},
		view: (h, model) => {
			const delivery = valueOf(h.queries.delivery)
			const problem = errorOf(h.queries.delivery)
			const body = delivery?.body
			const outputOnly = body === undefined
			const canErase = h.props.finished && (!outputOnly || h.props.retainedOutputs)
			return h.details
				.attrs({ "aria-label": "Delivery input", open: model.open ? "" : undefined })
				.on("toggle", ({ open }) => Message.Toggle({ open }))
				.children(
					h.summary.children("Delivery input"),
					!model.open
						? null
						: h.div.attrs(sx(styles.panel)).children(
								model.deleted
									? h.p
											.attr("role", "status")
											.children(
												model.deleted === "outputs"
													? "Stored outputs deleted."
													: "Stored delivery deleted.",
											)
									: delivery === undefined
										? problem === undefined
											? h.p.attr("role", "status").children("Loading delivery…")
											: Callout(h, "error", [problem.message])
										: [
												outputOnly
													? h.p.children("No stored delivery.")
													: h.pre
															.attrs(sx(ui.code, styles.delivery))
															.children(JSON.stringify(body, null, 2)),
												!canErase
													? null
													: model.confirming
														? h.div.children(
																h.p.children(
																	outputOnly
																		? "Delete this run’s stored step outputs? This also prevents failed-step recovery from using them."
																		: "Delete this run’s stored input? This also deletes its stored step outputs and prevents delivery replay.",
																),
																h.div.attrs(sx(styles.actions)).children(
																	Button(h, { size: "sm", variant: "outline" })
																		.disabled(model.pending)
																		.on("click", Message.Review({ confirming: false }))
																		.children(outputOnly ? "Keep outputs" : "Keep delivery"),
																	Button(h, { size: "sm", variant: "destructive" })
																		.disabled(model.pending)
																		.on("click", Message.Delete())
																		.children(
																			model.pending
																				? "Deleting…"
																				: outputOnly
																					? "Delete outputs"
																					: "Delete delivery",
																		),
																),
															)
														: Button(h, { size: "sm", variant: "outline" })
																.on("click", Message.Review({ confirming: true }))
																.children(
																	outputOnly ? "Delete stored outputs" : "Delete stored delivery",
																),
											],
								model.error === null ? null : Callout(h, "error", [model.error]),
							),
				)
		},
	})
	.pipe(Component.provide([ReadDelivery.layer, DeleteDelivery.layer]))
