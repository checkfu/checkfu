import { artifactsVersionsList } from "@checkfu/sdk/fetch"
import { Button, Callout } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { artifactPath } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const styles = stylex.create({
	panel: { display: "grid", gap: space.sm, paddingBlockStart: space.sm },
	list: { listStyle: "none", margin: 0, padding: 0 },
	row: {
		display: "flex",
		flexWrap: "wrap",
		gap: space.sm,
		justifyContent: "space-between",
		borderBottom: `1px solid ${color.border}`,
		paddingBlock: space.sm,
	},
})

const Id = Schema.Struct({ id: Schema.String })
const Page = Schema.Struct({
	rows: Schema.Array(
		Schema.Struct({
			version: Schema.Finite,
			file_count: Schema.Finite,
			created_at: Schema.String,
		}),
	),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})

class ListVersions extends Query.InfiniteService<ListVersions>()("dashboard/ListArtifactVersions", {
	args: Id,
	page: Page,
	items: (page: typeof Page.Type) => page.rows,
	key: ({ version }) => String(version),
	cursor: Schema.String,
	next: ({ next }, pages) =>
		next === null || pages.some(({ cursor }) => cursor === next)
			? Option.none()
			: Option.some(next),
	error: CollectionError,
	staleTime: 0,
	idleTimeToLive: 0,
}) {
	static readonly layer = this.toLayer(({ id }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const result = await apiRequest(artifactsVersionsList, {
					path: { artifact_id: id },
					query: { limit: 10, page: Option.getOrUndefined(cursor) },
					signal,
				})
				return { rows: result.data, cursor: Option.getOrNull(cursor), next: result.next_page }
			},
			catch: collectionError,
		}),
	)
}

class RefreshVersions extends Command.Service<RefreshVersions>()(
	"dashboard/RefreshArtifactVersions",
	{
		args: Id,
		invalidates: (args) => [ListVersions.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Events = UiSchema.TaggedEnum({ Selected: { version: Schema.Finite }, Unauthorized: {} })
const Message = UiSchema.TaggedEnum({
	Select: { version: Schema.Finite },
	More: {},
	Retry: {},
	CheckSession: { signedOut: Schema.Boolean },
})
type Message = typeof Message.Type

export const ArtifactVersionHistory = Html.component({
	name: "ArtifactVersionHistory",
	props: Schema.Struct({
		...Id.fields,
		path: Schema.optionalKey(Schema.String),
		from: Schema.optionalKey(Schema.String),
		selected: Schema.Finite,
	}),
	model: Schema.Null,
	message: Message,
	events: Events,
	restore: false,
	queries: {
		versions: {
			query: ListVersions,
			args: ({ props }) => ({ id: props.id }),
			onChange: (result) => {
				const more = valueOf(result)?.more
				return Message.CheckSession({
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
			Select: ($, { version }) => $.emit(Events.Selected({ version })),
			More: ($) => $.loadMore("versions"),
			Retry: ($) =>
				valueOf($.queries.versions)?.more._tag === "Failed"
					? $.loadMore("versions")
					: $.run(RefreshVersions.make({ id: $.props.id })),
			CheckSession: ($, { signedOut }) => (signedOut ? $.emit(Events.Unauthorized()) : $.model),
		},
		view: (h) => {
			const { id, path, selected, from } = h.props
			const page = valueOf(h.queries.versions)
			const more = page?.more
			const error =
				errorOf(h.queries.versions) ?? (more?._tag === "Failed" ? more.error : undefined)
			return h.section
				.attrs({ "aria-label": "Artifact version history", ...sx(styles.panel) })
				.children(
					page === undefined && error === undefined
						? h.p.attrs({ role: "status", ...sx(ui.controlHint) }).children("Loading versions…")
						: null,
					h.ol.attrs(sx(styles.list)).children(
						page?.items.map(({ version, created_at, file_count }) =>
							h.li
								.key(String(version))
								.attrs(sx(styles.row))
								.children(
									routeLink<Message>(
										h,
										artifactPath(id, version, path, from),
										Message.Select({ version }),
									)
										.attr("aria-current", version === selected ? "true" : undefined)
										.children(`v${version}`),
									h.span
										.attrs(sx(ui.hint))
										.children(
											`${file_count} ${file_count === 1 ? "file" : "files"} · `,
											h.time.attr("datetime", created_at).children(timeAgo(created_at)),
										),
								),
						),
					),
					error !== undefined
						? Callout(h, "error", [
								"Could not load versions. ",
								Button(h, { size: "sm", variant: "outline" })
									.on("click", Message.Retry())
									.children("Try again"),
							])
						: more !== undefined && more._tag !== "End"
							? Button(h, { size: "sm", variant: "outline" })
									.disabled(more._tag === "Loading")
									.on("click", Message.More())
									.children("Load older versions")
							: null,
				)
		},
	})
	.pipe(Component.provide([ListVersions.layer, RefreshVersions.layer]))
