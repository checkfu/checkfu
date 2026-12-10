import { catalogWebhookTiming, customWebhook } from "@checkfu/api/Incoming/CatalogWebhookPolicy"
import { explain } from "@checkfu/integrations/webhooks"
import { CustomWebhookVerificationKind } from "@checkfu/sdk/InboundSources"
import { Button, Callout, Field, Input, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Effect, Redacted, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

const Definition = Schema.Struct({
	kind: Schema.NullOr(CustomWebhookVerificationKind),
	options: Schema.Record(Schema.String, Schema.String),
	event: Schema.optionalKey(Schema.String),
})
const Capture = Schema.Redacted(
	Schema.Struct({
		headers: Schema.String,
		body: Schema.String,
		key: Schema.String,
	}),
)
const Outcome = Schema.Struct({ valid: Schema.Boolean, detail: Schema.String })
const Message = UiSchema.TaggedEnum({
	Check: { capture: Capture },
	Finished: { outcome: Outcome },
})
const headersLimit = 8192
const bodyLimit = Math.ceil((64 * 1024) / 3) * 4
const decodeHeaders = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String))
const refused = (detail: string) => Message.Finished({ outcome: { valid: false, detail } })

class CheckCapture extends Command.Service<CheckCapture>()("dashboard/CheckCustomWebhookCapture", {
	args: { ...Definition.fields, capture: Capture },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ kind, options, event, capture }) =>
		Effect.promise(async () => {
			const source = kind === null ? "webhook" : customWebhook(kind, options, event)
			if (source === null) {
				return refused("Complete the verification fields, then open the test again.")
			}
			const { headers, body, key } = Redacted.value(capture)
			if (headers.length > headersLimit || body.length > bodyLimit || key.length > 4096) {
				return refused("The captured request is too large.")
			}
			let requestHeaders: Headers
			let bodyBytes: Uint8Array
			try {
				requestHeaders = new Headers(decodeHeaders(JSON.parse(headers)))
				bodyBytes = Uint8Array.from(atob(body), (character) => character.charCodeAt(0))
			} catch {
				return refused("Enter headers as a JSON object with string values and the body as Base64.")
			}
			if (bodyBytes.length > 64 * 1024) {
				return refused("The captured request body exceeds 64 KiB.")
			}
			try {
				const result = (
					await explain(
						source,
						{ headers: requestHeaders, body: bodyBytes },
						key,
						catalogWebhookTiming,
					)
				).find((step) => step.kind === "result")
				return result?.ok === true
					? Message.Finished({
							outcome: {
								valid: true,
								detail: kind === "shared_token" ? "Token verified." : "Signature verified.",
							},
						})
					: refused(
							result?.ok === false
								? `Verification failed (${result.reason}).`
								: "Verification failed.",
						)
			} catch {
				return refused("Verification failed.")
			}
		}),
	)
}

export const CustomWebhookSample = Html.component({
	name: "CustomWebhookSample",
	props: Definition,
	model: Schema.Struct({ busy: Schema.Boolean, outcome: Schema.NullOr(Outcome) }),
	message: Message,
	restore: false,
})
	.make({
		init: () => ({ busy: false, outcome: null }),
		update: {
			Check: ($, { capture }) =>
				$.model.busy
					? $.model
					: $.evolve({ busy: true, outcome: null }).run(CheckCapture.make({ ...$.props, capture })),
			Finished: ($, { outcome }) => $.evolve({ busy: false, outcome }),
		},
		view: (h, { busy, outcome }) =>
			h.form
				.on("submit", ({ fields }) =>
					Message.Check({
						capture: Redacted.make({
							headers: fields.headers ?? "",
							body: fields.body ?? "",
							key: fields.key ?? "",
						}),
					}),
				)
				.children(
					h.h2.attrs(sx(ui.label)).children("Captured request"),
					h.p
						.attrs(sx(ui.hint))
						.children(
							h.props.kind === "shared_token"
								? "Check the token in your browser. Base64 preserves the original body bytes."
								: "Check the signature in your browser using the current time. Base64 preserves the original body bytes.",
						),
					Field(h, { id: "capture-headers", label: "Headers JSON" }, (attrs) => [
						Textarea(h).attrs({
							...attrs,
							name: "headers",
							required: "",
							maxlength: String(headersLimit),
							spellcheck: "false",
						}),
					]),
					Field(h, { id: "capture-body", label: "Body (Base64)" }, (attrs) => [
						Textarea(h).attrs({
							...attrs,
							name: "body",
							required: "",
							maxlength: String(bodyLimit),
							spellcheck: "false",
						}),
					]),
					Field(
						h,
						{
							id: "capture-key",
							label: h.props.kind === "shared_token" ? "Shared token" : "Signing secret",
						},
						(attrs) => [
							Input(h).attrs({
								...attrs,
								type: "password",
								name: "key",
								required: "",
								autocomplete: "off",
								maxlength: "4096",
							}),
						],
					),
					outcome === null ? null : Callout(h, outcome.valid ? "info" : "error", [outcome.detail]),
					Button(h, { type: "submit", size: "sm" })
						.disabled(busy)
						.children(
							busy
								? "Verifying…"
								: h.props.kind === "shared_token"
									? "Verify token"
									: "Verify signature",
						),
				),
	})
	.pipe(Component.provide([CheckCapture.layer]))
