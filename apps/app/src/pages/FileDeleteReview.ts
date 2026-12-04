import { Callout } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"

const Action = UiSchema.TaggedEnum({ Confirm: {}, Cancel: {} })
const styles = stylex.create({ stack: { display: "grid", gap: space.sm } })

export const FileDeleteReview = Html.component({
	name: "FileDeleteReview",
	props: Schema.Struct({
		filename: Schema.String,
		pending: Schema.Boolean,
		problem: Schema.NullOr(Schema.String),
		signedOut: Schema.Boolean,
	}),
	model: Schema.Null,
	message: Action,
	events: Action,
	restore: false,
}).make({
	init: () => null,
	update: {
		Confirm: ($) => $.emit(Action.Confirm()),
		Cancel: ($) => $.emit(Action.Cancel()),
	},
	view: (h) => {
		const { filename, pending, problem, signedOut } = h.props
		return h.div.attrs(sx(styles.stack)).children(
			ConfirmAction(h, {
				id: "file-delete-confirmation",
				label: problem === null ? "Delete file" : "Retry delete",
				description: `Permanently delete ${filename}? New Sessions and Automation runs that use this File will need a replacement. Existing Artifact copies keep their files.`,
				...(pending ? { status: "Deleting File…" } : {}),
				pending,
				confirm: Action.Confirm(),
				cancel: Action.Cancel(),
			}),
			problem === null || pending
				? null
				: Callout(h, "error", [
						problem,
						...(signedOut
							? [
									" ",
									h.a
										.attrs({ href: "/sign-in", target: "_blank", rel: "noopener noreferrer" })
										.children("Sign in again"),
								]
							: []),
					]),
		)
	},
})
