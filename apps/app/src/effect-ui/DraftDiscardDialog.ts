import { Button } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Html } from "effect/ui/html"
import { UiSchema } from "effect/ui"
import type { Router } from "effect/ui"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import type { Context } from "effect"

// The browser may have restored the editor while the confirmation was open.
const waitForDraftLocation = ({ url, hash }: { readonly url: string; readonly hash: string }) =>
	Effect.callback<void>((resume) => {
		const location = new URL(url + hash, window.location.href).href
		const onRestore = () => {
			if (window.location.href === location) {
				window.removeEventListener("popstate", onRestore)
				resume(Effect.void)
			}
		}
		window.addEventListener("popstate", onRestore)
		onRestore()
		return Effect.sync(() => window.removeEventListener("popstate", onRestore))
	})

/** Runs a held navigation again. Back and Forward start from the address the browser has put back. */
export const retryNavigation = (
	router: Context.Service.Shape<typeof Router.Router>,
	attempt: Router.Attempt,
) =>
	attempt._tag === "Go"
		? Effect.andThen(waitForDraftLocation(router.location()), router.retry(attempt))
		: router.retry(attempt)

export const modalStyles = stylex.create({
	dialog: {
		boxSizing: "border-box",
		width: "min(26rem, calc(100% - 2rem))",
		maxWidth: "none",
		maxHeight: "calc(100% - 2rem)",
		margin: "auto",
		padding: space.xxl,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
		backgroundColor: { default: color.background, "::backdrop": "rgb(0 0 0 / 24%)" },
		boxShadow: "0 12px 36px rgb(0 0 0 / 16%)",
		color: color.foreground,
	},
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	title: { fontSize: font.lg, fontWeight: 600, lineHeight: "1.5rem" },
	actions: {
		display: "flex",
		flexWrap: "wrap",
		gap: space.sm,
		alignItems: "center",
		justifyContent: "flex-end",
		marginBlockStart: space.sm,
	},
})

export function draftDiscardDialog<M>(
	h: Html.H<M>,
	{
		resource,
		closing,
		pending,
		keepEditing,
		confirm,
	}: {
		readonly resource: string
		readonly closing: boolean
		readonly pending: boolean
		readonly keepEditing: M
		readonly confirm: M
	},
) {
	const heading = `${resource}-discard-heading`
	const detail = `${resource}-discard-detail`
	return h.dialog
		.attrs({ "aria-labelledby": heading, "aria-describedby": detail, ...sx(modalStyles.dialog) })
		.modal(true)
		.on("cancel", keepEditing)
		.children(
			h.div.attrs(sx(modalStyles.stack)).children(
				h.h3
					.attrs({ id: heading, ...sx(modalStyles.title) })
					.children(closing ? `Discard the unsaved ${resource} changes?` : "Leave without saving?"),
				h.p
					.attrs({ id: detail, ...sx(ui.muted) })
					.children(
						closing
							? "Your last saved revision will stay in place."
							: `Your ${resource} changes will be lost when you leave this page.`,
					),
				h.div.attrs(sx(modalStyles.actions)).children(
					Button(h, { size: "sm", variant: "outline" })
						.attr("autofocus", "")
						.on("click", keepEditing)
						.children("Keep editing"),
					Button(h, { size: "sm", variant: "destructive" })
						.disabled(pending)
						.on("click", confirm)
						.children(closing ? "Discard changes" : "Discard and leave"),
				),
			),
		)
}

const Message = UiSchema.TaggedEnum({ KeepEditing: {}, Discard: {} })

export const DraftDiscardDialog = Html.component({
	name: "DraftDiscardDialog",
	props: Schema.Struct({
		resource: Schema.String,
		closing: Schema.Boolean,
		pending: Schema.Boolean,
	}),
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) =>
		draftDiscardDialog(h, {
			...h.props,
			keepEditing: Message.KeepEditing(),
			confirm: Message.Discard(),
		}),
})
