import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { AUTOMATION_SCOPE_CHANGED } from "../../session-scope.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { Conflict, Message, Recovery } from "./automation-form-messages.ts"

const styles = stylex.create({
	row: { display: "flex", flexWrap: "wrap", gap: space.md },
})
const SignIn = Component.lazy("AutomationRecoverySignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)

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
		const receiptNeedsSignIn = receipt?.signedOut === true
		const close = Button(h, { size: "sm", variant: "ghost" })
			.disabled(pending)
			.on("click", creating ? Message.DiscardAttempt() : Message.Cancel())
			.children(creating ? "Discard pending creation" : "Close editor")
		if (receiptNeedsSignIn || recovery === "signed-out") {
			return h.div.children(
				SignIn(h, {
					props: {
						embedded: true,
						idPrefix: "automation-recovery",
						description: receiptNeedsSignIn
							? "Your change was accepted. Sign in to check it."
							: creating
								? "Your Automation draft is still here. Sign in to continue."
								: "Your edits are still here. Sign in to continue.",
					},
					onEmit: () => (receiptNeedsSignIn ? Message.CheckReceipt() : Message.Authenticated()),
					fallback: () => h.p.attr("role", "status").children("Loading sign-in…"),
				}),
				recovery === "signed-out" ? close : null,
			)
		}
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
				: Callout(h, recovery === "ready-to-retry" ? "info" : "error", [
						h.p.children(
							recovery === "ready-to-retry"
								? creating
									? pendingCreation
										? "Retry to recover the original Automation."
										: "Your draft is still here. Retry creation."
									: "Your edits are still here. Retry to save them."
								: AUTOMATION_SCOPE_CHANGED,
						),
						h.div.attrs(sx(styles.row)).children(
							recovery === "ready-to-retry"
								? Button(h, { size: "sm", variant: "outline" })
										.onMount(FocusOnMount({ enabled: true }))
										.disabled(pending)
										.on("click", Message.Submit({ confirmReview: review !== null }))
										.children(creating ? "Retry creation" : "Retry save")
								: null,
							close,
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
