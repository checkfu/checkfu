import {
	MAX_AGENT_NAME_LENGTH,
	MAX_ARTIFACT_NAME_LENGTH,
	MAX_AUTOMATION_NAME_LENGTH,
	MAX_ENVIRONMENT_NAME_LENGTH,
} from "@checkfu/sdk/Schemas"
import { Chip, DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, radius, screen, space } from "@checkfu/ui/tokens.stylex"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	actionLink,
	CatalogChanged,
	CollectionError,
	Plus,
	routeLink,
} from "../effect-ui/Collection.ts"
import { retryButton } from "../effect-ui/RetryButton.ts"
import { Pager } from "../effect-ui/CollectionPager.ts"
import { FocusFragmentTarget } from "../effect-ui/FocusOnMount.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { schedulePresetLabel } from "../automation-schedule-preset.ts"
import { mcpConnector } from "../mcp-connectors.ts"
import { signInSearch } from "../return-to.ts"

// rows of bars shown while the first answer is on its way
const PENDING_ROWS = 5

const styles = stylex.create({
	root: { display: "contents" },
	filters: {
		display: "flex",
		alignItems: "end",
		flexWrap: "wrap",
		gap: space.md,
		marginBlockEnd: space.lg,
	},
	search: {
		display: "flex",
		alignItems: "end",
		gap: space.sm,
		width: "100%",
		maxWidth: "26rem",
	},
	searchField: { flex: "1 1 8rem", minWidth: 0 },
	archiveFilter: {
		display: "flex",
		alignItems: "center",
		gap: space.sm,
		width: "fit-content",
		minHeight: "2.25rem",
	},
	name: { fontWeight: { default: "inherit", [screen.compact]: 600 } },
	compactFullName: { gridColumn: { default: "auto", [screen.compact]: "1 / -1" } },
	compactStatus: {
		gridColumn: { default: "auto", [screen.compact]: "2" },
		gridRow: { default: "auto", [screen.compact]: "1" },
		justifySelf: { default: "auto", [screen.compact]: "end" },
	},
	compactLabel: {
		display: { default: "none", [screen.compact]: "block" },
		fontSize: font.xs,
		color: color.mutedText,
	},
	empty: {
		display: "grid",
		gap: space.lg,
		justifyItems: "start",
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		padding: space.xxl,
	},
})

export const CatalogKind = Schema.Literals([
	"agents",
	"environments",
	"automations",
	"artifacts",
	"vaults",
	"memory-stores",
])
export type CatalogKind = typeof CatalogKind.Type
const CatalogPage = Schema.Struct({
	kind: CatalogKind,
	page: Schema.optionalKey(Schema.String),
	include_archived: Schema.optionalKey(Schema.String),
	name: Schema.optionalKey(Schema.String),
})
const CatalogProps = Schema.Struct({
	...CatalogPage.fields,
	connector: Schema.optionalKey(Schema.String),
})

const nameSearch: Partial<Record<CatalogKind, { label: string; limit: number }>> = {
	agents: { label: "Agent name", limit: MAX_AGENT_NAME_LENGTH },
	artifacts: { label: "Artifact name", limit: MAX_ARTIFACT_NAME_LENGTH },
	automations: { label: "Automation name", limit: MAX_AUTOMATION_NAME_LENGTH },
	environments: { label: "Environment name", limit: MAX_ENVIRONMENT_NAME_LENGTH },
}

const searchText = (kind: CatalogKind, value: string | undefined) => {
	const name = value?.trim()
	return name && Array.from(name).length <= (nameSearch[kind]?.limit ?? 0) ? name : undefined
}

const listing = (props: typeof CatalogProps.Type): typeof CatalogPage.Type => {
	const { kind, page, include_archived } = props
	const name = searchText(kind, props.name)
	return {
		kind,
		...(page === undefined ? {} : { page }),
		...(include_archived === "true" ? { include_archived } : {}),
		...(name === undefined ? {} : { name }),
	}
}
const catalogHref = (
	{ kind, connector, include_archived, name }: typeof CatalogProps.Type,
	page?: string,
	includeArchived = include_archived === "true",
) =>
	hrefWith(`/${kind}`, {
		page,
		connector,
		include_archived: includeArchived ? "true" : undefined,
		name: searchText(kind, name),
	})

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
			Schema.TaggedStruct("Badge", {
				value: Schema.String,
				tone: BadgeTone,
				link: Schema.optionalKey(Schema.Struct({ text: Schema.String, href: Schema.String })),
			}),
			Schema.TaggedStruct("Schedule", {
				expression: Schema.String,
				timezone: Schema.String,
				events: Schema.String,
			}),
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
		description: "Configure a model and instructions. Changes create a new agent version.",
		create: "New agent",
		headings: ["ID", "Model", "Version", "Status", "Updated"],
		noun: "agents",
	},
	environments: {
		title: "Environments",
		description: "Where a session runs, and what its network may reach.",
		create: "New environment",
		headings: ["ID", "Network", "Status", "Updated"],
		noun: "environments",
	},
	automations: {
		title: "Automations",
		description:
			"Workflows that run on a schedule, on demand, or when an incoming endpoint receives an event.",
		create: "New automation",
		headings: ["Schedule and events", "Status", "Next run", "Last run"],
		noun: "automations",
	},
	artifacts: {
		title: "Artifacts",
		description: "Versioned files and skills you can reuse in sessions and automations.",
		create: "Create from a file",
		headings: ["ID", "Version", "Files", "Size", "Updated"],
		noun: "artifacts",
	},
	vaults: {
		title: "Vaults",
		description:
			"Credentials for MCP connections and session environment variables. A secret is never shown again once saved.",
		create: "New vault",
		headings: ["ID", "Status", "Updated"],
		noun: "vaults",
	},
	"memory-stores": {
		title: "Memory",
		description: "Files an agent keeps between sessions. A session mounts a store at /mnt/memory.",
		create: "New memory store",
		headings: ["ID", "Status", "Updated"],
		noun: "memory stores",
	},
} satisfies Record<
	CatalogKind,
	{
		title: string
		description: string
		create: string | null
		headings: ReadonlyArray<string>
		noun: string
	}
>

export class ListCatalog extends Query.Service<ListCatalog>()("dashboard/ListCatalog", {
	args: CatalogPage,
	success: Schema.Struct({
		search: CatalogPage,
		rows: Schema.Array(CatalogRow),
		next: Schema.NullOr(Schema.String),
	}),
	error: CollectionError,
	tags: [CatalogChanged],
	staleTime: 0,
}) {}

class ReloadCatalog extends Command.Service<ReloadCatalog>()("dashboard/ReloadCatalog", {
	args: CatalogPage,
	invalidates: (args) => [ListCatalog.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const CatalogMessage = UiSchema.TaggedEnum({
	ClickedLink: { href: Schema.String },
	ChangedArchiveFilter: { checked: Schema.Boolean },
	ClickedRetry: {},
	ChangedCatalogQuery: { signedOut: Schema.Boolean },
	ChangedSearchText: { value: Schema.String },
	Searched: { name: Schema.String },
	ClearedSearch: {},
})

const CatalogSearchInput = Html.ref("Catalog.nameSearch", "input")

const renderCell = (
	h: Html.H<typeof CatalogMessage.Type>,
	cell: CatalogCell | undefined,
	heading: string,
) => {
	switch (cell?._tag) {
		case "Badge":
			return cell.link === undefined
				? Chip(h, cell.value, cell.tone)
				: h.span.children(
						Chip(h, cell.value, cell.tone),
						" ",
						routeLink(h, cell.link.href, CatalogMessage.ClickedLink({ href: cell.link.href }))
							.attrs(sx(ui.link))
							.children(cell.link.text),
					)
		case "Schedule": {
			const preset = schedulePresetLabel(cell.expression)
			return h.span.children(
				preset === undefined ? h.span.attrs(sx(ui.code)).children(cell.expression) : preset,
				" ",
				h.span.attrs(sx(ui.muted)).children(cell.timezone),
				cell.events === "" ? null : h.span.attrs(sx(ui.muted)).children(" · ", cell.events),
			)
		}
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
	model: Schema.Struct({
		searchDraft: Schema.NullOr(Schema.Struct({ value: Schema.String, applied: Schema.String })),
	}),
	message: CatalogMessage,
	restore: false,
	queries: {
		catalog: {
			query: ListCatalog,
			args: ({ props }) => listing(props),
			onChange: (result) =>
				CatalogMessage.ChangedCatalogQuery({
					signedOut: Option.getOrUndefined(AsyncResult.error(result))?.signedOut === true,
				}),
		},
	},
})
	.make({
		init: () => ({ searchDraft: null }),
		update: {
			ClickedLink: ($, { href }) => $.run(Navigate.make({ href })),
			ChangedArchiveFilter: ($, { checked }) =>
				$.run(Navigate.make({ href: catalogHref($.props, undefined, checked) })),
			ChangedSearchText: ($, { value }) =>
				$.evolve({ searchDraft: { value, applied: searchText($.props.kind, $.props.name) ?? "" } }),
			Searched: ($, { name }) =>
				$.evolve({ searchDraft: null }).run(
					Navigate.make({ href: catalogHref({ ...$.props, name }) }),
				),
			ClearedSearch: ($) => {
				const { name: _name, ...props } = $.props
				return $.evolve({ searchDraft: null }).run(
					Navigate.make({ href: catalogHref(props) }),
					HtmlCommand.focus(CatalogSearchInput, () => Component.noop),
				)
			},
			ClickedRetry: ($) => $.run(ReloadCatalog.make(listing($.props))),
			ChangedCatalogQuery: ($, { signedOut }) =>
				!signedOut
					? $.model
					: $.run(
							Navigate.make({
								href: hrefWith("/sign-in", signInSearch(catalogHref($.props, $.props.page))),
								replace: true,
							}),
						),
		},
		view: (h, { searchDraft: draft }) => {
			const { kind, page, connector } = h.props
			const canIncludeArchived = kind !== "artifacts" && connector === undefined
			const { title, description, create, headings, noun } = configuration[kind]
			const appliedName = searchText(kind, h.props.name) ?? ""
			const name = draft?.applied === appliedName ? draft.value : appliedName
			const search = nameSearch[kind]
			const emptyMessage =
				appliedName !== ""
					? `No ${noun} match “${appliedName}”.${canIncludeArchived && h.props.include_archived !== "true" ? ` Archived ${noun} are not searched.` : ""}`
					: kind !== "artifacts" && h.props.include_archived !== "true"
						? `No active ${noun}.`
						: `No ${noun} yet.`
			const hasStatus = headings.includes("Status")
			const entry = mcpConnector(connector)
			const loaded = Option.getOrUndefined(AsyncResult.value(h.queries.catalog))
			const error = Option.getOrUndefined(AsyncResult.error(h.queries.catalog))
			const path = `/${kind}`
			const requested = catalogHref(h.props, page)
			const listPath = loaded
				? catalogHref(
						{ ...loaded.search, ...(connector === undefined ? {} : { connector }) },
						loaded.search.page,
					)
				: requested
			const current = requested === listPath
			const result =
				current || (loaded?.search.kind === kind && loaded.rows.length > 0) ? loaded : undefined
			const canReturnToCatalog =
				kind === "agents" ||
				kind === "automations" ||
				kind === "artifacts" ||
				kind === "environments" ||
				kind === "vaults"
			const from =
				canReturnToCatalog &&
				listPath !== path &&
				(connector === undefined || result?.search.page !== undefined)
					? listPath
					: undefined
			const newPath = hrefWith(`${path}/new`, { connector })
			const link = (href: string) => CatalogMessage.ClickedLink({ href })
			const firstPageEmpty =
				error === undefined &&
				page === undefined &&
				result?.rows.length === 0 &&
				result.next === null
			const createAction = () =>
				create === null
					? null
					: actionLink(h, newPath, link(newPath), "default").children(Plus(h), create)
			const createSkill = () =>
				kind === "artifacts"
					? actionLink(h, "/artifacts/new-skill", link("/artifacts/new-skill"), "outline").children(
							"New skill",
						)
					: null
			// The table the rows are in, and the same table as rows of bars while they are on their way.
			const catalogTable = (pending?: number) =>
				DataTable(h, {
					rows: result?.rows ?? [],
					...(pending === undefined ? {} : { pending }),
					rowKey: (row) => row.id,
					stackOnSmall: true,
					empty:
						(kind === "automations" || kind === "artifacts") &&
						(page !== undefined || (result?.next ?? null) !== null)
							? `No ${title.toLowerCase()} on this page.`
							: emptyMessage,
					columns: [
						{
							key: "name",
							heading: "Name",
							...(!hasStatus ? { style: styles.compactFullName } : {}),
							cell: ({ id, name }) => {
								const target = hrefWith(`${path}/${encodeURIComponent(id)}`, {
									connector,
									from,
								})
								const href = connector === undefined ? target : target + "#vault-credentials"
								const anchor = canReturnToCatalog ? id : undefined
								const rowLink = routeLink(h, href, link(href))
									.attrs({ id: anchor, ...sx(ui.link, ui.cellText, styles.name) })
									.children(name)
								return anchor === undefined
									? rowLink
									: rowLink.onMount(FocusFragmentTarget({ anchor, pathname: path }))
							},
						},
						...headings.map((heading, index) => ({
							key: heading,
							heading,
							...(heading === "Status" ? { style: styles.compactStatus } : {}),
							cell: (row: CatalogRow) => [
								heading === "Status"
									? null
									: h.span
											.attrs({ "aria-hidden": "true", ...sx(styles.compactLabel) })
											.children(heading),
								renderCell(h, row.cells[index], heading),
							],
						})),
					],
				})
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title,
					description:
						entry === undefined
							? description
							: `Choose a vault for ${entry.name} or create one to continue.`,
					actions: [
						kind === "automations"
							? actionLink(h, "/automations/runs", link("/automations/runs"), "outline").children(
									"Workflow runs",
								)
							: null,
						kind === "automations"
							? actionLink(
									h,
									"/automations/approvals",
									link("/automations/approvals"),
									"outline",
								).children("Approvals")
							: null,
						firstPageEmpty ? null : createSkill(),
						canIncludeArchived || !firstPageEmpty ? createAction() : null,
					],
				}),
				!canIncludeArchived && search === undefined
					? null
					: h.div.attrs(sx(styles.filters)).children(
							search === undefined
								? null
								: h.form
										.attrs({ role: "search", "aria-label": title, ...sx(styles.search) })
										.on("submit", ({ fields }) =>
											CatalogMessage.Searched({ name: fields.name ?? "" }),
										)
										.children(
											Field(
												h,
												{
													id: "catalog-name-search",
													label: search.label,
													style: styles.searchField,
												},
												(attrs) => [
													Input(h)
														.ref(CatalogSearchInput)
														.attrs({
															...attrs,
															name: "name",
															inputmode: "search",
															enterkeyhint: "search",
															maxlength: String(search.limit),
														})
														.value(name)
														.on("input", ({ value }) =>
															CatalogMessage.ChangedSearchText({ value }),
														),
												],
											),
											Button(h, { type: "submit", variant: "outline" }).children("Search"),
											appliedName === ""
												? null
												: Button(h, { variant: "ghost" })
														.attr("aria-label", "Clear name search")
														.on("click", CatalogMessage.ClearedSearch())
														.children("Clear"),
										),
							canIncludeArchived &&
								h.label.attrs(sx(styles.archiveFilter, ui.body)).children(
									h.input
										.attr("type", "checkbox")
										.checked(h.props.include_archived === "true")
										.on("change", ({ checked }) =>
											CatalogMessage.ChangedArchiveFilter({ checked }),
										),
									"Include archived",
								),
						),
				error === undefined
					? null
					: Callout(h, "error", [
							error.message,
							" ",
							retryButton(h, error, CatalogMessage.ClickedRetry()),
						]),
				firstPageEmpty
					? h.section
							.attrs({ "aria-label": title + " empty", ...sx(styles.empty) })
							.children(
								h.p.attrs(sx(ui.hint)).children(emptyMessage),
								canIncludeArchived ? null : createAction(),
								createSkill(),
							)
					: (result?.rows ?? []).length === 0 && error !== undefined
						? null
						: catalogTable(result === undefined ? PENDING_ROWS : undefined),
				result === undefined || !current
					? null
					: Pager(h, {
							newest: page === undefined ? null : catalogHref(h.props),
							next: result.next === null ? null : catalogHref(h.props, result.next),
							onNavigate: link,
						}),
			)
		},
	})
	.pipe(Component.provide(ReloadCatalog.layer))

export const idCell = (id: string): CatalogCell => text(shortId(id), "code")
