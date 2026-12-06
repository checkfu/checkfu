import {
	MAX_AGENT_NAME_LENGTH,
	MAX_ARTIFACT_NAME_LENGTH,
	MAX_ENVIRONMENT_NAME_LENGTH,
} from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { CatalogChanged, CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { checkfu } from "../api.ts"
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
	search: { display: "flex", alignItems: "end", gap: space.sm },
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

const Kind = Schema.Literals(["agent", "environment", "artifact"])
const fields = {
	agent: { label: "Agent", limit: MAX_AGENT_NAME_LENGTH },
	environment: { label: "Environment", limit: MAX_ENVIRONMENT_NAME_LENGTH },
	artifact: { label: "Artifact", limit: MAX_ARTIFACT_NAME_LENGTH },
}
const Criteria = Schema.Struct({ kind: Kind, name: Schema.String })
const Match = Schema.Struct({ id: Schema.String, label: Schema.String })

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
		tags: [CatalogChanged],
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ kind, name }, after) =>
		Effect.tryPromise({
			try: async (signal) => {
				const cursor = Option.getOrUndefined(after)
				if (kind === "agent") {
					const page = await checkfu.agents.list(cursor, signal, false, name)
					return {
						items: page.data
							.filter(({ archived_at }) => archived_at === null)
							.map(({ id, name, version }) => ({ id, label: `${name} v${version}` })),
						cursor: cursor ?? null,
						next: page.next_page,
					}
				}
				const page =
					kind === "artifact"
						? await checkfu.artifacts.list(cursor, signal, name)
						: await checkfu.environments.list(cursor, signal, false, name)
				return {
					items: page.data
						.filter((row) => !("archived_at" in row) || row.archived_at === null)
						.map(({ id, name, version }) => ({
							id,
							label: kind === "artifact" ? `${name} v${version}` : name,
						})),
					cursor: cursor ?? null,
					next: page.next_page,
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
const empty = { open: false, draft: "", name: "" }

export const WorkspaceNameFinder = Html.component({
	name: "WorkspaceNameFinder",
	props: Schema.Struct({
		kind: Kind,
		selected: Schema.String,
		fieldId: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({ open: Schema.Boolean, draft: Schema.String, name: Schema.String }),
	message: Message,
	events: Event,
	restore: false,
	queries: {
		results: {
			query: SearchWorkspace,
			args: ({ props: { kind }, model: { open, name } }) =>
				open && name !== "" ? { kind, name } : undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => empty,
		update: {
			Open: ($) => $.evolve({ open: true }).run(HtmlCommand.focus(InputRef, () => Component.noop)),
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
					: $.run(RetrySearch.make({ kind: $.props.kind, name: $.model.name })),
		},
		view: (h, { open, draft, name }) => {
			const { kind, selected, fieldId } = h.props
			const { label, limit } = fields[kind]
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
					.attrs({
						"aria-expanded": open ? "true" : "false",
						"aria-controls": open ? panelId : undefined,
					})
					.on("click", open ? Message.Close() : Message.Open())
					.children(open ? `Close ${label} search` : `Find ${label} by name`),
				open
					? h.section
							.attrs({
								id: panelId,
								role: "search",
								"aria-label": `Find ${label} by name`,
								...sx(styles.panel),
							})
							.on("keydown", ({ key, composing }) =>
								key === "Escape" && !composing ? Message.Close() : undefined,
							)
							.children(
								h.div.attrs(sx(styles.search)).children(
									Field(
										h,
										{ id: panelId + "-name", label: `${label} name`, style: styles.field },
										(attrs) => [
											Input(h)
												.ref(InputRef)
												.attrs({
													...attrs,
													type: "search",
													enterkeyhint: "search",
													maxlength: String(limit),
												})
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
										.disabled(draft.trim() === "")
										.on("click", Message.Search())
										.children("Search"),
									draft === "" && name === ""
										? null
										: Button(h, { size: "sm", variant: "ghost" })
												.attr("aria-label", `Clear ${label} search`)
												.on("click", Message.Clear())
												.children("Clear"),
								),
								waiting
									? h.p.attrs({ role: "status", ...sx(ui.controlHint) }).children("Searching…")
									: null,
								problem === undefined
									? null
									: Callout(h, "error", [
											problem.message,
											" ",
											Button(h, { size: "sm", variant: "outline" })
												.on("click", Message.Retry())
												.children("Try again"),
										]),
								more?._tag === "End" && options.length === 0
									? h.p
											.attrs({ role: "status", ...sx(ui.controlHint) })
											.children(`No ${label.toLowerCase()}s match “${name}”.`)
									: null,
								options.length === 0
									? null
									: h.ul.attrs(sx(styles.results)).children(
											options.map(({ id, label }) =>
												h.li.key(id).children(
													Button(h, { size: "sm", variant: "outline", style: styles.result })
														.disabled(id === selected)
														.on("click", Message.Select({ id }))
														.children(id === selected ? "Current selection" : label),
												),
											),
										),
								more?._tag === "Available" || more?._tag === "Loading"
									? Button(h, { size: "sm", variant: "ghost" })
											.disabled(waiting)
											.on("click", Message.More())
											.children("More matches")
									: null,
							)
					: null,
			)
		},
	})
	.pipe(Component.provide([SearchWorkspace.layer, RetrySearch.layer]))
