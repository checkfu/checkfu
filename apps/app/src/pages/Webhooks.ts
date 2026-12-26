import { webhooksDelete, webhooksPause, webhooksResume, webhooksUpdate } from "@checkfu/sdk/fetch"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Head, Mount, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { readWebhookDetails, signedInForWebhookRotation, webhooks } from "../webhooks-api.ts"
import { OTHER_KEY, OTHER_KEY_STATUS } from "../../session-scope.ts"
import { ApiError, apiRequest, errorMessage, isSignedOut } from "../api.ts"
import type { JsonWebhook, JsonWebhookDelivery } from "../webhooks-api.ts"
import { WebhookDeliveryStatus } from "../effect-ui/routes.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { FocusOnMount, focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { signInSearch } from "../return-to.ts"
import { DestinationInput } from "./WebhookDestinationInput.ts"

const WebhookRegistration = Component.lazy("WebhookRegistration", () =>
	import("./WebhookRegistration.ts").then(({ WebhookRegistration }) => WebhookRegistration),
)

const WebhookSigningSecret = Component.lazy("WebhookSigningSecret", () =>
	import("./WebhookSigningSecret.ts").then(({ WebhookSigningSecret }) => WebhookSigningSecret),
)

const WebhookEventsEditor = Component.lazy("WebhookEventsEditor", () =>
	import("./WebhookEventsEditor.ts").then(({ WebhookEventsEditor }) => WebhookEventsEditor),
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
	filters: { display: "flex", flexWrap: "wrap", gap: space.sm },
	setup: { maxWidth: "36rem", display: "flex", flexDirection: "column", rowGap: space.lg },
	facts: {
		display: "grid",
		gridTemplateColumns: "max-content minmax(0, 1fr)",
		columnGap: space.xxl,
		rowGap: space.md,
	},
})

const WebhooksProps = UiSchema.TaggedEnum({
	Directory: { signedOut: Schema.Boolean },
	Endpoint: {
		endpoint: Schema.String,
		status: Schema.optionalKey(WebhookDeliveryStatus),
		signedOut: Schema.Boolean,
	},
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
	reason: Schema.NullOr(Schema.String),
	failed: Schema.Boolean,
	httpStatus: Schema.String,
	created: Schema.String,
	lastAttempt: Schema.NullOr(Schema.String),
	nextAttempt: Schema.NullOr(Schema.String),
	completed: Schema.NullOr(Schema.String),
})

const EventsTrigger = Html.ref("Webhooks.eventsTrigger", "button")
const DeleteTrigger = Html.ref("Webhooks.deleteTrigger", "button")
const DeliveryAction = Schema.Literals(["pause", "resume"])

const endpointStatus: Record<JsonWebhook["status"], string> = {
	active: "Active",
	paused: "Paused",
	disabled_redirect: "Disabled after a redirect",
	disabled_sustained_failure: "Disabled after repeated failures",
	deleted: "Deleted",
}

/** Why deliveries stopped, and what lets them go on. */
const turnedOff: Partial<Record<JsonWebhook["status"], string>> = {
	disabled_redirect:
		"The receiver answered with a redirect. Edit the destination to the address it redirects to, then resume deliveries.",
	disabled_sustained_failure:
		"Every delivery failed for 24 hours. Repair the receiver, then resume deliveries.",
}

const DeliveryFilter = Schema.UndefinedOr(WebhookDeliveryStatus)
const deliveryFilters: ReadonlyArray<{
	readonly status: typeof DeliveryFilter.Type
	readonly label: string
}> = [
	{ status: undefined, label: "All" },
	{ status: "pending", label: "Waiting" },
	{ status: "succeeded", label: "Delivered" },
	{ status: "failed", label: "Failed" },
	{ status: "skipped", label: "Skipped" },
]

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

/** A delivery's reason names a destination by its origin only: a URL's path and query can hold a secret. */
const reasonOf = (error: string) =>
	error.replaceAll(
		/https?:\/\/[^\s"'<>]*[^\s"'<>.,;:)]/gu,
		(url) => URL.parse(url)?.origin ?? "the destination",
	)

const deliveryOf = (delivery: JsonWebhookDelivery): typeof Delivery.Type => ({
	id: delivery.id,
	eventType: delivery.event_type,
	eventId: delivery.event_id,
	status: deliveryStatus(delivery),
	attempts: `${delivery.attempt_count} / ${delivery.max_attempts}`,
	outcome: delivery.last_outcome === null ? "—" : outcome[delivery.last_outcome],
	reason: delivery.last_error === null ? null : reasonOf(delivery.last_error),
	failed: delivery.status === "failed",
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
				const page = await webhooks.list(Option.getOrUndefined(cursor), signal)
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

const Limit = Schema.Struct({ label: Schema.String, ids: Schema.Array(Schema.String) })

const limitsOf = ({ filters }: JsonWebhook): ReadonlyArray<typeof Limit.Type> =>
	[
		{ label: "Agents", ids: filters.agent_ids ?? [] },
		{ label: "Sessions", ids: filters.session_ids ?? [] },
		{ label: "Automations", ids: filters.automation_ids ?? [] },
	].filter(({ ids }) => ids.length > 0)

const turnedOffOf = ({ status, last_failure_at }: JsonWebhook) => {
	const why = turnedOff[status]
	return why === undefined ? null : { why, at: last_failure_at }
}

class ReadWebhook extends Query.Service<ReadWebhook>()("dashboard/ReadWebhook", {
	args: { endpoint: Schema.String },
	success: Schema.Struct({
		...Endpoint.fields,
		url: Schema.String,
		eventTypes: Schema.Array(Schema.String),
		limits: Schema.Array(Limit),
		turnedOff: Schema.NullOr(
			Schema.Struct({ why: Schema.String, at: Schema.NullOr(Schema.String) }),
		),
		previousExpiresAt: Schema.NullOr(Schema.String),
		rotationScope: Schema.NullOr(Schema.String),
	}),
	error: ReadFailure,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ endpoint }) =>
		Effect.tryPromise({
			try: (signal) =>
				readWebhookDetails(endpoint, signal).then(({ webhook, scope }) => ({
					...endpointOf(webhook),
					url: webhook.url,
					eventTypes: webhook.event_types,
					limits: limitsOf(webhook),
					turnedOff: turnedOffOf(webhook),
					previousExpiresAt: webhook.previous_secret_expires_at,
					rotationScope: scope,
				})),
			catch: failure,
		}),
	)
}

const ReceiptAccessArgs = { endpoint: Schema.String, scope: Schema.String }

class WebhookReceiptAccess extends Query.Service<WebhookReceiptAccess>()(
	"dashboard/WebhookReceiptAccess",
	{
		args: ReceiptAccessArgs,
		success: Schema.Boolean,
		error: Schema.String,
		staleTime: 0,
		idleTimeToLive: 0,
	},
) {
	static readonly layer = this.toLayer((args) =>
		Effect.tryPromise({
			try: (signal) => signedInForWebhookRotation(args, signal),
			catch: errorMessage,
		}),
	)
}

class ReloadReceiptAccess extends Command.Service<ReloadReceiptAccess>()(
	"dashboard/ReloadWebhookReceiptAccess",
	{
		args: ReceiptAccessArgs,
		invalidates: (args) => [WebhookReceiptAccess.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

class ListDeliveries extends Query.InfiniteService<ListDeliveries>()("dashboard/ListDeliveries", {
	args: { endpoint: Schema.String, status: DeliveryFilter },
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
	static readonly layer = this.toLayer(({ endpoint, status }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = await webhooks.deliveries(
					endpoint,
					status,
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

const deliveryLists = (endpoint: string) =>
	deliveryFilters.map(({ status }) => ListDeliveries.entry({ endpoint, status }))

class ReadDelivery extends Query.Service<ReadDelivery>()("dashboard/ReadDelivery", {
	args: { endpoint: Schema.String, delivery: Schema.String },
	success: Delivery,
	error: ReadFailure,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ endpoint, delivery }) =>
		Effect.tryPromise({
			try: (signal) => webhooks.delivery(endpoint, delivery, signal).then(deliveryOf),
			catch: failure,
		}),
	)
}

const WebhooksMessage = UiSchema.TaggedEnum({
	ClickedLink: { href: Schema.String },
	ClickedMoreEndpoints: {},
	ClickedEarlierDeliveries: {},
	ClickedRefreshDeliveries: {},
	ChoseDeliveryFilter: { status: DeliveryFilter },
	ClickedRetryEndpoints: {},
	RefreshEndpoint: {},
	ClickedRetryDeliveries: {},
	ClickedRetryDelivery: {},
	ClickedSendTest: {},
	ClickedDeliveryAction: { action: DeliveryAction },
	FinishedDeliveryAction: { error: Schema.NullOr(Schema.String) },
	ClickedDelete: {},
	CanceledDelete: {},
	ConfirmedDelete: {},
	Deleted: {},
	DeleteFailed: { error: Schema.String },
	OpenedSigningSecret: {},
	ClosedSigningSecret: {},
	SubmittedRotation: {},
	RotationSignedOut: {},
	CompletedRotation: { previousExpiresAt: Schema.NullOr(Schema.String) },
	RejectedRotation: { signedOut: Schema.Boolean },
	ClickedRetryReceipt: {},
	ClickedEditDestination: {},
	ClickedCancelDestination: {},
	ClickedEditEvents: {},
	ClosedEvents: {},
	SavedEvents: {},
	ChangedEditedDestination: { value: Schema.String },
	SubmittedDestination: {},
	SavedDestination: {},
	FailedDestination: { message: Schema.String },
	ClickedAdd: {},
	ClosedRegistration: {},
	SubmittedRegistration: {},
	RegistrationSignedOut: {},
	RejectedRegistration: {},
	CreatedRegistration: {},
	TestSent: { delivery: Schema.String },
	TestFailed: { message: Schema.String, signedOut: Schema.Boolean },
	ClickedRedeliver: {},
	Redelivered: { delivery: Schema.String },
	RedeliveryRefused: { message: Schema.String, signedOut: Schema.Boolean },
	ChangedWebhookQuery: { signedOut: Schema.Boolean },
})

const RefreshAtGraceExpiry = Mount.make(
	"dashboard/RefreshWebhookAtGraceExpiry",
	{ args: { expiresAt: Schema.String } },
	(_, { expiresAt }) =>
		Effect.sleep(Math.max(0, Date.parse(expiresAt) - Date.now())).pipe(
			Effect.as(WebhooksMessage.RefreshEndpoint()),
		),
)

type WebhooksMessage = typeof WebhooksMessage.Type

const WebhookEvents = UiSchema.TaggedEnum({
	ChangedOperation: { pending: Schema.Boolean },
})
const Rotation = Schema.Literals(["closed", "open", "pending", "signed-out", "receipt"])
/** Deleting the endpoint: not asked, waiting for the confirmation, or on its way. */
const Deletion = Schema.Literals(["closed", "confirming", "deleting"])
/** Sending a failed delivery again: not asked, on its way, or refused with the API's reason. */
const Redelivery = UiSchema.TaggedEnum({
	Idle: {},
	Sending: {},
	Refused: { message: Schema.String },
})
const rotationNeedsTab = (rotation: typeof Rotation.Type) =>
	rotation === "pending" || rotation === "signed-out" || rotation === "receipt"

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
					? apiRequest(webhooksPause, input)
					: apiRequest(webhooksResume, input))
				return WebhooksMessage.FinishedDeliveryAction({ error: null })
			} catch (error) {
				if (!signal.aborted && (!(error instanceof ApiError) || error.status >= 500)) {
					const saved = await webhooks.retrieve(endpoint, signal).catch(() => undefined)
					if (saved?.status === (action === "pause" ? "paused" : "active")) {
						return WebhooksMessage.FinishedDeliveryAction({ error: null })
					}
				}
				return WebhooksMessage.FinishedDeliveryAction({ error: errorMessage(error) })
			}
		}),
	)
}

class DeleteWebhook extends Command.Service<DeleteWebhook>()("dashboard/DeleteWebhook", {
	args: { endpoint: Schema.String },
	success: WebhooksMessage,
	invalidates: () => [ListWebhooks.entry({})],
}) {
	static readonly layer = this.toLayer(({ endpoint }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest(webhooksDelete, { path: { webhook_id: endpoint }, signal })
				return WebhooksMessage.Deleted()
			} catch (error) {
				return WebhooksMessage.DeleteFailed({ error: errorMessage(error) })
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
				await apiRequest(webhooksUpdate, {
					path: { webhook_id: endpoint },
					body: { url },
					signal,
				})
				return WebhooksMessage.SavedDestination()
			} catch (error) {
				if (!signal.aborted && (!(error instanceof ApiError) || error.status >= 500)) {
					const saved = await webhooks.retrieve(endpoint, signal).catch(() => undefined)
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
	invalidates: ({ endpoint }) => [ReadWebhook.entry({ endpoint }), ...deliveryLists(endpoint)],
}) {
	static readonly layer = this.toLayer(({ endpoint }) =>
		Effect.promise(async (signal) => {
			try {
				const delivery = await webhooks.test(endpoint, signal)
				return WebhooksMessage.TestSent({ delivery: delivery.id })
			} catch (error) {
				return WebhooksMessage.TestFailed({
					message:
						error instanceof ApiError && error.status === OTHER_KEY_STATUS
							? OTHER_KEY
							: "Could not confirm the test delivery. Check delivery history before sending another test.",
					signedOut: isSignedOut(error),
				})
			}
		}),
	)
}

class RedeliverWebhook extends Command.Service<RedeliverWebhook>()("dashboard/RedeliverWebhook", {
	args: { endpoint: Schema.String, delivery: Schema.String },
	success: WebhooksMessage,
	invalidates: ({ endpoint }) => deliveryLists(endpoint),
}) {
	static readonly layer = this.toLayer(({ endpoint, delivery }) =>
		Effect.promise(async (signal) => {
			try {
				const sent = await webhooks.redeliver(endpoint, delivery, signal)
				return WebhooksMessage.Redelivered({ delivery: sent.id })
			} catch (error) {
				return WebhooksMessage.RedeliveryRefused({
					message: errorMessage(error),
					signedOut: isSignedOut(error),
				})
			}
		}),
	)
}

class ReloadWebhook extends Command.Service<ReloadWebhook>()("dashboard/ReloadWebhook", {
	args: { target: WebhooksProps, refreshHistory: Schema.optional(Schema.Boolean) },
	invalidates: ({ target: props, refreshHistory }) => {
		switch (props._tag) {
			case "Directory":
				return [ListWebhooks.entry({})]
			case "Endpoint":
				return [
					ReadWebhook.entry({ endpoint: props.endpoint }),
					...(refreshHistory === true ? deliveryLists(props.endpoint) : []),
				]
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
		Button(h, { variant: "outline", size: "sm" }).on("click", message).children("Try again"),
	])
const Loading = <M>(h: Html.H<M>, text: string) => h.p.attr("role", "status").children(text)
const observed = (result: AsyncResult.AsyncResult<unknown, typeof ReadFailure.Type>) =>
	WebhooksMessage.ChangedWebhookQuery({
		signedOut:
			!result.waiting && Option.getOrUndefined(AsyncResult.error(result)) === "unauthenticated",
	})

export const Webhooks = Html.component({
	name: "Webhooks",
	props: WebhooksProps,
	model: Schema.Struct({
		sendingTest: Schema.Boolean,
		testProblem: Schema.NullOr(Schema.String),
		registration: Schema.Literals(["closed", "draft", "pending", "signed-out", "receipt"]),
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
		editingEvents: Schema.Boolean,
		deletion: Deletion,
		deletionError: Schema.NullOr(Schema.String),
		rotation: Rotation,
		rotationScope: Schema.NullOr(Schema.String),
		rotationExpiry: Schema.NullOr(Schema.Struct({ at: Schema.String, scope: Schema.String })),
		redelivery: Redelivery,
	}),
	message: WebhooksMessage,
	events: WebhookEvents,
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
		receiptAccess: {
			query: WebhookReceiptAccess,
			args: ({ props, model }) =>
				props._tag === "Endpoint" && model.rotation === "receipt" && model.rotationScope !== null
					? { endpoint: props.endpoint, scope: model.rotationScope }
					: undefined,
			dropPrevious: true,
			restore: false,
		},
		history: {
			query: ListDeliveries,
			args: ({ props, queries }) =>
				props._tag === "Endpoint" && AsyncResult.isSuccess(queries.endpoint)
					? { endpoint: props.endpoint, status: props.status }
					: undefined,
			dropPrevious: true,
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
		head: ({ props, queries }) => {
			if (
				props._tag === "Endpoint" &&
				!props.signedOut &&
				AsyncResult.isSuccess(queries.endpoint)
			) {
				const { name, host } = queries.endpoint.value
				return [Head.title(`${name.trim() || host} · Checkfu`)]
			}
			if (props._tag === "Delivery" && AsyncResult.isSuccess(queries.delivery)) {
				return [Head.title(`Webhook delivery ${shortId(queries.delivery.value.id)} · Checkfu`)]
			}
			return []
		},
		init: () => ({
			sendingTest: false,
			testProblem: null,
			registration: "closed",
			deliveryAction: null,
			deliveryActionError: null,
			editingDestination: null,
			destinationSaved: false,
			editingEvents: false,
			deletion: "closed",
			deletionError: null,
			rotation: "closed",
			rotationScope: null,
			rotationExpiry: null,
			redelivery: Redelivery.Idle(),
		}),
		update: {
			ClickedAdd: ($) => $.evolve({ registration: "draft" }),
			ClosedRegistration: ($) => $.evolve({ registration: "closed" }),
			SubmittedRegistration: ($) =>
				$.evolve({ registration: "pending" }).emit(
					WebhookEvents.ChangedOperation({ pending: true }),
				),
			RegistrationSignedOut: ($) => $.evolve({ registration: "signed-out" }),
			RejectedRegistration: ($) =>
				$.evolve({ registration: "draft" }).emit(
					WebhookEvents.ChangedOperation({ pending: false }),
				),
			CreatedRegistration: ($) =>
				$.evolve({ registration: "receipt" })
					.emit(WebhookEvents.ChangedOperation({ pending: false }))
					.run(ReloadWebhook.make({ target: $.props })),
			ClickedLink: ($, { href }) =>
				$.evolve({ registration: "closed", editingDestination: null, destinationSaved: false }).run(
					Navigate.make({ href }),
				),
			ClickedMoreEndpoints: ($) => $.loadMore("directory"),
			ClickedEarlierDeliveries: ($) => $.loadMore("history"),
			ClickedRefreshDeliveries: ($) => $.reset("history"),
			ChoseDeliveryFilter: ($, { status }) =>
				$.props._tag === "Endpoint"
					? $.run(
							Navigate.make({
								href: hrefWith(endpointHref($.props.endpoint), { status }),
								replace: true,
							}),
						)
					: $.model,
			ClickedRetryEndpoints: ($) =>
				Option.getOrUndefined(AsyncResult.value($.queries.directory))?.more._tag === "Failed"
					? $.loadMore("directory")
					: $.run(ReloadWebhook.make({ target: $.props })),
			RefreshEndpoint: ($) =>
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
				rotationNeedsTab($.model.rotation) ||
				$.model.deliveryAction !== null ||
				$.model.editingDestination !== null ||
				!AsyncResult.isSuccess($.queries.endpoint) ||
				!$.queries.endpoint.value.active
					? $.model
					: $.evolve({ sendingTest: true, testProblem: null }).run(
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
			ClickedDelete: ($) => $.evolve({ deletion: "confirming", deletionError: null }),
			CanceledDelete: ($) =>
				$.model.deletion !== "confirming"
					? $.model
					: $.evolve({ deletion: "closed", deletionError: null }).run(
							HtmlCommand.focus(DeleteTrigger, () => Component.noop),
						),
			ConfirmedDelete: ($) =>
				$.props._tag !== "Endpoint" || $.model.deletion !== "confirming"
					? $.model
					: $.evolve({ deletion: "deleting", deletionError: null }).run(
							DeleteWebhook.make({ endpoint: $.props.endpoint }),
						),
			Deleted: ($) => $.run(Navigate.make({ href: "/webhooks", replace: true })),
			DeleteFailed: ($, { error }) => $.evolve({ deletion: "confirming", deletionError: error }),
			OpenedSigningSecret: ($) => {
				const read = $.queries.endpoint
				return AsyncResult.isSuccess(read) && !read.waiting && read.value.rotationScope !== null
					? $.evolve({ rotation: "open", rotationScope: read.value.rotationScope })
					: $.model
			},
			ClosedSigningSecret: ($) => {
				const closed = $.evolve({ rotation: "closed", rotationScope: null })
				return $.model.rotation === "receipt"
					? closed.emit(WebhookEvents.ChangedOperation({ pending: false }))
					: closed
			},
			SubmittedRotation: ($) =>
				$.evolve({ rotation: $.model.rotation === "signed-out" ? "signed-out" : "pending" }).emit(
					WebhookEvents.ChangedOperation({ pending: true }),
				),
			RotationSignedOut: ($) => $.evolve({ rotation: "signed-out" }),
			CompletedRotation: ($, { previousExpiresAt }) => {
				const props = $.props
				const scope = $.model.rotationScope
				if (props._tag !== "Endpoint" || scope === null) {
					return $.model
				}
				return $.evolve({
					rotation: "receipt",
					rotationExpiry: previousExpiresAt === null ? null : { at: previousExpiresAt, scope },
				}).run(ReloadWebhook.make({ target: props, refreshHistory: true }))
			},
			ClickedRetryReceipt: ($) =>
				$.props._tag === "Endpoint" && $.model.rotationScope !== null
					? $.run(
							ReloadReceiptAccess.make({
								endpoint: $.props.endpoint,
								scope: $.model.rotationScope,
							}),
						)
					: $.model,
			RejectedRotation: ($, { signedOut }) => {
				const props = $.props
				if (props._tag !== "Endpoint") {
					return $.model
				}
				const settled = $.evolve({ rotation: "open" }).emit(
					WebhookEvents.ChangedOperation({ pending: false }),
				)
				return signedOut
					? settled.run(
							Navigate.make({
								href: hrefWith("/sign-in", signInSearch(endpointHref(props.endpoint))),
								replace: true,
							}),
						)
					: settled.run(ReloadWebhook.make({ target: props }))
			},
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
			ClickedEditEvents: ($) => $.evolve({ editingEvents: true, destinationSaved: false }),
			ClosedEvents: ($) => $.evolve({ editingEvents: false }).run(focusWhenLost(EventsTrigger)),
			SavedEvents: ($) =>
				$.evolve({ editingEvents: false }).run(
					ReloadWebhook.make({ target: $.props }),
					focusWhenLost(EventsTrigger),
				),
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
			TestSent: ($, { delivery }) => {
				const next = $.evolve({ sendingTest: false })
				return $.props._tag !== "Endpoint" || rotationNeedsTab($.model.rotation)
					? next
					: next.run(Navigate.make({ href: deliveryHref($.props.endpoint, delivery) }))
			},
			ClickedRedeliver: ($) =>
				$.props._tag !== "Delivery" || $.model.redelivery._tag === "Sending"
					? $.model
					: $.evolve({ redelivery: Redelivery.Sending() }).run(
							RedeliverWebhook.make({ endpoint: $.props.endpoint, delivery: $.props.delivery }),
						),
			Redelivered: ($, { delivery }) => {
				const next = $.evolve({ redelivery: Redelivery.Idle() })
				return $.props._tag === "Delivery"
					? next.run(Navigate.make({ href: deliveryHref($.props.endpoint, delivery) }))
					: next
			},
			RedeliveryRefused: ($, { message, signedOut }) => {
				const next = $.evolve({ redelivery: Redelivery.Refused({ message }) })
				return signedOut && $.props._tag === "Delivery"
					? next.run(
							Navigate.make({
								href: hrefWith(
									"/sign-in",
									signInSearch(deliveryHref($.props.endpoint, $.props.delivery)),
								),
								replace: true,
							}),
						)
					: next
			},
			TestFailed: ($, { message, signedOut }) => {
				const next = $.evolve({ sendingTest: false, testProblem: message })
				return signedOut && $.props._tag === "Endpoint" && !rotationNeedsTab($.model.rotation)
					? next.run(
							Navigate.make({
								href: hrefWith("/sign-in", signInSearch(endpointHref($.props.endpoint))),
								replace: true,
							}),
						)
					: next
			},
			ChangedWebhookQuery: ($, { signedOut }) => {
				const props = $.props
				if (
					!signedOut ||
					(props._tag === "Directory" &&
						($.model.registration === "pending" ||
							$.model.registration === "signed-out" ||
							$.model.registration === "receipt")) ||
					(props._tag === "Endpoint" && rotationNeedsTab($.model.rotation))
				) {
					return $.model
				}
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
				testProblem,
				registration,
				deliveryAction,
				deliveryActionError,
				editingDestination,
				destinationSaved,
				editingEvents,
				deletion,
				deletionError,
				rotation,
				rotationScope,
				rotationExpiry,
			} = model
			const { props, queries } = h
			if (props._tag === "Directory") {
				const { signedOut } = props
				const directorySignedOut =
					(registration === "pending" || registration === "signed-out") &&
					Option.getOrUndefined(AsyncResult.error(queries.directory)) === "unauthenticated"
				const setupSignedOut = signedOut || registration === "signed-out" || directorySignedOut
				const directory = setupSignedOut
					? undefined
					: Option.getOrUndefined(AsyncResult.value(queries.directory))
				const showError =
					!setupSignedOut &&
					(AsyncResult.isFailure(queries.directory) || directory?.more._tag === "Failed")
				return h.div.attrs(sx(styles.root)).children(
					PageHeader(h, {
						title: "Webhooks",
						focus: true,
						actions:
							registration === "closed" && !signedOut
								? [
										Button(h)
											.onMount(FocusOnMount({ enabled: true, onlyWhenUnfocused: true }))
											.on("click", WebhooksMessage.ClickedAdd())
											.children("Add webhook"),
									]
								: [],
					}),
					registration === "closed"
						? null
						: WebhookRegistration(h, {
								props: { signedOut, directorySignedOut },
								onEmit: {
									Closed: () => WebhooksMessage.ClosedRegistration(),
									Submitted: () => WebhooksMessage.SubmittedRegistration(),
									SignedOut: () => WebhooksMessage.RegistrationSignedOut(),
									Rejected: () => WebhooksMessage.RejectedRegistration(),
									Created: () => WebhooksMessage.CreatedRegistration(),
									OpenedEndpoint: WebhooksMessage.ClickedLink,
								},
								fallback: (result) =>
									AsyncResult.isFailure(result)
										? Callout(h, "error", [
												"Could not load the registration form. Reload the page and try again.",
											])
										: Loading(h, "Loading registration form…"),
							}),
					showError
						? ReadError(
								h,
								"Could not load webhook endpoints.",
								WebhooksMessage.ClickedRetryEndpoints(),
							)
						: null,
					directory === undefined && (setupSignedOut || !AsyncResult.isInitial(queries.directory))
						? null
						: directory?.items.length === 0 && (directory.more._tag !== "End" || showError)
							? null
							: DataTable(h, {
									rows: directory?.items ?? [],
									...(directory === undefined ? { pending: 5 } : {}),
									rowKey: ({ id }) => id,
									stackOnSmall: true,
									empty: "No webhook endpoints.",
									columns: [
										{
											key: "name",
											heading: "Endpoint",
											cell: ({ id, host, name }) =>
												Anchor(h, endpointHref(id))
													.attrs(sx(ui.underlined, ui.cellText))
													.children(name === "" ? host : `${host} · ${name}`),
										},
										{
											key: "id",
											heading: "ID",
											cell: ({ id }) => h.span.attrs(sx(ui.codeMuted)).children(shortId(id)),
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
				const signedOut =
					props.signedOut ||
					rotation === "signed-out" ||
					Option.getOrUndefined(AsyncResult.error(queries.endpoint)) === "unauthenticated" ||
					Option.getOrUndefined(AsyncResult.error(queries.history)) === "unauthenticated"
				const details = signedOut || endpointMissing ? undefined : endpoint
				const access = queries.receiptAccess
				const receiptAllowed = AsyncResult.isSuccess(access) && !access.waiting && access.value
				const receiptError = Option.getOrUndefined(AsyncResult.error(access))
				const receiptSignedOut = AsyncResult.isSuccess(access) && !access.waiting && !access.value
				const detailsCurrent =
					details !== undefined &&
					AsyncResult.isSuccess(queries.endpoint) &&
					!queries.endpoint.waiting
				const reportedExpiry = details?.previousExpiresAt ?? null
				const confirmedExpiry =
					rotationExpiry?.scope === details?.rotationScope ? (rotationExpiry?.at ?? null) : null
				const previousExpiresAt =
					reportedExpiry === null ||
					(confirmedExpiry !== null && Date.parse(confirmedExpiry) > Date.parse(reportedExpiry))
						? confirmedExpiry
						: reportedExpiry
				const action = details?.active === true ? "pause" : "resume"
				const busy =
					sendingTest ||
					rotationNeedsTab(rotation) ||
					deliveryAction !== null ||
					deletion !== "closed" ||
					editingDestination !== null ||
					editingEvents
				const editedUrl =
					editingDestination === null ? null : parsePublicHttpsWebhookUrl(editingDestination.value)
				const history = Option.getOrUndefined(AsyncResult.value(queries.history))
				const noDeliveries =
					props.status === undefined
						? "No recent deliveries."
						: "No recent deliveries with this status."
				const historyError =
					AsyncResult.isFailure(queries.history) || history?.more._tag === "Failed"
				return h.div.attrs(sx(styles.root)).children(
					PageHeader(h, {
						title: details?.host ?? "Webhook endpoint",
						id: props.endpoint,
						focus: true,
						breadcrumb: [Anchor(h, "/webhooks").children("Webhooks")],
						actions:
							details === undefined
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
										details.active
											? Button(h, { variant: "outline", size: "sm" })
													.disabled(busy)
													.on("click", WebhooksMessage.ClickedSendTest())
													.children(sendingTest ? "Sending test…" : "Send test delivery")
											: null,
										Button(h, { variant: "destructive", size: "sm" })
											.ref(DeleteTrigger)
											.disabled(busy)
											.on("click", WebhooksMessage.ClickedDelete())
											.children("Delete"),
									],
					}),
					AsyncResult.isInitial(queries.endpoint) ? Loading(h, "Loading webhook endpoint…") : null,
					endpointMissing
						? Callout(h, "error", ["Webhook endpoint unavailable."])
						: AsyncResult.isFailure(queries.endpoint)
							? ReadError(
									h,
									"Could not load the webhook endpoint.",
									WebhooksMessage.RefreshEndpoint(),
								)
							: null,
					details === undefined
						? null
						: [
								deletion === "closed"
									? null
									: ConfirmAction(h, {
											id: "webhook-delete",
											label: "Delete webhook",
											description: `Delete the webhook to ${details.host}? Its signing secret, delivery history and waiting deliveries are deleted too. This cannot be undone.`,
											pending: deletion === "deleting",
											confirm: WebhooksMessage.ConfirmedDelete(),
											cancel: WebhooksMessage.CanceledDelete(),
										}),
								deletionError === null ? null : Callout(h, "error", [deletionError]),
								h.p.children(`Status ${details.status}`),
								details.turnedOff === null
									? null
									: Callout(h, "error", [
											"Turned off ",
											Timestamp(h, details.turnedOff.at),
											`. ${details.turnedOff.why} Then open each failed or skipped delivery below to send it again. Events from the time the webhook is off are not kept.`,
										]),
								details.name === "" ? null : h.p.children(details.name),
								destinationSaved
									? h.p.attr("role", "status").children("Webhook destination saved.")
									: null,
								editingDestination === null
									? null
									: h.form
											.attrs({ "aria-label": "Edit destination", ...sx(styles.setup) })
											.on("submit", WebhooksMessage.SubmittedDestination())
											.children(
												DestinationInput(h, {
													value: editingDestination.value,
													disabled: editingDestination.saving,
													onChange: (value) => WebhooksMessage.ChangedEditedDestination({ value }),
												}),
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
								h.section
									.key("receives")
									.attrs({ "aria-label": "Receives", ...sx(styles.section) })
									.children(
										h.h2.attrs(sx(ui.medium)).children("Receives"),
										editingEvents
											? WebhookEventsEditor(h, {
													key: props.endpoint,
													props: { endpoint: props.endpoint, events: details.eventTypes },
													onEmit: {
														Saved: () => WebhooksMessage.SavedEvents(),
														Closed: () => WebhooksMessage.ClosedEvents(),
													},
													fallback: (result) =>
														AsyncResult.isFailure(result)
															? Callout(h, "error", [
																	"Could not load the event list. Reload the page and try again.",
																])
															: Loading(h, "Loading events…"),
												})
											: h.div.children(
													Button(h, { variant: "outline", size: "sm" })
														.ref(EventsTrigger)
														.disabled(busy)
														.on("click", WebhooksMessage.ClickedEditEvents())
														.children("Edit events"),
												),
										h.dl
											.attrs(sx(styles.facts, ui.body))
											.children(
												h.dt.children("Events"),
												h.dd.children(
													details.eventTypes.includes("*")
														? "Every event"
														: details.eventTypes.join(", "),
												),
												...(details.limits.length === 0
													? [h.dt.children("From"), h.dd.children("The whole workspace")]
													: details.limits.flatMap(({ label, ids }) => [
															h.dt.children(label),
															h.dd.children(ids.join(", ")),
														])),
											),
									),
								deliveryActionError === null ? null : Callout(h, "error", [deliveryActionError]),
								testProblem === null ? null : Callout(h, "error", [testProblem]),
							],
					rotation === "closed" && details === undefined
						? null
						: h.section
								.key("signing-secret")
								.attrs({ "aria-label": "Signing secret", ...sx(styles.section) })
								.children(
									h.h2.attrs(sx(ui.medium)).children("Signing secret"),
									rotationScope !== null
										? WebhookSigningSecret(h, {
												key: props.endpoint,
												props: {
													endpoint: props.endpoint,
													scope: rotationScope,
													previousExpiresAt,
													available: detailsCurrent,
													signedOut,
													revealReceipt: receiptAllowed,
												},
												onEmit: {
													Submitted: () => WebhooksMessage.SubmittedRotation(),
													SignedOut: () => WebhooksMessage.RotationSignedOut(),
													Rotated: WebhooksMessage.CompletedRotation,
													Rejected: WebhooksMessage.RejectedRotation,
													Closed: () => WebhooksMessage.ClosedSigningSecret(),
												},
												fallback: (result) =>
													AsyncResult.isFailure(result)
														? Callout(h, "error", [
																"Could not load the rotation form. Reload the page and try again.",
															])
														: Loading(h, "Loading rotation form…"),
											})
										: previousExpiresAt !== null && Date.parse(previousExpiresAt) > Date.now()
											? h.p
													.key(previousExpiresAt)
													.onMount(RefreshAtGraceExpiry({ expiresAt: previousExpiresAt }))
													.children(
														"The previous secret works until ",
														Timestamp(h, previousExpiresAt),
														".",
													)
											: h.div.children(
													Button(h, { variant: "outline", size: "sm" })
														.disabled(!detailsCurrent || details?.rotationScope === null)
														.on("click", WebhooksMessage.OpenedSigningSecret())
														.children("Rotate signing secret"),
												),
									rotation !== "receipt"
										? null
										: receiptSignedOut
											? Callout(h, "error", [
													"Your session expired. ",
													h.a
														.attrs({
															href: "/sign-in",
															target: "_blank",
															rel: "noopener noreferrer",
															...sx(ui.underlined),
														})
														.children("Sign in (new tab)"),
													", then return here to copy the signing secret.",
												])
											: receiptError === undefined
												? null
												: ReadError(h, receiptError, WebhooksMessage.ClickedRetryReceipt()),
								),
					details === undefined
						? null
						: h.section.attrs({ "aria-label": "Deliveries", ...sx(styles.section) }).children(
								h.div.attrs(sx(styles.toolbar)).children(
									h.h2.attrs(sx(ui.medium)).children("Deliveries"),
									Button(h, { variant: "outline", size: "sm" })
										.disabled(queries.history.waiting || history?.more._tag === "Loading")
										.on("click", WebhooksMessage.ClickedRefreshDeliveries())
										.children("Refresh deliveries"),
								),
								h.div
									.attrs({ role: "group", "aria-label": "Show deliveries", ...sx(styles.filters) })
									.children(
										deliveryFilters.map(({ status, label }) =>
											Button(h, {
												variant: status === props.status ? "default" : "outline",
												size: "sm",
											})
												.disabled(rotationNeedsTab(rotation))
												.attr("aria-pressed", status === props.status ? "true" : "false")
												.on("click", WebhooksMessage.ChoseDeliveryFilter({ status }))
												.children(label),
										),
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
											? h.p.children(noDeliveries)
											: null
										: DataTable(h, {
												rows: history.items,
												rowKey: ({ id }) => id,
												empty: noDeliveries,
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
								...(delivery.reason === null
									? []
									: [h.dt.children("Reason"), h.dd.children(delivery.reason)]),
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
				delivery === undefined || unavailable || !delivery.failed
					? null
					: h.div.attrs(sx(styles.toolbar)).children(
							Button(h, { variant: "outline", size: "sm" })
								.disabled(model.redelivery._tag === "Sending")
								.on("click", WebhooksMessage.ClickedRedeliver())
								.children(model.redelivery._tag === "Sending" ? "Sending again…" : "Send again"),
						),
				model.redelivery._tag === "Refused"
					? Callout(h, "error", [`Could not send it again: ${model.redelivery.message}`])
					: null,
			)
		},
	})
	.pipe(
		Component.provide([
			ListWebhooks.layer,
			ReadWebhook.layer,
			WebhookReceiptAccess.layer,
			ReloadReceiptAccess.layer,
			ListDeliveries.layer,
			ReadDelivery.layer,
			UpdateDestination.layer,
			DeleteWebhook.layer,
			ChangeDeliveryStatus.layer,
			ReloadWebhook.layer,
			SendWebhookTest.layer,
			RedeliverWebhook.layer,
		]),
	)
