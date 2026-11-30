import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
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
})

const ChooseMessage = UiSchema.TaggedEnum({ Choose: { id: Schema.String }, More: {}, Retry: {} })
const Chosen = UiSchema.TaggedEnum({ Picked: { id: Schema.String } })
export const WorkspaceSavedFiles = Html.component({
	name: "WorkspaceSavedFiles",
	props: Schema.Struct({ excluded: Schema.Array(Schema.String) }),
	model: Schema.Null,
	message: ChooseMessage,
	events: Chosen,
	restore: false,
	queries: { files: { query: ListWorkspaceItems, args: () => ({ kind: "files" as const }) } },
})
	.make({
		init: () => null,
		update: {
			Choose: ($, { id }) =>
				$.props.excluded.includes(id) ? $.model : $.emit(Chosen.Picked({ id })),
			More: ($) => $.loadMore("files"),
			Retry: ($) =>
				valueOf($.queries.files)?.more._tag === "Failed"
					? $.loadMore("files")
					: $.run(ReloadWorkspaceItems.make({ kind: "files" as const })),
		},
		view: (h) => {
			const listing = valueOf(h.queries.files)
			const items = (listing?.items ?? []).filter(({ id }) => !h.props.excluded.includes(id))
			const error =
				errorOf(h.queries.files) ??
				(listing?.more._tag === "Failed" ? listing.more.error : undefined)
			return h.div.attrs(sx(styles.stack)).children(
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
											.children(`${name} · ${size ?? 0} bytes · ${origin ?? "Upload"} · ${id}`),
									),
								),
						]),
				listing?.more._tag === "End" && items.length === 0
					? h.p.children("No saved Files to add.")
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
