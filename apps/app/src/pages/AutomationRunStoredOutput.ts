import { automationRunsStepOutput } from "@checkfu/sdk/fetch"
import { AutomationStoredOutput, PositiveInt } from "@checkfu/sdk/Schemas"
import { Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { readAutomationScope, scopedAutomationClient } from "../automation-write-scope.ts"
import { AutomationStoredOutputsChanged } from "../effect-ui/AutomationCache.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const selector = {
	run: Schema.String,
	position: PositiveInt,
	branchId: Schema.optionalKey(Schema.String),
}
const StepOutput = Schema.Struct({ output: Schema.Json })
const Message = UiSchema.TaggedEnum({ Open: { open: Schema.Boolean } })
const size = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
const styles = stylex.create({ output: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } })

class ReadStepOutput extends Query.Service<ReadStepOutput>()("dashboard/ReadAutomationStepOutput", {
	args: selector,
	success: StepOutput,
	tags: [AutomationStoredOutputsChanged],
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ run, position, branchId }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const scope = await readAutomationScope(signal)
				return scopedAutomationClient(scope)(automationRunsStepOutput, {
					path: { automation_run_id: run, position },
					...(branchId === undefined ? {} : { query: { branch_id: branchId } }),
					signal,
				})
			},
			catch: collectionError,
		}),
	)
}

export const AutomationRunStoredOutput = Html.component({
	name: "AutomationRunStoredOutput",
	props: Schema.Struct({ ...selector, reference: AutomationStoredOutput }),
	model: Schema.Boolean,
	message: Message,
	restore: false,
	queries: {
		output: {
			query: ReadStepOutput,
			args: ({ model, props: { run, position, branchId } }) =>
				model ? { run, position, ...(branchId === undefined ? {} : { branchId }) } : undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => false,
		update: { Open: (_, { open }) => open },
		view: (h, open) => {
			const { preview, size_bytes } = h.props.reference
			const result = h.queries.output
			const error = errorOf(result)
			const data = result.waiting || error !== undefined ? undefined : valueOf(result)
			return h.div.children(
				h.details
					.attr("open", open ? "" : undefined)
					.on("toggle", ({ open }) => Message.Open({ open }))
					.children(
						h.summary.children(`Output · ${size.format(size_bytes / 1024)} KiB`),
						!open
							? null
							: data !== undefined
								? h.pre
										.attrs(sx(ui.code, styles.output))
										.children(JSON.stringify(data.output, null, 2))
								: error === undefined
									? h.p.attr("role", "status").children("Loading output…")
									: Callout(h, "error", [
											error.unavailable ? "This output is no longer available." : error.message,
										]),
					),
				open || preview === undefined
					? null
					: h.code.attrs(sx(ui.muted, styles.output)).children(preview),
			)
		},
	})
	.pipe(Component.provide(ReadStepOutput.layer))
