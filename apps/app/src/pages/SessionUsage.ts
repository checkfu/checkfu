import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema, Stream } from "effect"
import { checkfu } from "../api.ts"
import { collectionError, CollectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { SessionKey, SessionUsageChanged } from "../effect-ui/SessionData.ts"

import { providerReceiptScope, usd } from "../session-usage-format.ts"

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
	row: { display: "flex", gap: space.md },
})
type Usage = Awaited<ReturnType<typeof checkfu.sessions.usage>>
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
			try: (signal) => checkfu.sessions.usage(sessionId, signal),
			catch: collectionError,
		}),
	)
}
class RefreshUsage extends Command.Service<RefreshUsage>()("dashboard/RefreshSessionUsage", {
	args: { ...SessionKey, requests: Schema.Boolean },
	invalidates: ({ sessionId, requests }) =>
		requests ? [SessionUsageChanged] : [ReadUsage.entry({ sessionId })],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Message = UiSchema.TaggedEnum({ Toggle: {}, Refresh: {}, Poll: {} })

export const SessionUsage = Html.component({
	name: "SessionUsage",
	props: Schema.Struct({ ...SessionKey, running: Schema.Boolean }),
	model: Schema.Boolean,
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
		init: () => false,
		subscriptions: ({ props }) => [
			props.running &&
				Subscription.make("usage-while-running", props.sessionId, () =>
					Stream.tick("5 seconds").pipe(Stream.drop(1), Stream.as(Message.Poll())),
				),
		],
		update: {
			Toggle: ($) => !$.model,
			Refresh: ($) => $.run(RefreshUsage.make({ sessionId: $.props.sessionId, requests: $.model })),
			Poll: ($) => $.run(RefreshUsage.make({ sessionId: $.props.sessionId, requests: false })),
		},
		view: (h, expanded) => {
			const data = valueOf(h.queries.usage)
			const failure = errorOf(h.queries.usage)
			return h.section.attrs({ "aria-label": "Model usage", ...sx(styles.section) }).children(
				h.div.attrs(sx(styles.toolbar)).children(
					h.div.children(
						h.h2.attrs(sx(ui.medium)).children("Model usage"),
						data === undefined
							? h.p
									.attr("role", "status")
									.children(failure === undefined ? "Loading usage…" : "Usage unavailable.")
							: h.p.children(
									data.known_cost_micro_usd === null
										? "Cost unavailable"
										: `Known subtotal ${usd(data.known_cost_micro_usd)}`,
									` · ${data.requests_started} recorded ${data.requests_started === 1 ? "request" : "requests"}`,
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
				data === undefined
					? null
					: h.p
							.attrs(sx(ui.caption))
							.children(
								data.requests_started === 0
									? "No model requests have been recorded for this session."
									: `Recording since ${data.recorded_since ?? "the first recorded request"}. ${data.requests_started - data.requests_settled} pending; ${data.unpriced_requests} unpriced; ${data.unreported_usage_requests} without reported token usage.`,
								" The subtotal excludes pending and unpriced requests, earlier usage, infrastructure and tool charges. Estimates use the price saved with each request.",
								` ${providerReceiptScope}`,
							),
				failure === undefined ? null : Callout(h, "error", [failure.message]),
				!expanded
					? null
					: SessionUsageHistory(h, {
							props: { sessionId: h.props.sessionId },
							fallback: () => h.p.attr("role", "status").children("Loading requests…"),
						}),
			)
		},
	})
	.pipe(Component.provide([ReadUsage.layer, RefreshUsage.layer]))
