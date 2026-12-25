import { agentsList } from "@checkfu/sdk/fetch"
import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { CatalogChanged, CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { namedOptions } from "../option-labels.ts"

const styles = stylex.create({
	root: { display: "grid", gap: space.md, justifyItems: "start" },
	field: { width: "min(100%, 22rem)" },
})

const Agent = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
})
const ListArgs = Schema.Struct({ includeArchived: Schema.Boolean })

class ListAgents extends Query.InfiniteService<ListAgents>()("dashboard/ListSessionFilterAgents", {
	args: ListArgs,
	page: Schema.Struct({
		rows: Schema.Array(Agent),
		cursor: Schema.NullOr(Schema.String),
		next: Schema.NullOr(Schema.String),
	}),
	items: (page) => page.rows,
	key: (agent) => agent.id,
	cursor: Schema.String,
	next: ({ next }, pages) =>
		next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
			? Option.none()
			: Option.some(next),
	error: CollectionError,
	tags: [CatalogChanged],
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ includeArchived }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = Option.getOrUndefined(cursor)
				const result = await apiRequest(agentsList, {
					query: {
						...(includeArchived ? { include_archived: true } : {}),
						limit: 25,
						order: "desc",
						...(page === undefined ? {} : { page }),
					},
					signal,
				})
				return { rows: result.data, cursor: page ?? null, next: result.next_page }
			},
			catch: collectionError,
		}),
	)
}

class ReloadAgents extends Command.Service<ReloadAgents>()("dashboard/ReloadSessionFilterAgents", {
	args: ListArgs,
	invalidates: (args) => [ListAgents.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Events = UiSchema.TaggedEnum({ Selected: { id: Schema.String }, SignedOut: {} })
const Message = UiSchema.TaggedEnum({
	Select: { id: Schema.String },
	More: {},
	Retry: {},
	Observed: { signedOut: Schema.Boolean },
})

export const SessionAgentFilter = Html.component({
	name: "SessionAgentFilter",
	props: Schema.Struct({
		...ListArgs.fields,
		selected: Schema.String,
		name: Schema.optionalKey(Schema.String),
		empty: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Null,
	message: Message,
	events: Events,
	restore: false,
	queries: {
		agents: {
			query: ListAgents,
			args: ({ props }) => ({ includeArchived: props.includeArchived }),
			onChange: (result) => {
				const more = valueOf(result)?.more
				return Message.Observed({
					signedOut:
						(errorOf(result) ?? (more?._tag === "Failed" ? more.error : undefined))?.signedOut ===
						true,
				})
			},
		},
	},
})
	.make({
		init: () => null,
		update: {
			Select: ($, { id }) => $.emit(Events.Selected({ id })),
			More: ($) => $.loadMore("agents"),
			Retry: ($) => $.run(ReloadAgents.make({ includeArchived: $.props.includeArchived })),
			Observed: ($, { signedOut }) => (signedOut ? $.emit(Events.SignedOut()) : $.model),
		},
		view: (h) => {
			const { selected, name, empty = "All agents" } = h.props
			const agents = valueOf(h.queries.agents)
			const options = namedOptions(
				(agents?.items ?? []).map(({ id, name, archived_at }) => ({
					id,
					label: archived_at === null ? name : `${name} (archived)`,
				})),
			)
			const initialError = errorOf(h.queries.agents)
			const more = agents?.more
			const error = initialError ?? (more?._tag === "Failed" ? more.error : undefined)
			return h.div.attrs(sx(styles.root)).children(
				Field(h, { id: "session-agent-choice", label: "Agent", style: styles.field }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(selected)
						.on("change", ({ value }) => Message.Select({ id: value }))
						.children(
							h.option.attr("value", "").children(empty),
							selected === "" || options.some(({ id }) => id === selected)
								? null
								: h.option.attr("value", selected).children(name ?? shortId(selected)),
							options.map(({ id, label }) => h.option.key(id).attr("value", id).children(label)),
						),
				]),
				error === undefined ? null : Callout(h, "error", [error.message]),
				agents === undefined && error === undefined
					? h.p.attr("role", "status").children("Loading agents…")
					: null,
				initialError !== undefined
					? Button(h, { size: "sm", variant: "outline" })
							.on("click", Message.Retry())
							.children("Retry agents")
					: more === undefined || more._tag === "End"
						? null
						: Button(h, { size: "sm", variant: "outline" })
								.disabled(more._tag === "Loading")
								.on("click", Message.More())
								.children(more._tag === "Failed" ? "Retry more agents" : "Load more agents"),
			)
		},
	})
	.pipe(Component.provide([ListAgents.layer, ReloadAgents.layer]))
