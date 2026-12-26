import { inboundChannelsListEvents } from "@checkfu/sdk/fetch"
import { Chip, DataTable } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { apiRequest } from "../api.ts"
import { channelEventReasons } from "../channel-setup.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const PAGE_SIZE = 20

const styles = stylex.create({
	root: { display: "grid", gap: space.md, minWidth: 0 },
	head: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: space.sm },
	text: { whiteSpace: "normal" },
	sender: { whiteSpace: "normal", overflowWrap: "anywhere" },
})

const Event = Schema.Struct({
	id: Schema.String,
	outcome: Schema.String,
	reason: Schema.optionalKey(Schema.String),
	paired: Schema.Boolean,
	sender: Schema.optionalKey(Schema.String),
	session_id: Schema.optionalKey(Schema.String),
	created_at: Schema.String,
})
type Event = typeof Event.Type

const Page = Schema.Struct({
	rows: Schema.Array(Event),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})

const Id = Schema.Struct({ id: Schema.String })

class ListEvents extends Query.InfiniteService<ListEvents>()("dashboard/ListChannelEvents", {
	args: Id,
	page: Page,
	items: (page: typeof Page.Type) => page.rows,
	key: ({ id }) => id,
	cursor: Schema.String,
	next: ({ next }, pages) =>
		next === null || pages.some(({ cursor }) => cursor === next)
			? Option.none()
			: Option.some(next),
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const result = await apiRequest(inboundChannelsListEvents, {
					path: { channel_id: id },
					query: { limit: PAGE_SIZE, page: Option.getOrUndefined(cursor) },
					signal,
				})
				return {
					rows: result.data.map(
						({ id, outcome, reason, paired, sender, session_id, created_at }) => ({
							id,
							outcome,
							...(reason === undefined ? {} : { reason }),
							paired: paired === true,
							...(sender === undefined ? {} : { sender }),
							...(session_id === undefined ? {} : { session_id }),
							created_at: String(created_at),
						}),
					),
					cursor: Option.getOrNull(cursor),
					next: result.next_page,
				}
			},
			catch: collectionError,
		}),
	)
}

class RefreshEvents extends Command.Service<RefreshEvents>()("dashboard/RefreshChannelEvents", {
	args: Id,
	invalidates: (args) => [ListEvents.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	More: {},
	Refresh: {},
})

const outcomes = new Map<
	string,
	{ readonly label: string; readonly tone: "gray" | "green" | "yellow" | "red" }
>([
	["received", { label: "Received", tone: "gray" }],
	["deduplicated", { label: "Repeated", tone: "gray" }],
	["ignored", { label: "Ignored", tone: "yellow" }],
	["replied", { label: "Replied", tone: "green" }],
	["failed", { label: "Failed", tone: "red" }],
])

// The API can name a reason this Dashboard does not know yet. Its own word then says more than nothing.
const reasons: Readonly<Record<string, string>> = channelEventReasons

const why = ({ reason, paired }: Event) =>
	reason === undefined
		? paired
			? "a pairing code linked the sender"
			: undefined
		: (reasons[reason] ?? reason)

/** What happened to a channel's deliveries, newest first, and whether its newest answer failed. */
export const ChannelEvents = Html.component({
	name: "ChannelEvents",
	props: Id,
	model: Schema.Null,
	message: Message,
	restore: false,
	queries: { events: { query: ListEvents, args: ({ props }) => ({ id: props.id }) } },
})
	.make({
		init: () => null,
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			More: ($) => $.loadMore("events"),
			Refresh: ($) => $.run(RefreshEvents.make({ id: $.props.id })),
		},
		view: (h) => {
			const page = valueOf(h.queries.events)
			const rows = page?.items
			const more = page?.more
			const error = errorOf(h.queries.events)
			// A later reply clears an earlier failure.
			const latest = rows?.find(({ outcome }) => outcome === "replied" || outcome === "failed")
			const cause = latest?.outcome === "failed" ? why(latest) : undefined
			return h.section.attrs({ "aria-labelledby": "channel-events", ...sx(styles.root) }).children(
				latest?.outcome === "failed"
					? Callout(h, "error", [
							`The last delivery failed${cause === undefined ? "" : `: ${cause}`}. `,
							h.time.attr("datetime", latest.created_at).children(timeAgo(latest.created_at)),
						])
					: null,
				h.div
					.attrs(sx(styles.head))
					.children(
						h.h2.attr("id", "channel-events").attrs(sx(ui.label)).children("Recent events"),
						Button(h, { size: "sm", variant: "ghost" })
							.disabled(h.queries.events.waiting)
							.on("click", Message.Refresh())
							.children("Refresh events"),
					),
				error === undefined
					? null
					: Callout(h, "error", [`Could not load the channel's events. ${error.message}`]),
				rows === undefined || (error !== undefined && rows.length === 0)
					? error === undefined
						? h.p.attr("role", "status").children("Loading events…")
						: null
					: DataTable(h, {
							label: "Recent events",
							rows,
							rowKey: ({ id }) => id,
							empty: "No message has reached this channel in the last 14 days.",
							stackOnSmall: true,
							columns: [
								{
									key: "outcome",
									heading: "Outcome",
									cell: ({ outcome }) => {
										const known = outcomes.get(outcome)
										return Chip(h, known?.label ?? outcome, known?.tone ?? "gray")
									},
								},
								{
									key: "reason",
									heading: "Reason",
									style: styles.text,
									cell: (event) => why(event) ?? "—",
								},
								{
									key: "sender",
									heading: "Sender",
									cell: ({ sender }) =>
										sender === undefined
											? "—"
											: h.code.attrs(sx(ui.codeSmall, styles.sender)).children(sender),
								},
								{
									key: "session",
									heading: "Session",
									cell: ({ session_id }) => {
										if (session_id === undefined) {
											return "—"
										}
										const href = `/sessions/${encodeURIComponent(session_id)}`
										return routeLink(h, href, Message.Navigate({ href }))
											.attrs(sx(ui.underlined))
											.children("Open session")
									},
								},
								{
									key: "when",
									heading: "When",
									style: ui.muted,
									cell: ({ created_at }) =>
										h.time.attr("datetime", created_at).children(timeAgo(created_at)),
								},
							],
						}),
				more?._tag === "Failed" ? Callout(h, "error", [more.error.message]) : null,
				more === undefined || more._tag === "End"
					? null
					: h.div.children(
							Button(h, { size: "sm", variant: "outline" })
								.disabled(more._tag === "Loading")
								.on("click", Message.More())
								.children("Load older events"),
						),
			)
		},
	})
	.pipe(Component.provide([ListEvents.layer, RefreshEvents.layer]))
