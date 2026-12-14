import { automationsRetrieveVersion } from "@checkfu/sdk/fetch"
import { DEFAULT_AUTOMATION_GRAPH } from "@checkfu/sdk/AutomationRuns"
import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import { PageHeader } from "@checkfu/ui/compact-page-header"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Command, Component, Head, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { apiRequest } from "../api.ts"
import { automationLinks } from "../automation-catalog-navigation.ts"
import { readRunHistoryFilter } from "../automation-run-filter.ts"
import { readAutomationRunNumber } from "../automation-run-path.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { signInSearch } from "../return-to.ts"
import { WorkflowAgentIdentity, WorkflowOverview, describeWorkflow } from "../workflow-overview.ts"

const WorkflowMap = Component.lazy("AutomationWorkflowPreviewMap", () =>
	import("./AutomationWorkflowMap.ts").then(
		({ AutomationWorkflowPreviewMap }) => AutomationWorkflowPreviewMap,
	),
)
const WorkflowYaml = Component.lazy("AutomationVersionYaml", () =>
	import("./AutomationVersionYaml.ts").then(({ AutomationVersionYaml }) => AutomationVersionYaml),
)
const RestoreDraft = Component.lazy("AutomationVersionRestore", () =>
	import("./AutomationVersionRestore.ts").then(
		({ AutomationVersionRestore }) => AutomationVersionRestore,
	),
)

const styles = stylex.create({
	stack: { display: "grid", gap: space.lg, minWidth: 0 },
	row: { display: "flex", flexWrap: "wrap", gap: space.md, alignItems: "end" },
	steps: { display: "grid", gap: space.sm },
	step: { display: "flex", flexWrap: "wrap", gap: space.sm, alignItems: "baseline" },
})

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
const history = {
	id: Schema.String,
	runs: Schema.optionalKey(Schema.String),
	page: Schema.optionalKey(Schema.String),
	from: Schema.optionalKey(Schema.String),
}

const readRevision = (text: string, latest = MAX_QUERY_INTEGER): number | undefined => {
	const revision = Number(text)
	return /^[1-9][0-9]*$/u.test(text) && revision <= latest ? revision : undefined
}

const VersionSearch = UiSchema.TaggedEnum({ Edit: { text: Schema.String }, Open: {} })
export const AutomationVersionHistory = Html.component({
	name: "AutomationVersionHistory",
	props: Schema.Struct({ ...history, revision: Schema.Int }),
	model: Schema.String,
	message: VersionSearch,
	restore: false,
}).make({
	init: ({ props }) => String(Math.max(1, props.revision - 1)),
	update: {
		Edit: (_, { text }) => text,
		Open: ($) => {
			const { id, from, runs, page, revision: latest } = $.props
			const revision = readRevision($.model, latest)
			return revision === undefined
				? $.model
				: $.run(
						Navigate.make({
							href: automationLinks(id, from).version(
								revision,
								undefined,
								readRunHistoryFilter(runs),
								page,
							),
						}),
					)
		},
	},
	view: (h, text) =>
		h.section
			.attrs({
				id: "automation-version-history",
				"aria-label": "Version history",
				...sx(styles.stack),
			})
			.children(
				h.form
					.attrs(sx(styles.row))
					.on("submit", VersionSearch.Open())
					.children(
						Field(h, { id: "automation-version-revision", label: "Revision" }, (attrs) => [
							Input(h)
								.attrs({ ...attrs, inputmode: "numeric" })
								.value(text)
								.on("input", ({ value }) => VersionSearch.Edit({ text: value })),
						]),
						Button(h, { size: "sm", type: "submit", variant: "outline" })
							.disabled(readRevision(text, h.props.revision) === undefined)
							.children("View version"),
					),
			),
})

const VersionKey = Schema.Struct({ id: Schema.String, revision: Schema.Int })
const Version = Schema.Struct({
	name: Schema.String,
	revision: Schema.Int,
	createdAt: Schema.String,
	start: Schema.String,
	defaultAgent: Schema.NullOr(WorkflowAgentIdentity),
	definition: WorkflowOverview.fields.definition,
	nodes: WorkflowOverview.fields.nodes,
})
const Message = UiSchema.TaggedEnum({
	Select: { node: Schema.String },
	Toggle: { panel: Schema.Literals(["map", "yaml"]), open: Schema.Boolean },
	Link: { href: Schema.String },
	Retry: {},
	Restore: {},
})

class ReadVersion extends Query.Service<ReadVersion>()("dashboard/ReadAutomationVersion", {
	args: VersionKey,
	success: Version,
	error: CollectionError,
	staleTime: 0,
	idleTimeToLive: 0,
}) {
	static readonly layer = this.toLayer(({ id, revision }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const version = await apiRequest(automationsRetrieveVersion, {
					path: { automation_id: id, revision },
					signal,
				})
				const graph = {
					start: version.start ?? DEFAULT_AUTOMATION_GRAPH.start,
					nodes: version.nodes ?? DEFAULT_AUTOMATION_GRAPH.nodes,
					...(version.connections === undefined ? {} : { connections: version.connections }),
				}
				const workflow = describeWorkflow(graph)
				return {
					name: version.name,
					revision: version.revision,
					createdAt: version.created_at,
					start: graph.start,
					defaultAgent: version.agent,
					definition: workflow.definition,
					nodes: workflow.nodes,
				}
			},
			catch: collectionError,
		}),
	)
}

class ReloadVersion extends Command.Service<ReloadVersion>()("dashboard/ReloadAutomationVersion", {
	args: VersionKey,
	invalidates: (args) => [ReadVersion.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const VersionRoute = Schema.Struct({
	...history,
	version: Schema.String,
	run: Schema.optionalKey(Schema.String),
})
const versionKey = ({ id, version }: typeof VersionRoute.Type) => {
	const revision = readRevision(version)
	return revision === undefined ? undefined : { id, revision }
}

export const AutomationVersion = Html.component({
	name: "AutomationVersion",
	props: VersionRoute,
	model: Schema.Struct({
		selected: Schema.NullOr(Schema.String),
		map: Schema.Boolean,
		yaml: Schema.Boolean,
		restoreDraft: Schema.Boolean,
	}),
	message: Message,
	restore: false,
	queries: {
		version: { query: ReadVersion, args: ({ props }) => versionKey(props), dropPrevious: true },
	},
})
	.make({
		init: () => ({ selected: null, map: false, yaml: false, restoreDraft: false }),
		head: ({ queries }) => {
			const version = valueOf(queries.version)
			return version === undefined
				? []
				: [Head.title(`${version.name} · Revision ${version.revision} · Checkfu`)]
		},
		update: {
			Select: ($, { node }) => $.evolve({ selected: node }),
			Toggle: ($, { panel, open }) => $.evolve({ [panel]: open }),
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			Restore: ($) => $.evolve({ restoreDraft: true }),
			Retry: ($) => {
				const key = versionKey($.props)
				return key === undefined ? $.model : $.run(ReloadVersion.make(key))
			},
		},
		view: (h, { selected, map, yaml, restoreDraft }) => {
			const { id, from, page, runs, run } = h.props
			const runNumber = run === undefined ? undefined : readAutomationRunNumber(run)
			const filter = readRunHistoryFilter(runs)
			const links = automationLinks(id, from)
			const link = (href: string, label: string) =>
				routeLink(h, href, Message.Link({ href })).attrs(sx(ui.underlined)).children(label)
			const version = valueOf(h.queries.version)
			const problem = errorOf(h.queries.version)
			const revision = readRevision(h.props.version)
			const slash = () => h.span.attr("aria-hidden", "true").children(" / ")
			return h.div.attrs(sx(styles.stack)).children(
				PageHeader(h, {
					focus: true,
					title:
						version === undefined
							? revision === undefined
								? "Automation version"
								: `Revision ${revision}`
							: `${version.name} · Revision ${version.revision}`,
					breadcrumb: [
						link(links.catalog, "Automations"),
						slash(),
						link(links.detail(filter, page), "Workflow"),
						...(runNumber === undefined
							? []
							: [slash(), link(links.run(runNumber, filter, page), `Run #${runNumber}`)]),
					],
					details:
						version === undefined
							? undefined
							: h.time
									.attrs({ datetime: version.createdAt, ...sx(ui.hint) })
									.children(dateTime.format(new Date(version.createdAt))),
				}),
				revision === undefined
					? Callout(h, "error", ["Enter a positive whole number for the Automation revision."])
					: problem !== undefined
						? Callout(h, "error", [
								problem.unavailable ? "This Automation revision is unavailable." : problem.message,
								" ",
								problem.signedOut
									? link(
											hrefWith(
												"/sign-in",
												signInSearch(links.version(revision, runNumber, filter, page)),
											),
											"Sign in",
										)
									: problem.unavailable
										? null
										: Button(h, { size: "sm", variant: "outline" })
												.disabled(h.queries.version.waiting)
												.on("click", Message.Retry())
												.children("Retry"),
							])
						: version === undefined
							? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Loading version…")
							: [
									restoreDraft
										? RestoreDraft(h, {
												props: {
													id,
													source: version.revision,
													draftHref: links.draft(filter, page),
												},
												fallback: () => h.p.attr("role", "status").children("Checking draft…"),
											})
										: Button(h, { size: "sm", variant: "outline" })
												.on("click", Message.Restore())
												.children("Restore as draft"),
									h.section
										.attrs({ "aria-label": "Saved workflow steps", ...sx(styles.steps) })
										.children(
											h.h2.attrs(sx(ui.label)).children("Workflow steps"),
											h.ul.attrs(sx(styles.steps)).children(
												version.nodes.map(({ id, type }) =>
													h.li
														.key(id)
														.attrs(sx(styles.step))
														.children(
															h.code.attrs(sx(ui.breakAnywhere)).children(id),
															h.span
																.attrs(sx(ui.hint))
																.children(id === version.start ? `${type} · Starts here` : type),
														),
												),
											),
										),
									h.details
										.on("toggle", ({ open }) => Message.Toggle({ panel: "map", open }))
										.children(
											h.summary.children("Workflow map"),
											map
												? WorkflowMap(h, {
														props: {
															definition: version.definition,
															selected: selected ?? version.start,
															agent: version.defaultAgent,
														},
														onEmit: { Selected: ({ node }) => Message.Select({ node }) },
														fallback: () =>
															h.p.attr("role", "status").children("Loading workflow map…"),
													})
												: null,
										),
									h.details
										.on("toggle", ({ open }) => Message.Toggle({ panel: "yaml", open }))
										.children(
											h.summary.children("Workflow YAML"),
											yaml
												? WorkflowYaml(h, {
														props: version.definition,
														fallback: () =>
															h.p.attr("role", "status").children("Loading workflow YAML…"),
													})
												: null,
										),
								],
			)
		},
	})
	.pipe(Component.provide([ReadVersion.layer, ReloadVersion.layer]))
