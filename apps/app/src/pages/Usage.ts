import { usageList, usageSeries } from "@checkfu/sdk/fetch"
import { DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Query, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Clock, Effect, Schema } from "effect"
import { apiRequest, errorMessage, withSignal } from "../api.ts"
import { AgentNames } from "../effect-ui/AgentNames.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, listOf, valueOf } from "../effect-ui/query-result.ts"
import { runCost } from "../session-usage-format.ts"
import {
	USAGE_WINDOWS,
	countLabel,
	durationLabel,
	usageWindowOf,
	usageWindowStart,
} from "../usage-format.ts"

const styles = stylex.create({
	root: { display: "contents" },
	windows: { display: "flex", flexWrap: "wrap", gap: space.sm },
	totals: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fit, minmax(10rem, 1fr))",
		gap: space.md,
		margin: 0,
	},
	total: {
		display: "flex",
		flexDirection: "column",
		gap: space.xs,
		padding: space.lg,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
	},
	value: { margin: 0 },
	section: { display: "flex", flexDirection: "column", gap: space.md },
})

const modelUsage = (usage: {
	readonly requests: number
	readonly total_tokens: number
	readonly cost_micro_usd: number
	readonly unpriced_requests?: number
}) => ({
	requests: usage.requests,
	tokens: usage.total_tokens,
	cost: runCost(usage.cost_micro_usd, usage.unpriced_requests ?? 0),
})

const Day = Schema.Struct({
	day: Schema.String,
	stored: Schema.NullOr(Schema.Int),
	requests: Schema.Int,
	tokens: Schema.Int,
	cost: Schema.String,
	machineMs: Schema.Int,
	agentMs: Schema.Int,
})
const Agent = Schema.Struct({
	agent: Schema.NullOr(Schema.String),
	requests: Schema.Int,
	tokens: Schema.Int,
	cost: Schema.String,
})
const storedBytes = (bytes: number) => (bytes === 1 ? "1 byte" : `${countLabel(bytes)} bytes`)

const WorkspaceUsage = Schema.Struct({
	from: Schema.String,
	requests: Schema.Int,
	tokens: Schema.Int,
	cost: Schema.String,
	machineMs: Schema.Int,
	agentMs: Schema.Int,
	storage: Schema.NullOr(
		Schema.Struct({
			counted_on: Schema.String,
			bytes: Schema.Int,
			files_bytes: Schema.Int,
			artifacts_bytes: Schema.Int,
			memories_bytes: Schema.Int,
		}),
	),
	days: Schema.Array(Day),
	agents: Schema.Array(Agent),
	agentsTruncated: Schema.Boolean,
})

class ReadUsage extends Query.Service<ReadUsage>()("dashboard/ReadWorkspaceUsage", {
	args: { days: Schema.Literals(USAGE_WINDOWS) },
	success: WorkspaceUsage,
	error: Schema.String,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ days }) =>
		Effect.gen(function* () {
			const from = usageWindowStart(days, yield* Clock.currentTimeMillis).toISOString()
			return yield* Effect.tryPromise({
				try: async (signal) => {
					const [listed, series] = await Promise.all([
						apiRequest(usageList, {
							query: { from, group_by: "agent", limit: 1 },
							...withSignal(signal),
						}),
						apiRequest(usageSeries, {
							query: { from, granularity: "day" },
							...withSignal(signal),
						}),
					])
					return {
						from,
						...modelUsage(listed.totals),
						machineMs: listed.machine.duration_ms,
						agentMs: listed.agent.duration_ms,
						storage: listed.storage ?? null,
						days: series.buckets
							.map((bucket) => ({
								day: bucket.bucket_start,
								stored: bucket.storage?.bytes ?? null,
								...modelUsage(bucket),
								machineMs: bucket.machine.duration_ms,
								agentMs: bucket.agent.duration_ms,
							}))
							.toReversed(),
						agents: (listed.groups ?? []).map((group) => ({
							agent: group.key,
							...modelUsage(group),
						})),
						agentsTruncated: listed.groups_truncated === true,
					}
				},
				catch: errorMessage,
			})
		}),
	)
}

class ReloadUsage extends Command.Service<ReloadUsage>()("dashboard/ReloadWorkspaceUsage", {
	args: { days: Schema.Literals(USAGE_WINDOWS) },
	invalidates: (args) => [ReadUsage.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Message = UiSchema.TaggedEnum({
	ChoseWindow: { days: Schema.Literals(USAGE_WINDOWS) },
	ClickedRetry: {},
})

const dayLabel = (iso: string) =>
	new Date(iso).toLocaleDateString(undefined, { timeZone: "UTC", month: "short", day: "numeric" })

export const Usage = Html.component({
	name: "Usage",
	props: Schema.Struct({ days: Schema.optionalKey(Schema.String) }),
	model: Schema.Struct({}),
	message: Message,
	restore: false,
	queries: {
		names: {
			query: AgentNames,
			args: ({ queries }) => {
				const ids = valueOf(queries.usage)?.agents.flatMap(({ agent }) =>
					agent === null ? [] : [agent],
				)
				return ids === undefined || ids.length === 0 ? undefined : { ids }
			},
		},
		usage: {
			query: ReadUsage,
			args: ({ props }) => ({ days: usageWindowOf(props.days) }),
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({}),
		update: {
			ChoseWindow: ($, { days }) =>
				$.run(Navigate.make({ href: hrefWith("/usage", { days: String(days) }) })),
			ClickedRetry: ($) => $.run(ReloadUsage.make({ days: usageWindowOf($.props.days) })),
		},
		view: (h) => {
			const days = usageWindowOf(h.props.days)
			const usage = listOf(h.queries.usage, ({ days }) => days)
			const storage = usage?.storage ?? null
			const names = valueOf(h.queries.names)
			const failure = errorOf(h.queries.usage)
			const total = (label: string, value: string) =>
				h.div
					.attrs(sx(styles.total))
					.children(
						h.dt.attrs(sx(ui.muted)).children(label),
						h.dd.attrs(sx(styles.value, ui.medium)).children(value),
					)
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title: "Usage",
					focus: true,
					description:
						"What this workspace's sessions and automation runs used: model requests, tokens and cost, the time their machines ran, and the time their turns ran.",
					actions: [],
				}),
				h.div.attrs({ role: "group", "aria-label": "Window", ...sx(styles.windows) }).children(
					USAGE_WINDOWS.map((window) =>
						Button(h, { variant: window === days ? "default" : "outline", size: "sm" })
							.attr("aria-pressed", window === days ? "true" : "false")
							.on("click", Message.ChoseWindow({ days: window }))
							.children(`Last ${window} days`),
					),
				),
				failure === undefined
					? null
					: Callout(h, "error", [
							`Could not load usage: ${failure}`,
							" ",
							Button(h, { variant: "outline", size: "sm" })
								.on("click", Message.ClickedRetry())
								.children("Try again"),
						]),
				usage === undefined
					? failure === undefined
						? h.p.attr("role", "status").children("Loading usage…")
						: null
					: [
							h.dl
								.attrs({ "aria-label": "Totals", ...sx(styles.totals) })
								.children(
									total("Model cost", usage.cost),
									total("Tokens", countLabel(usage.tokens)),
									total("Model requests", countLabel(usage.requests)),
									total("Machine time", durationLabel(usage.machineMs)),
									total("Agent time", durationLabel(usage.agentMs)),
								),
							h.p
								.attrs(sx(ui.caption))
								.children(
									"Since ",
									h.time.attr("datetime", usage.from).children(dayLabel(usage.from)),
									" (UTC). Machine time is the time machines ran tool calls, with the start and setup each waited for. Agent time is the time turns ran, without the time they waited for an answer.",
								),
							storage === null
								? null
								: h.section
										.attrs({ "aria-label": "Workspace storage", ...sx(styles.section) })
										.children(
											h.h2.attrs(sx(ui.medium)).children("Workspace storage"),
											h.p
												.attrs(sx(ui.caption))
												.children(
													"Latest count on ",
													h.time
														.attr("datetime", storage.counted_on)
														.children(storage.counted_on.slice(0, 10)),
													" (UTC). Includes current artifact versions and excludes session workspace snapshots.",
												),
											h.dl
												.attrs(sx(styles.totals))
												.children(
													total("Stored", storedBytes(storage.bytes)),
													total("Files", storedBytes(storage.files_bytes)),
													total("Artifacts", storedBytes(storage.artifacts_bytes)),
													total("Memories", storedBytes(storage.memories_bytes)),
												),
										),
							h.section.attrs({ "aria-label": "By day", ...sx(styles.section) }).children(
								h.h2.attrs(sx(ui.medium)).children("By day"),
								DataTable(h, {
									rows: usage.days,
									rowKey: ({ day }) => day,
									stackOnSmall: true,
									label: "Usage by day",
									empty: "No usage in this window.",
									columns: [
										{
											key: "day",
											heading: "Day",
											cell: ({ day }) => h.time.attr("datetime", day).children(dayLabel(day)),
										},
										{ key: "cost", heading: "Cost", cell: ({ cost }) => cost },
										{
											key: "tokens",
											heading: "Tokens",
											namedWhenStacked: true,
											cell: ({ tokens }) => countLabel(tokens),
										},
										{
											key: "requests",
											heading: "Requests",
											namedWhenStacked: true,
											cell: ({ requests }) => countLabel(requests),
										},
										{
											key: "machine",
											heading: "Machine time",
											namedWhenStacked: true,
											cell: ({ machineMs }) => durationLabel(machineMs),
										},
										{
											key: "agent",
											heading: "Agent time",
											namedWhenStacked: true,
											cell: ({ agentMs }) => durationLabel(agentMs),
										},
										{
											key: "storage",
											heading: "Stored",
											namedWhenStacked: true,
											cell: ({ stored }) => (stored === null ? "—" : storedBytes(stored)),
										},
									],
								}),
							),
							h.section.attrs({ "aria-label": "By agent", ...sx(styles.section) }).children(
								h.h2.attrs(sx(ui.medium)).children("By agent"),
								usage.agentsTruncated
									? h.p
											.attrs(sx(ui.caption))
											.children(
												`Only the ${countLabel(usage.agents.length)} agents with the highest cost are listed. The totals above include every agent.`,
											)
									: null,
								DataTable(h, {
									rows: usage.agents,
									rowKey: ({ agent }) => agent ?? "",
									stackOnSmall: true,
									label: "Model usage by agent",
									empty: "No model requests in this window.",
									columns: [
										{
											key: "agent",
											heading: "Agent",
											cell: ({ agent }) =>
												agent === null
													? h.span.attrs(sx(ui.muted)).children("No agent")
													: h.a
															.attrs({
																href: `/agents/${encodeURIComponent(agent)}`,
																title: agent,
																...sx(ui.cellText),
															})
															.children(
																names?.[agent] ?? h.code.attrs(sx(ui.codeMuted)).children(agent),
															),
										},
										{ key: "cost", heading: "Cost", cell: ({ cost }) => cost },
										{
											key: "tokens",
											heading: "Tokens",
											namedWhenStacked: true,
											cell: ({ tokens }) => countLabel(tokens),
										},
										{
											key: "requests",
											heading: "Requests",
											namedWhenStacked: true,
											cell: ({ requests }) => countLabel(requests),
										},
									],
								}),
							),
						],
			)
		},
	})
	.pipe(Component.provide([ReadUsage.layer, AgentNames.layer, ReloadUsage.layer]))
