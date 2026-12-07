import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { radius, space, color } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import {
	CatalogChanged,
	CollectionError,
	collectionError,
	routeLink,
} from "../effect-ui/Collection.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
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
	compareControls: { display: "flex", flexWrap: "wrap", alignItems: "end", gap: space.md },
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

const revisionHref = (id: string, version: number, compare?: number, from?: string) =>
	hrefWith(`/agents/${encodeURIComponent(id)}`, {
		version,
		compare,
		view: compare === undefined ? "versions" : undefined,
		from,
	})
const CompareSelect = Html.ref("AgentVersionHistory.compare", "select")

const Message = UiSchema.TaggedEnum({
	Open: { href: Schema.String },
	Compare: { value: Schema.String },
	Older: {},
	Retry: {},
})
type Message = typeof Message.Type

export const AgentVersionHistory = Html.component({
	name: "AgentVersionHistory",
	props: Schema.Struct({
		...AgentId.fields,
		version: Schema.Finite,
		compare: Schema.optionalKey(Schema.Finite),
		from: Schema.optional(Schema.String),
	}),
	model: Schema.Null,
	message: Message,
	restore: false,
	queries: { versions: { query: ListVersions, args: ({ props: { id } }) => ({ id }) } },
})
	.make({
		init: ($) =>
			$.props.compare === undefined || $.props.compare === $.props.version
				? null
				: $.set(null).run(HtmlCommand.focus(CompareSelect, () => Component.noop)),
		update: {
			Open: ($, { href }) => $.run(Navigate.make({ href })),
			Compare: ($, { value }) => {
				const target = Number(value)
				const { id, version, from } = $.props
				if (value === "") {
					return $.run(Navigate.make({ href: revisionHref(id, version, undefined, from) }))
				}
				return target !== version &&
					valueOf($.queries.versions)?.items.some((item) => item.version === target) === true
					? $.run(Navigate.make({ href: revisionHref(id, version, target, from) }))
					: $.model
			},
			Older: ($) => $.loadMore("versions"),
			Retry: ($) =>
				valueOf($.queries.versions)?.more._tag === "Failed"
					? $.loadMore("versions")
					: $.run(RefreshVersions.make({ id: $.props.id })),
		},
		view: (h) => {
			const { id, version: selected, compare, from } = h.props
			const page = valueOf(h.queries.versions)
			const more = page?.more
			const error =
				errorOf(h.queries.versions) ?? (more?._tag === "Failed" ? more.error : undefined)
			const head = page?.items[0]?.version
			const target = compare === selected ? undefined : compare
			const choices =
				page?.items.map(({ version }) => version).filter((version) => version !== selected) ?? []
			if (target !== undefined && !choices.includes(target)) {
				choices.push(target)
			}
			return h.section
				.attrs({
					"aria-label": "Agent version history",
					...sx(styles.panel),
				})
				.children(
					choices.length === 0
						? null
						: h.div.attrs(sx(styles.compareControls)).children(
								h.div.attrs(sx(styles.compare)).children(
									Field(
										h,
										{ id: "compare-agent-version", label: `Compare version ${selected} with` },
										(attrs) => [
											Select(h)
												.ref(CompareSelect)
												.attrs(attrs)
												.value(target === undefined ? "" : String(target))
												.on("change", ({ value }) => Message.Compare({ value }))
												.children(
													h.option
														.attr("value", "")
														.children(
															target === undefined ? "Choose a version" : "Clear comparison",
														),
													choices.map((version) =>
														h.option
															.key(String(version))
															.attr("value", String(version))
															.children(
																`Version ${version}${version === head ? " (current)" : ""}`,
															),
													),
												),
										],
									),
								),
								target === undefined
									? null
									: CopyButton(h, {
											key: String(target),
											props: {
												label: "Copy comparison link",
												link: true,
												value: revisionHref(id, selected, target),
											},
										}),
							),
					target === undefined
						? null
						: Comparison(h, {
								props: {
									id,
									before: Math.min(selected, target),
									after: Math.max(selected, target),
								},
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
									const href = revisionHref(id, version, undefined, from)
									const viewing = version === selected
									return h.li
										.key(String(version))
										.attrs(sx(styles.row))
										.children(
											routeLink<Message>(h, href, Message.Open({ href }))
												.attrs(sx(ui.underlined, viewing && styles.viewing))
												.attr("aria-current", viewing ? "page" : undefined)
												.onMount(
													FocusOnMount({
														enabled: viewing && target === undefined,
														onlyWhenUnfocused: true,
														fromId: "agent-version-history-toggle",
													}),
												)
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
