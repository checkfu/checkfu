import { automationGraphYaml } from "@checkfu/authoring/document"
import { DEFAULT_AUTOMATION_GRAPH } from "@checkfu/sdk/AutomationRuns"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { apiRequest, errorMessage, withSignal } from "../api.ts"
import { WorkflowAgentIdentity, WorkflowOverview, describeWorkflow } from "../workflow-overview.ts"
import { AutomationWorkflowPreviewMap } from "./AutomationWorkflowMap.ts"

const styles = stylex.create({
	stack: { display: "grid", gap: space.md, minWidth: 0 },
	row: { display: "flex", flexWrap: "wrap", gap: space.md, alignItems: "end" },
	yaml: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
})

const Version = Schema.Struct({
	name: Schema.String,
	revision: Schema.Int,
	createdAt: Schema.String,
	defaultAgent: Schema.NullOr(WorkflowAgentIdentity),
	definition: WorkflowOverview.fields.definition,
	yaml: Schema.String,
})
const ReadState = UiSchema.TaggedEnum({
	Idle: {},
	Loading: {},
	Loaded: { version: Version, selected: Schema.String },
	Failed: { message: Schema.String },
})
const Message = UiSchema.TaggedEnum({
	Edit: { text: Schema.String },
	Read: { revision: Schema.Int },
	Select: { node: Schema.String },
	Received: { state: ReadState },
})

class ReadVersion extends Command.Service<ReadVersion>()("dashboard/ReadAutomationVersion", {
	args: { id: Schema.String, revision: Schema.Int },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ id, revision }) =>
		Effect.promise(async (signal) => {
			try {
				const version = await apiRequest("automations.retrieveVersion", {
					path: { automation_id: id, revision },
					...withSignal(signal),
				})
				const graph = {
					start: version.start ?? DEFAULT_AUTOMATION_GRAPH.start,
					nodes: version.nodes ?? DEFAULT_AUTOMATION_GRAPH.nodes,
					...(version.connections === undefined ? {} : { connections: version.connections }),
				}
				return Message.Received({
					state: ReadState.Loaded({
						version: {
							name: version.name,
							revision: version.revision,
							createdAt: version.created_at,
							defaultAgent: version.agent,
							definition: describeWorkflow(graph).definition,
							yaml: automationGraphYaml(graph),
						},
						selected: graph.start,
					}),
				})
			} catch (error) {
				return Message.Received({ state: ReadState.Failed({ message: errorMessage(error) }) })
			}
		}),
	)
}

export const AutomationVersionHistory = Html.component({
	name: "AutomationVersionHistory",
	props: Schema.Struct({ id: Schema.String, revision: Schema.Int }),
	model: Schema.Struct({ text: Schema.String, read: ReadState }),
	message: Message,
	restore: false,
})
	.make({
		init: ({ props }) => ({
			text: String(Math.max(1, props.revision - 1)),
			read: ReadState.Idle(),
		}),
		update: {
			Edit: ($, { text }) => $.evolve({ text }),
			Read: ($, { revision }) =>
				$.evolve({ read: ReadState.Loading() }).run(ReadVersion.make({ id: $.props.id, revision })),
			Select: ($, { node }) =>
				$.model.read._tag === "Loaded"
					? $.evolve({ read: ReadState.Loaded({ version: $.model.read.version, selected: node }) })
					: $.model,
			Received: ($, { state }) => $.evolve({ read: state }),
		},
		view: (h, { text, read }) => {
			const revision = Number(text)
			const valid =
				/^[1-9]\d*$/u.test(text) && Number.isSafeInteger(revision) && revision <= h.props.revision
			const busy = read._tag === "Loading"
			return h.section
				.attrs({
					id: "automation-version-history",
					"aria-label": "Version history",
					...sx(styles.stack),
				})
				.children(
					h.h2.attrs(sx(ui.label)).children("Version history"),
					h.div.attrs(sx(styles.row)).children(
						Field(h, { id: "automation-version-revision", label: "Revision" }, (attrs) => [
							Input(h)
								.attrs({ ...attrs, inputmode: "numeric" })
								.value(text)
								.disabled(busy)
								.on("input", ({ value }) => Message.Edit({ text: value })),
						]),
						Button(h, { size: "sm", variant: "outline" })
							.disabled(busy || !valid)
							.on("click", Message.Read({ revision: valid ? revision : 1 }))
							.children(busy ? "Loading version…" : "View version"),
					),
					read._tag === "Failed" ? Callout(h, "error", [read.message]) : null,
					read._tag === "Loaded"
						? h.div.attrs(sx(styles.stack)).children(
								h.h3.children(`${read.version.name} · Revision ${read.version.revision}`),
								h.time
									.attrs({ datetime: read.version.createdAt, ...sx(ui.muted) })
									.children(read.version.createdAt),
								AutomationWorkflowPreviewMap(h, {
									key: String(read.version.revision),
									props: {
										definition: read.version.definition,
										selected: read.selected,
										agent: read.version.defaultAgent,
									},
									onEmit: { Selected: ({ node }) => Message.Select({ node }) },
								}),
								h.details.children(
									h.summary.children("Workflow YAML"),
									h.pre.attrs(sx(styles.yaml)).children(read.version.yaml),
								),
							)
						: null,
				)
		},
	})
	.pipe(Component.provide([ReadVersion.layer]))
