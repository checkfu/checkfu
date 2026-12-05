import { Button } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { SignIn } from "./SignIn.ts"

const styles = stylex.create({ stack: { display: "grid", gap: space.md } })
const Event = UiSchema.TaggedEnum({ Authenticated: {}, Dismissed: {} })

export const AttachmentSignIn = Html.component({
	name: "AttachmentSignIn",
	props: Schema.Struct({}),
	model: Schema.Null,
	message: Event,
	events: Event,
	restore: false,
}).make({
	init: () => null,
	update: ($, event) => $.emit(event),
	view: (h) =>
		h.div.attrs(sx(styles.stack)).children(
			SignIn(h, {
				props: {
					embedded: true,
					idPrefix: "attachment-upload-sign-in",
					description:
						"Your draft and selected file are still here. Sign in to retry the attachment.",
				},
				onEmit: () => Event.Authenticated(),
			}),
			h.div.children(
				Button(h, { variant: "ghost", size: "sm" })
					.on("click", Event.Dismissed())
					.children("Back to draft"),
			),
		),
})
