import { Button, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { ListVersions, RefreshVersions } from "../effect-ui/AgentVersionData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const styles = stylex.create({
	root: { display: "flex", flexWrap: "wrap", alignItems: "end", gap: space.sm },
	field: { width: "10rem" },
	marked: { width: "100%", maxWidth: "14rem" },
})

const Events = UiSchema.TaggedEnum({
	Selected: { version: Schema.NullOr(Schema.Int) },
	SignedOut: {},
})
const Message = UiSchema.TaggedEnum({
	Select: { value: Schema.String },
	Older: {},
	Retry: {},
	SignedOut: {},
})

export const SessionVersionFilter = Html.component({
	name: "SessionVersionFilter",
	props: Schema.Struct({
		id: Schema.String,
		version: Schema.optionalKey(Schema.Int),
		/** What the choice of no version says. */
		unset: Schema.String,
		/** The version to mark as the current one. */
		current: Schema.optionalKey(Schema.Int),
	}),
	model: Schema.Null,
	message: Message,
	events: Events,
	restore: false,
	queries: {
		versions: {
			query: ListVersions,
			args: ({ props: { id } }) => ({ id }),
			dropPrevious: true,
			onChange: (result) => {
				const more = valueOf(result)?.more
				return (errorOf(result) ?? (more?._tag === "Failed" ? more.error : undefined))
					?.signedOut === true
					? Message.SignedOut()
					: undefined
			},
		},
	},
})
	.make({
		init: () => null,
		update: {
			Select: ($, { value }) => {
				if (value === "") {
					return $.emit(Events.Selected({ version: null }))
				}
				const version = Number(value)
				return valueOf($.queries.versions)?.items.some((item) => item.version === version) === true
					? $.emit(Events.Selected({ version }))
					: $.model
			},
			Older: ($) => $.loadMore("versions"),
			Retry: ($) => $.run(RefreshVersions.make({ id: $.props.id })),
			SignedOut: ($) => $.emit(Events.SignedOut()),
		},
		view: (h) => {
			const { version: selected, current } = h.props
			const nameOf = (version: number) =>
				version === current ? `Version ${version} (current)` : `Version ${version}`
			const versions = valueOf(h.queries.versions)
			const options = versions?.items.map(({ version }) => version) ?? []
			const unlisted =
				current === undefined ||
				versions === undefined ||
				current === selected ||
				options.includes(current)
					? null
					: h.option.attr("value", String(current)).attr("disabled", "").children(nameOf(current))
			const newer = current !== undefined && current > (options[0] ?? 0)
			const more = versions?.more
			const error = errorOf(h.queries.versions)
			return h.div.attrs(sx(styles.root)).children(
				Field(
					h,
					{
						id: "session-version-filter",
						label: "Agent version",
						style: current === undefined ? styles.field : styles.marked,
					},
					(attrs) => [
						Select(h)
							.attrs(attrs)
							.value(selected === undefined ? "" : String(selected))
							.on("change", ({ value }) => Message.Select({ value }))
							.children(
								h.option.attr("value", "").children(h.props.unset),
								selected === undefined || options.includes(selected)
									? null
									: h.option.attr("value", String(selected)).children(nameOf(selected)),
								newer ? unlisted : null,
								options.map((version) =>
									h.option
										.key(String(version))
										.attr("value", String(version))
										.children(nameOf(version)),
								),
								newer ? null : unlisted,
							),
					],
				),
				error !== undefined
					? Button(h, { variant: "ghost", size: "sm" })
							.on("click", Message.Retry())
							.children("Retry versions")
					: more === undefined || more._tag === "End"
						? null
						: Button(h, { variant: "ghost", size: "sm" })
								.disabled(more._tag === "Loading")
								.on("click", Message.Older())
								.children(more._tag === "Failed" ? "Retry older versions" : "Load older versions"),
				versions === undefined && error === undefined
					? h.span.attrs({ role: "status", ...sx(ui.caption) }).children("Loading versions…")
					: null,
			)
		},
	})
	.pipe(Component.provide([ListVersions.layer, RefreshVersions.layer]))
