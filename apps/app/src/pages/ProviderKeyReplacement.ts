import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { Credential, replaceProviderKey } from "../model-provider-credentials.ts"

const styles = stylex.create({
	form: {
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		padding: space.xl,
	},
	fields: { display: "flex", flexDirection: "column", rowGap: space.lg },
	actions: { display: "flex", gap: space.md },
})

const Message = UiSchema.TaggedEnum({
	Submitted: { key: Schema.Redacted(Schema.String) },
	Replaced: {},
	Failed: { message: Schema.String },
	Canceled: {},
})
const Events = UiSchema.TaggedEnum({ Saving: {}, Replaced: {}, Failed: {}, Canceled: {} })

class Replace extends Command.Service<Replace>()("dashboard/ReplaceProviderKey", {
	args: { id: Schema.String, key: Schema.Redacted(Schema.String) },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ id, key }) =>
		Effect.promise(async (signal) => {
			const problem = await replaceProviderKey(id, Redacted.value(key), signal)
			return problem === null ? Message.Replaced() : Message.Failed({ message: problem })
		}),
	)
}

/** Takes a new key for a saved credential. The typed key stays in its field and is never put into the model. */
export const ProviderKeyReplacement = Html.component({
	name: "ProviderKeyReplacement",
	props: Schema.Struct({ credential: Credential }),
	model: Schema.Struct({ saving: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: () => ({ saving: false, error: null }),
		update: {
			Submitted: ($, { key }) =>
				$.model.saving || Redacted.value(key) === ""
					? $.model
					: $.evolve({ saving: true, error: null })
							.run(Replace.make({ id: $.props.credential.id, key }))
							.emit(Events.Saving()),
			Replaced: ($) => $.emit(Events.Replaced()),
			Failed: ($, { message }) => $.evolve({ saving: false, error: message }).emit(Events.Failed()),
			Canceled: ($) => ($.model.saving ? $.model : $.emit(Events.Canceled())),
		},
		view: (h, { saving, error }) => {
			const { display_name, provider_label } = h.props.credential
			return h.form
				.attrs(sx(styles.form))
				.on("submit", ({ fields }) => Message.Submitted({ key: Redacted.make(fields.key ?? "") }))
				.children(
					h.fieldset
						.attrs(sx(ui.shrinkable, styles.fields))
						.disabled(saving)
						.children(
							Field(
								h,
								{
									id: "provider-credential-new-key",
									label: `New API key for ${display_name} · ${provider_label}`,
									description:
										"Agents that use this credential keep it and run on the new key. The old key is erased here, not at the provider.",
								},
								(attrs) => [
									Input(h)
										.onMount(FocusOnMount({ enabled: true }))
										.attrs({
											...attrs,
											name: "key",
											type: "password",
											autocomplete: "new-password",
											spellcheck: "false",
											required: "",
										}),
								],
							),
							error === null ? null : Callout(h, "error", [error]),
							h.div.attrs(sx(styles.actions)).children(
								Button(h, { type: "submit", size: "sm" })
									.disabled(saving)
									.children(saving ? "Saving…" : "Save new key"),
								Button(h, { type: "button", size: "sm", variant: "ghost" })
									.disabled(saving)
									.on("click", Message.Canceled())
									.children("Cancel"),
							),
						),
				)
		},
	})
	.pipe(Component.provide(Replace.layer))
