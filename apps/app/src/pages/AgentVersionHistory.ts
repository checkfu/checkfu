import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { radius, space, color } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import {
	CatalogChanged,
	CollectionError,
	collectionError,
	routeLink,
} from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const Comparison = Component.lazy("AgentVersionComparison", () =>
	import("./AgentVersionComparison.ts").then(
		({ AgentVersionComparison }) => AgentVersionComparison,
	),
)

const styles = stylex.create({
	panel: {
		display: "grid",
		rowGap: space.md,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
		padding: space.lg,
	},
	list: { listStyle: "none", margin: 0, padding: 0, maxWidth: "29rem" },
	viewing: { fontWeight: 600 },
	compare: { maxWidth: "18rem" },
	row: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		flexWrap: "wrap",
		gap: space.sm,
		paddingBlock: space.sm,
	},
	footer: { justifySelf: "start" },
})

const AgentId = Schema.Struct({ id: Schema.String })
const Page = Schema.Struct({
	rows: Schema.Array(Schema.Struct({ version: Schema.Finite, updated_at: Schema.String })),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})
class ListVersions extends Query.InfiniteService<ListVersions>()("dashboard/ListAgentVersions", {
	args: AgentId,
	page: Page,
	items: (page: typeof Page.Type) => page.rows,
	key: ({ version }) => String(version),
	cursor: Schema.String,
	next: ({ next }, pages) =>
		next === null || pages.some(({ cursor }) => cursor === next)
			? Option.none()
			: Option.some(next),
	error: CollectionError,
	tags: [CatalogChanged],
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const result = await apiRequest("agents.versions.list", {
					path: { agent_id: id },
					query: { page: Option.getOrUndefined(cursor), limit: 10 },
					signal,
				})
				return { rows: result.data, cursor: Option.getOrNull(cursor), next: result.next_page }
			},
			catch: collectionError,
		}),
	)
}

class RefreshVersions extends Command.Service<RefreshVersions>()("dashboard/RefreshAgentVersions", {
	args: AgentId,
	invalidates: (args) => [ListVersions.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Pair = Schema.Struct({ before: Schema.Finite, after: Schema.Finite })
const Message = UiSchema.TaggedEnum({
	Open: { href: Schema.String },
	Compare: { value: Schema.String },
	Older: {},
	Retry: {},
})
type Message = typeof Message.Type

export const AgentVersionHistory = Html.component({
	name: "AgentVersionHistory",
	props: Schema.Struct({ ...AgentId.fields, version: Schema.Finite, current: Schema.Boolean }),
	model: Schema.NullOr(Pair),
	message: Message,
	restore: false,
	queries: { versions: { query: ListVersions, args: ({ props: { id } }) => ({ id }) } },
})
	.make({
		init: () => null,
		update: {
			Open: ($, { href }) => $.run(Navigate.make({ href })),
			Compare: ($, { value }) => {
				const target = Number(value)
				const { version } = $.props
				return target === version ||
					!valueOf($.queries.versions)?.items.some((item) => item.version === target)
					? null
					: { before: Math.min(version, target), after: Math.max(version, target) }
			},
			Older: ($) => $.loadMore("versions"),
			Retry: ($) =>
				valueOf($.queries.versions)?.more._tag === "Failed"
					? $.loadMore("versions")
					: $.run(RefreshVersions.make({ id: $.props.id })),
		},
		view: (h, pair) => {
			const { id, version: selected, current } = h.props
			const page = valueOf(h.queries.versions)
			const more = page?.more
			const error =
				errorOf(h.queries.versions) ?? (more?._tag === "Failed" ? more.error : undefined)
			const head = page?.items[0]?.version
			const choices = page?.items.filter(({ version }) => version !== selected) ?? []
			const target =
				pair?.before === selected ? pair.after : pair?.after === selected ? pair.before : undefined
			return h.section
				.attrs({
					"aria-label": "Agent version history",
					...sx(styles.panel),
				})
				.children(
					choices.length === 0
						? null
						: h.div.attrs(sx(styles.compare)).children(
								Field(
									h,
									{ id: "compare-agent-version", label: `Compare version ${selected} with` },
									(attrs) => [
										Select(h)
											.attrs(attrs)
											.value(target === undefined ? "" : String(target))
											.on("change", ({ value }) => Message.Compare({ value }))
											.children(
												h.option.attr("value", "").children("Choose a version"),
												choices.map(({ version }) =>
													h.option
														.key(String(version))
														.attr("value", String(version))
														.children(`Version ${version}${version === head ? " (current)" : ""}`),
												),
											),
									],
								),
							),
					pair === null || target === undefined
						? null
						: Comparison(h, {
								props: { id, ...pair },
								fallback: (result) =>
									h.p
										.attrs({ role: "status", ...sx(ui.caption) })
										.children(
											result._tag === "Failure"
												? "Could not open the comparison. Reload to try again."
												: "Loading version comparison…",
										),
							}),
					error === undefined
						? null
						: Callout(h, "error", [
								error.message,
								" ",
								Button(h, { variant: "outline", size: "sm" })
									.on("click", Message.Retry())
									.children("Try again"),
							]),
					page === undefined
						? error === undefined
							? h.p.attr("role", "status").children("Loading versions…")
							: null
						: h.ul.attrs(sx(styles.list)).children(
								page.items.map(({ version, updated_at }) => {
									const latest = version === head
									const href = hrefWith(`/agents/${encodeURIComponent(id)}`, {
										version: latest ? undefined : version,
									})
									const here = version === selected && (!latest || current)
									return h.li
										.key(String(version))
										.attrs(sx(styles.row))
										.children(
											routeLink<Message>(h, href, Message.Open({ href }))
												.attrs(sx(ui.underlined, here && styles.viewing))
												.attr("aria-current", here ? "page" : undefined)
												.children(`Version ${version}${latest ? " (current)" : ""}`),
											h.time
												.attrs({
													datetime: updated_at,
													title: new Date(updated_at).toLocaleString(),
													...sx(ui.caption),
												})
												.children(timeAgo(updated_at)),
										)
								}),
							),
					more?._tag === "Available" || more?._tag === "Loading"
						? h.div.attrs(sx(styles.footer)).children(
								Button(h, { variant: "outline", size: "sm" })
									.disabled(more._tag === "Loading")
									.on("click", Message.Older())
									.children(more._tag === "Loading" ? "Loading older versions…" : "Older versions"),
							)
						: null,
				)
		},
	})
	.pipe(Component.provide([ListVersions.layer, RefreshVersions.layer]))
