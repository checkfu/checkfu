import {
	AutomationIncomingTrigger,
	AutomationPlatformTriggers,
	AutomationPollingShape,
} from "@checkfu/sdk/AutomationTriggers"
import { Button } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const Editor = Component.lazy("AutomationTriggerEditor", () =>
	import("./AutomationTriggerEditor.ts").then(
		({ AutomationTriggerEditor }) => AutomationTriggerEditor,
	),
)
const McpTriggers = Component.lazy("McpEventTriggers", () =>
	import("./McpEventTriggers.ts").then(({ McpEventTriggers }) => McpEventTriggers),
)
const TriggerState = Schema.Struct({
	revision: Schema.Int,
	triggers: AutomationPlatformTriggers,
	polling: Schema.NullOr(AutomationPollingShape),
})
const EditTrigger = Html.ref("AutomationTriggerSettings.editTrigger", "button")
const Message = UiSchema.TaggedEnum({ Edit: {}, Closed: {}, Saved: { state: TriggerState } })

export const AutomationTriggerSettings = Html.component({
	name: "AutomationTriggerSettings",
	props: Schema.Struct({
		id: Schema.String,
		...TriggerState.fields,
		archived: Schema.Boolean,
		startEditing: Schema.Boolean,
		pollSource: Schema.optionalKey(Schema.String),
		incoming: Schema.Array(AutomationIncomingTrigger),
		integrations_href: Schema.String,
		last_poll: Schema.optionalKey(
			Schema.Struct({ at: Schema.String, problem: Schema.NullOr(Schema.String) }),
		),
	}),
	model: Schema.Struct({ editing: Schema.Boolean, saved: Schema.NullOr(TriggerState) }),
	message: Message,
	restore: false,
}).make({
	init: ({ props }) => ({ editing: props.startEditing, saved: null }),
	update: {
		Edit: ($) => $.evolve({ editing: true }),
		Closed: ($) => $.evolve({ editing: false }).run(focusWhenLost(EditTrigger)),
		Saved: ($, { state }) =>
			$.evolve({ editing: false, saved: state }).run(focusWhenLost(EditTrigger)),
	},
	view: (h, model) => {
		const { id, archived, incoming, integrations_href, last_poll, pollSource } = h.props
		const { revision, triggers, polling } =
			model.saved !== null && model.saved.revision > h.props.revision ? model.saved : h.props
		return h.section.attr("aria-label", "Workflow triggers").children(
			h.h2.attrs(sx(ui.label)).children("Workflow triggers"),
			h.h3.attrs(sx(ui.label)).children("Incoming endpoints"),
			incoming.length === 0
				? null
				: h.ul.children(
						incoming.map(({ id, type, event }) =>
							h.li.key(id).children(event === undefined ? type : `${type} · ${event}`),
						),
					),
			h.a.attr("href", integrations_href).children("Manage incoming endpoints"),
			McpTriggers(h, {
				props: { automationId: id, archived },
				fallback: (result) => loadingPart(h, result, "MCP event triggers"),
			}),
			model.editing && !archived
				? Editor(h, {
						props: {
							id,
							revision,
							triggers,
							polling,
							...(pollSource === undefined ? {} : { pollSource }),
						},
						onEmit: {
							Closed: () => Message.Closed(),
							Saved: ({ state }) => Message.Saved({ state }),
						},
						fallback: (result) => loadingPart(h, result, "trigger settings"),
					})
				: [
						h.h3.attrs(sx(ui.label)).children("Platform events"),
						triggers.length === 0
							? h.p.attrs(sx(ui.hint)).children("No platform events are configured.")
							: h.ul.children(
									triggers.map(({ event, dedupe }) =>
										h.li
											.key(event)
											.children(
												h.code.attrs(sx(ui.code)).children(event),
												dedupe === undefined
													? null
													: [" ", h.code.attrs(sx(ui.muted)).children(dedupe)],
											),
									),
								),
						h.h3.attrs(sx(ui.label)).children("Polling"),
						polling === null
							? h.p.attrs(sx(ui.hint)).children("Polling is off.")
							: h.p.children(`Every ${polling.every_seconds} seconds`),
						last_poll === undefined
							? null
							: h.p
									.attrs(sx(ui.hint))
									.children(
										`Last checked ${timeAgo(last_poll.at)}.`,
										last_poll.problem === null ? null : ` ${last_poll.problem}`,
									),
						archived
							? null
							: Button(h, { variant: "outline" })
									.ref(EditTrigger)
									.on("click", Message.Edit())
									.children("Edit triggers"),
					],
		)
	},
})
