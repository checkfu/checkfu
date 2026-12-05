import { Button } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Component } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"

export const AttachmentRecovery = Schema.NullOr(
	Schema.Struct({
		key: Schema.String,
		phase: Schema.Literals(["sign-in", "dismissed", "ready"]),
	}),
)

export const finishAttachmentSignIn = (
	recovery: typeof AttachmentRecovery.Type,
	phase: "dismissed" | "ready",
) => (recovery?.phase === "sign-in" ? { ...recovery, phase } : recovery)

const SignIn = Component.lazy("AttachmentSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)

const styles = stylex.create({ stack: { display: "grid", gap: space.md } })

export const AttachmentSignIn = <M>(
	h: Html.H<M>,
	actions: { readonly authenticated: M; readonly dismiss: M },
) =>
	h.div
		.key("attachment-sign-in")
		.attrs(sx(styles.stack))
		.children(
			SignIn(h, {
				props: {
					embedded: true,
					idPrefix: "attachment-upload-sign-in",
					description:
						"Your draft and selected file are still here. Sign in to retry the attachment.",
				},
				onEmit: () => actions.authenticated,
				fallback: () => h.p.attr("role", "status").children("Loading sign-in…"),
			}),
			h.div.children(
				Button(h, { variant: "ghost", size: "sm" })
					.on("click", actions.dismiss)
					.children("Back to draft"),
			),
		)
