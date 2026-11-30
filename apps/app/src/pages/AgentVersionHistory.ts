import { Button, Callout } from "@checkfu/ui/controls"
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

const styles = stylex.create({
	panel: {
		display: "grid",
		rowGap: space.md,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
		padding: space.lg,
		maxWidth: "30rem",
	},
	list: { listStyle: "none", margin: 0, padding: 0 },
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

const Message = UiSchema.TaggedEnum({ Open: { href: Schema.String }, Older: {}, Retry: {} })
type Message = typeof Message.Type

export const AgentVersionHistory = Html.component({
	name: "AgentVersionHistory",
	props: Schema.Struct({ ...AgentId.fields, version: Schema.Finite, current: Schema.Boolean }),
	model: Schema.Null,
	message: Message,
	restore: false,
	queries: { versions: { query: ListVersions, args: ({ props: { id } }) => ({ id }) } },
})
	.make({
		init: () => null,
		update: {
			Open: ($, { href }) => $.run(Navigate.make({ href })),
			Older: ($) => $.loadMore("versions"),
			Retry: ($) =>
				valueOf($.queries.versions)?.more._tag === "Failed"
					? $.loadMore("versions")
					: $.run(RefreshVersions.make({ id: $.props.id })),
		},
		view: (h) => {
			const { id, version: selected, current } = h.props
			const page = valueOf(h.queries.versions)
			const more = page?.more
			const error =
				errorOf(h.queries.versions) ?? (more?._tag === "Failed" ? more.error : undefined)
			const head = page?.items[0]?.version
			return h.section
				.attrs({
					"aria-label": "Agent version history",
					...sx(styles.panel),
				})
				.children(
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
												.attrs(sx(ui.underlined))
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
