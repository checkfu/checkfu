import { SessionsChanged } from "../effect-ui/SessionCache.ts"
import { Chip, DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { checkfu } from "../api.ts"
import {
	actionLink,
	CollectionError,
	collectionError,
	Pager,
	Plus,
	routeLink,
} from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { sessionListSearch } from "../page-search.ts"
import { signInSearch } from "../return-to.ts"
import { sessionTitle } from "../session-title.ts"

const styles = stylex.create({
	root: { display: "contents" },
	filter: { width: "10rem" },
	empty: {
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		padding: space.xxl,
		display: "grid",
		gap: space.lg,
		justifyItems: "start",
	},
	emptyTitle: { fontSize: "1.125rem", fontWeight: 600, letterSpacing: "-0.015em" },
})
const Status = Schema.Literals(["running", "idle", "terminated"])
const SessionsProps = Schema.Struct({
	page: Schema.optionalKey(Schema.String),
	status: Schema.optionalKey(Status),
})
const SessionRow = Schema.Struct({
	id: Schema.String,
	title: Schema.NullOr(Schema.String),
	status: Status,
	archived_at: Schema.NullOr(Schema.String),
	agent: Schema.Struct({ id: Schema.String, version: Schema.Finite }),
	turn: Schema.Finite,
	updated_at: Schema.String,
})

class ListSessions extends Query.Service<ListSessions>()("dashboard/ListSessions", {
	args: SessionsProps,
	tags: [SessionsChanged],
	success: Schema.Struct({
		data: Schema.Array(SessionRow),
		next_page: Schema.NullOr(Schema.String),
	}),
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ page, status }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.sessions.list(page, status, signal),
			catch: collectionError,
		}),
	)
}

const SessionsMessage = UiSchema.TaggedEnum({
	ChangedStatus: { value: Schema.String },
	ClickedLink: { href: Schema.String },
	ClickedRetry: {},
	ChangedSessionsQuery: { signedOut: Schema.Boolean },
})

class ReloadSessions extends Command.Service<ReloadSessions>()("dashboard/ReloadSessions", {
	args: SessionsProps,
	invalidates: (args) => [ListSessions.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Sessions = Html.component({
	name: "Sessions",
	props: SessionsProps,
	model: Schema.Struct({}),
	message: SessionsMessage,
	restore: false,
	queries: {
		page: {
			query: ListSessions,
			args: ({ props }) => props,
			dropPrevious: true,
			onChange: (result) =>
				SessionsMessage.ChangedSessionsQuery({
					signedOut: Option.getOrUndefined(AsyncResult.error(result))?.signedOut === true,
				}),
		},
	},
}).make({
	init: () => ({}),
	update: {
		ClickedLink: ($, { href }) => $.run(Navigate.make({ href })),
		ChangedStatus: ($, { value }) =>
			$.run(
				Navigate.make({
					href: hrefWith("/sessions", { status: sessionListSearch({ status: value }).status }),
				}),
			),
		ClickedRetry: ($) => $.run(ReloadSessions.make($.props)),
		ChangedSessionsQuery: ($, { signedOut }) =>
			!signedOut
				? $.model
				: $.run(
						Navigate.make({
							href: hrefWith("/sign-in", signInSearch(hrefWith("/sessions", $.props))),
							replace: true,
						}),
					),
	},
	view: (h) => {
		const {
			props,
			queries: { page },
		} = h
		const result = Option.getOrUndefined(AsyncResult.value(page))
		const error = Option.getOrUndefined(AsyncResult.error(page))
		const link = (href: string) => SessionsMessage.ClickedLink({ href })
		const firstSession =
			error === undefined &&
			result?.data.length === 0 &&
			result.next_page === null &&
			props.status === undefined &&
			props.page === undefined
		const start = () =>
			actionLink(h, "/sessions/new", link("/sessions/new"), "default").children(
				Plus(h),
				"New session",
			)
		return h.div.attrs(sx(styles.root)).children(
			PageHeader(h, {
				title: "Sessions",
				description: "Conversations with an agent in an environment.",
				...(firstSession ? {} : { actions: [start()] }),
			}),
			firstSession
				? null
				: Field(
						h,
						{ id: "session-list-status", label: "Status", style: styles.filter },
						(attrs) => [
							Select(h)
								.attrs(attrs)
								.value(props.status ?? "")
								.on("change", ({ value }) => SessionsMessage.ChangedStatus({ value }))
								.children(
									h.option.attr("value", "").children("All statuses"),
									h.option.attr("value", "running").children("Running"),
									h.option.attr("value", "idle").children("Idle"),
									h.option.attr("value", "terminated").children("Terminated"),
								),
						],
					),
			error === undefined
				? null
				: Callout(h, "error", [
						error.message,
						" ",
						Button(h, { size: "sm", variant: "outline" })
							.on("click", SessionsMessage.ClickedRetry())
							.children("Try again"),
					]),
			firstSession
				? h.section
						.attrs({ "aria-label": "First session", ...sx(styles.empty) })
						.children(
							h.h2.attrs(sx(styles.emptyTitle)).children("Start your first session"),
							h.p
								.attrs(sx(ui.hint))
								.children("Choose an agent and environment, then give the agent a task."),
							start(),
						)
				: result === undefined
					? error === undefined
						? h.p.attr("role", "status").children("Loading sessions…")
						: null
					: DataTable(h, {
							rows: result.data,
							rowKey: (session) => session.id,
							empty:
								props.status === undefined
									? "No sessions yet."
									: "No matching sessions on this page.",
							columns: [
								{
									key: "title",
									heading: "Session",
									cell: (session) => {
										const from = hrefWith("/sessions", { status: props.status, page: props.page })
										const href = hrefWith(`/sessions/${encodeURIComponent(session.id)}`, {
											from: from === "/sessions" ? undefined : from,
										})
										return routeLink(h, href, link(href))
											.attrs(sx(ui.link))
											.children(sessionTitle(session) ?? shortId(session.id))
									},
								},
								{
									key: "status",
									heading: "Status",
									cell: (session) => {
										if (session.archived_at !== null) {
											return Chip(h, "Archived", "gray")
										}
										if (session.status === "running") {
											return Chip(h, "Running", "green", true)
										}
										return Chip(h, session.status === "idle" ? "Idle" : "Terminated", "gray")
									},
								},
								{
									key: "agent",
									heading: "Agent",
									cell: ({ agent }) => {
										const href = hrefWith(`/agents/${encodeURIComponent(agent.id)}`, {
											version: agent.version,
										})
										return routeLink(h, href, link(href))
											.attrs(sx(ui.codeSmall, ui.link))
											.children(`${shortId(agent.id)} v${agent.version}`)
									},
								},
								{
									key: "turns",
									heading: "Turns",
									style: ui.muted,
									cell: (session) => String(session.turn),
								},
								{
									key: "updated",
									heading: "Updated",
									style: ui.muted,
									cell: (session) => timeAgo(session.updated_at),
								},
							],
						}),
			result === undefined
				? null
				: Pager(h, {
						newest:
							props.page === undefined ? null : hrefWith("/sessions", { status: props.status }),
						next:
							result.next_page === null
								? null
								: hrefWith("/sessions", { status: props.status, page: result.next_page }),
						onNavigate: link,
					}),
		)
	},
})

export const SessionsPage = Sessions.pipe(
	Component.provide([ListSessions.layer, ReloadSessions.layer]),
)
