import { createFetchClient, webhooksRotateSecret } from "@checkfu/sdk/fetch"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { DASHBOARD_SCOPE_CHANGED, DASHBOARD_SCOPE_HEADER } from "../../session-scope.ts"
import { ApiError, errorMessage, isSignedOut, newIdempotencyKey } from "../api.ts"
import { dashboardFetch } from "../dashboard-fetch.ts"

const styles = stylex.create({
	section: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: space.md },
	actions: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.md },
	secret: { overflowWrap: "anywhere", maxWidth: "100%" },
})

const Receipt = Schema.Struct({
	secret: Schema.Redacted(Schema.String),
	previousExpiresAt: Schema.NullOr(Schema.String),
})
const Message = UiSchema.TaggedEnum({
	Closed: {},
	Submitted: {},
	Rotated: { receipt: Receipt },
	Failed: {
		message: Schema.String,
		key: Schema.NullOr(Schema.String),
		signedOut: Schema.Boolean,
		scopeChanged: Schema.Boolean,
	},
})
const Events = UiSchema.TaggedEnum({
	Submitted: {},
	SignedOut: {},
	Rotated: { previousExpiresAt: Receipt.fields.previousExpiresAt },
	Rejected: { signedOut: Schema.Boolean },
	Closed: {},
})

class RotateSecret extends Command.Service<RotateSecret>()("dashboard/RotateWebhookSecret", {
	args: {
		endpoint: Schema.String,
		key: Schema.String,
		scope: Schema.String,
		replay: Schema.Boolean,
	},
	success: Message,
}) {
	static readonly layer = this.toLayer(({ endpoint, key, scope, replay }) =>
		Effect.promise(async (signal) => {
			const request = createFetchClient({
				fetch: dashboardFetch,
				headers: { [DASHBOARD_SCOPE_HEADER]: scope },
			})
			try {
				const rotated = await request(webhooksRotateSecret, {
					path: { webhook_id: endpoint },
					idempotencyKey: key,
					signal,
				})
				return Message.Rotated({
					receipt: {
						secret: Redacted.make(rotated.signing_secret),
						previousExpiresAt: rotated.previous_secret_expires_at,
					},
				})
			} catch (error) {
				const signedOut = isSignedOut(error)
				const retry =
					!(error instanceof ApiError) ||
					error.status === 408 ||
					error.status === 429 ||
					error.status >= 500 ||
					(replay && (signedOut || error.status === 403))
				return Message.Failed({
					message: errorMessage(error),
					key: retry ? key : null,
					signedOut,
					scopeChanged: error instanceof ApiError && error.type === DASHBOARD_SCOPE_CHANGED,
				})
			}
		}),
	)
}

const graceIsActive = (at: string | null) => at !== null && Date.parse(at) > Date.now()
const canRotate = (props: {
	readonly signedOut: boolean
	readonly available: boolean
	readonly previousExpiresAt: string | null
}) => !props.signedOut && props.available && !graceIsActive(props.previousExpiresAt)
const PreviousSecretExpiry = <M>(h: Html.H<M>, at: string) =>
	h.p.children(
		"The previous secret works until ",
		h.time.attr("datetime", at).children(new Date(at).toLocaleString()),
		".",
	)

export const WebhookSigningSecret = Html.component({
	name: "WebhookSigningSecret",
	props: Schema.Struct({
		endpoint: Schema.String,
		scope: Schema.String,
		previousExpiresAt: Schema.NullOr(Schema.String),
		available: Schema.Boolean,
		signedOut: Schema.Boolean,
		revealReceipt: Schema.Boolean,
	}),
	model: Schema.Struct({
		busy: Schema.Boolean,
		key: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
		receipt: Schema.NullOr(Receipt),
		signedOut: Schema.Boolean,
		scopeChanged: Schema.Boolean,
	}),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: () => ({
			busy: false,
			key: null,
			error: null,
			receipt: null,
			signedOut: false,
			scopeChanged: false,
		}),
		update: {
			Closed: ($) =>
				$.model.busy || $.model.key !== null || $.model.scopeChanged
					? $.model
					: $.emit(Events.Closed()),
			Submitted: ($) => {
				const { busy, key, receipt, scopeChanged } = $.model
				if (busy || scopeChanged || receipt !== null || (key === null && !canRotate($.props))) {
					return $.model
				}
				return $.evolve({ busy: true, error: null })
					.emit(Events.Submitted())
					.run(
						RotateSecret.make({
							endpoint: $.props.endpoint,
							key: key ?? newIdempotencyKey(),
							scope: $.props.scope,
							replay: key !== null,
						}),
					)
			},
			Rotated: ($, { receipt }) =>
				$.evolve({ busy: false, key: null, receipt, signedOut: false }).emit(
					Events.Rotated({ previousExpiresAt: receipt.previousExpiresAt }),
				),
			Failed: ($, { message, key, signedOut, scopeChanged }) => {
				const result = $.evolve({
					busy: false,
					key,
					error: message,
					signedOut,
					scopeChanged,
				})
				if (key === null) {
					return result.emit(Events.Rejected({ signedOut }))
				}
				return signedOut ? result.emit(Events.SignedOut()) : result
			},
		},
		view: (h, { busy, key, error, receipt, signedOut, scopeChanged }) => {
			if (scopeChanged) {
				return Callout(h, "error", [error ?? "Reload the page before rotating the signing secret."])
			}
			if (receipt !== null) {
				if (!h.props.revealReceipt) {
					return h.p.attr("role", "status").children("Checking session…")
				}
				const secret = Redacted.value(receipt.secret)
				return h.div
					.attrs(sx(styles.section))
					.children(
						h.p
							.attr("role", "status")
							.children("Signing secret rotated. Copy it before leaving this page."),
						h.code.attrs(sx(styles.secret)).children(secret),
						receipt.previousExpiresAt === null
							? null
							: PreviousSecretExpiry(h, receipt.previousExpiresAt),
						h.div
							.attrs(sx(styles.actions))
							.children(
								CopyButton(h, { props: { value: secret, label: "Copy signing secret" } }),
								Button(h, { variant: "outline" }).on("click", Message.Closed()).children("Done"),
							),
					)
			}
			const needsSignIn = key !== null && (signedOut || h.props.signedOut)
			return h.form
				.attrs({ "aria-label": "Rotate signing secret", ...sx(styles.section) })
				.on("submit", Message.Submitted())
				.children(
					h.p.children(
						"The previous secret keeps working during the grace period. Update your receiver with the new secret before it ends.",
					),
					needsSignIn
						? Callout(h, "error", [
								"Your session expired. Keep this page open. ",
								h.a
									.attrs({
										href: "/sign-in",
										target: "_blank",
										rel: "noopener noreferrer",
										...sx(ui.underlined),
									})
									.children("Sign in (new tab)"),
								", then retry the rotation here.",
							])
						: error === null
							? null
							: Callout(h, "error", [
									key === null
										? error
										: "Could not confirm the rotation. Retry to recover the same signing secret. Keep this page open until you copy it.",
								]),
					h.div.attrs(sx(styles.actions)).children(
						Button(h, { type: "submit" })
							.disabled(busy || (key === null && !canRotate(h.props)))
							.children(busy ? "Rotating…" : key === null ? "Rotate and reveal" : "Retry rotation"),
						key === null
							? Button(h, { variant: "outline" }).on("click", Message.Closed()).children("Cancel")
							: null,
					),
				)
		},
	})
	.pipe(Component.provide([RotateSecret.layer]))
