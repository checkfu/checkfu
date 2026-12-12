import { webhookSetup } from "@checkfu/integrations/webhook-setup"
import { CustomWebhookVerificationKind, EndpointWebhookSource } from "@checkfu/sdk/InboundSources"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema, View } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { ListIncomingEndpoints } from "../effect-ui/InboundData.ts"
import { sources } from "../incoming-setup-paths.ts"
import { confirmBinding, readBindingSetup, setBindingSecret } from "../inbound-endpoints.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	form: { display: "flex", flexDirection: "column", gap: space.md, marginTop: space.md },
	summary: { cursor: "pointer" },
})
const Secret = Schema.Redacted(Schema.String)
const Status = Schema.Literals(["awaiting_confirmation", "awaiting_challenge", "expired", "ready"])
const Setup = Schema.Struct({ status: Status, token: Schema.NullOr(Secret) })
const Message = UiSchema.TaggedEnum({
	SubmitSecret: { secret: Secret },
	CheckNotion: {},
	ConfirmNotion: {},
	HideToken: {},
	Completed: { setup: Schema.NullOr(Setup) },
	Failed: { message: Schema.String },
})
const Action = UiSchema.TaggedEnum({
	SetSecret: { secret: Secret },
	CheckNotion: {},
	ConfirmNotion: { token: Secret },
})

class UpdateSetup extends Command.Service<UpdateSetup>()("dashboard/UpdateInboundSetup", {
	args: { id: Schema.String, action: Action },
	success: Message,
	invalidates: ({ action }) =>
		action._tag === "SetSecret" ? [ListIncomingEndpoints.entry({})] : [],
}) {
	static readonly layer = this.toLayer(({ id, action }) =>
		Effect.promise(async (signal) => {
			try {
				switch (action._tag) {
					case "SetSecret":
						await setBindingSecret(id, Redacted.value(action.secret), signal)
						return Message.Completed({ setup: null })
					case "CheckNotion": {
						const result = await readBindingSetup(id, signal)
						return Message.Completed({
							setup: {
								status: result.status,
								token:
									result.verification_token === undefined
										? null
										: Redacted.make(result.verification_token),
							},
						})
					}
					case "ConfirmNotion":
						await confirmBinding(id, Redacted.value(action.token), signal)
						return Message.Completed({ setup: { status: "ready", token: null } })
				}
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}

export const InboundSetup = Html.component({
	name: "InboundSetup",
	props: Schema.Struct({
		id: Schema.String,
		provider: Schema.Literals(["webhook", "linear", "notion", ...EndpointWebhookSource.literals]),
		catalogName: Schema.optionalKey(Schema.String),
		catalogSource: Schema.optionalKey(Schema.String),
		verification: Schema.optionalKey(CustomWebhookVerificationKind),
		needsSecret: Schema.Boolean,
	}),
	model: Schema.Struct({
		pending: Schema.Boolean,
		setup: Schema.NullOr(Setup),
		error: Schema.NullOr(Schema.String),
		form: Schema.Int,
	}),
	message: Message,
	restore: false,
})
	.make({
		init: () => ({ pending: false, setup: null, error: null, form: 0 }),
		update: {
			SubmitSecret: ($, { secret }) =>
				$.model.pending
					? $.model
					: $.evolve({ pending: true, error: null }).run(
							UpdateSetup.make({ id: $.props.id, action: Action.SetSecret({ secret }) }),
						),
			CheckNotion: ($) =>
				$.model.pending
					? $.model
					: $.evolve({ pending: true, error: null }).run(
							UpdateSetup.make({ id: $.props.id, action: Action.CheckNotion() }),
						),
			ConfirmNotion: ($) => {
				const token = $.model.setup?.token
				return $.model.pending || token === null || token === undefined
					? $.model
					: $.evolve({ pending: true, error: null }).run(
							UpdateSetup.make({ id: $.props.id, action: Action.ConfirmNotion({ token }) }),
						)
			},
			HideToken: ($) => ($.model.pending ? $.model : $.evolve({ setup: null, error: null })),
			Completed: ($, { setup }) => $.evolve({ pending: false, setup, form: $.model.form + 1 }),
			Failed: ($, { message }) => $.evolve({ pending: false, error: message }),
		},
		view: (h, { pending, setup, form, error }) => {
			if (
				h.props.catalogSource !== undefined &&
				webhookSetup(h.props.catalogSource)?.managedOnly === true
			) {
				return View.text("")
			}
			const failure = error === null ? null : Callout(h, "error", [error])
			if (h.props.provider !== "notion") {
				const source = h.props.catalogName ?? sources[h.props.provider]
				const secretLabel =
					h.props.verification === "shared_token" ? "shared token" : "signing secret"
				return h.details.attrs({ open: h.props.needsSecret ? "" : undefined }).children(
					h.summary
						.attrs(sx(ui.body, styles.summary))
						.children(h.props.needsSecret ? `Set ${secretLabel}` : `Replace ${secretLabel}`),
					h.form
						.key(String(form))
						.attrs(sx(styles.form))
						.on("submit", ({ fields }) =>
							Message.SubmitSecret({ secret: Redacted.make(fields.signing_secret ?? "") }),
						)
						.children(
							Field(
								h,
								{
									id: `${h.props.id}-signing-secret`,
									label: `${source} ${secretLabel}`,
									description:
										h.props.verification !== undefined
											? `Use the ${secretLabel} configured in the sender.`
											: `Enter the secret ${source} uses to sign deliveries to this endpoint.`,
								},
								(attrs) => [
									Input(h)
										.attrs({
											...attrs,
											name: "signing_secret",
											type: "password",
											autocomplete: "new-password",
											required: "",
											minlength: "16",
											maxlength: "512",
										})
										.disabled(pending),
								],
							),
							failure,
							Button(h, { type: "submit", variant: "outline", size: "sm" })
								.disabled(pending)
								.children("Save secret"),
						),
				)
			}
			const token = setup?.token
			return h.div.attrs(sx(styles.stack)).children(
				setup?.status === "ready"
					? h.p.attrs({ role: "status", ...sx(ui.body) }).children("Verified")
					: Button(h, { size: "sm", variant: "outline" })
							.disabled(pending)
							.on("click", Message.CheckNotion())
							.children("Check Notion setup"),
				setup?.status === "awaiting_challenge"
					? h.p
							.attrs({ role: "status", ...sx(ui.body) })
							.children("Create the subscription in Notion using the endpoint URL above.")
					: null,
				setup?.status === "expired"
					? h.p
							.attrs({ role: "status", ...sx(ui.body) })
							.children("Setup expired. Create a new endpoint to retry.")
					: null,
				token === undefined || token === null
					? null
					: [
							Field(
								h,
								{
									id: `${h.props.id}-verification`,
									label: "Notion verification token",
									description:
										"Copy the token into Notion’s verification dialog, then confirm here.",
								},
								(attrs) => [
									Input(h)
										.attrs({ ...attrs, readonly: "", autocomplete: "off", spellcheck: "false" })
										.value(Redacted.value(token)),
								],
							),
							Button(h, { size: "sm" })
								.disabled(pending)
								.on("click", Message.ConfirmNotion())
								.children("Confirm verified in Notion"),
							Button(h, { size: "sm", variant: "ghost" })
								.disabled(pending)
								.on("click", Message.HideToken())
								.children("Hide token"),
						],
				failure,
			)
		},
	})
	.pipe(Component.provide(UpdateSetup.layer))
