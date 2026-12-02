import {
	WEBHOOK_EVENT_TYPES,
	WebhookDescription,
	WebhookEventSubscription,
} from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { CopyButton } from "@checkfu/ui/clipboard"
import { DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	ApiError,
	apiRequest,
	checkfu,
	errorMessage,
	isSignedOut,
	newIdempotencyKey,
} from "../api.ts"
import type { JsonWebhook, JsonWebhookDelivery } from "../api.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { signInSearch } from "../return-to.ts"

const WebhookSigningSecret = Component.lazy("WebhookSigningSecret", () =>
	import("./WebhookSigningSecret.ts").then(({ WebhookSigningSecret }) => WebhookSigningSecret),
)

const styles = stylex.create({
	root: { display: "contents" },
	section: { display: "flex", flexDirection: "column", rowGap: space.lg },
	toolbar: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
	},
	identifier: { display: "block", fontSize: "0.75rem", lineHeight: "1rem" },
	loadMore: { alignSelf: "flex-start" },
	setup: { maxWidth: "36rem", display: "flex", flexDirection: "column", rowGap: space.lg },
	eventOption: { display: "flex", alignItems: "center", gap: space.sm },
	secret: { overflowWrap: "anywhere" },
	facts: {
		display: "grid",
		gridTemplateColumns: "max-content minmax(0, 1fr)",
		columnGap: space.xxl,
		rowGap: space.md,
	},
})

const WebhooksProps = UiSchema.TaggedEnum({
	Directory: {},
	Endpoint: { endpoint: Schema.String },
	Delivery: { endpoint: Schema.String, delivery: Schema.String },
})

const ReadFailure = Schema.Literals(["unavailable", "unauthenticated", "failed"])
const failure = (error: unknown): typeof ReadFailure.Type =>
	isSignedOut(error)
		? "unauthenticated"
		: error instanceof ApiError && error.status === 404
			? "unavailable"
			: "failed"

const Endpoint = Schema.Struct({
	id: Schema.String,
	host: Schema.String,
	name: Schema.String,
	status: Schema.String,
	active: Schema.Boolean,
})
const Delivery = Schema.Struct({
	id: Schema.String,
	eventType: Schema.String,
	eventId: Schema.String,
	status: Schema.String,
	attempts: Schema.String,
	outcome: Schema.String,
	httpStatus: Schema.String,
	created: Schema.String,
	lastAttempt: Schema.NullOr(Schema.String),
	nextAttempt: Schema.NullOr(Schema.String),
	completed: Schema.NullOr(Schema.String),
})

const SetupDraft = Schema.Struct({
	url: Schema.String,
	description: Schema.String,
	events: Schema.Array(WebhookEventSubscription),
})
const SetupReceipt = Schema.Struct({ id: Schema.String, secret: Schema.String })
const DeliveryAction = Schema.Literals(["pause", "resume"])
const validDescription = Schema.is(WebhookDescription)
const emptySetup: typeof SetupDraft.Type = { url: "", description: "", events: [] }

const endpointStatus: Record<JsonWebhook["status"], string> = {
	active: "Active",
	paused: "Paused",
	disabled_redirect: "Disabled after a redirect",
	disabled_sustained_failure: "Disabled after repeated failures",
	deleted: "Deleted",
}

const outcome: Record<NonNullable<JsonWebhookDelivery["last_outcome"]>, string> = {
	http_2xx: "Accepted by receiver",
	http_redirect: "Receiver redirected the request",
	http_4xx: "Receiver rejected the request",
	http_5xx: "Receiver error",
	timeout: "Request timed out",
	network_error: "Network error",
	invalid_destination: "Invalid destination",
}

const deliveryStatus = ({ status, attempt_count, next_attempt_at }: JsonWebhookDelivery) => {
	switch (status) {
		case "pending":
			return attempt_count === 0
				? "Queued"
				: next_attempt_at === null
					? "Pending"
					: "Retry scheduled"
		case "succeeded":
			return "Delivered"
		case "failed":
			return "Failed"
		case "skipped":
			return "Skipped"
	}
}

const endpointOf = (endpoint: JsonWebhook): typeof Endpoint.Type => ({
	id: endpoint.id,
	host: URL.parse(endpoint.url)?.hostname ?? "Unknown destination",
	name: endpoint.description,
	status: endpointStatus[endpoint.status],
	active: endpoint.status === "active",
})

const deliveryOf = (delivery: JsonWebhookDelivery): typeof Delivery.Type => ({
	id: delivery.id,
	eventType: delivery.event_type,
	eventId: delivery.event_id,
	status: deliveryStatus(delivery),
	attempts: `${delivery.attempt_count} / ${delivery.max_attempts}`,
	outcome: delivery.last_outcome === null ? "—" : outcome[delivery.last_outcome],
	httpStatus:
		delivery.last_http_status !== null && delivery.last_outcome?.startsWith("http_") === true
			? `HTTP ${delivery.last_http_status}`
			: "—",
	created: delivery.created_at,
	lastAttempt: delivery.last_attempt_at,
	nextAttempt: delivery.next_attempt_at,
	completed: delivery.completed_at,
})

const nextCursor = <A extends { readonly next: string | null; readonly cursor: string | null }>(
	last: A,
	pages: ReadonlyArray<A>,
) => {
	const next = last.next
	return next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
		? Option.none()
		: Option.some(next)
}

class ListWebhooks extends Query.InfiniteService<ListWebhooks>()("dashboard/ListWebhooks", {
	page: Schema.Struct({
		rows: Schema.Array(Endpoint),
		next: Schema.NullOr(Schema.String),
		cursor: Schema.NullOr(Schema.String),
	}),
	items: ({ rows }) => rows,
	key: ({ id }) => id,
	cursor: Schema.String,
	next: nextCursor,
	error: ReadFailure,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer((_args, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = await checkfu.webhooks.list(Option.getOrUndefined(cursor), signal)
				return {
					rows: page.data.map(endpointOf),
					next: page.next_page,
					cursor: Option.getOrNull(cursor),
				}
			},
			catch: failure,
		}),
	)
}

class ReadWebhook extends Query.Service<ReadWebhook>()("dashboard/ReadWebhook", {
	args: { endpoint: Schema.String },
	success: Schema.Struct({
		...Endpoint.fields,
		url: Schema.String,
		previousExpiresAt: Schema.NullOr(Schema.String),
	}),
	error: ReadFailure,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ endpoint }) =>
		Effect.tryPromise({
			try: (signal) =>
				checkfu.webhooks.retrieve(endpoint, signal).then((webhook) => ({
					...endpointOf(webhook),
					url: webhook.url,
					previousExpiresAt: webhook.previous_secret_expires_at,
				})),
			catch: failure,
		}),
	)
}

class ListDeliveries extends Query.InfiniteService<ListDeliveries>()("dashboard/ListDeliveries", {
	args: { endpoint: Schema.String },
	page: Schema.Struct({
		rows: Schema.Array(Delivery),
		next: Schema.NullOr(Schema.String),
		cursor: Schema.NullOr(Schema.String),
	}),
	items: ({ rows }) => rows,
	key: ({ id }) => id,
	cursor: Schema.String,
	next: nextCursor,
	error: ReadFailure,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ endpoint }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = await checkfu.webhooks.deliveries(
					endpoint,
					Option.getOrUndefined(cursor),
					signal,
				)
				return {
					rows: page.data.map(deliveryOf),
					next: page.next_page,
					cursor: Option.getOrNull(cursor),
				}
			},
			catch: failure,
		}),
	)
}

class ReadDelivery extends Query.Service<ReadDelivery>()("dashboard/ReadDelivery", {
	args: { endpoint: Schema.String, delivery: Schema.String },
	success: Delivery,
	error: ReadFailure,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ endpoint, delivery }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.webhooks.delivery(endpoint, delivery, signal).then(deliveryOf),
			catch: failure,
		}),
	)
}

const WebhooksMessage = UiSchema.TaggedEnum({
	ClickedLink: { href: Schema.String },
	ClickedMoreEndpoints: {},
	ClickedEarlierDeliveries: {},
	ClickedRefreshDeliveries: {},
	ClickedRetryEndpoints: {},
	ClickedRetryEndpoint: {},
	ClickedRetryDeliveries: {},
	ClickedRetryDelivery: {},
	ClickedSendTest: {},
	ClickedDeliveryAction: { action: DeliveryAction },
	FinishedDeliveryAction: { error: Schema.NullOr(Schema.String) },
	OpenedSigningSecret: {},
	ClosedSigningSecret: {},
	ClickedEditDestination: {},
	ClickedCancelDestination: {},
	ChangedEditedDestination: { value: Schema.String },
	SubmittedDestination: {},
	SavedDestination: {},
	FailedDestination: { message: Schema.String },
	ClickedAdd: {},
	ClickedCloseSetup: {},
	ChangedDestination: { value: Schema.String },
	ChangedDescription: { value: Schema.String },
	ToggledEvent: { event: WebhookEventSubscription },
	SubmittedSetup: {},
	CreatedEndpoint: { receipt: SetupReceipt },
	FailedSetup: { message: Schema.String, retry: Schema.Boolean },
	TestSent: { delivery: Schema.String },
	TestUnconfirmed: { signedOut: Schema.Boolean },
	ChangedWebhookQuery: { signedOut: Schema.Boolean },
})

type WebhooksMessage = typeof WebhooksMessage.Type

class ChangeDeliveryStatus extends Command.Service<ChangeDeliveryStatus>()(
	"dashboard/ChangeWebhookDeliveryStatus",
	{
		args: { endpoint: Schema.String, action: DeliveryAction },
		success: WebhooksMessage,
		invalidates: ({ endpoint }) => [ReadWebhook.entry({ endpoint }), ListWebhooks.entry({})],
	},
) {
	static readonly layer = this.toLayer(({ endpoint, action }) =>
		Effect.promise(async (signal) => {
			try {
				const input = { path: { webhook_id: endpoint }, signal }
				await (action === "pause"
					? apiRequest("webhooks.pause", input)
					: apiRequest("webhooks.resume", input))
				return WebhooksMessage.FinishedDeliveryAction({ error: null })
			} catch (error) {
				if (!signal.aborted && (!(error instanceof ApiError) || error.status >= 500)) {
					const saved = await checkfu.webhooks.retrieve(endpoint, signal).catch(() => undefined)
					if (saved?.status === (action === "pause" ? "paused" : "active")) {
						return WebhooksMessage.FinishedDeliveryAction({ error: null })
					}
				}
				return WebhooksMessage.FinishedDeliveryAction({ error: errorMessage(error) })
			}
		}),
	)
}

class CreateWebhook extends Command.Service<CreateWebhook>()("dashboard/CreateWebhook", {
	args: { ...SetupDraft.fields, key: Schema.String },
	success: WebhooksMessage,
	invalidates: () => [ListWebhooks.entry({})],
}) {
	static readonly layer = this.toLayer(({ url, description, events, key }) =>
		Effect.promise(async (signal) => {
			try {
				const created = await apiRequest("webhooks.create", {
					body: { url, description, event_types: events },
					idempotencyKey: key,
					signal,
				})
				return WebhooksMessage.CreatedEndpoint({
					receipt: { id: created.id, secret: created.signing_secret },
				})
			} catch (error) {
				return WebhooksMessage.FailedSetup({
					message: errorMessage(error),
					retry: !(error instanceof ApiError) || error.status >= 500,
				})
			}
		}),
	)
}

class UpdateDestination extends Command.Service<UpdateDestination>()(
	"dashboard/UpdateWebhookDestination",
	{
		args: { endpoint: Schema.String, url: Schema.String },
		success: WebhooksMessage,
		invalidates: ({ endpoint }) => [ReadWebhook.entry({ endpoint }), ListWebhooks.entry({})],
	},
) {
	static readonly layer = this.toLayer(({ endpoint, url }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest("webhooks.update", {
					path: { webhook_id: endpoint },
					body: { url },
					signal,
				})
				return WebhooksMessage.SavedDestination()
			} catch (error) {
				if (!signal.aborted && (!(error instanceof ApiError) || error.status >= 500)) {
					const saved = await checkfu.webhooks.retrieve(endpoint, signal).catch(() => undefined)
					if (saved?.url === url) {
						return WebhooksMessage.SavedDestination()
					}
				}
				return WebhooksMessage.FailedDestination({ message: errorMessage(error) })
			}
		}),
	)
}

class SendWebhookTest extends Command.Service<SendWebhookTest>()("dashboard/SendWebhookTest", {
	args: { endpoint: Schema.String },
	success: WebhooksMessage,
	invalidates: ({ endpoint }) => [
		ReadWebhook.entry({ endpoint }),
		ListDeliveries.entry({ endpoint }),
	],
}) {
	static readonly layer = this.toLayer(({ endpoint }) =>
		Effect.promise(async (signal) => {
			try {
				const delivery = await checkfu.webhooks.test(endpoint, signal)
				return WebhooksMessage.TestSent({ delivery: delivery.id })
			} catch (error) {
				return WebhooksMessage.TestUnconfirmed({ signedOut: isSignedOut(error) })
			}
		}),
	)
}

class ReloadWebhook extends Command.Service<ReloadWebhook>()("dashboard/ReloadWebhook", {
	args: { target: WebhooksProps },
	invalidates: ({ target: props }) => {
		switch (props._tag) {
			case "Directory":
				return [ListWebhooks.entry({})]
			case "Endpoint":
				return [ReadWebhook.entry({ endpoint: props.endpoint })]
			case "Delivery":
				return [ReadDelivery.entry({ endpoint: props.endpoint, delivery: props.delivery })]
		}
	},
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const endpointHref = (id: string) => `/webhooks/${encodeURIComponent(id)}`
const deliveryHref = (endpoint: string, delivery: string) =>
	`${endpointHref(endpoint)}/deliveries/${encodeURIComponent(delivery)}`
const Anchor = (h: Html.H<WebhooksMessage>, href: string) =>
	routeLink(h, href, WebhooksMessage.ClickedLink({ href })).attrs(sx(ui.underlined))
const Timestamp = <M>(h: Html.H<M>, at: string | null) =>
	at === null ? "—" : h.time.attr("datetime", at).children(new Date(at).toLocaleString())
const ReadError = (h: Html.H<WebhooksMessage>, text: string, message: WebhooksMessage) =>
	Callout(h, "error", [
		text,
		" ",
		Button(h, { variant: "outline", size: "sm" }).on("click", message).children("Retry"),
	])
const Loading = <M>(h: Html.H<M>, text: string) => h.p.attr("role", "status").children(text)
const observed = (result: AsyncResult.AsyncResult<unknown, typeof ReadFailure.Type>) =>
	WebhooksMessage.ChangedWebhookQuery({
		signedOut: Option.getOrUndefined(AsyncResult.error(result)) === "unauthenticated",
	})

const DestinationInput = (
	h: Html.H<WebhooksMessage>,
	value: string,
	disabled: boolean,
	onChange: (value: string) => WebhooksMessage,
) =>
	Field(
		h,
		{
			id: "webhook-destination",
			label: "Destination URL",
			...(value.trim() !== "" && parsePublicHttpsWebhookUrl(value) === null
				? { error: "Enter a public HTTPS URL." }
				: {}),
		},
		(attrs) => [
			Input(h)
				.attrs({
					...attrs,
					value,
					placeholder: "https://hooks.example.com/checkfu",
				})
				.disabled(disabled)
				.on("input", ({ value }) => onChange(value)),
		],
	)

export const Webhooks = Html.component({
	name: "Webhooks",
	props: WebhooksProps,
	model: Schema.Struct({
		sendingTest: Schema.Boolean,
		testUnconfirmed: Schema.Boolean,
		setup: Schema.NullOr(SetupDraft),
		setupKey: Schema.NullOr(Schema.String),
		setupError: Schema.NullOr(Schema.String),
		creating: Schema.Boolean,
		receipt: Schema.NullOr(SetupReceipt),
		deliveryAction: Schema.NullOr(DeliveryAction),
		deliveryActionError: Schema.NullOr(Schema.String),
		editingDestination: Schema.NullOr(
			Schema.Struct({
				original: Schema.String,
				value: Schema.String,
				saving: Schema.Boolean,
				error: Schema.NullOr(Schema.String),
			}),
		),
		destinationSaved: Schema.Boolean,
		showSigningSecret: Schema.Boolean,
	}),
	message: WebhooksMessage,
	restore: false,
	queries: {
		directory: {
			query: ListWebhooks,
			args: ({ props }) => (props._tag === "Directory" ? {} : undefined),
			onChange: observed,
		},
		endpoint: {
			query: ReadWebhook,
			args: ({ props }) => (props._tag === "Directory" ? undefined : { endpoint: props.endpoint }),
			onChange: observed,
		},
		history: {
			query: ListDeliveries,
			args: ({ props, queries }) =>
				props._tag === "Endpoint" && AsyncResult.isSuccess(queries.endpoint)
					? { endpoint: props.endpoint }
					: undefined,
			onChange: observed,
		},
		delivery: {
			query: ReadDelivery,
			args: ({ props }) =>
				props._tag === "Delivery"
					? { endpoint: props.endpoint, delivery: props.delivery }
					: undefined,
			onChange: observed,
		},
	},
})
	.make({
		init: () => ({
			sendingTest: false,
			testUnconfirmed: false,
			setup: null,
			setupKey: null,
			setupError: null,
			creating: false,
			receipt: null,
			deliveryAction: null,
			deliveryActionError: null,
			editingDestination: null,
			destinationSaved: false,
			showSigningSecret: false,
		}),
		update: {
			ClickedAdd: ($) => $.evolve({ setup: emptySetup, setupKey: null, setupError: null }),
			ClickedCloseSetup: ($) =>
				$.model.creating || $.model.setupKey !== null
					? $.model
					: $.evolve({ setup: null, setupError: null, receipt: null }),
			ChangedDestination: ($, { value }) =>
				$.model.setup === null || $.model.setupKey !== null
					? $.model
					: $.evolve({ setup: { ...$.model.setup, url: value }, setupError: null }),
			ChangedDescription: ($, { value }) =>
				$.model.setup === null || $.model.setupKey !== null
					? $.model
					: $.evolve({ setup: { ...$.model.setup, description: value }, setupError: null }),
			ToggledEvent: ($, { event }) => {
				const { setup, setupKey } = $.model
				if (setup === null || setupKey !== null) {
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
				if (creating || setup === null || setup.events.length === 0) {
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
				$.evolve({ setup: null, setupKey: null, creating: false, receipt }),
			FailedSetup: ($, { message, retry }) =>
				$.evolve({
					setupError: message,
					setupKey: retry ? $.model.setupKey : null,
					creating: false,
				}),
			ClickedLink: ($, { href }) =>
				$.evolve({ receipt: null, editingDestination: null, destinationSaved: false }).run(
					Navigate.make({ href }),
				),
			ClickedMoreEndpoints: ($) => $.loadMore("directory"),
			ClickedEarlierDeliveries: ($) => $.loadMore("history"),
			ClickedRefreshDeliveries: ($) => $.reset("history"),
			ClickedRetryEndpoints: ($) =>
				Option.getOrUndefined(AsyncResult.value($.queries.directory))?.more._tag === "Failed"
					? $.loadMore("directory")
					: $.run(ReloadWebhook.make({ target: WebhooksProps.Directory() })),
			ClickedRetryEndpoint: ($) =>
				$.props._tag === "Endpoint" ? $.run(ReloadWebhook.make({ target: $.props })) : $.model,
			ClickedRetryDeliveries: ($) =>
				Option.getOrUndefined(AsyncResult.value($.queries.history))?.more._tag === "Failed"
					? $.loadMore("history")
					: $.reset("history"),
			ClickedRetryDelivery: ($) =>
				$.props._tag === "Delivery" ? $.run(ReloadWebhook.make({ target: $.props })) : $.model,
			ClickedSendTest: ($) =>
				$.props._tag !== "Endpoint" ||
				$.model.sendingTest ||
				$.model.deliveryAction !== null ||
				$.model.editingDestination !== null ||
				!AsyncResult.isSuccess($.queries.endpoint) ||
				!$.queries.endpoint.value.active
					? $.model
					: $.evolve({ sendingTest: true, testUnconfirmed: false }).run(
							SendWebhookTest.make({ endpoint: $.props.endpoint }),
						),
			ClickedDeliveryAction: ($, { action }) => {
				const endpoint = Option.getOrUndefined(AsyncResult.value($.queries.endpoint))
				if (
					$.props._tag !== "Endpoint" ||
					endpoint === undefined ||
					$.model.sendingTest ||
					$.model.deliveryAction !== null ||
					$.model.editingDestination !== null ||
					(endpoint.active ? "pause" : "resume") !== action
				) {
					return $.model
				}
				return $.evolve({ deliveryAction: action, deliveryActionError: null }).run(
					ChangeDeliveryStatus.make({ endpoint: $.props.endpoint, action }),
				)
			},
			FinishedDeliveryAction: ($, { error }) =>
				$.evolve({ deliveryAction: null, deliveryActionError: error }),
			OpenedSigningSecret: ($) => $.evolve({ showSigningSecret: true }),
			ClosedSigningSecret: ($) => $.evolve({ showSigningSecret: false }),
			ClickedEditDestination: ($) => {
				const endpoint = Option.getOrUndefined(AsyncResult.value($.queries.endpoint))
				if (
					$.props._tag !== "Endpoint" ||
					endpoint === undefined ||
					$.model.sendingTest ||
					$.model.deliveryAction !== null ||
					$.model.editingDestination !== null
				) {
					return $.model
				}
				return $.evolve({
					editingDestination: {
						original: endpoint.url,
						value: endpoint.url,
						saving: false,
						error: null,
					},
					destinationSaved: false,
				})
			},
			ClickedCancelDestination: ($) =>
				$.model.editingDestination?.saving === true
					? $.model
					: $.evolve({ editingDestination: null }),
			ChangedEditedDestination: ($, { value }) => {
				const edit = $.model.editingDestination
				return edit === null || edit.saving
					? $.model
					: $.evolve({ editingDestination: { ...edit, value, error: null } })
			},
			SubmittedDestination: ($) => {
				const edit = $.model.editingDestination
				if ($.props._tag !== "Endpoint" || edit === null || edit.saving) {
					return $.model
				}
				const url = parsePublicHttpsWebhookUrl(edit.value)
				return url === null || url === edit.original
					? $.model
					: $.evolve({ editingDestination: { ...edit, saving: true, error: null } }).run(
							UpdateDestination.make({ endpoint: $.props.endpoint, url }),
						)
			},
			SavedDestination: ($) =>
				$.model.editingDestination === null
					? $.model
					: $.evolve({ editingDestination: null, destinationSaved: true }),
			FailedDestination: ($, { message }) => {
				const edit = $.model.editingDestination
				return edit === null
					? $.model
					: $.evolve({ editingDestination: { ...edit, saving: false, error: message } })
			},
			TestSent: ($, { delivery }) =>
				$.props._tag !== "Endpoint"
					? $.model
					: $.evolve({ sendingTest: false }).run(
							Navigate.make({ href: deliveryHref($.props.endpoint, delivery) }),
						),
			TestUnconfirmed: ($, { signedOut }) => {
				const next = $.evolve({ sendingTest: false, testUnconfirmed: true })
				return signedOut && $.props._tag === "Endpoint"
					? next.run(
							Navigate.make({
								href: hrefWith("/sign-in", signInSearch(endpointHref($.props.endpoint))),
								replace: true,
							}),
						)
					: next
			},
			ChangedWebhookQuery: ($, { signedOut }) => {
				if (!signedOut) {
					return $.model
				}
				const props = $.props
				const href =
					props._tag === "Directory"
						? "/webhooks"
						: props._tag === "Endpoint"
							? endpointHref(props.endpoint)
							: deliveryHref(props.endpoint, props.delivery)
				return $.run(
					Navigate.make({ href: hrefWith("/sign-in", signInSearch(href)), replace: true }),
				)
			},
		},
		view: (h, model) => {
			const {
				sendingTest,
				testUnconfirmed,
				setup,
				setupKey,
				setupError,
				creating,
				receipt,
				deliveryAction,
				deliveryActionError,
				editingDestination,
				destinationSaved,
				showSigningSecret,
			} = model
			const { props, queries } = h
			if (props._tag === "Directory") {
				const directory = Option.getOrUndefined(AsyncResult.value(queries.directory))
				const showError =
					AsyncResult.isFailure(queries.directory) || directory?.more._tag === "Failed"
				const destinationIsValid = setup !== null && parsePublicHttpsWebhookUrl(setup.url) !== null
				const descriptionIsValid = setup !== null && validDescription(setup.description.trim())
				return h.div.attrs(sx(styles.root)).children(
					PageHeader(h, {
						title: "Webhooks",
						focus: true,
						actions:
							setup === null && receipt === null
								? [Button(h).on("click", WebhooksMessage.ClickedAdd()).children("Add webhook")]
								: [],
					}),
					receipt === null
						? null
						: h.section.attrs({ "aria-label": "Webhook created", ...sx(styles.setup) }).children(
								h.h2.children("Webhook created"),
								h.p.children("Copy the signing secret before leaving this page."),
								h.code.attrs(sx(styles.secret)).children(receipt.secret),
								h.div.attrs(sx(styles.toolbar)).children(
									CopyButton(h, {
										props: { value: receipt.secret, label: "Copy signing secret" },
									}),
									Anchor(h, endpointHref(receipt.id)).children("Open webhook"),
									Button(h, { variant: "outline" })
										.on("click", WebhooksMessage.ClickedCloseSetup())
										.children("Done"),
								),
							),
					setup === null
						? null
						: h.form
								.attrs({ "aria-label": "Add webhook", ...sx(styles.setup) })
								.on("submit", WebhooksMessage.SubmittedSetup())
								.children(
									DestinationInput(h, setup.url, setupKey !== null, (value) =>
										WebhooksMessage.ChangedDestination({ value }),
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
												.disabled(setupKey !== null)
												.on("input", ({ value }) => WebhooksMessage.ChangedDescription({ value })),
										],
									),
									h.details.children(
										h.summary.children(
											`Events (${setup.events.includes("*") ? "all" : setup.events.length})`,
										),
										...(["*", ...WEBHOOK_EVENT_TYPES] as const).map((event) =>
											h.label.attrs(sx(styles.eventOption)).children(
												h.input
													.attr("type", "checkbox")
													.checked(setup.events.includes(event))
													.disabled(setupKey !== null)
													.on("change", WebhooksMessage.ToggledEvent({ event })),
												event === "*" ? "All events" : event,
											),
										),
									),
									setupError === null
										? null
										: Callout(h, "error", [
												setupKey === null
													? setupError
													: "Checkfu could not confirm the setup. Retry to recover the same webhook.",
											]),
									h.div.attrs(sx(styles.toolbar)).children(
										Button(h, { type: "submit" })
											.disabled(
												creating ||
													setup.events.length === 0 ||
													!destinationIsValid ||
													!descriptionIsValid,
											)
											.children(
												creating
													? "Creating…"
													: setupKey === null
														? "Create webhook"
														: "Retry setup",
											),
										setupKey === null
											? Button(h, { variant: "outline" })
													.on("click", WebhooksMessage.ClickedCloseSetup())
													.children("Cancel")
											: null,
									),
								),
					AsyncResult.isInitial(queries.directory)
						? Loading(h, "Loading webhook endpoints…")
						: null,
					showError
						? ReadError(
								h,
								"Could not load webhook endpoints.",
								WebhooksMessage.ClickedRetryEndpoints(),
							)
						: null,
					directory === undefined
						? null
						: directory.items.length === 0
							? directory.more._tag === "End" && !showError
								? h.p.children("No webhook endpoints.")
								: null
							: DataTable(h, {
									rows: directory.items,
									rowKey: ({ id }) => id,
									empty: "No webhook endpoints.",
									columns: [
										{
											key: "name",
											heading: "Endpoint",
											cell: ({ id, host, name }) =>
												Anchor(h, endpointHref(id)).children(
													name === "" ? host : `${host} · ${name}`,
												),
										},
										{ key: "status", heading: "Status", cell: ({ status }) => status },
									],
								}),
					directory === undefined || directory.more._tag === "End"
						? null
						: Button(h, { variant: "outline", size: "sm", style: styles.loadMore })
								.disabled(directory.more._tag === "Loading")
								.on("click", WebhooksMessage.ClickedMoreEndpoints())
								.children("Load more endpoints"),
				)
			}
			const endpoint = Option.getOrUndefined(AsyncResult.value(queries.endpoint))
			const endpointMissing =
				Option.getOrUndefined(AsyncResult.error(queries.endpoint)) === "unavailable"
			if (props._tag === "Endpoint") {
				const action = endpoint?.active === true ? "pause" : "resume"
				const busy = sendingTest || deliveryAction !== null || editingDestination !== null
				const editedUrl =
					editingDestination === null ? null : parsePublicHttpsWebhookUrl(editingDestination.value)
				const history = Option.getOrUndefined(AsyncResult.value(queries.history))
				const historyError =
					AsyncResult.isFailure(queries.history) || history?.more._tag === "Failed"
				return h.div.attrs(sx(styles.root)).children(
					PageHeader(h, {
						title: endpoint === undefined || endpointMissing ? "Webhook endpoint" : endpoint.host,
						id: props.endpoint,
						focus: true,
						breadcrumb: [Anchor(h, "/webhooks").children("Webhooks")],
						actions:
							endpointMissing || endpoint === undefined
								? []
								: [
										Button(h, { variant: "outline", size: "sm" })
											.disabled(busy)
											.on("click", WebhooksMessage.ClickedEditDestination())
											.children("Edit destination"),
										Button(h, { variant: "outline", size: "sm" })
											.disabled(busy)
											.on("click", WebhooksMessage.ClickedDeliveryAction({ action }))
											.children(
												deliveryAction === "pause"
													? "Pausing…"
													: deliveryAction === "resume"
														? "Resuming…"
														: action === "pause"
															? "Pause deliveries"
															: "Resume deliveries",
											),
										endpoint.active
											? Button(h, { variant: "outline", size: "sm" })
													.disabled(busy)
													.on("click", WebhooksMessage.ClickedSendTest())
													.children(sendingTest ? "Sending test…" : "Send test delivery")
											: null,
									],
					}),
					AsyncResult.isInitial(queries.endpoint) ? Loading(h, "Loading webhook endpoint…") : null,
					endpointMissing
						? Callout(h, "error", ["Webhook endpoint unavailable."])
						: AsyncResult.isFailure(queries.endpoint)
							? ReadError(
									h,
									"Could not load the webhook endpoint.",
									WebhooksMessage.ClickedRetryEndpoint(),
								)
							: null,
					endpoint === undefined || endpointMissing
						? null
						: [
								h.p.children(`Status ${endpoint.status}`),
								endpoint.name === "" ? null : h.p.children(endpoint.name),
								destinationSaved
									? h.p.attr("role", "status").children("Webhook destination saved.")
									: null,
								editingDestination === null
									? null
									: h.form
											.attrs({ "aria-label": "Edit destination", ...sx(styles.setup) })
											.on("submit", WebhooksMessage.SubmittedDestination())
											.children(
												DestinationInput(
													h,
													editingDestination.value,
													editingDestination.saving,
													(value) => WebhooksMessage.ChangedEditedDestination({ value }),
												),
												editingDestination.error === null
													? null
													: Callout(h, "error", [editingDestination.error]),
												h.div.attrs(sx(styles.toolbar)).children(
													Button(h, { type: "submit" })
														.disabled(
															editingDestination.saving ||
																editedUrl === null ||
																editedUrl === editingDestination.original,
														)
														.children(editingDestination.saving ? "Saving…" : "Save destination"),
													Button(h, { variant: "outline" })
														.disabled(editingDestination.saving)
														.on("click", WebhooksMessage.ClickedCancelDestination())
														.children("Cancel"),
												),
											),
								deliveryActionError === null ? null : Callout(h, "error", [deliveryActionError]),
								testUnconfirmed
									? Callout(h, "error", [
											"Could not confirm the test delivery. Check delivery history before sending another test.",
										])
									: null,
								h.section.attrs({ "aria-label": "Signing secret", ...sx(styles.section) }).children(
									h.h2.attrs(sx(ui.medium)).children("Signing secret"),
									showSigningSecret
										? WebhookSigningSecret(h, {
												key: endpoint.id,
												props: {
													endpoint: endpoint.id,
													previousExpiresAt: endpoint.previousExpiresAt,
												},
												onEmit: {
													Changed: () => WebhooksMessage.ClickedRetryEndpoint(),
													Closed: () => WebhooksMessage.ClosedSigningSecret(),
												},
												fallback: (result) =>
													AsyncResult.isFailure(result)
														? Callout(h, "error", [
																"Could not load the rotation form. Reload the page and try again.",
															])
														: Loading(h, "Loading rotation form…"),
											})
										: endpoint.previousExpiresAt !== null &&
											  Date.parse(endpoint.previousExpiresAt) > Date.now()
											? h.p.children(
													"The previous secret works until ",
													Timestamp(h, endpoint.previousExpiresAt),
													".",
												)
											: h.div.children(
													Button(h, { variant: "outline", size: "sm" })
														.on("click", WebhooksMessage.OpenedSigningSecret())
														.children("Rotate signing secret"),
												),
								),
								h.section.attrs({ "aria-label": "Deliveries", ...sx(styles.section) }).children(
									h.div.attrs(sx(styles.toolbar)).children(
										h.h2.attrs(sx(ui.medium)).children("Deliveries"),
										Button(h, { variant: "outline", size: "sm" })
											.disabled(queries.history.waiting || history?.more._tag === "Loading")
											.on("click", WebhooksMessage.ClickedRefreshDeliveries())
											.children("Refresh deliveries"),
									),
									AsyncResult.isInitial(queries.history) ? Loading(h, "Loading deliveries…") : null,
									historyError
										? ReadError(
												h,
												"Could not load deliveries.",
												WebhooksMessage.ClickedRetryDeliveries(),
											)
										: null,
									history === undefined
										? null
										: history.items.length === 0
											? history.more._tag === "End" && !historyError
												? h.p.children("No recent deliveries.")
												: null
											: DataTable(h, {
													rows: history.items,
													rowKey: ({ id }) => id,
													empty: "No recent deliveries.",
													columns: [
														{
															key: "event",
															heading: "Delivery",
															cell: ({ id, eventType }) =>
																Anchor(h, deliveryHref(props.endpoint, id)).children(
																	eventType,
																	" ",
																	h.span.attrs(sx(styles.identifier)).children(id),
																),
														},
														{ key: "status", heading: "Status", cell: ({ status }) => status },
														{
															key: "attempts",
															heading: "Attempts",
															cell: ({ attempts }) => attempts,
														},
														{
															key: "created",
															heading: "Created",
															cell: ({ created }) => Timestamp(h, created),
														},
													],
												}),
									history === undefined || history.more._tag === "End"
										? null
										: Button(h, { variant: "outline", size: "sm", style: styles.loadMore })
												.disabled(history.more._tag === "Loading")
												.on("click", WebhooksMessage.ClickedEarlierDeliveries())
												.children("Load earlier deliveries"),
								),
							],
				)
			}
			const delivery = Option.getOrUndefined(AsyncResult.value(queries.delivery))
			const unavailable =
				endpointMissing ||
				Option.getOrUndefined(AsyncResult.error(queries.delivery)) === "unavailable"
			const breadcrumb = () => Anchor(h, endpointHref(props.endpoint)).children("Delivery history")
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title: "Webhook delivery",
					id: props.delivery,
					focus: true,
					breadcrumb: [breadcrumb()],
				}),
				endpoint === undefined || unavailable
					? null
					: h.p.children(`${endpoint.host} · ${endpoint.status}`),
				unavailable ? Callout(h, "error", ["Delivery unavailable. ", breadcrumb()]) : null,
				!unavailable && AsyncResult.isInitial(queries.delivery)
					? Loading(h, "Loading delivery…")
					: null,
				!unavailable && AsyncResult.isFailure(queries.delivery)
					? ReadError(h, "Could not load this delivery.", WebhooksMessage.ClickedRetryDelivery())
					: null,
				delivery === undefined || unavailable
					? null
					: h.dl
							.attrs(sx(styles.facts, ui.body))
							.children(
								h.dt.children("Event"),
								h.dd.children(`${delivery.eventType} · ${delivery.eventId}`),
								h.dt.children("Status"),
								h.dd.attr("role", "status").children(delivery.status),
								h.dt.children("Attempts"),
								h.dd.children(delivery.attempts),
								h.dt.children("Last outcome"),
								h.dd.children(delivery.outcome),
								h.dt.children("Last HTTP status"),
								h.dd.children(delivery.httpStatus),
								h.dt.children("Created"),
								h.dd.children(Timestamp(h, delivery.created)),
								h.dt.children("Last attempt"),
								h.dd.children(Timestamp(h, delivery.lastAttempt)),
								h.dt.children("Next attempt"),
								h.dd.children(Timestamp(h, delivery.nextAttempt)),
								h.dt.children("Completed"),
								h.dd.children(Timestamp(h, delivery.completed)),
							),
			)
		},
	})
	.pipe(
		Component.provide([
			ListWebhooks.layer,
			ReadWebhook.layer,
			ListDeliveries.layer,
			ReadDelivery.layer,
			CreateWebhook.layer,
			UpdateDestination.layer,
			ChangeDeliveryStatus.layer,
			ReloadWebhook.layer,
			SendWebhookTest.layer,
		]),
	)
