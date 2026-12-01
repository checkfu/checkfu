import {
	AUTOMATION_PLATFORM_EVENTS,
	AutomationPlatformTrigger,
	AutomationPlatformTriggers as Triggers,
	AutomationTriggerDedupe,
} from "@checkfu/sdk/AutomationTriggers"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Option, Schema } from "effect"
import { checkfu, errorMessage } from "../api.ts"
import { GetAutomation } from "../effect-ui/AutomationReads.ts"

const EventName = AutomationPlatformTrigger.fields.event
const SaveInput = Schema.Struct({ id: Schema.String, revision: Schema.Int, triggers: Triggers })
const Message = UiSchema.TaggedEnum({
	Edit: {},
	Cancel: {},
	Event: { value: Schema.String },
	Dedupe: { value: Schema.String },
	Add: {},
	Remove: { event: EventName },
	Save: {},
	Saved: { error: Schema.NullOr(Schema.String) },
})

class SaveTriggers extends Command.Service<SaveTriggers>()("dashboard/SavePlatformTriggers", {
	args: SaveInput,
	success: Message,
	invalidates: ({ id }) => [GetAutomation.entry({ id })],
}) {
	static readonly layer = this.toLayer(({ id, revision, triggers }) =>
		Effect.promise(async () => {
			try {
				await checkfu.automations.update(id, { revision, platform_triggers: triggers })
				return Message.Saved({ error: null })
			} catch (error) {
				return Message.Saved({ error: errorMessage(error) })
			}
		}),
	)
}

const decodeEvent = Schema.decodeUnknownOption(EventName)
const isDedupe = Schema.is(AutomationTriggerDedupe)

export const AutomationPlatformTriggers = Html.component({
	name: "AutomationPlatformTriggers",
	props: Schema.Struct({ ...SaveInput.fields, archived: Schema.Boolean }),
	model: Schema.Struct({
		revision: Schema.NullOr(Schema.Int),
		triggers: Triggers,
		event: Schema.NullOr(EventName),
		dedupe: Schema.String,
		pending: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
})
	.make({
		init: () => ({
			revision: null,
			triggers: [],
			event: null,
			dedupe: "",
			pending: false,
			error: null,
		}),
		update: {
			Edit: ($) =>
				$.evolve({ revision: $.props.revision, triggers: $.props.triggers, error: null }),
			Cancel: ($) => $.evolve({ revision: null, event: null, dedupe: "", error: null }),
			Event: ($, { value }) =>
				$.evolve({ event: Option.getOrNull(decodeEvent(value)), error: null }),
			Dedupe: ($, { value }) => $.evolve({ dedupe: value }),
			Add: ($) => {
				const { event, triggers } = $.model
				const dedupe = $.model.dedupe.trim()
				if (event === null || triggers.some((trigger) => trigger.event === event)) {
					return $.model
				}
				if (dedupe !== "" && !isDedupe(dedupe)) {
					return $.evolve({ error: "Use a payload field such as {{trigger.body.resource.id}}." })
				}
				return $.evolve({
					triggers: [...triggers, { event, ...(dedupe === "" ? {} : { dedupe }) }],
					event: null,
					dedupe: "",
					error: null,
				})
			},
			Remove: ($, { event }) =>
				$.evolve({ triggers: $.model.triggers.filter((trigger) => trigger.event !== event) }),
			Save: ($) =>
				$.model.pending || $.model.revision === null
					? $.model
					: $.evolve({ pending: true, error: null }).run(
							SaveTriggers.make({
								id: $.props.id,
								revision: $.model.revision,
								triggers: $.model.triggers,
							}),
						),
			Saved: ($, { error }) =>
				error === null
					? $.evolve({ revision: null, event: null, dedupe: "", pending: false, error })
					: $.evolve({ pending: false, error }),
		},
		view: (h, model) => {
			const editing = model.revision !== null
			const triggers = editing ? model.triggers : h.props.triggers
			return h.section.attr("aria-label", "Platform events").children(
				h.h2.attrs(sx(ui.label)).children("Platform events"),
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
										!editing
											? null
											: Button(h, { size: "sm", variant: "outline" })
													.disabled(model.pending)
													.on("click", Message.Remove({ event }))
													.children("Remove"),
									),
							),
						),
				editing
					? [
							Field(h, { id: "platform-event", label: "Event" }, (attrs) => [
								Select(h)
									.attrs(attrs)
									.value(model.event ?? "")
									.disabled(model.pending)
									.on("change", ({ value }) => Message.Event({ value }))
									.children(
										h.option.attr("value", "").children("Choose an event"),
										AUTOMATION_PLATFORM_EVENTS.filter(
											(event) => !triggers.some((trigger) => trigger.event === event),
										).map((event) => h.option.key(event).attr("value", event).children(event)),
									),
							]),
							Field(
								h,
								{ id: "platform-event-dedupe", label: "Deduplication field (optional)" },
								(attrs) => [
									Input(h)
										.attrs(attrs)
										.value(model.dedupe)
										.disabled(model.pending)
										.on("input", ({ value }) => Message.Dedupe({ value })),
								],
							),
							model.error === null ? null : Callout(h, "error", [model.error]),
							h.div.children(
								Button(h, { variant: "outline" })
									.disabled(model.pending || model.event === null)
									.on("click", Message.Add())
									.children("Add event"),
								Button(h)
									.disabled(model.pending)
									.on("click", Message.Save())
									.children("Save events"),
								Button(h, { variant: "outline" })
									.disabled(model.pending)
									.on("click", Message.Cancel())
									.children("Cancel"),
							),
						]
					: h.props.archived
						? null
						: Button(h, { variant: "outline" })
								.on("click", Message.Edit())
								.children("Edit platform events"),
			)
		},
	})
	.pipe(Component.provide(SaveTriggers.layer))
