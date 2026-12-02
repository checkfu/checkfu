import { MAX_FILE_NAME_LENGTH } from "@checkfu/sdk/Limits"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { ListWorkspaceItems, ReloadWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	search: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.sm },
	searchInput: { flex: "1 1 12rem", minWidth: 0 },
})

const ChooseMessage = UiSchema.TaggedEnum({
	Choose: { id: Schema.String },
	EditSearch: { text: Schema.String },
	Search: {},
	ClearSearch: {},
	More: {},
	Retry: {},
})
const Chosen = UiSchema.TaggedEnum({ Picked: { id: Schema.String } })
const Model = Schema.Struct({ draft: Schema.String, filename: Schema.String })
const empty = { draft: "", filename: "" }
const listArgs = ({ filename }: typeof Model.Type) => ({
	kind: "files" as const,
	...(filename === "" ? {} : { filename }),
})

export const WorkspaceSavedFiles = Html.component({
	name: "WorkspaceSavedFiles",
	props: Schema.Struct({ excluded: Schema.Array(Schema.String) }),
	model: Model,
	message: ChooseMessage,
	events: Chosen,
	restore: false,
	queries: {
		files: {
			query: ListWorkspaceItems,
			args: ({ model }) => listArgs(model),
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => empty,
		update: {
			Choose: ($, { id }) =>
				$.props.excluded.includes(id) ? $.model : $.emit(Chosen.Picked({ id })),
			EditSearch: ($, { text }) => ({ ...$.model, draft: text }),
			Search: ($) => ({ ...$.model, filename: $.model.draft.trim() }),
			ClearSearch: () => empty,
			More: ($) => $.loadMore("files"),
			Retry: ($) =>
				valueOf($.queries.files)?.more._tag === "Failed"
					? $.loadMore("files")
					: $.run(ReloadWorkspaceItems.make(listArgs($.model))),
		},
		view: (h, model) => {
			const listing = valueOf(h.queries.files)
			const items = (listing?.items ?? []).filter(({ id }) => !h.props.excluded.includes(id))
			const names = new Map<string, number>()
			for (const { name } of items) {
				names.set(name, (names.get(name) ?? 0) + 1)
			}
			const error =
				errorOf(h.queries.files) ??
				(listing?.more._tag === "Failed" ? listing.more.error : undefined)
			return h.div.attrs(sx(styles.stack)).children(
				h.div.attrs(sx(styles.search)).children(
					Input(h, { style: styles.searchInput })
						.attrs({
							type: "search",
							"aria-label": "Search saved Files",
							placeholder: "Search by filename",
							maxlength: String(MAX_FILE_NAME_LENGTH),
						})
						.value(model.draft)
						.on("input", ({ value }) => ChooseMessage.EditSearch({ text: value }))
						.on(
							"keydown",
							({ key, composing }) =>
								key === "Enter" && !composing ? ChooseMessage.Search() : undefined,
							{ preventDefault: true },
						),
					Button(h, { variant: "outline", size: "sm" })
						.on("click", ChooseMessage.Search())
						.children("Search"),
					model.filename === "" && model.draft === ""
						? null
						: Button(h, { variant: "ghost", size: "sm" })
								.attr("aria-label", "Clear File search")
								.on("click", ChooseMessage.ClearSearch())
								.children("Clear"),
				),
				listing === undefined && error === undefined
					? h.p.attr("role", "status").children("Loading saved Files…")
					: null,
				items.length === 0
					? null
					: Field(h, { id: "workspace-saved-file", label: "Saved File" }, (attrs) => [
							Select(h)
								.attrs(attrs)
								.value("")
								.on("change", ({ value }) => ChooseMessage.Choose({ id: value }))
								.children(
									h.option.attrs({ value: "", disabled: "" }).children("Choose a saved File"),
									items.map(({ id, name, size, origin }) =>
										h.option
											.key(id)
											.attr("value", id)
											.children(
												`${name} · ${size ?? 0} bytes · ${origin ?? "Upload"}${(names.get(name) ?? 0) > 1 ? ` · ${id}` : ""}`,
											),
									),
								),
						]),
				listing?.more._tag === "End" && items.length === 0
					? h.p
							.attr("role", "status")
							.children(
								model.filename === ""
									? "No saved Files to add."
									: "No saved Files match your search.",
							)
					: null,
				listing === undefined || listing.more._tag === "End" || listing.more._tag === "Failed"
					? null
					: Button(h, { size: "sm", variant: "ghost" })
							.disabled(listing.more._tag === "Loading")
							.on("click", ChooseMessage.More())
							.children("Load more Files"),
				error === undefined
					? null
					: Callout(h, "error", [
							error.signedOut
								? h.a
										.attrs({
											href: "/sign-in",
											target: "_blank",
											rel: "noopener",
											...sx(ui.underlined),
										})
										.children("Sign in again")
								: "Could not load saved Files.",
							" ",
							Button(h, { size: "sm", variant: "ghost" })
								.on("click", ChooseMessage.Retry())
								.children("Retry File list"),
						]),
			)
		},
	})
	.pipe(Component.provide([ListWorkspaceItems.layer, ReloadWorkspaceItems.layer]))
