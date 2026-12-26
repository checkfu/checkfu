import { sx } from "@checkfu/ui/sx"
import { color, font, screen, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { isViewer, ReadRole } from "./WorkspaceRole.ts"

const styles = stylex.create({
	note: {
		fontSize: font.meta,
		color: color.mutedText,
		gridColumn: "1 / -1",
		paddingInline: { default: space.sm, [screen.md]: space.md },
	},
})

/** Says that a viewer can only read. */
export const RoleNote = Html.component({
	name: "RoleNote",
	props: Schema.Struct({ visit: Schema.Int }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
	queries: { role: { query: ReadRole, args: ({ props }) => props, restore: false } },
})
	.make({
		init: () => null,
		update: {},
		view: (h) => {
			const viewer = isViewer(h.queries.role)
			return h.p
				.attrs({ hidden: viewer ? undefined : "", ...sx(styles.note) })
				.children(viewer ? "Viewer: read only" : null)
		},
	})
	.pipe(Component.provide([ReadRole.layer]))
