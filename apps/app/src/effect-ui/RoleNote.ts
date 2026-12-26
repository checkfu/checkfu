import { sx } from "@checkfu/ui/sx"
import { color, font, screen, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Component, Query } from "effect/ui"
import { Html } from "effect/ui/html"
import { dashboardFetch } from "../dashboard-fetch.ts"
import { valueOf } from "./query-result.ts"

const Verified = Schema.Struct({ role: Schema.optionalKey(Schema.String) })
const decodeVerified = Schema.decodeUnknownSync(Verified)

class ReadRole extends Query.Service<ReadRole>()("dashboard/ReadRole", {
	args: { visit: Schema.Int },
	success: Verified,
	error: Schema.String,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: async (signal) =>
				decodeVerified(await (await dashboardFetch("/v1/auth/verify", { signal })).json()),
			catch: String,
		}),
	)
}

const styles = stylex.create({
	note: {
		fontSize: font.meta,
		color: color.mutedText,
		gridColumn: "1 / -1",
		paddingInline: { default: space.sm, [screen.md]: space.md },
	},
})

/** Says that a viewer can only read. The role is asked for again on each visit, since it can change. */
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
			const viewer = valueOf(h.queries.role)?.role === "viewer"
			return h.p
				.attrs({ hidden: viewer ? undefined : "", ...sx(styles.note) })
				.children(viewer ? "Viewer: read only" : null)
		},
	})
	.pipe(Component.provide([ReadRole.layer]))
