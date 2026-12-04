import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { AUTOMATION_SCOPE_CHANGED } from "../../session-scope.ts"
import { Conflict, Message, Recovery } from "./automation-form-messages.ts"

const styles = stylex.create({
	row: { display: "flex", flexWrap: "wrap", gap: space.md },
})

export const AutomationRecovery = Html.component({
	name: "AutomationRecovery",
	props: Schema.Struct({
		recovery: Recovery,
		receipt: Schema.NullOr(
			Schema.Struct({ id: Schema.String, signedOut: Schema.Boolean, scopeChanged: Schema.Boolean }),
		),
		review: Schema.NullOr(Schema.Array(Conflict)),
		creating: Schema.Boolean,
		pendingCreation: Schema.Boolean,
		pending: Schema.Boolean,
		canConfirm: Schema.Boolean,
	}),
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { recovery, receipt, review, creating, pendingCreation, pending, canConfirm } = h.props
		const signInLink = () =>
			h.a
				.attrs({ href: "/sign-in", target: "_blank", rel: "noopener", ...sx(ui.underlined) })
				.children("Sign in (new tab)")
		return h.div.children(
			// Enter in a text field must never activate the conflict confirmation.
			review === null
				? null
				: h.button.attr("type", "submit").attr("hidden", "").disabled(true).children(),
			pendingCreation && recovery === null
				? Button(h, { size: "sm", variant: "ghost" })
						.disabled(pending)
						.on("click", Message.DiscardAttempt())
						.children("Discard pending creation")
				: null,
			recovery === null
				? null
				: Callout(h, "error", [
						h.p.children(
							recovery === "signed-out"
								? creating
									? "Your session expired. Sign in again, then retry here to recover the original Automation."
									: "Your session expired. Your changes are still here. Sign in again, then retry the save."
								: AUTOMATION_SCOPE_CHANGED,
						),
						h.div.attrs(sx(styles.row)).children(
							recovery === "signed-out"
								? [
										signInLink(),
										Button(h, { size: "sm", variant: "outline" })
											.disabled(pending)
											.on("click", Message.Submit({ confirmReview: review !== null }))
											.children(creating ? "Retry creation" : "Retry save"),
									]
								: null,
							Button(h, { size: "sm", variant: "ghost" })
								.disabled(pending)
								.on("click", creating ? Message.DiscardAttempt() : Message.Cancel())
								.children(creating ? "Discard pending creation" : "Close editor"),
						),
					]),
			receipt === null
				? null
				: Callout(h, "info", [
						h.p
							.attr("role", "status")
							.children(`Change accepted for ${receipt.id}. It is not visible yet.`),
						receipt.scopeChanged ? h.p.children(AUTOMATION_SCOPE_CHANGED) : null,
						h.div.attrs(sx(styles.row)).children(
							Button(h, { size: "sm", variant: "outline" })
								.disabled(pending)
								.on("click", Message.CheckReceipt())
								.children(pending ? "Checking…" : "Check change"),
							receipt.signedOut ? signInLink() : null,
						),
					]),
			review === null
				? null
				: Callout(h, "error", [
						h.p.children(
							review.length === 0
								? "The automation changed again while saving. Your edits are still here."
								: "These fields changed while you were editing. Review the latest values before saving your edits.",
						),
						review.length === 0
							? null
							: h.ul.children(
									review.map(({ label, value }) =>
										h.li
											.key(label)
											.children(
												h.strong.children(label),
												" ",
												h.span.attrs(sx(ui.preserveLines)).children(value || "None"),
											),
									),
								),
						Button(h, { type: "submit", size: "sm" })
							.attrs({ name: "confirm-review", value: "yes" })
							.disabled(!canConfirm)
							.children(pending ? "Saving…" : "Save my edits"),
					]),
		)
	},
})
