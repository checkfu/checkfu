import { isTransientHttpStatus } from "@checkfu/sdk/Errors"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { ApiError, apiRequest, errorMessage, newIdempotencyKey } from "../api.ts"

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
	Opened: {},
	Closed: {},
	Submitted: {},
	Rotated: { receipt: Receipt },
	Failed: { message: Schema.String, unconfirmed: Schema.Boolean },
})
const Events = UiSchema.TaggedEnum({ Changed: {} })

class RotateSecret extends Command.Service<RotateSecret>()("dashboard/RotateWebhookSecret", {
	args: { endpoint: Schema.String, key: Schema.String },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ endpoint, key }) =>
		Effect.promise(async (signal) => {
			try {
				const rotated = await apiRequest("webhooks.rotateSecret", {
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
				return Message.Failed({
					message: errorMessage(error),
					unconfirmed: !(error instanceof ApiError) || isTransientHttpStatus(error.status),
				})
			}
		}),
	)
}

const graceIsActive = (at: string | null) => at !== null && Date.parse(at) > Date.now()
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
		previousExpiresAt: Schema.NullOr(Schema.String),
	}),
	model: Schema.Struct({
		confirming: Schema.Boolean,
		busy: Schema.Boolean,
		key: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
		receipt: Schema.NullOr(Receipt),
	}),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: () => ({ confirming: false, busy: false, key: null, error: null, receipt: null }),
		update: {
			Opened: ($) =>
				graceIsActive($.props.previousExpiresAt)
					? $.model
					: $.evolve({ confirming: true, error: null }),
			Closed: ($) =>
				$.model.busy || $.model.key !== null
					? $.model
					: $.evolve({ confirming: false, error: null, receipt: null }),
			Submitted: ($) => {
				const { busy, confirming, key } = $.model
				if (busy || !confirming || (key === null && graceIsActive($.props.previousExpiresAt))) {
					return $.model
				}
				const requestKey = key ?? newIdempotencyKey()
				return $.evolve({ key: requestKey, busy: true, error: null }).run(
					RotateSecret.make({ endpoint: $.props.endpoint, key: requestKey }),
				)
			},
			Rotated: ($, { receipt }) =>
				$.evolve({ confirming: false, busy: false, key: null, receipt }).emit(Events.Changed()),
			Failed: ($, { message, unconfirmed }) => {
				const result = $.evolve({
					busy: false,
					key: unconfirmed ? $.model.key : null,
					error: message,
				})
				return unconfirmed ? result : result.emit(Events.Changed())
			},
		},
		view: (h, { busy, confirming, key, error, receipt }) => {
			const { previousExpiresAt } = h.props
			const activeGrace = graceIsActive(previousExpiresAt)
			return h.section.attrs({ "aria-label": "Signing secret", ...sx(styles.section) }).children(
				h.h2.attrs(sx(ui.medium)).children("Signing secret"),
				receipt !== null
					? [
							h.p
								.attr("role", "status")
								.children("Signing secret rotated. Copy it before leaving this page."),
							h.code.attrs(sx(styles.secret)).children(Redacted.value(receipt.secret)),
							receipt.previousExpiresAt === null
								? null
								: PreviousSecretExpiry(h, receipt.previousExpiresAt),
							h.div.attrs(sx(styles.actions)).children(
								CopyButton(h, {
									props: { value: Redacted.value(receipt.secret), label: "Copy signing secret" },
								}),
								Button(h, { variant: "outline" }).on("click", Message.Closed()).children("Done"),
							),
						]
					: confirming
						? h.form
								.attrs({ "aria-label": "Rotate signing secret", ...sx(styles.section) })
								.on("submit", Message.Submitted())
								.children(
									h.p.children(
										"The previous secret keeps working during the grace period. Update your receiver with the new secret before it ends.",
									),
									error === null
										? null
										: Callout(h, "error", [
												key === null
													? error
													: "Could not confirm the rotation. Retry to recover the same signing secret. Keep this page open until you copy it.",
											]),
									h.div.attrs(sx(styles.actions)).children(
										Button(h, { type: "submit" })
											.disabled(busy || (key === null && activeGrace))
											.children(
												busy ? "Rotating…" : key === null ? "Rotate and reveal" : "Retry rotation",
											),
										key === null
											? Button(h, { variant: "outline" })
													.on("click", Message.Closed())
													.children("Cancel")
											: null,
									),
								)
						: activeGrace && previousExpiresAt !== null
							? PreviousSecretExpiry(h, previousExpiresAt)
							: Button(h, { variant: "outline", size: "sm" })
									.on("click", Message.Opened())
									.children("Rotate signing secret"),
			)
		},
	})
	.pipe(Component.provide([RotateSecret.layer]))
