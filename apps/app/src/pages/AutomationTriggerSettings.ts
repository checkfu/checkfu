import {
	AUTOMATION_PLATFORM_EVENTS,
	AutomationPlatformTrigger,
	AutomationPlatformTriggers as Triggers,
	AutomationTriggerDedupe,
} from "@checkfu/sdk/AutomationTriggers"
import { AutomationIncomingTrigger, AutomationPolling } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Option, Schema } from "effect"
import { checkfu, errorMessage } from "../api.ts"
import { GetAutomation } from "../effect-ui/AutomationReads.ts"

const EventName = AutomationPlatformTrigger.fields.event
const SaveInput = Schema.Struct({
	id: Schema.String,
	revision: Schema.Int,
	triggers: Triggers,
	polling: Schema.NullOr(AutomationPolling),
})
const PollField = Schema.Literals(["url", "interval", "cursor", "vault", "credential"])
const PollDraft = Schema.Struct({
	url: Schema.String,
	interval: Schema.String,
	cursor: Schema.String,
	vault: Schema.String,
	credential: Schema.String,
})
const pollDraftOf = (poll: AutomationPolling | null): typeof PollDraft.Type => ({
	url: poll?.url ?? "",
	interval: String(poll?.every_seconds ?? 60),
	cursor: poll?.cursor_parameter ?? "",
	vault: poll?.credential?.vault_id ?? "",
	credential: poll?.credential?.credential_id ?? "",
})
const decodePoll = Schema.decodeUnknownOption(AutomationPolling)
const pollingOf = ({ url, interval, cursor, vault, credential }: typeof PollDraft.Type) =>
	url.trim() === ""
		? Option.some(null)
		: decodePoll({
				url: url.trim(),
				every_seconds: Number(interval),
				...(cursor.trim() === "" ? {} : { cursor_parameter: cursor.trim() }),
				...(vault.trim() === "" && credential.trim() === ""
					? {}
					: { credential: { vault_id: vault.trim(), credential_id: credential.trim() } }),
			})
const Message = UiSchema.TaggedEnum({
	Edit: {},
	Cancel: {},
	Event: { value: Schema.String },
	Dedupe: { value: Schema.String },
	Poll: { field: PollField, value: Schema.String },
	Add: {},
	Remove: { event: EventName },
	Save: {},
	Saved: { error: Schema.NullOr(Schema.String) },
})

class SaveTriggers extends Command.Service<SaveTriggers>()("dashboard/SaveAutomationTriggers", {
	args: SaveInput,
	success: Message,
	invalidates: ({ id }) => [GetAutomation.entry({ id })],
}) {
	static readonly layer = this.toLayer(({ id, revision, triggers, polling }) =>
		Effect.promise(async () => {
			try {
				await checkfu.automations.update(id, { revision, platform_triggers: triggers, polling })
				return Message.Saved({ error: null })
			} catch (error) {
				return Message.Saved({ error: errorMessage(error) })
			}
		}),
	)
}

const decodeEvent = Schema.decodeUnknownOption(EventName)
const isDedupe = Schema.is(AutomationTriggerDedupe)

export const AutomationTriggerSettings = Html.component({
	name: "AutomationTriggerSettings",
	props: Schema.Struct({
		...SaveInput.fields,
		archived: Schema.Boolean,
		incoming: Schema.Array(AutomationIncomingTrigger),
		integrations_href: Schema.String,
		last_poll: Schema.optionalKey(
			Schema.Struct({ at: Schema.String, problem: Schema.NullOr(Schema.String) }),
		),
	}),
	model: Schema.Struct({
		revision: Schema.NullOr(Schema.Int),
		triggers: Triggers,
		polling: PollDraft,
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
			polling: pollDraftOf(null),
			event: null,
			dedupe: "",
			pending: false,
			error: null,
		}),
		update: {
			Edit: ($) =>
				$.evolve({
					revision: $.props.revision,
					triggers: $.props.triggers,
					polling: pollDraftOf($.props.polling),
					error: null,
				}),
			Cancel: ($) => $.evolve({ revision: null, event: null, dedupe: "", error: null }),
			Event: ($, { value }) =>
				$.evolve({ event: Option.getOrNull(decodeEvent(value)), error: null }),
			Dedupe: ($, { value }) => $.evolve({ dedupe: value }),
			Poll: ($, { field, value }) =>
				$.evolve({ polling: { ...$.model.polling, [field]: value }, error: null }),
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
			Save: ($) => {
				const { pending, revision, triggers } = $.model
				if (pending || revision === null) {
					return $.model
				}
				const polling = pollingOf($.model.polling)
				if (Option.isNone(polling)) {
					return $.evolve({
						error: "Check the polling URL, interval, cursor parameter, and credential IDs.",
					})
				}
				return $.evolve({ pending: true, error: null }).run(
					SaveTriggers.make({ id: $.props.id, revision, triggers, polling: polling.value }),
				)
			},
			Saved: ($, { error }) =>
				error === null
					? $.evolve({ revision: null, event: null, dedupe: "", pending: false, error })
					: $.evolve({ pending: false, error }),
		},
		view: (h, model) => {
			const editing = model.revision !== null
			const triggers = editing ? model.triggers : h.props.triggers
			const pollField = (field: typeof PollField.Type, label: string, description?: string) =>
				Field(
					h,
					{ id: `poll-${field}`, label, ...(description === undefined ? {} : { description }) },
					(attrs) => [
						Input(h)
							.attrs(attrs)
							.value(model.polling[field])
							.disabled(model.pending)
							.on("input", ({ value }) => Message.Poll({ field, value })),
					],
				)
			return h.section.attr("aria-label", "Workflow triggers").children(
				h.h2.attrs(sx(ui.label)).children("Workflow triggers"),
				h.h3.attrs(sx(ui.label)).children("Incoming endpoints"),
				h.props.incoming.length === 0
					? null
					: h.ul.children(
							h.props.incoming.map(({ id, type, event }) =>
								h.li.key(id).children(event === undefined ? type : `${type} · ${event}`),
							),
						),
				h.a.attr("href", h.props.integrations_href).children("Manage incoming endpoints"),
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
							h.h3.attrs(sx(ui.label)).children("Polling"),
							pollField(
								"url",
								"Polling endpoint",
								"Enter a public HTTPS URL. Clear it to disable polling.",
							),
							pollField("interval", "Interval in seconds", "60 to 86400 seconds"),
							pollField("cursor", "Cursor query parameter (optional)", "Defaults to cursor."),
							h.details.children(
								h.summary.children("Polling credential"),
								pollField("vault", "Vault ID"),
								pollField("credential", "Credential ID"),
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
									.children("Save triggers"),
								Button(h, { variant: "outline" })
									.disabled(model.pending)
									.on("click", Message.Cancel())
									.children("Cancel"),
							),
						]
					: [
							h.h3.attrs(sx(ui.label)).children("Polling"),
							h.props.polling === null
								? h.p.attrs(sx(ui.hint)).children("Polling is off.")
								: h.p.children(`Every ${h.props.polling.every_seconds} seconds`),
							h.props.last_poll === undefined
								? null
								: h.p
										.attrs(sx(ui.hint))
										.children(
											`Last checked ${timeAgo(h.props.last_poll.at)}.`,
											h.props.last_poll.problem === null ? null : ` ${h.props.last_poll.problem}`,
										),
							h.props.archived
								? null
								: Button(h, { variant: "outline" })
										.on("click", Message.Edit())
										.children("Edit triggers"),
						],
			)
		},
	})
	.pipe(Component.provide(SaveTriggers.layer))
