import { sessionsList } from "@checkfu/sdk/fetch"
import { mayWrite, ReadRole, RetryRole, accessFailure } from "../effect-ui/WorkspaceRole.ts"
import { SessionsChanged } from "../effect-ui/SessionCache.ts"
import { Chip, DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { color, radius, screen, space } from "@checkfu/ui/tokens.stylex"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { MAX_QUERY_INTEGER, MAX_TITLE_LENGTH } from "@checkfu/sdk/Limits"
import { apiRequest, checkfu } from "../api.ts"
import {
	actionLink,
	collectionError,
	CollectionError,
	Plus,
	routeLink,
} from "../effect-ui/Collection.ts"
import { retryButton } from "../effect-ui/RetryButton.ts"
import { Pager } from "../effect-ui/CollectionPager.ts"
import { FocusFragmentTarget } from "../effect-ui/FocusOnMount.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { DashboardRoute } from "../effect-ui/routes.ts"
import { sessionListSearch } from "../page-search.ts"
import type { SessionListSearch } from "../page-search.ts"
import { signInSearch } from "../return-to.ts"
import { agentSessionsPath } from "../agent-navigation.ts"
import { sessionHistoryAnchor, sessionPath } from "../session-navigation.ts"
import { sessionLabel } from "../session-summary.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const styles = stylex.create({
	root: { display: "contents" },
	filter: { width: "10rem" },
	filters: { display: "flex", flexWrap: "wrap", alignItems: "end", gap: space.md },
	archiveFilter: { display: "inline-flex", alignItems: "center", gap: space.sm, minHeight: "2rem" },
	search: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "end",
		gap: space.sm,
		width: "min(100%, 24rem)",
	},
	searchField: { flex: "1 1 9rem", minWidth: 0 },
	allSessions: { alignSelf: "center", marginInlineStart: "auto" },
	rowLink: {
		display: { default: "inline", [screen.sm]: "inline-flex" },
		alignItems: "baseline",
		gap: space.xs,
		maxWidth: { default: "none", [screen.sm]: "min(18rem, 24vw)" },
	},
	rowLabel: {
		overflow: { default: "visible", [screen.sm]: "hidden" },
		whiteSpace: { default: "normal", [screen.sm]: "nowrap" },
		textOverflow: { default: "clip", [screen.sm]: "ellipsis" },
	},
	sessionCell: { fontWeight: { default: "normal", [screen.compact]: 600 } },
	statusCell: { justifySelf: { default: "auto", [screen.compact]: "end" } },
	agentCell: { gridColumn: { default: "auto", [screen.compact]: "1 / -1" } },
	phoneLabel: { display: { default: "none", [screen.compact]: "inline" } },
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
const SessionCriteria = Schema.Struct({
	page: Schema.optionalKey(Schema.String),
	status: Schema.optionalKey(Schema.Union([Status, Schema.Literal("waiting")])),
	title: Schema.optionalKey(Schema.String),
	include_archived: Schema.optionalKey(Schema.Literal("true")),
	agent: Schema.optionalKey(Schema.String),
	agent_version: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_QUERY_INTEGER })),
	),
})
const ListProps = Schema.Struct({
	search: SessionCriteria,
	embedded: Schema.optionalKey(Schema.Boolean),
	from: Schema.optional(Schema.String),
})
type SearchPatch = {
	readonly [K in keyof SessionListSearch]?: SessionListSearch[K] | undefined
}
const sessionListHref = (
	{ search, embedded, from }: typeof ListProps.Type,
	patch: SearchPatch = {},
) => {
	const { agent, agent_version, status, title, page, include_archived } = { ...search, ...patch }
	const filters = { status, title, page, include_archived }
	return embedded === true && agent !== undefined
		? agentSessionsPath(agent, agent_version, { ...filters, from })
		: hrefWith("/sessions", { agent, agent_version, ...filters })
}
// rows of bars shown while the first answer is on its way
const PENDING_ROWS = 5
const SessionRow = Schema.Struct({
	id: Schema.String,
	title: Schema.NullOr(Schema.String),
	status: Status,
	requires_action: Schema.optionalKey(Schema.Boolean),
	archived_at: Schema.NullOr(Schema.String),
	agent: Schema.Struct({ id: Schema.String, name: Schema.String, version: Schema.Finite }),
	turn: Schema.Finite,
	updated_at: Schema.String,
})
type SessionRow = typeof SessionRow.Type

class ListSessions extends Query.Service<ListSessions>()("dashboard/ListSessions", {
	args: SessionCriteria,
	tags: [SessionsChanged],
	success: Schema.Struct({
		search: SessionCriteria,
		data: Schema.Array(SessionRow),
		next_page: Schema.NullOr(Schema.String),
		prev_page: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
	error: CollectionError,
	staleTime: 0,
	refetchInterval: "15 seconds",
}) {
	static readonly layer = this.toLayer((search) => {
		const { page, status, agent, agent_version, title, include_archived } = search
		return Effect.tryPromise({
			try: (signal) =>
				apiRequest(sessionsList, {
					query: {
						limit: 25,
						order: "desc",
						...(page === undefined ? {} : { page }),
						...(status === "waiting"
							? { requires_action: true }
							: status === undefined
								? {}
								: {
										statuses: [status],
										...(status === "idle" ? { requires_action: false } : {}),
									}),
						...(title === undefined ? {} : { title }),
						...(include_archived === "true" ? { include_archived: true } : {}),
						...(agent === undefined ? {} : { agent_id: agent }),
						...(agent_version === undefined ? {} : { agent_version }),
					},
					signal,
				}),
			catch: collectionError,
		}).pipe(Effect.map((result) => ({ ...result, search })))
	})
}

const AgentScope = Schema.Struct({ id: Schema.String, version: Schema.optionalKey(Schema.Int) })
class GetAgentScope extends Query.Service<GetAgentScope>()("dashboard/GetSessionAgentScope", {
	args: AgentScope,
	success: Schema.Struct({ name: Schema.String, version: Schema.Finite, archived: Schema.Boolean }),
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id, version }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const agent = await checkfu.agents.retrieve(id, { version, signal })
				return { name: agent.name, version: agent.version, archived: agent.archived_at !== null }
			},
			catch: collectionError,
		}),
	)
}

const SessionsMessage = UiSchema.TaggedEnum({
	ChangedStatus: { value: Schema.String },
	ChangedVersion: { version: Schema.NullOr(Schema.Int) },
	ChangedArchiveFilter: { checked: Schema.Boolean },
	ChangedTitle: { value: Schema.String },
	Searched: { title: Schema.String },
	ClearedSearch: {},
	ToggleIdLookup: {},
	CloseIdLookup: {},
	ToggleAgentFilter: {},
	ChangedAgent: { id: Schema.String },
	ClickedLink: { href: Schema.String },
	RetryAccess: {},
	ClickedRetry: {},
	ChangedSessionsQuery: { signedOut: Schema.Boolean },
})
const AgentFilterTrigger = Html.ref("Sessions.agentFilter", "button")
const TitleSearch = Html.ref("Sessions.titleSearch", "input")
const OpenById = Html.ref("Sessions.openById", "button")
const SessionIdLookup = Component.lazy("SessionIdLookup", () =>
	import("./SessionIdLookup.ts").then(({ SessionIdLookup }) => SessionIdLookup),
)
const SessionAgentFilter = Component.lazy("SessionAgentFilter", () =>
	import("./SessionAgentFilter.ts").then(({ SessionAgentFilter }) => SessionAgentFilter),
)
const SessionVersionFilter = Component.lazy("SessionVersionFilter", () =>
	import("./SessionVersionFilter.ts").then(({ SessionVersionFilter }) => SessionVersionFilter),
)

class ReloadSessions extends Command.Service<ReloadSessions>()("dashboard/ReloadSessions", {
	args: SessionCriteria,
	invalidates: (args) => [ListSessions.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Sessions = Html.component({
	name: "Sessions",
	props: ListProps,
	model: Schema.Struct({
		agentFilterOpen: Schema.Boolean,
		idLookupOpen: Schema.Boolean,
		titleDraft: Schema.NullOr(Schema.Struct({ value: Schema.String, applied: Schema.String })),
	}),
	message: SessionsMessage,
	restore: false,
	queries: {
		role: {
			query: ReadRole,
			args: ({ props }) => (props.embedded === true ? undefined : { visit: 0 }),
			restore: false,
		},
		agent: {
			query: GetAgentScope,
			args: ({ props: { search: props, embedded } }) =>
				embedded === true || props.agent === undefined
					? undefined
					: {
							id: props.agent,
							...(props.agent_version === undefined ? {} : { version: props.agent_version }),
						},
			dropPrevious: true,
		},
		page: {
			query: ListSessions,
			args: ({ props }) => props.search,
			onChange: (result) =>
				SessionsMessage.ChangedSessionsQuery({
					signedOut: Option.getOrUndefined(AsyncResult.error(result))?.signedOut === true,
				}),
		},
	},
}).make({
	init: () => ({ agentFilterOpen: false, idLookupOpen: false, titleDraft: null }),
	update: {
		ClickedLink: ($, { href }) => $.run(Navigate.make({ href })),
		ChangedArchiveFilter: ($, { checked }) =>
			$.run(
				Navigate.make({
					href: sessionListHref($.props, {
						page: undefined,
						include_archived: checked ? "true" : undefined,
					}),
				}),
			),
		ChangedStatus: ($, { value }) =>
			$.run(
				Navigate.make({
					href: sessionListHref($.props, {
						page: undefined,
						status: sessionListSearch({ status: value }).status,
					}),
				}),
			),
		ChangedVersion: ($, { version }) =>
			$.run(
				Navigate.make({
					href: sessionListHref($.props, { page: undefined, agent_version: version ?? undefined }),
				}),
			),
		ChangedTitle: ($, { value }) =>
			$.evolve({ titleDraft: { value, applied: $.props.search.title ?? "" } }),
		Searched: ($, { title }) =>
			$.evolve({ titleDraft: null }).run(
				Navigate.make({
					href: sessionListHref($.props, {
						page: undefined,
						title: sessionListSearch({ title }).title,
					}),
				}),
			),
		ClearedSearch: ($) =>
			$.evolve({ titleDraft: null }).run(
				Navigate.make({ href: sessionListHref($.props, { page: undefined, title: undefined }) }),
				HtmlCommand.focus(TitleSearch, () => Component.noop),
			),
		ToggleIdLookup: ($) => $.evolve({ idLookupOpen: !$.model.idLookupOpen }),
		CloseIdLookup: ($) =>
			$.evolve({ idLookupOpen: false }).run(HtmlCommand.focus(OpenById, () => Component.noop)),
		ToggleAgentFilter: ($) => $.evolve({ agentFilterOpen: !$.model.agentFilterOpen }),
		ChangedAgent: ($, { id }) =>
			$.evolve({ agentFilterOpen: false }).run(
				Navigate.make({
					href: sessionListHref($.props, {
						agent: id || undefined,
						agent_version: undefined,
						page: undefined,
					}),
				}),
				HtmlCommand.focus(AgentFilterTrigger, () => Component.noop),
			),
		RetryAccess: ($) => $.run(RetryRole.make({ visit: 0 })),
		ClickedRetry: ($) => $.run(ReloadSessions.make($.props.search)),
		ChangedSessionsQuery: ($, { signedOut }) =>
			!signedOut
				? $.model
				: $.run(
						Navigate.make({
							href: hrefWith("/sign-in", signInSearch(sessionListHref($.props))),
							replace: true,
						}),
					),
	},
	view: (h, model) => {
		const {
			props: { search: props, embedded, from },
			queries: { page },
		} = h
		const agent = Option.getOrUndefined(AsyncResult.value(h.queries.agent))
		const agentPath =
			props.agent === undefined
				? undefined
				: hrefWith(`/agents/${encodeURIComponent(props.agent)}`, { version: props.agent_version })
		const appliedTitle = props.title ?? ""
		const title = model.titleDraft?.applied === appliedTitle ? model.titleDraft.value : appliedTitle
		const loaded = Option.getOrUndefined(AsyncResult.value(page))
		const requested = sessionListHref(h.props)
		const listPath = loaded ? sessionListHref({ ...h.props, search: loaded.search }) : requested
		const current = listPath === requested
		const result = current || loaded?.data.length ? loaded : undefined
		const previous = result?.prev_page ?? null
		const error = Option.getOrUndefined(AsyncResult.error(page))
		const link = (href: string) => SessionsMessage.ClickedLink({ href })
		const canStart = mayWrite(h.queries.role)
		const firstSession =
			canStart &&
			error === undefined &&
			result?.data.length === 0 &&
			result.next_page === null &&
			previous === null &&
			props.status === undefined &&
			props.title === undefined &&
			props.include_archived === undefined &&
			props.page === undefined &&
			props.agent === undefined
		const startPath = hrefWith("/sessions/new", {
			agent: agent?.archived === false ? props.agent : undefined,
			agent_version: agent?.archived === false ? props.agent_version : undefined,
		})
		const allSessions =
			embedded === true && agentPath !== undefined
				? routeLink(h, "/sessions", link("/sessions"))
						.attrs(sx(ui.link, styles.allSessions))
						.children("View all sessions")
				: null
		const start = () =>
			actionLink(h, startPath, link(startPath), "default").children(Plus(h), "New session")
		const sessionLink = (session: SessionRow) => {
			const href = hrefWith(`/sessions/${encodeURIComponent(session.id)}`, {
				from: listPath === "/sessions" ? undefined : listPath,
			})
			const label = sessionLabel(session)
			const anchor = sessionHistoryAnchor(session.id)
			return routeLink(h, href, link(href))
				.attrs({ id: anchor, title: label, ...sx(ui.link, styles.rowLink) })
				.onMount(FocusFragmentTarget({ anchor }))
				.children(h.span.attrs(sx(styles.rowLabel)).children(label))
		}
		const statusBadge = (session: SessionRow) => {
			if (session.archived_at !== null) {
				return Chip(h, "Archived", "gray")
			}
			if (session.requires_action === true) {
				return Chip(h, "Waiting on you", "yellow")
			}
			if (session.status === "running") {
				return Chip(h, "Running", "green", true)
			}
			return Chip(h, session.status === "idle" ? "Idle" : "Terminated", "gray")
		}
		const revisionLink = ({ agent }: SessionRow) => {
			const href = hrefWith(`/agents/${encodeURIComponent(agent.id)}`, {
				version: agent.version,
				from,
			})
			return routeLink(h, href, link(href))
				.attrs({ title: agent.name, ...sx(ui.link, styles.rowLink) })
				.children(
					embedded === true ? null : h.span.attrs(sx(styles.rowLabel)).children(agent.name),
					embedded === true ? null : " ",
					h.span.attrs(sx(ui.codeMuted)).children(`v${agent.version}`),
				)
		}
		const empty =
			props.title !== undefined
				? `No sessions match this title.${props.include_archived === undefined ? " Archived sessions are not searched." : ""}`
				: props.status === "waiting"
					? "No sessions are waiting on you."
					: props.status === undefined
						? "No sessions yet."
						: "No matching sessions on this page."
		const archiveFilter = h.label
			.key("archive-filter")
			.attrs(sx(styles.archiveFilter, ui.body))
			.children(
				h.input
					.attr("type", "checkbox")
					.checked(props.include_archived === "true")
					.on("change", ({ checked }) => SessionsMessage.ChangedArchiveFilter({ checked })),
				"Include archived",
			)
		// The table the sessions are in, and the same table as rows of bars while they are on their way.
		const sessionTable = (rows: ReadonlyArray<SessionRow>, pending?: number) =>
			DataTable(h, {
				rows,
				...(pending === undefined ? {} : { pending }),
				rowKey: (session) => session.id,
				label: "Session results",
				stackOnSmall: true,
				empty,
				columns: [
					{ key: "title", heading: "Session", style: styles.sessionCell, cell: sessionLink },
					{ key: "status", heading: "Status", style: styles.statusCell, cell: statusBadge },
					{
						key: "agent",
						heading: embedded === true ? "Agent version" : "Agent",
						style: styles.agentCell,
						cell: revisionLink,
					},
					{
						key: "turns",
						heading: "Turns",
						style: ui.muted,
						cell: (session) =>
							h.span.children(
								String(session.turn),
								h.span
									.attrs(sx(styles.phoneLabel))
									.children(session.turn === 1 ? " turn" : " turns"),
							),
					},
					{
						key: "updated",
						heading: "Updated",
						style: ui.muted,
						cell: (session) =>
							h.time
								.attr("datetime", session.updated_at)
								.children(
									h.span.attrs(sx(styles.phoneLabel)).children("Updated "),
									timeAgo(session.updated_at),
								),
					},
				],
			})
		return h.div.attrs(sx(styles.root)).children(
			embedded === true
				? null
				: PageHeader(h, {
						title: "Sessions",
						...(agentPath === undefined
							? { description: "Conversations with an agent in an environment." }
							: {
									breadcrumb: [
										routeLink(h, agentPath, link(agentPath)).children(agent?.name ?? "Agent"),
									],
								}),
						actions: [
							Button(h, { size: "sm", variant: "outline" })
								.ref(OpenById)
								.attrs({
									"aria-expanded": model.idLookupOpen ? "true" : "false",
									"aria-controls": model.idLookupOpen ? "session-id-lookup" : undefined,
								})
								.on("click", SessionsMessage.ToggleIdLookup())
								.children("Open by ID"),
							!canStart || (props.agent !== undefined && agent?.archived !== false)
								? null
								: start(),
						],
					}),
			accessFailure(h, h.queries.role, SessionsMessage.RetryAccess()),
			model.idLookupOpen && embedded !== true
				? SessionIdLookup(h, {
						props: {},
						onEmit: {
							Opened: ({ id }) =>
								link(sessionPath(id, { from: listPath === "/sessions" ? undefined : listPath })),
							Closed: () => SessionsMessage.CloseIdLookup(),
						},
						fallback: (result) =>
							h.p
								.attr("role", "status")
								.children(
									AsyncResult.isFailure(result)
										? "Could not load the ID lookup. Reload to try again."
										: "Loading ID lookup…",
								),
					})
				: null,
			h.div.attrs(sx(styles.filters)).children(
				h.form
					.attrs({ role: "search", "aria-label": "Sessions", ...sx(styles.search) })
					.on("submit", ({ fields }) => SessionsMessage.Searched({ title: fields.title ?? "" }))
					.children(
						Field(
							h,
							{ id: "session-list-title", label: "Session title", style: styles.searchField },
							(attrs) => [
								Input(h)
									.ref(TitleSearch)
									.attrs({
										...attrs,
										name: "title",
										inputmode: "search",
										enterkeyhint: "search",
										maxlength: String(MAX_TITLE_LENGTH),
									})
									.value(title)
									.on("input", ({ value }) => SessionsMessage.ChangedTitle({ value })),
							],
						),
						Button(h, { type: "submit", variant: "outline" }).children("Search"),
						props.title === undefined
							? null
							: Button(h, { variant: "ghost" })
									.attr("aria-label", "Clear title search")
									.on("click", SessionsMessage.ClearedSearch())
									.children("Clear"),
					),
				Field(h, { id: "session-list-status", label: "Status", style: styles.filter }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(props.status ?? "")
						.on("change", ({ value }) => SessionsMessage.ChangedStatus({ value }))
						.children(
							h.option.attr("value", "").children("All statuses"),
							h.option.attr("value", "running").children("Running"),
							h.option.attr("value", "waiting").children("Waiting on you"),
							h.option.attr("value", "idle").children("Idle"),
							h.option.attr("value", "terminated").children("Terminated"),
						),
				]),
				props.agent === undefined
					? null
					: SessionVersionFilter(h, {
							props: {
								id: props.agent,
								unset: "All versions",
								...(props.agent_version === undefined ? {} : { version: props.agent_version }),
							},
							onEmit: (event) =>
								event._tag === "Selected"
									? SessionsMessage.ChangedVersion({ version: event.version })
									: SessionsMessage.ChangedSessionsQuery({ signedOut: true }),
						}),
				embedded === true
					? null
					: Button(h, { variant: "outline" })
							.ref(AgentFilterTrigger)
							.attr("aria-expanded", model.agentFilterOpen ? "true" : "false")
							.attr("aria-controls", model.agentFilterOpen ? "session-agent-filter" : undefined)
							.on("click", SessionsMessage.ToggleAgentFilter())
							.children("Filter by agent"),
				embedded === true || props.agent === undefined
					? null
					: Button(h, { variant: "ghost" })
							.on("click", SessionsMessage.ChangedAgent({ id: "" }))
							.children("Clear agent filter"),
				allSessions,
				archiveFilter,
			),
			model.agentFilterOpen
				? h.div.attr("id", "session-agent-filter").children(
						SessionAgentFilter(h, {
							props: {
								selected: props.agent ?? "",
								includeArchived: props.include_archived === "true",
								...(agent === undefined ? {} : { name: agent.name }),
							},
							fallback: (result) => loadingPart(h, result, "agents"),
							onEmit: (event) =>
								event._tag === "Selected"
									? SessionsMessage.ChangedAgent({ id: event.id })
									: SessionsMessage.ChangedSessionsQuery({ signedOut: true }),
						}),
					)
				: null,
			error === undefined
				? null
				: Callout(h, "error", [
						error.message,
						" ",
						retryButton(h, error, SessionsMessage.ClickedRetry()),
					]),
			firstSession
				? h.section
						.attrs({ "aria-label": "Start a session", ...sx(styles.empty) })
						.children(
							h.h2.attrs(sx(styles.emptyTitle)).children("Start a session"),
							h.p
								.attrs(sx(ui.hint))
								.children("Choose an agent and environment, then give the agent a task."),
							start(),
						)
				: (result?.data ?? []).length === 0 && error !== undefined
					? null
					: sessionTable(result?.data ?? [], result === undefined ? PENDING_ROWS : undefined),
			result === undefined || !current
				? null
				: Pager(h, {
						newest: props.page === undefined ? null : sessionListHref(h.props, { page: undefined }),
						newer: previous === null ? null : sessionListHref(h.props, { page: previous }),
						next:
							result.next_page === null
								? null
								: sessionListHref(h.props, { page: result.next_page }),
						onNavigate: link,
					}),
		)
	},
})

export const SessionList = Sessions.pipe(
	Component.provide([
		ListSessions.layer,
		ReloadSessions.layer,
		GetAgentScope.layer,
		ReadRole.layer,
		RetryRole.layer,
	]),
)

export const SessionsPage = Html.component({
	name: "SessionsPage",
	props: DashboardRoute.cases.Sessions.fields.search,
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) => SessionList(h, { props: { search: sessionListSearch(h.props) } }),
})
