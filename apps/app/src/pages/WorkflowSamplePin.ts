import {
	automationRunsRetrieve,
	automationRunsStepOutput,
	automationsRetrieveSample,
	automationsRetrieveVersion,
	automationsUpdateSample,
} from "@checkfu/sdk/fetch"
import { workflowOutputBranches } from "@checkfu/domain/Automation"
import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Effect, Schema } from "effect"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ApiError, apiRequest, errorMessage } from "../api.ts"
import { readAutomationScope, scopedAutomationClient } from "../automation-write-scope.ts"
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
					await apiRequest(automationsRetrieveSample, { path: { automation_id: id }, signal }),
				),
			catch: errorMessage,
		}),
	)
}

const Branch = Schema.Struct({ fork: Schema.String, name: Schema.String })
const OutputPosition = {
	node: Schema.String,
	step: Schema.Finite,
	branch_id: Schema.optionalKey(Schema.String),
}
const RecordedOutput = Schema.Struct({ ...OutputPosition, label: Schema.String })
const visitLabel = (name: string, visit = 1) => (visit === 1 ? name : `${name} · visit ${visit}`)
const OutputRequest = { run: Schema.String, ...OutputPosition }
const outputKey = ({ branch_id, step }: typeof RecordedOutput.Type) =>
	branch_id === undefined ? String(step) : `${branch_id}/${step}`
const SampleOutput = { run: Schema.String, node: Schema.String, output: Schema.Json }

class ReadOutputs extends Query.Service<ReadOutputs>()("dashboard/ReadWorkflowSampleOutputs", {
	args: Schema.Struct({
		run: Schema.String,
		previous: Schema.Array(Schema.String),
		branches: Schema.Array(Branch),
	}),
	success: Schema.Array(RecordedOutput),
	error: Schema.String,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ run, previous, branches }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const client = scopedAutomationClient(await readAutomationScope(signal))
				const path = { automation_run_id: run }
				const root = await client(automationRunsRetrieve, { path, signal })
				const traces: Array<{
					steps: typeof root.steps
					branch_id?: string
					branchPath: string
				}> = [{ steps: root.steps, branchPath: "" }]
				const missing = new Set(previous)
				for (const step of root.steps ?? []) {
					missing.delete(step.node)
				}
				let sources = missing.size === 0 ? [] : branches
				if (
					missing.size > 0 &&
					root.automation_revision !== undefined &&
					root.steps?.some((step) => step.branch_runs !== undefined) === true
				) {
					const version = await client(automationsRetrieveVersion, {
						path: { automation_id: root.automation_id, revision: root.automation_revision },
						signal,
					}).catch((error: unknown) => {
						if (error instanceof ApiError && error.status === 404) {
							return undefined
						}
						throw error
					})
					const nodes = version?.nodes ?? undefined
					if (typeof version?.start === "string" && nodes !== undefined) {
						sources = workflowOutputBranches({ start: version.start, nodes }, [...missing])
					}
				}
				const wanted = new Set(sources.map(({ fork, name }) => `${fork}/${name}`))
				const seen = new Set<string>()
				const outputs: Array<typeof RecordedOutput.Type> = []
				for (const { steps, branch_id, branchPath } of traces) {
					for (const [index, step] of (steps ?? []).entries()) {
						if (step.output !== undefined || step.stored_output !== undefined) {
							const label = visitLabel(step.node, step.visit)
							outputs.push({
								node: step.node,
								step: index + 1,
								label: branchPath === "" ? label : `${label} (${branchPath})`,
								...(branch_id === undefined ? {} : { branch_id }),
							})
						}
						for (const [name, id] of Object.entries(step.branch_runs ?? {})) {
							if (wanted.has(`${step.node}/${name}`) && !seen.has(id)) {
								seen.add(id)
								const { branch_steps } = await client(automationRunsRetrieve, {
									path,
									query: { branch_id: id },
									signal,
								})
								if (branch_steps !== undefined) {
									const branch = visitLabel(`${step.node} / ${name}`, step.visit)
									traces.push({
										...branch_steps,
										branchPath: branchPath === "" ? branch : `${branchPath} › ${branch}`,
									})
								}
							}
						}
					}
				}
				return outputs
			},
			catch: errorMessage,
		}),
	)
}

const Message = UiSchema.TaggedEnum({
	Change: { run: Schema.NullOr(Schema.String) },
	Changed: { error: Schema.NullOr(Schema.String) },
	Load: { run: Schema.String },
	ReadOutput: OutputRequest,
	OutputRead: SampleOutput,
})
const Events = UiSchema.TaggedEnum({ Load: { run: Schema.String }, Output: SampleOutput })

class WriteSample extends Command.Service<WriteSample>()("dashboard/WriteWorkflowSamplePin", {
	args: { ...Target, revision: Schema.Finite, run: Schema.NullOr(Schema.String) },
	success: Message,
	invalidates: ({ id }) => [ReadSample.entry({ id })],
}) {
	static readonly layer = this.toLayer(({ id, revision, run }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest(automationsUpdateSample, {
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

class LoadOutput extends Command.Service<LoadOutput>()("dashboard/LoadWorkflowSampleOutput", {
	args: OutputRequest,
	success: Message,
}) {
	static readonly layer = this.toLayer(({ run, node, step, branch_id }) =>
		Effect.promise(async (signal) => {
			try {
				const scope = await readAutomationScope(signal)
				const { output } = await scopedAutomationClient(scope)(automationRunsStepOutput, {
					path: { automation_run_id: run, position: step },
					...(branch_id === undefined ? {} : { query: { branch_id } }),
					signal,
				})
				return Message.OutputRead({ run, node, output })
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
		previous: Schema.Array(Schema.String),
		branches: Schema.Array(Branch),
		busy: Schema.Boolean,
		archived: Schema.Boolean,
	}),
	model: Schema.Struct({ saving: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
	message: Message,
	events: Events,
	queries: {
		pin: { query: ReadSample, args: ({ props }) => ({ id: props.id }), dropPrevious: true },
		outputs: {
			query: ReadOutputs,
			args: ({ props }) =>
				props.run === null || props.previous.length === 0
					? undefined
					: { run: props.run, previous: props.previous, branches: props.branches },
			dropPrevious: true,
		},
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
			ReadOutput: ($, { _tag, ...output }) =>
				$.model.saving ||
				$.props.busy ||
				$.props.run !== output.run ||
				!$.props.previous.includes(output.node)
					? $.model
					: $.evolve({ saving: true, error: null }).run(LoadOutput.make(output)),
			OutputRead: ($, { run, node, output }) => {
				const update = $.evolve({ saving: false, error: null })
				return $.props.run === run && $.props.previous.includes(node)
					? update.emit(Events.Output({ run, node, output }))
					: update
			},
		},
		view: (h, { saving, error }) => {
			const pin = valueOf(h.queries.pin)
			const pinned = pin?.sample ?? undefined
			const issue = error ?? errorOf(h.queries.pin) ?? errorOf(h.queries.outputs)
			const run = h.props.run
			const outputs = (valueOf(h.queries.outputs) ?? []).filter(({ node }) =>
				h.props.previous.includes(node),
			)
			const busy = h.props.busy || saving || h.queries.pin.waiting
			const button = (label: string, message: typeof Message.Type) =>
				Button(h, { size: "sm", variant: "outline" })
					.on("click", message)
					.disabled(busy)
					.children(label)
			return h.div.attrs({ "aria-label": "Pinned input", ...sx(ui.body) }).children(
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
				run === null || outputs.length === 0
					? null
					: Field(
							h,
							{
								id: "workflow-run-step-sample",
								label: "Load earlier step output",
							},
							(attrs) => [
								Select(h)
									.attrs(attrs)
									.value("")
									.disabled(busy)
									.on("change", ({ value }) => {
										const output = outputs.find((item) => outputKey(item) === value)
										if (output === undefined) {
											return undefined
										}
										const { label: _label, ...position } = output
										return Message.ReadOutput({ run, ...position })
									})
									.children(
										h.option.attr("value", "").children("Select a step"),
										outputs.map((output) => {
											const key = outputKey(output)
											const { label } = output
											return h.option.key(key).attr("value", key).children(label)
										}),
									),
							],
						),
				issue === undefined ? null : Callout(h, "error", [issue]),
			)
		},
	})
	.pipe(
		Component.provide([ReadSample.layer, ReadOutputs.layer, WriteSample.layer, LoadOutput.layer]),
	)
