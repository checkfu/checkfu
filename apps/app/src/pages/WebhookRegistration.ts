import { webhooksCreate } from "@checkfu/sdk/fetch"
import { WebhookDescription, WebhookEventSubscription } from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { ApiError, apiRequest, errorMessage, isSignedOut, newIdempotencyKey } from "../api.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { webhookEventGroups } from "../webhook-events.ts"
import { DestinationInput } from "./WebhookDestinationInput.ts"

const styles = stylex.create({
	setup: { maxWidth: "36rem", display: "flex", flexDirection: "column", rowGap: space.lg },
	events: { display: "flex", flexDirection: "column", rowGap: space.lg, paddingTop: space.md },
	eventOption: { display: "flex", alignItems: "center", gap: space.sm },
	eventText: { paddingInlineStart: "1.5rem" },
	secret: { overflowWrap: "anywhere" },
	toolbar: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
	},
})

const SetupDraft = Schema.Struct({
	url: Schema.String,
	description: Schema.String,
	events: Schema.Array(WebhookEventSubscription),
})
const SetupReceipt = Schema.Struct({ id: Schema.String, secret: Schema.Redacted(Schema.String) })
const SetupFailure = Schema.Struct({ message: Schema.String, signedOut: Schema.Boolean })
const validDescription = Schema.is(WebhookDescription)

const Message = UiSchema.TaggedEnum({
	ClickedCloseSetup: {},
	ChangedDestination: { value: Schema.String },
	ChangedDescription: { value: Schema.String },
	SearchedEvents: { value: Schema.String },
	ToggledEvent: { event: WebhookEventSubscription },
	SubmittedSetup: {},
	CreatedEndpoint: { receipt: SetupReceipt },
	FailedSetup: { ...SetupFailure.fields, retry: Schema.Boolean },
	OpenedEndpoint: { href: Schema.String },
})

const Events = UiSchema.TaggedEnum({
	Submitted: {},
	SignedOut: {},
	Rejected: {},
	Created: {},
	Closed: {},
	OpenedEndpoint: { href: Schema.String },
})

class CreateWebhook extends Command.Service<CreateWebhook>()("dashboard/CreateWebhook", {
	args: { ...SetupDraft.fields, key: Schema.String, replay: Schema.Boolean },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ url, description, events, key, replay }) =>
		Effect.promise(async (signal) => {
			try {
				const created = await apiRequest(webhooksCreate, {
					body: { url, description, event_types: events },
					idempotencyKey: key,
					signal,
				})
				return Message.CreatedEndpoint({
					receipt: { id: created.id, secret: Redacted.make(created.signing_secret) },
				})
			} catch (error) {
				return Message.FailedSetup({
					message: errorMessage(error),
					signedOut: isSignedOut(error),
					retry: replay || !(error instanceof ApiError) || error.status >= 500,
				})
			}
		}),
	)
}

export const WebhookRegistration = Html.component({
	name: "WebhookRegistration",
	props: Schema.Struct({ signedOut: Schema.Boolean, directorySignedOut: Schema.Boolean }),
	model: Schema.Struct({
		setup: SetupDraft,
		eventSearch: Schema.String,
		setupKey: Schema.NullOr(Schema.String),
		setupError: Schema.NullOr(SetupFailure),
		creating: Schema.Boolean,
		receipt: Schema.NullOr(SetupReceipt),
	}),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: () => ({
			setup: { url: "", description: "", events: [] },
			eventSearch: "",
			setupKey: null,
			setupError: null,
			creating: false,
			receipt: null,
		}),
		update: {
			ClickedCloseSetup: ($) =>
				$.model.creating || $.model.setupKey !== null ? $.model : $.emit(Events.Closed()),
			ChangedDestination: ($, { value }) =>
				$.model.setupKey !== null
					? $.model
					: $.evolve({ setup: { ...$.model.setup, url: value }, setupError: null }),
			ChangedDescription: ($, { value }) =>
				$.model.setupKey !== null
					? $.model
					: $.evolve({ setup: { ...$.model.setup, description: value }, setupError: null }),
			SearchedEvents: ($, { value }) => $.evolve({ eventSearch: value }),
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
				const { setup, creating, setupKey } = $.model
				if (creating || setup.events.length === 0) {
					return $.model
				}
				const url = parsePublicHttpsWebhookUrl(setup.url)
				const description = setup.description.trim()
				if (url === null || !validDescription(description)) {
					return $.model
				}
				const key = setupKey ?? newIdempotencyKey()
				return $.evolve({ creating: true, setupKey: key, setupError: null })
					.emit(Events.Submitted())
					.run(
						CreateWebhook.make({
							url,
							description,
							events: setup.events,
							key,
							replay: setupKey !== null,
						}),
					)
			},
			CreatedEndpoint: ($, { receipt }) =>
				$.evolve({ setupKey: null, creating: false, receipt }).emit(Events.Created()),
			FailedSetup: ($, { message, retry, signedOut }) => {
				const next = $.evolve({
					setupError: { message, signedOut },
					setupKey: retry ? $.model.setupKey : null,
					creating: false,
				})
				if (!retry) {
					return next.emit(Events.Rejected())
				}
				return signedOut ? next.emit(Events.SignedOut()) : next
			},
			OpenedEndpoint: ($, { href }) => $.emit(Events.OpenedEndpoint({ href })),
		},
		view: (h, { setup, eventSearch, setupKey, setupError, creating, receipt }) => {
			const { signedOut, directorySignedOut } = h.props
			if (receipt !== null) {
				if (signedOut) {
					return h.p.attr("role", "status").children("Checking session…")
				}
				const secret = Redacted.value(receipt.secret)
				const href = `/webhooks/${encodeURIComponent(receipt.id)}`
				return h.section.attrs({ "aria-label": "Webhook created", ...sx(styles.setup) }).children(
					h.h2.children("Webhook created"),
					h.p.children("Copy the signing secret before leaving this page."),
					h.code.attrs(sx(styles.secret)).children(secret),
					h.div.attrs(sx(styles.toolbar)).children(
						CopyButton(h, {
							props: { value: secret, label: "Copy signing secret" },
						}),
						routeLink(h, href, Message.OpenedEndpoint({ href }))
							.attrs(sx(ui.underlined))
							.children("Open webhook"),
						Button(h, { variant: "outline" })
							.on("click", Message.ClickedCloseSetup())
							.children("Done"),
					),
				)
			}
			const setupSignedOut = signedOut || setupError?.signedOut === true || directorySignedOut
			const destinationIsValid = parsePublicHttpsWebhookUrl(setup.url) !== null
			const descriptionIsValid = validDescription(setup.description.trim())
			const eventOption = (event: WebhookEventSubscription, label: string, text: string) =>
				h.div.key(event).children(
					h.label.attrs(sx(styles.eventOption)).children(
						h.input
							.attrs({ type: "checkbox", "aria-describedby": `webhook-event-${event}` })
							.checked(setup.events.includes(event))
							.disabled(setupKey !== null)
							.on("change", Message.ToggledEvent({ event })),
						label,
					),
					h.p
						.attrs({ id: `webhook-event-${event}`, ...sx(ui.controlHint, styles.eventText) })
						.children(text),
				)
			const eventGroups = webhookEventGroups(eventSearch, setup.events)
			return h.form
				.attrs({ "aria-label": "Add webhook", ...sx(styles.setup) })
				.on("submit", Message.SubmittedSetup())
				.children(
					DestinationInput(h, {
						value: setup.url,
						disabled: setupKey !== null,
						focus: true,
						onChange: (value) => Message.ChangedDestination({ value }),
					}),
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
								.disabled(setupKey !== null)
								.on("input", ({ value }) => Message.ChangedDescription({ value })),
						],
					),
					h.details.attr("open", "").children(
						h.summary.children(
							`Events (${setup.events.includes("*") ? "all" : setup.events.length || "choose at least one"})`,
						),
						h.div.attrs(sx(styles.events)).children(
							eventOption("*", "All events", "Every event, also those added later."),
							Input(h)
								.attrs({
									type: "search",
									"aria-label": "Search events",
									placeholder: "Search events, for example fails",
								})
								.value(eventSearch)
								.on("input", ({ value }) => Message.SearchedEvents({ value }))
								.on(
									"keydown",
									({ key }) =>
										key === "Enter" ? Message.SearchedEvents({ value: eventSearch }) : undefined,
									{ preventDefault: true },
								),
							...eventGroups.map(({ title, choices }) =>
								h.fieldset
									.key(title)
									.children(
										h.legend.attrs(sx(ui.label)).children(title),
										...choices.map(({ event, text }) => eventOption(event, event, text)),
									),
							),
							eventGroups.length === 0
								? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("No event matches.")
								: null,
						),
					),
					setupSignedOut
						? Callout(h, "error", [
								setupKey === null
									? "Your session expired. Sign in again to create this webhook."
									: "Your session expired. Sign in again, then retry setup here to recover the same webhook.",
								" ",
								h.a
									.attrs({
										href: "/sign-in",
										target: "_blank",
										rel: "noopener noreferrer",
										...sx(ui.underlined),
									})
									.children("Sign in (new tab)"),
							])
						: setupError === null
							? null
							: Callout(h, "error", [
									setupKey === null
										? setupError.message
										: "Checkfu could not confirm the setup. Retry to recover the same webhook.",
								]),
					h.div.attrs(sx(styles.toolbar)).children(
						Button(h, { type: "submit" })
							.disabled(
								creating || setup.events.length === 0 || !destinationIsValid || !descriptionIsValid,
							)
							.children(
								creating ? "Creating…" : setupKey === null ? "Create webhook" : "Retry setup",
							),
						setupKey === null
							? Button(h, { variant: "outline" })
									.on("click", Message.ClickedCloseSetup())
									.children("Cancel")
							: null,
					),
				)
		},
	})
	.pipe(Component.provide([CreateWebhook.layer]))
