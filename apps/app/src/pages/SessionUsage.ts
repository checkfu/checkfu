import { sessionsUpdate } from "@checkfu/sdk/fetch"
import { SessionModelSpendLimit } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema, Stream } from "effect"
import { sessionPanels } from "../session-panel-api.ts"
import { ApiError, apiRequest, checkfu, errorMessage } from "../api.ts"
import { collectionError, CollectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ReadSession, SessionKey, SessionUsageChanged } from "../effect-ui/SessionData.ts"

import {
	editModelSpendLimit,
	parseModelSpendLimit,
	providerReceiptScope,
	usd,
} from "../session-usage-format.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const SessionUsageHistory = Component.lazy("SessionUsageHistory", () =>
	import("./SessionUsageHistory.ts").then(({ SessionUsageHistory }) => SessionUsageHistory),
)

const styles = stylex.create({
	section: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		padding: space.xl,
	},
	toolbar: {
		display: "flex",
		flexWrap: "wrap",
		justifyContent: "space-between",
		alignItems: "center",
		gap: space.md,
	},
	row: { display: "flex", flexWrap: "wrap", gap: space.sm },
})
type Usage = Awaited<ReturnType<typeof sessionPanels.usage>>
const Usage = Schema.declare<Usage>(
	(value): value is Usage =>
		typeof value === "object" && value !== null && "requests_started" in value,
)
class ReadUsage extends Query.Service<ReadUsage>()("dashboard/ReadSessionUsage", {
	args: SessionKey,
	success: Usage,
	error: CollectionError,
	staleTime: 0,
	tags: [SessionUsageChanged],
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: (signal) => sessionPanels.usage(sessionId, signal),
			catch: collectionError,
		}),
	)
}
class RefreshUsage extends Command.Service<RefreshUsage>()("dashboard/RefreshSessionUsage", {
	args: { ...SessionKey, scope: Schema.Literals(["poll", "summary", "history"]) },
	invalidates: ({ sessionId, scope }) => {
		const summary = ReadUsage.entry({ sessionId })
		if (scope === "poll") {
			return [summary]
		}
		return [ReadSession.entry({ sessionId }), scope === "history" ? SessionUsageChanged : summary]
	},
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Message = UiSchema.TaggedEnum({
	Toggle: {},
	Refresh: {},
	Poll: {},
	EditLimit: {},
	CancelLimit: {},
	ChangeLimit: { value: Schema.String },
	SaveLimit: {},
	LimitSaved: {},
	LimitFailed: { error: Schema.String },
})

class SaveLimit extends Command.Service<SaveLimit>()("dashboard/SaveSessionModelSpendLimit", {
	args: { ...SessionKey, limit: Schema.NullOr(SessionModelSpendLimit) },
	success: Message,
	invalidates: ({ sessionId }) => [ReadSession.entry({ sessionId })],
}) {
	static readonly layer = this.toLayer(({ sessionId, limit }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest(sessionsUpdate, {
					path: { session_id: sessionId },
					body: { model_spend_limit_micro_usd: limit },
					signal,
				})
				return Message.LimitSaved()
			} catch (error) {
				if (!signal.aborted && (!(error instanceof ApiError) || error.status >= 500)) {
					const saved = await checkfu.sessions.retrieve(sessionId, signal).catch(() => undefined)
					if (saved !== undefined && (saved.model_spend_limit_micro_usd ?? null) === limit) {
						return Message.LimitSaved()
					}
				}
				return Message.LimitFailed({ error: errorMessage(error) })
			}
		}),
	)
}

export const SessionUsage = Html.component({
	name: "SessionUsage",
	props: Schema.Struct({
		...SessionKey,
		running: Schema.Boolean,
		readOnly: Schema.optionalKey(Schema.Boolean),
		limit: Schema.optionalKey(SessionModelSpendLimit),
	}),
	model: Schema.Struct({
		expanded: Schema.Boolean,
		draft: Schema.NullOr(Schema.String),
		saving: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		usage: {
			query: ReadUsage,
			args: ({ props: { sessionId } }) => ({ sessionId }),
			restore: false,
		},
	},
})
	.make({
		init: () => ({ expanded: false, draft: null, saving: false, error: null }),
		onPropsChange: (props, previous) =>
			previous.sessionId === props.sessionId && previous.running && !props.running
				? Message.Poll()
				: undefined,
		subscriptions: ({ props, queries }) => [
			props.running &&
				!queries.usage.waiting &&
				Subscription.make("usage-while-running", props.sessionId, () =>
					Stream.tick("5 seconds").pipe(
						Stream.drop(1),
						Stream.filter(() => document.visibilityState !== "hidden" && navigator.onLine),
						Stream.as(Message.Poll()),
					),
				),
		],
		update: {
			Toggle: ($) => $.evolve({ expanded: !$.model.expanded }),
			Refresh: ($) =>
				$.run(
					RefreshUsage.make({
						sessionId: $.props.sessionId,
						scope: $.model.expanded ? "history" : "summary",
					}),
				),
			EditLimit: ($) => $.evolve({ draft: editModelSpendLimit($.props.limit), error: null }),
			CancelLimit: ($) => $.evolve({ draft: null, error: null }),
			ChangeLimit: ($, { value }) => $.evolve({ draft: value, error: null }),
			SaveLimit: ($) => {
				const { draft, saving } = $.model
				const limit = draft === null ? undefined : parseModelSpendLimit(draft)
				return $.props.readOnly === true ||
					saving ||
					limit === undefined ||
					limit === ($.props.limit ?? null)
					? $.model
					: $.evolve({ saving: true, error: null }).run(
							SaveLimit.make({ sessionId: $.props.sessionId, limit }),
						)
			},
			LimitSaved: ($) => $.evolve({ draft: null, saving: false, error: null }),
			LimitFailed: ($, { error }) => $.evolve({ saving: false, error }),
			Poll: ($) => $.run(RefreshUsage.make({ sessionId: $.props.sessionId, scope: "poll" })),
		},
		view: (h, { expanded, draft, saving, error: saveError }) => {
			const limit = h.props.limit
			const nextLimit = draft === null ? undefined : parseModelSpendLimit(draft)
			const data = valueOf(h.queries.usage)
			const failure = errorOf(h.queries.usage)
			const incomplete =
				data === undefined
					? []
					: (
							[
								[data.requests_started - data.requests_settled, "pending"],
								[data.unpriced_requests, "unpriced"],
								[data.unreported_usage_requests, "without reported token usage"],
							] as const
						).flatMap(([count, what]) => (count === 0 ? [] : [`${count} ${what}`]))
			return h.section.attrs({ "aria-label": "Model usage", ...sx(styles.section) }).children(
				h.div.attrs(sx(styles.toolbar)).children(
					h.div.children(
						h.h2.attrs(sx(ui.medium)).children("Model usage"),
						data === undefined
							? h.p
									.attr("role", "status")
									.children(failure === undefined ? "Loading usage…" : "Usage unavailable.")
							: h.p.children(
									data.requests_started === 0
										? "No metered requests yet"
										: `${
												data.known_cost_micro_usd === null
													? "Cost unavailable"
													: `Known subtotal ${usd(data.known_cost_micro_usd)}`
											} · ${data.requests_started} metered ${data.requests_started === 1 ? "request" : "requests"}`,
								),
					),
					h.div.attrs(sx(styles.row)).children(
						Button(h, { size: "sm", variant: "ghost" })
							.attr("aria-expanded", expanded ? "true" : "false")
							.on("click", Message.Toggle())
							.children(expanded ? "Hide requests" : "Show requests"),
						Button(h, { size: "sm", variant: "ghost" })
							.disabled(h.queries.usage.waiting)
							.on("click", Message.Refresh())
							.children("Refresh usage"),
					),
				),
				h.div
					.attrs(sx(styles.toolbar))
					.children(
						h.p.children(
							limit === undefined ? "No model spend limit" : `Model spend limit ${usd(limit)}`,
						),
						h.props.readOnly === true || draft !== null
							? null
							: Button(h, { size: "sm", variant: "outline" })
									.on("click", Message.EditLimit())
									.children("Edit spend limit"),
					),
				draft === null || h.props.readOnly === true
					? null
					: h.form.on("submit", Message.SaveLimit()).children(
							Field(
								h,
								{
									id: "session-model-spend-limit",
									label: "Model spend limit (USD)",
									description:
										"Leave empty for no limit. This applies to Checkfu-managed requests. Requests already in flight can finish.",
									...(nextLimit === undefined
										? { error: "Enter a dollar amount with at most six decimal places." }
										: {}),
								},
								(attrs) => [
									Input(h)
										.attrs({ ...attrs, inputmode: "decimal" })
										.value(draft)
										.disabled(saving)
										.on("input", ({ value }) => Message.ChangeLimit({ value })),
								],
							),
							saveError === null ? null : Callout(h, "error", [saveError]),
							h.div.attrs(sx(styles.row)).children(
								Button(h, { type: "submit", size: "sm" })
									.disabled(saving || nextLimit === undefined || nextLimit === (limit ?? null))
									.children("Save spend limit"),
								Button(h, { size: "sm", variant: "ghost" })
									.disabled(saving)
									.on("click", Message.CancelLimit())
									.children("Cancel"),
							),
						),
				data === undefined
					? null
					: h.p
							.attrs(sx(ui.caption))
							.children(
								...(data.requests_started === 0
									? ["Metered requests appear when Checkfu tracks their cost or token usage."]
									: [
											"Recording since ",
											data.recorded_since === null
												? "the first recorded request"
												: h.time
														.attr("datetime", data.recorded_since)
														.children(new Date(data.recorded_since).toLocaleString()),
											".",
											incomplete.length === 0 ? null : ` ${incomplete.join("; ")}.`,
										]),
								expanded
									? ` The subtotal excludes pending and unpriced requests, earlier usage, infrastructure and tool charges. Estimates use the price saved with each request. ${providerReceiptScope}`
									: null,
							),
				limit === undefined || data === undefined || data.unpriced_requests === 0
					? null
					: Callout(h, "info", [
							"This session has unpriced requests. Remove the limit or start a new session to continue.",
						]),
				failure === undefined ? null : Callout(h, "error", [failure.message]),
				!expanded
					? null
					: SessionUsageHistory(h, {
							props: { sessionId: h.props.sessionId },
							fallback: (result) => loadingPart(h, result, "requests"),
						}),
			)
		},
	})
	.pipe(Component.provide([ReadUsage.layer, RefreshUsage.layer, SaveLimit.layer]))
