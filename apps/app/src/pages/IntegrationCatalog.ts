import { ReadRole, mayAdminister } from "../effect-ui/WorkspaceRole.ts"
import { catalog, catalogByKind } from "@checkfu/integrations/catalog"
import type { CatalogCapability, CatalogEntry, CatalogKind } from "@checkfu/integrations/catalog"
import { PageHeader } from "@checkfu/ui/collection"
import { Button, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Router, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { DashboardRoute, IntegrationCatalogFilters } from "../effect-ui/routes.ts"
import { guidedChannel } from "../guided-channels.ts"
import { isSource } from "../incoming-setup-paths.ts"
import { mcpConnector } from "../mcp-connectors.ts"
import { isProvider } from "../model-provider-names.ts"

const CatalogMcpSetup = Component.lazy("CatalogMcpSetup", () =>
	import("./CatalogMcpSetup.ts").then(({ CatalogMcpSetup }) => CatalogMcpSetup),
)

const CatalogChannelSetup = Component.lazy("CatalogChannelSetup", () =>
	import("./CatalogChannelSetup.ts").then(({ CatalogChannelSetup }) => CatalogChannelSetup),
)

const AddChannel = Component.lazy("AddChannel", () =>
	import("./AddChannel.ts").then(({ AddChannel }) => AddChannel),
)

const CatalogApiKey = Component.lazy("CatalogApiKey", () =>
	import("./CatalogApiKey.ts").then(({ CatalogApiKey }) => CatalogApiKey),
)

const IndexedMcpCatalog =
	import.meta.env.VITE_CHECKFU_INDEXED_MCP === "true"
		? Component.lazy("IndexedMcpCatalog", () =>
				import("./IndexedMcpCatalog.ts").then(({ IndexedMcpCatalog }) => IndexedMcpCatalog),
			)
		: null

const styles = stylex.create({
	root: { display: "grid", rowGap: space.xl, maxWidth: "48rem" },
	search: { maxWidth: "24rem" },
	filters: { display: "flex", flexWrap: "wrap", gap: space.sm },
	group: { display: "grid", gap: space.md },
	results: {
		listStyle: "none",
		margin: 0,
		padding: 0,
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
	},
	entry: {
		display: "grid",
		gap: space.sm,
		padding: space.lg,
		borderBottomWidth: 1,
		borderBottomStyle: "solid",
		borderBottomColor: color.border,
		":last-child": { borderBottomWidth: 0 },
	},
	capabilities: { display: "grid", gap: space.xs, listStyle: "none", margin: 0, padding: 0 },
	row: {
		display: "flex",
		alignItems: "center",
		flexWrap: "wrap",
		justifyContent: "space-between",
		gap: space.sm,
	},
})

const Filter = Schema.Literals(["all", "provider", "connector", "trigger", "channel"])
const isFilter = Schema.is(Filter)
const filterNames = {
	all: "All",
	provider: "Providers",
	connector: "Connectors",
	trigger: "Triggers",
	channel: "Channels",
} satisfies Record<CatalogKind | "all", string>

type CatalogSurface = CatalogCapability["surface"] | "schedule"
type CatalogRow = Omit<CatalogEntry, "capabilities"> & {
	readonly capabilities: ReadonlyArray<
		| CatalogCapability
		| { readonly kind: "trigger"; readonly surface: "schedule"; readonly supported: true }
	>
}
const schedule: CatalogRow = {
	id: "schedule",
	name: "Schedule",
	capabilities: [{ kind: "trigger", surface: "schedule", supported: true }],
}

const surfaceNames = {
	inference: "Model provider",
	mcp: "MCP connector",
	api: "API connector",
	cli: "CLI connector",
	webhook: "Webhook trigger",
	poll: "Polling trigger",
	schedule: "Scheduled trigger",
	channel: "Conversation channel",
} satisfies Record<CatalogSurface, string>

const Message = UiSchema.TaggedEnum({
	SelectedFilter: { kind: Filter },
	ChangedSearch: { query: Schema.String },
	ToggleAvailable: {},
	Navigate: { href: Schema.String },
})

function setupAction(
	{ id, name, apiTools, namedApiActions, configuredApiActions, standaloneApiCheck }: CatalogRow,
	capability: CatalogRow["capabilities"][number],
	filters: typeof IntegrationCatalogFilters.Type,
) {
	const { surface } = capability
	if (surface === "channel" && capability.supported) {
		return {
			href: hrefWith("/integrations", {
				view: "catalog",
				category: filters.category,
				q: filters.q,
				setup: filters.setup,
				channel: id,
			}),
			label: "Set up channel",
			accessibleName: `Set up ${name} channel`,
		}
	}
	if (surface === "poll" && capability.supported) {
		return {
			href: hrefWith("/automations/new", { poll_source: id }),
			label: "Set up polling",
			accessibleName: `Set up ${name} polling`,
		}
	}
	if (
		surface === "api" &&
		(apiTools === true || namedApiActions === true || configuredApiActions !== undefined)
	) {
		return {
			href: hrefWith("/agents/new", { api: id }),
			label: "Add as tools",
			accessibleName: `Add ${name} as tools`,
		}
	}
	if (surface === "api" && standaloneApiCheck === true) {
		return {
			href: hrefWith("/integrations", {
				view: "catalog",
				category: filters.category,
				q: filters.q,
				setup: filters.setup,
				credential: id,
			}),
			label: "Check API key",
			accessibleName: `Check ${name} API key`,
		}
	}
	if (surface === "inference" && isProvider(id)) {
		return {
			href: hrefWith("/models", { provider: id }) + "#provider-credentials",
			label: "Add key",
			accessibleName: `Add ${name} key`,
		}
	}
	if (surface === "mcp" && mcpConnector(id) !== undefined) {
		return {
			href: hrefWith("/vaults", { connector: id }),
			label: "Choose vault",
			accessibleName: `Choose a vault for ${name} MCP`,
		}
	}
	if (surface === "mcp") {
		return {
			href: hrefWith("/integrations", {
				view: "catalog",
				category: filters.category,
				q: filters.q,
				setup: filters.setup,
				source: id,
			}),
			label: "Set up MCP",
			accessibleName: `Set up ${name} MCP`,
		}
	}
	if (
		surface === "webhook" &&
		(isSource(id) ||
			capability.managedSetup === true ||
			capability.manualSetup === true ||
			capability.manualSetupWithProvisioning === true ||
			capability.manualSetupWithHostTimestamp === true)
	) {
		return {
			href: hrefWith("/integrations", { source: id }),
			label: "Add endpoint",
			accessibleName: `Add ${name} endpoint`,
		}
	}
	return surface === "schedule"
		? {
				href: hrefWith("/automations/new", { source: "schedule" }),
				label: "Create scheduled automation",
				accessibleName: "Create scheduled automation",
			}
		: undefined
}

const searchText = ({ id, name, domain, categories }: CatalogRow) =>
	[name, id, domain, ...(categories ?? [])].join(" ").toLowerCase()

const patchFilters = (
	filters: Partial<Record<keyof typeof IntegrationCatalogFilters.Type, string | undefined>>,
) =>
	Router.patchSearch(
		DashboardRoute,
		{ _tag: "Integrations", params: {}, search: { view: "catalog" } },
		filters,
	).pipe(Command.asNoop)

export const IntegrationCatalog = Html.component({
	name: "IntegrationCatalog",
	props: Schema.Struct({
		...IntegrationCatalogFilters.fields,
		source: Schema.optionalKey(Schema.String),
		credential: Schema.optionalKey(Schema.String),
		channel: Schema.optionalKey(Schema.String),
		channel_id: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Null,
	queries: { role: { query: ReadRole, args: () => ({ visit: 0 }), restore: false } },
	message: Message,
	restore: false,
})
	.make({
		init: () => null,
		update: {
			SelectedFilter: ($, { kind }) =>
				$.run(patchFilters({ category: kind === "all" ? undefined : kind })),
			ChangedSearch: ($, { query }) => $.run(patchFilters({ q: query === "" ? undefined : query })),
			ToggleAvailable: ($) =>
				$.run(patchFilters({ setup: $.props.setup === "true" ? undefined : "true" })),
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
		},
		view: (h) => {
			const { category, q: query = "", setup, source: mcp, credential } = h.props
			const check =
				credential === undefined
					? undefined
					: catalog.find((entry) => entry.id === credential && entry.standaloneApiCheck === true)
			if (check !== undefined) {
				const back = hrefWith("/integrations", { view: "catalog", category, q: query, setup })
				return h.div.attrs(sx(styles.root)).children(
					PageHeader(h, {
						title: check.name,
						breadcrumb: [
							routeLink(h, back, Message.Navigate({ href: back })).children("Integration catalog"),
						],
					}),
					CatalogApiKey(h, {
						key: check.id,
						props: { service: check.id },
						fallback: (result) =>
							h.p
								.attr("role", result._tag === "Failure" ? "alert" : "status")
								.children(
									result._tag === "Failure"
										? "Could not load credential setup."
										: "Loading credential setup…",
								),
					}),
				)
			}
			if (h.props.channel !== undefined) {
				const { channel, channel_id } = h.props
				const back = hrefWith("/integrations", { view: "catalog", category, q: query, setup })
				const loading = (result: { readonly _tag: string }) =>
					h.p
						.attr("role", result._tag === "Failure" ? "alert" : "status")
						.children(
							result._tag === "Failure"
								? "Could not load channel setup."
								: "Loading channel setup…",
						)
				if (!guidedChannel(channel)) {
					return h.div.attrs(sx(styles.root)).children(
						AddChannel(h, {
							key: channel,
							props: { source: channel, back, backLabel: "Integration catalog" },
							fallback: loading,
						}),
					)
				}
				return h.div.attrs(sx(styles.root)).children(
					CatalogChannelSetup(h, {
						key: JSON.stringify([channel, channel_id]),
						props: {
							source: channel,
							back,
							...(channel_id === undefined ? {} : { binding: channel_id }),
						},
						fallback: loading,
					}),
				)
			}
			if (mcp !== undefined) {
				const back = hrefWith("/integrations", { view: "catalog", category, q: query, setup })
				return h.div.attrs(sx(styles.root)).children(
					CatalogMcpSetup(h, {
						key: mcp,
						props: { id: mcp, back },
						fallback: (result) =>
							h.p
								.attr("role", result._tag === "Failure" ? "alert" : "status")
								.children(
									result._tag === "Failure" ? "Could not load MCP setup." : "Loading MCP setup…",
								),
					}),
				)
			}
			const kind = isFilter(category) ? category : "all"
			const availableOnly = setup === "true"
			const entries = kind === "all" ? catalog : catalogByKind[kind]
			const candidates = kind === "all" || kind === "trigger" ? [...entries, schedule] : entries
			const term = query.trim().toLowerCase()
			const matches = candidates
				.filter((entry) => searchText(entry).includes(term))
				.map((entry) => {
					const rows = entry.capabilities
						.filter((capability) => kind === "all" || capability.kind === kind)
						.map((capability) => ({
							surface: capability.surface,
							action:
								capability.supported &&
								(capability.surface !== "inference" || mayAdminister(h.queries.role))
									? setupAction(entry, capability, h.props)
									: undefined,
						}))
					return { ...entry, rows, hasSetup: rows.some(({ action }) => action !== undefined) }
				})
				.filter(({ rows }) => rows.length > 0)
				.sort((left, right) => left.name.localeCompare(right.name))
			const setupMatches = matches.filter(({ hasSetup }) => hasSetup)
			const available = availableOnly
				? setupMatches.map((entry) => ({
						...entry,
						rows: entry.rows.filter(({ action }) => action !== undefined),
					}))
				: setupMatches
			const reference = availableOnly ? [] : matches.filter(({ hasSetup }) => !hasSetup)
			const count = available.length + reference.length
			const resultGroup = (id: string, heading: string, entries: typeof matches) =>
				entries.length === 0
					? null
					: h.section.attrs({ "aria-labelledby": id, ...sx(styles.group) }).children(
							h.h2.attr("id", id).attrs(sx(ui.label)).children(heading),
							h.ul.attrs(sx(styles.results)).children(
								entries.map(({ id, name, rows }) =>
									h.li
										.key(id)
										.attrs(sx(styles.entry))
										.children(
											h.div.attrs(sx(styles.row)).children(h.h3.attrs(sx(ui.label)).children(name)),
											h.ul.attrs(sx(styles.capabilities)).children(
												rows.map(({ surface, action }) =>
													h.li
														.key(surface)
														.attrs(sx(styles.row))
														.children(
															h.span.attrs(sx(ui.hint)).children(surfaceNames[surface]),
															action === undefined
																? h.span.attrs(sx(ui.hint)).children("Catalog only")
																: actionLink(
																		h,
																		action.href,
																		Message.Navigate({ href: action.href }),
																		"outline",
																	)
																		.attr("aria-label", action.accessibleName)
																		.children(action.label),
														),
												),
											),
										),
								),
							),
						)
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title: "Integration catalog",
					description: "Browse providers, connectors, triggers, and channels.",
					breadcrumb: [
						routeLink(h, "/integrations", Message.Navigate({ href: "/integrations" })).children(
							"Incoming endpoints",
						),
					],
				}),
				h.div.attrs(sx(styles.search)).children(
					Field(h, { id: "integration-search", label: "Search integrations" }, (attrs) => [
						Input(h)
							.attrs({ ...attrs, type: "search" })
							.value(query)
							.on("input", ({ value }) => Message.ChangedSearch({ query: value })),
					]),
				),
				h.div
					.attrs({ role: "group", "aria-label": "Integration type", ...sx(styles.filters) })
					.children(
						Filter.literals.map((filter) =>
							Button(h, { size: "sm", variant: filter === kind ? "default" : "ghost" })
								.key(filter)
								.attrs({ "aria-pressed": filter === kind ? "true" : "false" })
								.on("click", Message.SelectedFilter({ kind: filter }))
								.children(filterNames[filter]),
						),
						Button(h, { size: "sm", variant: availableOnly ? "default" : "outline" })
							.attrs({ "aria-pressed": availableOnly ? "true" : "false" })
							.on("click", Message.ToggleAvailable())
							.children("Setup available"),
						kind === "channel"
							? actionLink(
									h,
									"/integrations?view=catalog&category=channel&channel=custom",
									Message.Navigate({
										href: "/integrations?view=catalog&category=channel&channel=custom",
									}),
									"outline",
								).children("Set up a custom channel")
							: null,
					),
				h.p
					.attrs({ role: "status", ...sx(ui.hint) })
					.children(
						count === 0
							? "No matching integrations."
							: `${count} ${count === 1 ? "integration" : "integrations"}`,
					),
				availableOnly && count === 0 && matches.length > 0
					? h.div.children(
							Button(h, { size: "sm", variant: "outline" })
								.on("click", Message.ToggleAvailable())
								.children("Show catalog matches"),
						)
					: null,
				resultGroup("integration-setup-results", "Set up in Checkfu", available),
				resultGroup("integration-reference-results", "Catalog reference", reference),
				IndexedMcpCatalog !== null && (kind === "all" || kind === "connector")
					? IndexedMcpCatalog(h, {
							props: { query: term },
							fallback: (result) =>
								h.p
									.attr("role", result._tag === "Failure" ? "alert" : "status")
									.attrs(sx(ui.hint))
									.children(
										result._tag === "Failure"
											? "Could not load indexed servers."
											: "Loading indexed servers…",
									),
						})
					: null,
			)
		},
	})
	.pipe(Component.provide([Router.PatchSearch.layer, ReadRole.layer]))
