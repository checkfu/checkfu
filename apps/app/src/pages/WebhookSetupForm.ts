import {
	WEBHOOK_EVENT_TYPES,
	WebhookDescription,
	WebhookEventSubscription,
} from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { ApiError, apiRequest, errorMessage, newIdempotencyKey } from "../api.ts"
import { routeLink } from "../effect-ui/Collection.ts"

const styles = stylex.create({
	setup: { maxWidth: "36rem", display: "flex", flexDirection: "column", rowGap: space.lg },
	toolbar: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
	},
	secret: { overflowWrap: "anywhere" },
	eventOption: { display: "flex", alignItems: "center", gap: space.sm },
})

const SetupDraft = Schema.Struct({
	url: Schema.String,
	description: Schema.String,
	events: Schema.Array(WebhookEventSubscription),
})
const SetupReceipt = Schema.Struct({ id: Schema.String, secret: Schema.String })
const emptySetup: typeof SetupDraft.Type = { url: "", description: "", events: [] }
const validDescription = Schema.is(WebhookDescription)

const Message = UiSchema.TaggedEnum({
	ChangedDestination: { value: Schema.String },
	ChangedDescription: { value: Schema.String },
	ToggledEvent: { event: WebhookEventSubscription },
	SubmittedSetup: {},
	CreatedEndpoint: { receipt: SetupReceipt },
	FailedSetup: { message: Schema.String, retry: Schema.Boolean },
	ClickedCloseSetup: {},
	ClickedEndpoint: { href: Schema.String },
})
const Events = UiSchema.TaggedEnum({
	Created: {},
	Closed: {},
	Opened: { href: Schema.String },
})

class CreateWebhook extends Command.Service<CreateWebhook>()("dashboard/CreateWebhook", {
	args: { ...SetupDraft.fields, key: Schema.String },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ url, description, events, key }) =>
		Effect.promise(async (signal) => {
			try {
				const created = await apiRequest("webhooks.create", {
					body: { url, description, event_types: events },
					idempotencyKey: key,
					signal,
				})
				return Message.CreatedEndpoint({
					receipt: { id: created.id, secret: created.signing_secret },
				})
			} catch (error) {
				return Message.FailedSetup({
					message: errorMessage(error),
					retry: !(error instanceof ApiError) || error.status >= 500,
				})
			}
		}),
	)
}

export const WebhookSetupForm = Html.component({
	name: "WebhookSetupForm",
	model: Schema.Struct({
		setup: SetupDraft,
		setupKey: Schema.NullOr(Schema.String),
		setupError: Schema.NullOr(Schema.String),
		creating: Schema.Boolean,
		receipt: Schema.NullOr(SetupReceipt),
	}),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: () => ({
			setup: emptySetup,
			setupKey: null,
			setupError: null,
			creating: false,
			receipt: null,
		}),
		update: {
			ChangedDestination: ($, { value }) =>
				$.model.setupKey !== null
					? $.model
					: $.evolve({ setup: { ...$.model.setup, url: value }, setupError: null }),
			ChangedDescription: ($, { value }) =>
				$.model.setupKey !== null
					? $.model
					: $.evolve({ setup: { ...$.model.setup, description: value }, setupError: null }),
			ToggledEvent: ($, { event }) => {
				const { setup, setupKey } = $.model
				if (setupKey !== null) {
					return $.model
				}
				const events = setup.events.includes(event)
					? setup.events.filter((choice) => choice !== event)
					: event === "*"
						? [event]
						: [...setup.events.filter((choice) => choice !== "*"), event]
				return $.evolve({ setup: { ...setup, events }, setupError: null })
			},
			SubmittedSetup: ($) => {
				const { setup, creating, setupKey, receipt } = $.model
				if (creating || receipt !== null || setup.events.length === 0) {
					return $.model
				}
				const url = parsePublicHttpsWebhookUrl(setup.url)
				const description = setup.description.trim()
				if (url === null || !validDescription(description)) {
					return $.model
				}
				const key = setupKey ?? newIdempotencyKey()
				return $.evolve({ creating: true, setupKey: key, setupError: null }).run(
					CreateWebhook.make({ url, description, events: setup.events, key }),
				)
			},
			CreatedEndpoint: ($, { receipt }) =>
				$.evolve({ setup: emptySetup, setupKey: null, creating: false, receipt }).emit(
					Events.Created(),
				),
			FailedSetup: ($, { message, retry }) =>
				$.evolve({
					setupError: message,
					setupKey: retry ? $.model.setupKey : null,
					creating: false,
				}),
			ClickedCloseSetup: ($) => ($.model.setupKey === null ? $.emit(Events.Closed()) : $.model),
			ClickedEndpoint: ($, { href }) => $.emit(Events.Opened({ href })),
		},
		view: (h, { setup, setupKey, creating, setupError, receipt }) => {
			if (receipt !== null) {
				const href = `/webhooks/${encodeURIComponent(receipt.id)}`
				return h.section
					.attrs({ "aria-label": "Webhook created", ...sx(styles.setup) })
					.children(
						h.h2.children("Webhook created"),
						h.p.children("Copy the signing secret before leaving this page."),
						h.code.attrs(sx(styles.secret)).children(receipt.secret),
						h.div
							.attrs(sx(styles.toolbar))
							.children(
								CopyButton(h, { props: { value: receipt.secret, label: "Copy signing secret" } }),
								routeLink(h, href, Message.ClickedEndpoint({ href }))
									.attrs(sx(ui.underlined))
									.children("Open webhook"),
								Button(h, { variant: "outline" })
									.on("click", Message.ClickedCloseSetup())
									.children("Done"),
							),
					)
			}
			const locked = setupKey !== null
			const destination = parsePublicHttpsWebhookUrl(setup.url)
			const description = setup.description.trim()
			const descriptionIsValid = validDescription(description)
			return h.form
				.attrs({ "aria-label": "Add webhook", ...sx(styles.setup) })
				.on("submit", Message.SubmittedSetup())
				.children(
					Field(
						h,
						{
							id: "webhook-destination",
							label: "Destination URL",
							...(setup.url.trim() !== "" && destination === null
								? { error: "Enter a public HTTPS URL." }
								: {}),
						},
						(attrs) => [
							Input(h)
								.attrs({
									...attrs,
									value: setup.url,
									placeholder: "https://hooks.example.com/checkfu",
								})
								.disabled(locked)
								.on("input", ({ value }) => Message.ChangedDestination({ value })),
						],
					),
					Field(
						h,
						{
							id: "webhook-description",
							label: "Description (optional)",
							...(descriptionIsValid ? {} : { error: "The description is too long." }),
						},
						(attrs) => [
							Input(h)
								.attrs({ ...attrs, value: setup.description })
								.disabled(locked)
								.on("input", ({ value }) => Message.ChangedDescription({ value })),
						],
					),
					h.details.children(
						h.summary.children(
							`Events (${setup.events.includes("*") ? "all" : setup.events.length})`,
						),
						...(["*", ...WEBHOOK_EVENT_TYPES] as const).map((event) =>
							h.label
								.attrs(sx(styles.eventOption))
								.children(
									h.input
										.attr("type", "checkbox")
										.checked(setup.events.includes(event))
										.disabled(locked)
										.on("change", Message.ToggledEvent({ event })),
									event === "*" ? "All events" : event,
								),
						),
					),
					setupError === null
						? null
						: Callout(h, "error", [
								!locked
									? setupError
									: "Checkfu could not confirm the setup. Retry to recover the same webhook.",
							]),
					h.div.attrs(sx(styles.toolbar)).children(
						Button(h, { type: "submit" })
							.disabled(
								creating ||
									setup.events.length === 0 ||
									destination === null ||
									!descriptionIsValid,
							)
							.children(creating ? "Creating…" : !locked ? "Create webhook" : "Retry setup"),
						!locked
							? Button(h, { variant: "outline" })
									.on("click", Message.ClickedCloseSetup())
									.children("Cancel")
							: null,
					),
				)
		},
	})
	.pipe(Component.provide([CreateWebhook.layer]))
