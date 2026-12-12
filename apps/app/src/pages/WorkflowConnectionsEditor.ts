import type { AutomationGraph, AutomationToolNode } from "@checkfu/sdk/Schemas"
import { AutomationNodeId, MAX_AUTOMATION_CONNECTIONS, OpenApiBaseUrl } from "@checkfu/sdk/Schemas"
import { Button, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

const styles = stylex.create({
	rows: { display: "grid", gap: space.sm, marginBlockStart: space.sm },
	row: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm },
})
const Entries = Schema.Record(Schema.String, Schema.String)
const ConnectionUse = Schema.Struct({
	step: Schema.String,
	target: Schema.String,
	tool: Schema.String,
	attempts: Schema.NullOr(Schema.Finite),
})
type ConnectionUse = typeof ConnectionUse.Type
const ConnectionReview = Schema.Struct({
	name: Schema.String,
	from: Schema.String,
	to: Schema.String,
	uses: Schema.Array(ConnectionUse),
})
type ConnectionReview = typeof ConnectionReview.Type

type Tool = Pick<typeof AutomationToolNode.Encoded, "target" | "retry" | "idempotent">
const usesOfTool = (
	step: string,
	{ target, retry, idempotent }: Tool,
): ReadonlyArray<ConnectionUse> =>
	target.url.startsWith("connection:")
		? [
				{
					step,
					target: target.url,
					tool: target.type === "openapi" ? target.operation.name : target.name,
					attempts: idempotent === true ? (retry?.max_attempts ?? 1) : null,
				},
			]
		: []

export function workflowConnectionUses(
	nodes: (typeof AutomationGraph.Encoded)["nodes"],
): ReadonlyArray<ConnectionUse> {
	return Object.entries(nodes).flatMap(([id, node]) => {
		const action = node.type === "each" ? node.do : node
		switch (action.type) {
			case "tool":
				return usesOfTool(id, action)
			case "code":
				return Object.entries(action.tools ?? {}).flatMap(([name, tool]) =>
					usesOfTool(`${id}.${name}`, tool),
				)
			default:
				return []
		}
	})
}

const Props = Schema.Struct({
	connections: Entries,
	uses: Schema.Array(ConnectionUse),
	busy: Schema.Boolean,
})
function reviewOf({ connections, uses }: typeof Props.Type, name: string, to: string) {
	const from = Object.hasOwn(connections, name) ? connections[name] : undefined
	if (from === undefined || from === to) {
		return null
	}
	const affected = uses.filter(({ target }) => target === `connection:${name}`)
	return affected.length === 0 ? null : { name, from, to, uses: affected }
}

const policyLabel = (attempts: ConnectionUse["attempts"]) =>
	attempts === null
		? "Protect the write"
		: attempts === 1
			? "Safe to repeat · No retries"
			: `Safe to repeat · Up to ${attempts} attempts`
const Events = UiSchema.TaggedEnum({
	Changed: { name: Schema.String, url: Schema.NullOr(Schema.String) },
})
const Message = UiSchema.TaggedEnum({
	Name: { text: Schema.String },
	Url: { text: Schema.String },
	Save: {},
	Confirm: {},
	CancelReview: {},
	Remove: { name: Schema.String },
})
const Model = Schema.Struct({
	name: Schema.String,
	url: Schema.String,
	review: Schema.NullOr(ConnectionReview),
})
const validName = Schema.is(AutomationNodeId)
const validUrl = Schema.is(OpenApiBaseUrl)
const editing = { name: "", url: "", review: null }

export const WorkflowConnectionsEditor = Html.component({
	name: "WorkflowConnectionsEditor",
	props: Props,
	model: Model,
	message: Message,
	events: Events,
	restore: false,
}).make({
	init: () => editing,
	update: {
		Name: ($, { text }) => $.evolve({ name: text, review: null }),
		Url: ($, { text }) => $.evolve({ url: text, review: null }),
		Save: ($) => {
			const name = $.model.name.trim()
			const url = $.model.url.trim()
			if (!validName(name) || !validUrl(url) || $.props.busy) {
				return $.model
			}
			const review = reviewOf($.props, name, url)
			return review === null
				? $.evolve(editing).emit(Events.Changed({ name, url }))
				: $.evolve({ review })
		},
		Confirm: ($) => {
			const review = $.model.review
			if ($.props.busy || review === null) {
				return $.model
			}
			const latest = reviewOf($.props, review.name, review.to)
			return JSON.stringify(latest) === JSON.stringify(review)
				? $.evolve(editing).emit(Events.Changed({ name: review.name, url: review.to }))
				: $.evolve({ review: latest })
		},
		CancelReview: ($) => $.evolve({ review: null }),
		Remove: ($, { name }) => $.evolve({ review: null }).emit(Events.Changed({ name, url: null })),
	},
	view: (h, model) => {
		const { connections, busy } = h.props
		const { review } = model
		const name = model.name.trim()
		const url = model.url.trim()
		const existing = Object.hasOwn(connections, name)
		const nameError = name !== "" && !validName(name)
		const urlError = url !== "" && !validUrl(url)
		return h.details.children(
			h.summary.attrs(sx(ui.label)).children("Named connections"),
			h.div.attrs(sx(styles.rows)).children(
				Object.entries(connections).map(([name, url]) =>
					h.div
						.key(name)
						.attrs(sx(styles.row))
						.children(
							h.code.attrs(sx(ui.code)).children(`connection:${name}`),
							h.span.attrs(sx(ui.body, ui.breakAnywhere)).children(url),
							Button(h, { size: "sm", variant: "outline" })
								.disabled(busy)
								.attr("aria-label", `Remove connection ${name}`)
								.on("click", Message.Remove({ name }))
								.children("Remove"),
						),
				),
				Field(
					h,
					{
						id: "workflow-connection-name",
						label: "Connection name",
						...(nameError
							? {
									error:
										"Start with a lowercase letter. Use lowercase letters, digits or underscores.",
								}
							: {}),
					},
					(attrs) => [
						Input(h)
							.attrs({ ...attrs, spellcheck: "false" })
							.value(model.name)
							.disabled(busy)
							.on("input", ({ value }) => Message.Name({ text: value })),
					],
				),
				Field(
					h,
					{
						id: "workflow-connection-url",
						label: "Server URL",
						...(urlError
							? { error: "Enter a public HTTPS address without a query or fragment." }
							: {}),
					},
					(attrs) => [
						Input(h)
							.attrs({ ...attrs, spellcheck: "false", inputmode: "url" })
							.value(model.url)
							.disabled(busy)
							.on("input", ({ value }) => Message.Url({ text: value })),
					],
				),
				Button(h, { size: "sm", variant: "outline" })
					.disabled(
						busy ||
							!validName(name) ||
							!validUrl(url) ||
							(!existing && Object.keys(connections).length >= MAX_AUTOMATION_CONNECTIONS),
					)
					.on("click", Message.Save())
					.children(existing ? "Update connection" : "Add connection"),
				review === null
					? null
					: h.section
							.attrs({ "aria-label": "Review connection update", ...sx(styles.rows) })
							.children(
								h.h3.attrs(sx(ui.label)).children("Review connection update"),
								h.p
									.attrs(sx(ui.body, ui.breakAnywhere))
									.children("Current server ", h.code.children(review.from)),
								h.p
									.attrs(sx(ui.body, ui.breakAnywhere))
									.children("New server ", h.code.children(review.to)),
								h.ul.children(
									review.uses.map(({ step, tool, attempts }) =>
										h.li
											.key(step)
											.children(h.code.children(step), " · ", tool, " · ", policyLabel(attempts)),
									),
								),
								h.p
									.attrs(sx(ui.controlHint))
									.children(
										"These tools keep their selected Vault credentials and retry settings. Check that the credentials cover the new server and the retry settings still apply.",
									),
								h.div
									.attrs(sx(styles.row))
									.children(
										Button(h, { size: "sm" })
											.disabled(busy)
											.on("click", Message.Confirm())
											.children("Confirm connection update"),
										Button(h, { size: "sm", variant: "outline" })
											.disabled(busy)
											.on("click", Message.CancelReview())
											.children("Cancel connection update"),
									),
							),
			),
		)
	},
})
