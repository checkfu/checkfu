import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Effect, Schema } from "effect"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { apiRequest, errorMessage } from "../api.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const Target = { id: Schema.String }
const PinState = Schema.Struct({
	revision: Schema.Finite,
	sample: Schema.NullOr(Schema.Struct({ run_id: Schema.String, run: Schema.Finite })),
})
const decodePin = Schema.decodeUnknownSync(PinState)

class ReadSample extends Query.Service<ReadSample>()("dashboard/ReadWorkflowSamplePin", {
	args: Schema.Struct(Target),
	success: PinState,
	error: Schema.String,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) =>
				decodePin(
					await apiRequest("automations.retrieveSample", { path: { automation_id: id }, signal }),
				),
			catch: errorMessage,
		}),
	)
}

const Message = UiSchema.TaggedEnum({
	Change: { run: Schema.NullOr(Schema.String) },
	Changed: { error: Schema.NullOr(Schema.String) },
	Load: { run: Schema.String },
})
const Events = UiSchema.TaggedEnum({ Load: { run: Schema.String } })

class WriteSample extends Command.Service<WriteSample>()("dashboard/WriteWorkflowSamplePin", {
	args: { ...Target, revision: Schema.Finite, run: Schema.NullOr(Schema.String) },
	success: Message,
	invalidates: ({ id }) => [ReadSample.entry({ id })],
}) {
	static readonly layer = this.toLayer(({ id, revision, run }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest("automations.updateSample", {
					path: { automation_id: id },
					body: { revision, run_id: run },
					signal,
				})
				return Message.Changed({ error: null })
			} catch (error) {
				return Message.Changed({ error: errorMessage(error) })
			}
		}),
	)
}

export const WorkflowSamplePin = Html.component({
	name: "WorkflowSamplePin",
	props: Schema.Struct({
		...Target,
		run: Schema.NullOr(Schema.String),
		busy: Schema.Boolean,
		archived: Schema.Boolean,
	}),
	model: Schema.Struct({ saving: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
	message: Message,
	events: Events,
	queries: {
		pin: { query: ReadSample, args: ({ props }) => ({ id: props.id }), dropPrevious: true },
	},
	restore: false,
})
	.make({
		init: () => ({ saving: false, error: null }),
		update: {
			Change: ($, { run }) => {
				const pin = valueOf($.queries.pin)
				if (pin === undefined || $.props.busy || $.props.archived || $.model.saving) {
					return $.model
				}
				return $.evolve({ saving: true, error: null }).run(
					WriteSample.make({
						id: $.props.id,
						revision: pin.revision,
						run,
					}),
				)
			},
			Changed: ($, { error }) => $.evolve({ saving: false, error }),
			Load: ($, { run }) => $.emit(Events.Load({ run })),
		},
		view: (h, { saving, error }) => {
			const pin = valueOf(h.queries.pin)
			const pinned = pin?.sample ?? undefined
			const issue = error ?? errorOf(h.queries.pin)
			const busy = h.props.busy || saving || h.queries.pin.waiting
			const button = (label: string, message: typeof Message.Type) =>
				Button(h, { size: "sm", variant: "outline" })
					.on("click", message)
					.disabled(busy)
					.children(label)
			return h.div
				.attrs({ "aria-label": "Pinned input", ...sx(ui.body) })
				.children(
					pin === undefined && h.props.run !== null && h.queries.pin.waiting
						? h.p.attr("role", "status").children("Loading pinned input…")
						: null,
					pinned === undefined ? null : h.p.children(`Pinned input from run #${pinned.run}`),
					pinned === undefined
						? null
						: button("Load pinned input", Message.Load({ run: pinned.run_id })),
					pinned === undefined || h.props.archived
						? null
						: button("Unpin input", Message.Change({ run: null })),
					pin === undefined ||
						h.props.run === null ||
						pinned?.run_id === h.props.run ||
						h.props.archived
						? null
						: button("Pin this run's input", Message.Change({ run: h.props.run })),
					issue === undefined ? null : Callout(h, "error", [issue]),
				)
		},
	})
	.pipe(Component.provide([ReadSample.layer, WriteSample.layer]))
