import { automationWrites } from "../resource-writes-api.ts"
import {
	AUTOMATION_PLATFORM_EVENTS,
	AutomationPlatformTrigger,
	AutomationPlatformTriggers as Triggers,
	AutomationTriggerDedupe,
} from "@checkfu/sdk/AutomationTriggers"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { AutomationCatalogPolling, AutomationPolling } from "@checkfu/sdk/AutomationPolling"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Option, Schema } from "effect"
import { errorMessage } from "../api.ts"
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
	url: poll !== null && "url" in poll ? poll.url : "",
	interval: String(poll?.every_seconds ?? 60),
	cursor: poll !== null && "url" in poll ? (poll.cursor_parameter ?? "") : "",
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
	Cancel: {},
	Event: { value: Schema.String },
	Dedupe: { value: Schema.String },
	Poll: { field: PollField, value: Schema.String },
	RemoveCatalogPoll: {},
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
				await automationWrites.update(id, { revision, platform_triggers: triggers, polling })
				return Message.Saved({ error: null })
			} catch (error) {
				return Message.Saved({ error: errorMessage(error) })
			}
		}),
	)
}

const decodeEvent = Schema.decodeUnknownOption(EventName)
const isDedupe = Schema.is(AutomationTriggerDedupe)

const Events = UiSchema.TaggedEnum({ Closed: {} })
export const AutomationTriggerEditor = Html.component({
	name: "AutomationTriggerEditor",
	props: SaveInput,
	model: Schema.Struct({
		revision: Schema.Int,
		triggers: Triggers,
		polling: PollDraft,
		catalog: Schema.NullOr(AutomationCatalogPolling),
		event: Schema.NullOr(EventName),
		dedupe: Schema.String,
		pending: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: ({ props }) => ({
			revision: props.revision,
			triggers: props.triggers,
			polling: pollDraftOf(props.polling),
			catalog: props.polling !== null && "kind" in props.polling ? props.polling : null,
			event: null,
			dedupe: "",
			pending: false,
			error: null,
		}),
		update: {
			Cancel: ($) => $.emit(Events.Closed()),
			Event: ($, { value }) =>
				$.evolve({ event: Option.getOrNull(decodeEvent(value)), error: null }),
			Dedupe: ($, { value }) => $.evolve({ dedupe: value }),
			Poll: ($, { field, value }) =>
				$.evolve({ polling: { ...$.model.polling, [field]: value }, error: null }),
			RemoveCatalogPoll: ($) =>
				$.evolve({ polling: pollDraftOf(null), catalog: null, error: null }),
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
				const { pending, revision, triggers, catalog } = $.model
				if (pending) {
					return $.model
				}
				const polling =
					catalog === null
						? pollingOf($.model.polling)
						: decodePoll({
								...catalog,
								every_seconds: Number($.model.polling.interval),
							})
				if (Option.isNone(polling)) {
					return $.evolve({
						error:
							catalog === null
								? "Check the polling URL, interval, cursor parameter, and credential IDs."
								: "Use a polling interval from 60 to 86400 seconds.",
					})
				}
				return $.evolve({ pending: true, error: null }).run(
					SaveTriggers.make({ id: $.props.id, revision, triggers, polling: polling.value }),
				)
			},
			Saved: ($, { error }) =>
				error === null ? $.emit(Events.Closed()) : $.evolve({ pending: false, error }),
		},
		view: (h, model) => {
			const { triggers } = model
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
			return h.div.children(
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
										Button(h, { size: "sm", variant: "outline" })
											.disabled(model.pending)
											.on("click", Message.Remove({ event }))
											.children("Remove"),
									),
							),
						),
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
				model.catalog === null
					? [
							pollField(
								"url",
								"Polling endpoint",
								"Enter a public HTTPS URL. Clear it to disable polling.",
							),
							pollField("cursor", "Cursor query parameter (optional)", "Defaults to cursor."),
							h.details.children(
								h.summary.children("Polling credential"),
								pollField("vault", "Vault ID"),
								pollField("credential", "Credential ID"),
							),
						]
					: [
							h.p.children(`${model.catalog.source} · ${model.catalog.poll}`),
							Button(h, { variant: "outline" })
								.disabled(model.pending)
								.on("click", Message.RemoveCatalogPoll())
								.children("Remove catalog poll"),
						],
				pollField("interval", "Interval in seconds", "60 to 86400 seconds"),
				model.error === null ? null : Callout(h, "error", [model.error]),
				h.div.children(
					Button(h, { variant: "outline" })
						.disabled(model.pending || model.event === null)
						.on("click", Message.Add())
						.children("Add event"),
					Button(h).disabled(model.pending).on("click", Message.Save()).children("Save triggers"),
					Button(h, { variant: "outline" })
						.disabled(model.pending)
						.on("click", Message.Cancel())
						.children("Cancel"),
				),
			)
		},
	})
	.pipe(Component.provide(SaveTriggers.layer))
