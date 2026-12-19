import { filesList, sessionsList } from "@checkfu/sdk/fetch"
import {
	MAX_AGENT_NAME_LENGTH,
	MAX_ARTIFACT_NAME_LENGTH,
	MAX_AUTOMATION_NAME_LENGTH,
	MAX_ENVIRONMENT_NAME_LENGTH,
	MAX_FILE_NAME_LENGTH,
	MAX_TITLE_LENGTH,
} from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import {
	CatalogChanged,
	CollectionError,
	SavedFilesChanged,
	collectionError,
} from "../effect-ui/Collection.ts"
import { SessionsChanged } from "../effect-ui/SessionCache.ts"
import { apiRequest, checkfu, isArchived } from "../api.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { namedOptions } from "../option-labels.ts"

const styles = stylex.create({
	root: { display: "grid", gap: space.sm, justifyItems: "start", minWidth: 0 },
	panel: {
		display: "grid",
		gap: space.md,
		width: "100%",
		minWidth: 0,
		padding: space.md,
		border: `1px solid ${color.border}`,
		borderRadius: radius.md,
	},
	search: { display: "flex", flexWrap: "wrap", alignItems: "end", gap: space.sm },
	field: { flex: "1 1 12rem", minWidth: 0 },
	results: {
		display: "grid",
		gap: space.xs,
		listStyle: "none",
		padding: 0,
		margin: 0,
		maxBlockSize: "16rem",
		overflowY: "auto",
	},
	result: {
		width: "100%",
		justifyContent: "start",
		textAlign: "start",
		height: "auto",
		minHeight: "2rem",
		whiteSpace: "normal",
		overflowWrap: "anywhere",
	},
})

export const WorkspaceFinderKind = Schema.Literals([
	"agent",
	"environment",
	"artifact",
	"automation",
	"memory",
	"file",
	"session",
])
const fields: Record<
	typeof WorkspaceFinderKind.Type,
	{
		readonly label: string
		readonly search?: { readonly field: string; readonly limit: number }
	}
> = {
	agent: { label: "Agent", search: { field: "name", limit: MAX_AGENT_NAME_LENGTH } },
	environment: {
		label: "Environment",
		search: { field: "name", limit: MAX_ENVIRONMENT_NAME_LENGTH },
	},
	artifact: { label: "Artifact", search: { field: "name", limit: MAX_ARTIFACT_NAME_LENGTH } },
	automation: { label: "Workflow", search: { field: "name", limit: MAX_AUTOMATION_NAME_LENGTH } },
	memory: { label: "Memory store" },
	file: { label: "File", search: { field: "name", limit: MAX_FILE_NAME_LENGTH } },
	session: { label: "Session", search: { field: "title", limit: MAX_TITLE_LENGTH } },
}
const Target = { kind: WorkspaceFinderKind, readArchivedMemory: Schema.optionalKey(Schema.Boolean) }
const Criteria = Schema.Struct({ ...Target, name: Schema.String })
const Match = Schema.Struct({
	id: Schema.String,
	label: Schema.String,
	name: Schema.optionalKey(Schema.String),
})

class SearchWorkspace extends Query.InfiniteService<SearchWorkspace>()(
	"dashboard/SearchWorkspace",
	{
		args: Criteria,
		page: Schema.Struct({
			items: Schema.Array(Match),
			cursor: Schema.NullOr(Schema.String),
			next: Schema.NullOr(Schema.String),
		}),
		items: (page) => page.items,
		key: ({ id }) => id,
		cursor: Schema.String,
		next: ({ next }, pages) =>
			next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
				? Option.none()
				: Option.some(next),
		error: CollectionError,
		tags: [CatalogChanged, SavedFilesChanged, SessionsChanged],
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ kind, name, readArchivedMemory }, after) =>
		Effect.tryPromise({
			try: async (signal) => {
				const cursor = Option.getOrUndefined(after)
				const from = <A>(
					page: { readonly data: ReadonlyArray<A>; readonly next_page: string | null },
					project: (row: A) => typeof Match.Type,
					includeArchived = false,
				) => ({
					items: page.data.filter((row) => includeArchived || !isArchived(row)).map(project),
					cursor: cursor ?? null,
					next: page.next_page,
				})
				const term = name === "" ? undefined : name
				const query = {
					limit: 25,
					order: "desc" as const,
					...(cursor === undefined ? {} : { page: cursor }),
				}
				switch (kind) {
					case "agent":
						return from(
							await checkfu.agents.list(cursor, signal, false, term),
							({ id, name, version }) => ({ id, label: `${name} v${version}`, name }),
						)
					case "artifact":
						return from(
							await checkfu.artifacts.list(cursor, signal, term),
							({ id, name, version }) => ({ id, label: `${name} v${version}`, name }),
						)
					case "automation":
						return from(
							await checkfu.automations.list(cursor, signal, true, term),
							({ id, name, archived_at }) => ({
								id,
								label: archived_at === null ? name : `${name} · Archived`,
							}),
							true,
						)
					case "environment":
						return from(
							await checkfu.environments.list(cursor, signal, false, term),
							({ id, name }) => ({ id, label: name }),
						)
					case "memory":
						return from(
							await checkfu.memoryStores.list(cursor, signal, readArchivedMemory),
							({ id, name, archived_at }) => ({
								id,
								label: archived_at === null ? name : `${name} · Archived`,
							}),
							readArchivedMemory === true,
						)
					case "file":
						return from(
							await apiRequest(filesList, {
								query: { ...query, ...(term === undefined ? {} : { filename: term }) },
								signal,
							}),
							({ id, filename }) => ({ id, label: filename }),
						)
					case "session":
						return from(
							await apiRequest(sessionsList, {
								query: {
									...query,
									statuses: ["idle", "running"],
									...(term === undefined ? {} : { title: term }),
								},
								signal,
							}),
							({ id, title, agent }) => ({
								id,
								label: title || `Untitled Session · ${agent.name}`,
							}),
						)
				}
			},
			catch: collectionError,
		}),
	)
}

class RetrySearch extends Command.Service<RetrySearch>()("dashboard/RetryWorkspaceSearch", {
	args: Criteria,
	invalidates: (args) => [SearchWorkspace.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Event = UiSchema.TaggedEnum({ Selected: { id: Schema.String } })
const Message = UiSchema.TaggedEnum({
	Open: {},
	Close: {},
	Edit: { draft: Schema.String },
	Search: {},
	Clear: {},
	Select: { id: Schema.String },
	More: {},
	Retry: {},
})
const InputRef = Html.ref("WorkspaceNameFinder.input", "input")
const Trigger = Html.ref("WorkspaceNameFinder.trigger", "button")
const Panel = Html.ref("WorkspaceNameFinder.panel", "section")
const empty = { open: false, draft: "", name: "" }
const criteriaFor = (
	{ kind, readArchivedMemory }: Pick<typeof Criteria.Type, "kind" | "readArchivedMemory">,
	name: string,
) => ({
	kind,
	name,
	...(readArchivedMemory === true ? { readArchivedMemory } : {}),
})

export const WorkspaceNameFinder = Html.component({
	name: "WorkspaceNameFinder",
	props: Schema.Struct({
		...Target,
		selected: Schema.String,
		fieldId: Schema.optionalKey(Schema.String),
		browse: Schema.optionalKey(Schema.Boolean),
		disabled: Schema.optionalKey(Schema.Boolean),
	}),
	model: Schema.Struct({ open: Schema.Boolean, draft: Schema.String, name: Schema.String }),
	message: Message,
	events: Event,
	restore: false,
	queries: {
		results: {
			query: SearchWorkspace,
			args: ({ props, model: { open, name } }) =>
				open && (props.browse === true || name !== "") ? criteriaFor(props, name) : undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => empty,
		update: {
			Open: ($) =>
				$.evolve({ open: true }).run(
					fields[$.props.kind].search === undefined
						? HtmlCommand.focus(Panel, () => Component.noop)
						: HtmlCommand.focus(InputRef, () => Component.noop),
				),
			Close: ($) => $.evolve(empty).run(HtmlCommand.focus(Trigger, () => Component.noop)),
			Edit: ($, { draft }) => $.evolve({ draft }),
			Search: ($) => $.evolve({ name: $.model.draft.trim() }),
			Clear: ($) =>
				$.evolve({ draft: "", name: "" }).run(HtmlCommand.focus(InputRef, () => Component.noop)),
			Select: ($, { id }) =>
				$.evolve(empty)
					.emit(Event.Selected({ id }))
					.run(HtmlCommand.focus(Trigger, () => Component.noop)),
			More: ($) => $.loadMore("results"),
			Retry: ($) =>
				valueOf($.queries.results)?.more._tag === "Failed"
					? $.loadMore("results")
					: $.run(RetrySearch.make(criteriaFor($.props, $.model.name))),
		},
		view: (h, { open, draft, name }) => {
			const { kind, selected, fieldId, browse, disabled } = h.props
			const { label, search } = fields[kind]
			const panelLabel =
				browse === true ? `Choose ${label}` : `Find ${label} by ${search?.field ?? "name"}`
			const panelId = `workspace-find-${fieldId ?? kind}`
			const results = valueOf(h.queries.results)
			const more = results?.more
			const waiting = h.queries.results.waiting || more?._tag === "Loading"
			const problem =
				errorOf(h.queries.results) ?? (more?._tag === "Failed" ? more.error : undefined)
			const options = namedOptions(results?.items ?? [])
			return h.div.attrs(sx(styles.root)).children(
				Button(h, { size: "sm", variant: "outline" })
					.ref(Trigger)
					.disabled(disabled === true)
					.attrs({
						"aria-expanded": open ? "true" : "false",
						"aria-controls": open ? panelId : undefined,
					})
					.on("click", open ? Message.Close() : Message.Open())
					.children(
						open
							? browse === true
								? `Close ${label} picker`
								: `Close ${label} search`
							: panelLabel,
					),
				open
					? h.section
							.ref(Panel)
							.attrs({
								id: panelId,
								role: search === undefined ? "region" : "search",
								tabindex: search === undefined ? "-1" : undefined,
								"aria-label": panelLabel,
								...sx(styles.panel),
							})
							.on("keydown", ({ key, composing }) =>
								key === "Escape" && !composing ? Message.Close() : undefined,
							)
							.children(
								search === undefined
									? null
									: h.div.attrs(sx(styles.search)).children(
											Field(
												h,
												{
													id: panelId + "-name",
													label: `${label} ${search.field}`,
													style: styles.field,
												},
												(attrs) => [
													Input(h)
														.ref(InputRef)
														.attrs({
															...attrs,
															type: "search",
															enterkeyhint: "search",
															maxlength: String(search.limit),
														})
														.disabled(disabled === true)
														.value(draft)
														.on("input", ({ value }) => Message.Edit({ draft: value }))
														.on(
															"keydown",
															({ key, composing }) =>
																composing
																	? undefined
																	: key === "Enter"
																		? Message.Search()
																		: key === "Escape"
																			? Message.Close()
																			: undefined,
															{ preventDefault: true },
														),
												],
											),
											Button(h, { size: "sm", variant: "outline" })
												.disabled(disabled === true || draft.trim() === "")
												.on("click", Message.Search())
												.children("Search"),
											draft === "" && name === ""
												? null
												: Button(h, { size: "sm", variant: "ghost" })
														.attr("aria-label", `Clear ${label} search`)
														.disabled(disabled === true)
														.on("click", Message.Clear())
														.children("Clear"),
										),
								waiting
									? h.p
											.attrs({ role: "status", ...sx(ui.controlHint) })
											.children(name === "" ? "Loading…" : "Searching…")
									: null,
								problem === undefined
									? null
									: Callout(h, "error", [
											problem.message,
											" ",
											Button(h, { size: "sm", variant: "outline" })
												.disabled(disabled === true)
												.on("click", Message.Retry())
												.children("Try again"),
										]),
								more?._tag === "End" && options.length === 0
									? h.p
											.attrs({ role: "status", ...sx(ui.controlHint) })
											.children(
												name === ""
													? `No saved ${label.toLowerCase()}s available.`
													: `No ${label.toLowerCase()}s match “${name}”.`,
											)
									: null,
								options.length === 0
									? null
									: h.ul.attrs(sx(styles.results)).children(
											options.map(({ id, label }) =>
												h.li.key(id).children(
													Button(h, { size: "sm", variant: "outline", style: styles.result })
														.disabled(disabled === true || id === selected)
														.on("click", Message.Select({ id }))
														.children(
															id === selected
																? browse === true
																	? `${label} · Selected`
																	: "Current selection"
																: label,
														),
												),
											),
										),
								more?._tag === "Available" || more?._tag === "Loading"
									? Button(h, { size: "sm", variant: "ghost" })
											.disabled(disabled === true || waiting)
											.on("click", Message.More())
											.children("More matches")
									: null,
							)
					: null,
			)
		},
	})
	.pipe(Component.provide([SearchWorkspace.layer, RetrySearch.layer]))
