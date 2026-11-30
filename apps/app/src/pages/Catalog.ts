import { Chip, DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	CatalogChanged,
	actionLink,
	CollectionError,
	Pager,
	Plus,
	routeLink,
} from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { signInSearch } from "../return-to.ts"

const styles = stylex.create({ root: { display: "contents" } })

export const CatalogKind = Schema.Literals([
	"agents",
	"environments",
	"automations",
	"artifacts",
	"vaults",
	"memory-stores",
])
export type CatalogKind = typeof CatalogKind.Type
const CatalogProps = Schema.Struct({ kind: CatalogKind, page: Schema.optionalKey(Schema.String) })

const BadgeTone = Schema.Literals(["green", "yellow", "gray", "neutral"])
const CatalogRow = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	cells: Schema.Array(
		Schema.Union([
			Schema.TaggedStruct("Text", {
				value: Schema.String,
				tone: Schema.Literals(["default", "muted", "code"]),
			}),
			Schema.TaggedStruct("Badge", { value: Schema.String, tone: BadgeTone }),
			Schema.TaggedStruct("Schedule", { expression: Schema.String, timezone: Schema.String }),
			Schema.TaggedStruct("Empty", {}),
		]),
	),
})
export type CatalogRow = typeof CatalogRow.Type
export type CatalogCell = CatalogRow["cells"][number]

export function text(value: string, tone: "default" | "muted" | "code" = "default"): CatalogCell {
	return { _tag: "Text", value, tone }
}

export function updated(timestamp: string): CatalogCell {
	return text(timeAgo(timestamp), "muted")
}

export function lifecycle(archived: string | null): CatalogCell {
	return archived === null
		? { _tag: "Badge", value: "Active", tone: "green" }
		: { _tag: "Badge", value: "Archived", tone: "gray" }
}

const configuration = {
	agents: {
		title: "Agents",
		description:
			"Configure a harness, model, and instructions. Changes create a new agent version.",
		create: "New agent",
		headings: ["ID", "Model", "Version", "Status", "Updated"],
		empty: "No agents yet.",
	},
	environments: {
		title: "Environments",
		description: "Where a session runs, and what its network may reach.",
		create: "New environment",
		headings: ["ID", "Network", "Status", "Updated"],
		empty: "No environments yet.",
	},
	automations: {
		title: "Automations",
		description: "Agents that start a session on a schedule.",
		create: "New automation",
		headings: ["Schedule", "Status", "Next run", "Last run"],
		empty: "No automations yet.",
	},
	artifacts: {
		title: "Artifacts",
		description:
			"Versioned sets of files that agents make. Open one with a viewing link or publish it.",
		create: null,
		headings: ["ID", "Version", "Files", "Size", "Published", "Updated"],
		empty: "No artifacts yet. Agents create them as they work, and so can the API and CLI.",
	},
	vaults: {
		title: "Vaults",
		description:
			"Credentials sessions can use to reach MCP servers. A secret is never shown again once saved.",
		create: "New vault",
		headings: ["ID", "Status", "Updated"],
		empty: "No vaults yet.",
	},
	"memory-stores": {
		title: "Memory",
		description: "Files an agent keeps between sessions. A session mounts a store at /mnt/memory.",
		create: "New store",
		headings: ["ID", "Status", "Updated"],
		empty: "No memory stores yet.",
	},
} satisfies Record<
	CatalogKind,
	{
		title: string
		description: string
		create: string | null
		headings: ReadonlyArray<string>
		empty: string
	}
>

export class ListCatalog extends Query.Service<ListCatalog>()("dashboard/ListCatalog", {
	args: CatalogProps,
	success: Schema.Struct({ rows: Schema.Array(CatalogRow), next: Schema.NullOr(Schema.String) }),
	error: CollectionError,
	tags: [CatalogChanged],
	staleTime: 0,
}) {}

class ReloadCatalog extends Command.Service<ReloadCatalog>()("dashboard/ReloadCatalog", {
	args: CatalogProps,
	invalidates: (args) => [ListCatalog.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const CatalogMessage = UiSchema.TaggedEnum({
	ClickedLink: { href: Schema.String },
	ClickedRetry: {},
	ChangedCatalogQuery: { signedOut: Schema.Boolean },
})

const renderCell = <M>(h: Html.H<M>, cell: CatalogCell | undefined, heading: string) => {
	switch (cell?._tag) {
		case "Badge":
			return Chip(h, cell.value, cell.tone)
		case "Schedule":
			return h.span.children(
				h.span.attrs(sx(ui.code)).children(cell.expression),
				" ",
				h.span.attrs(sx(ui.muted)).children(cell.timezone),
			)
		case "Text": {
			const style =
				heading === "ID"
					? ui.codeMuted
					: cell.tone === "code"
						? ui.codeSmall
						: cell.tone === "muted"
							? ui.muted
							: undefined
			return style === undefined ? cell.value : h.span.attrs(sx(style)).children(cell.value)
		}
		default:
			return null
	}
}

export const Catalog = Html.component({
	name: "Catalog",
	props: CatalogProps,
	model: Schema.Struct({}),
	message: CatalogMessage,
	restore: false,
	queries: {
		catalog: {
			query: ListCatalog,
			args: ({ props }) => props,
			onChange: (result) =>
				CatalogMessage.ChangedCatalogQuery({
					signedOut: Option.getOrUndefined(AsyncResult.error(result))?.signedOut === true,
				}),
		},
	},
})
	.make({
		init: () => ({}),
		update: {
			ClickedLink: ($, { href }) => $.run(Navigate.make({ href })),
			ClickedRetry: ($) => $.run(ReloadCatalog.make($.props)),
			ChangedCatalogQuery: ($, { signedOut }) =>
				!signedOut
					? $.model
					: $.run(
							Navigate.make({
								href: hrefWith(
									"/sign-in",
									signInSearch(hrefWith(`/${$.props.kind}`, { page: $.props.page })),
								),
								replace: true,
							}),
						),
		},
		view: (h) => {
			const { kind, page } = h.props
			const { title, description, create, headings, empty } = configuration[kind]
			const result = Option.getOrUndefined(AsyncResult.value(h.queries.catalog))
			const error = Option.getOrUndefined(AsyncResult.error(h.queries.catalog))
			const path = `/${kind}`
			const newPath = `${path}/new`
			const link = (href: string) => CatalogMessage.ClickedLink({ href })
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title,
					description,
					...(create === null
						? {}
						: {
								actions: [
									actionLink(h, newPath, link(newPath), "default").children(Plus(h), create),
								],
							}),
				}),
				error === undefined
					? null
					: Callout(h, "error", [
							error.message,
							" ",
							Button(h, { size: "sm", variant: "outline" })
								.on("click", CatalogMessage.ClickedRetry())
								.children("Try again"),
						]),
				result === undefined
					? error === undefined
						? h.p.attr("role", "status").children(`Loading ${title.toLowerCase()}…`)
						: null
					: DataTable(h, {
							rows: result.rows,
							rowKey: (row) => row.id,
							empty:
								kind === "automations" && (page !== undefined || result.next !== null)
									? "No scheduled automations on this page."
									: empty,
							columns: [
								{
									key: "name",
									heading: "Name",
									cell: ({ id, name }) => {
										const href = `${path}/${encodeURIComponent(id)}`
										return routeLink(h, href, link(href)).attrs(sx(ui.link)).children(name)
									},
								},
								...headings.map((heading, index) => ({
									key: heading,
									heading,
									cell: (row: CatalogRow) => renderCell(h, row.cells[index], heading),
								})),
							],
						}),
				result === undefined
					? null
					: Pager(h, {
							newest: page === undefined ? null : path,
							next: result.next === null ? null : hrefWith(path, { page: result.next }),
							onNavigate: link,
						}),
			)
		},
	})
	.pipe(Component.provide(ReloadCatalog.layer))

export const idCell = (id: string): CatalogCell => text(shortId(id), "code")
