import { sessionsDelete } from "@checkfu/sdk/fetch"
import { Button, Callout } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { ApiError, apiRequest, errorMessage, isSignedOut } from "../api.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { RefreshSession, RestartSessionHistory, SessionKey } from "../effect-ui/SessionData.ts"
import { SignIn } from "./SignIn.ts"

const styles = stylex.create({ actions: { display: "grid", justifyItems: "start", gap: space.md } })
const Trigger = Html.ref("SessionDeletion.trigger", "button")
const confirmationId = "session-delete-confirmation"
const Failure = Schema.Struct({ error: Schema.String, signedOut: Schema.Boolean })
const Message = UiSchema.TaggedEnum({
	Review: {},
	Cancel: {},
	Confirm: {},
	Deleted: {},
	Failed: { failure: Failure },
	Authenticated: {},
})

class DeleteSession extends Command.Service<DeleteSession>()("dashboard/DeleteSession", {
	args: SessionKey,
	success: Message,
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.promise(async () => {
			try {
				await apiRequest(sessionsDelete, { path: { session_id: sessionId } })
				return Message.Deleted()
			} catch (error) {
				// A successful deletion leaves a tombstone. The response can be lost while
				// the Session is already gone, so the same request can return 404 on retry.
				if (error instanceof ApiError && error.status === 404) {
					return Message.Deleted()
				}
				return Message.Failed({
					failure: { error: errorMessage(error), signedOut: isSignedOut(error) },
				})
			}
		}),
	)
}

export const SessionDeletion = Html.component({
	name: "SessionDeletion",
	props: Schema.Struct({ ...SessionKey, returnHref: Schema.String }),
	model: Schema.Struct({
		phase: Schema.Literals(["idle", "review", "pending"]),
		failure: Schema.NullOr(Failure),
	}),
	message: Message,
	restore: false,
})
	.make({
		init: () => ({ phase: "idle", failure: null }),
		update: {
			Review: ($) =>
				$.model.phase === "idle" ? $.evolve({ phase: "review", failure: null }) : $.model,
			Cancel: ($) =>
				$.model.phase === "review"
					? $.evolve({ phase: "idle", failure: null }).run(
							HtmlCommand.focus(Trigger, () => Component.noop),
						)
					: $.model,
			Confirm: ($) =>
				$.model.phase === "review"
					? $.evolve({ phase: "pending", failure: null }).run(
							DeleteSession.make({ sessionId: $.props.sessionId }),
						)
					: $.model,
			Deleted: ($) =>
				$.run(
					Navigate.make({ href: $.props.returnHref, replace: true }),
					RefreshSession.make({ sessionId: $.props.sessionId }),
					RestartSessionHistory.make({ sessionId: $.props.sessionId }),
				),
			Failed: ($, { failure }) => $.evolve({ phase: "review", failure }),
			Authenticated: ($) => $.evolve({ failure: null }),
		},
		view: (h, { phase, failure }) => {
			if (failure?.signedOut === true) {
				return SignIn(h, {
					props: {
						embedded: true,
						idPrefix: "session-delete-sign-in",
						description: "Sign in again to review and confirm deletion.",
					},
					onEmit: { Authenticated: () => Message.Authenticated() },
				})
			}
			return h.div.attrs(sx(styles.actions)).children(
				Button(h, { size: "sm", variant: "outline" })
					.ref(Trigger)
					.attrs({
						"aria-expanded": phase !== "idle" ? "true" : "false",
						"aria-controls": phase === "idle" ? undefined : confirmationId,
					})
					.disabled(phase !== "idle")
					.on("click", Message.Review())
					.children("Delete session"),
				phase === "idle"
					? null
					: ConfirmAction(h, {
							id: confirmationId,
							label: "Delete permanently",
							description:
								"Delete this session and its conversation history permanently. Active work will stop. Saved files remain in Files.",
							...(phase === "pending" ? { status: "Deleting session…" } : {}),
							pending: phase === "pending",
							confirm: Message.Confirm(),
							cancel: Message.Cancel(),
						}),
				failure === null ? null : Callout(h, "error", [failure.error]),
			)
		},
	})
	.pipe(Component.provide([DeleteSession.layer, RefreshSession.layer, RestartSessionHistory.layer]))
