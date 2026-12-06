import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import {
	createProviderCredential,
	isProvider,
	isProviderCredentialId,
	Provider,
	providerNames,
} from "../model-provider-credentials.ts"

const styles = stylex.create({
	form: {
		maxWidth: "42rem",
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		padding: space.xl,
	},
	fields: { display: "flex", flexDirection: "column", rowGap: space.lg },
	actions: { display: "flex", gap: space.md },
})

const CredentialId = Schema.String.check(Schema.makeFilter(isProviderCredentialId))
const Credential = Schema.Struct({
	id: CredentialId,
	provider: Provider,
	display_name: Schema.String,
})
const Message = UiSchema.TaggedEnum({
	ChangedProvider: { value: Provider },
	ChangedName: { value: Schema.String },
	EditedKey: {},
	Submitted: { key: Schema.Redacted(Schema.String) },
	Saved: { credential: Credential },
	SaveFailed: { message: Schema.String },
	Canceled: {},
})
const Events = UiSchema.TaggedEnum({ Saved: { credential: Credential }, Canceled: {} })

const unconfirmed = (status: number | undefined) =>
	status === undefined || status === 408 || status === 429 || status >= 500

const Draft = Schema.Struct({ provider: Provider, display_name: Schema.String })

class Save extends Command.Service<Save>()("dashboard/SaveProviderCredential", {
	args: { draft: Draft, attempt: Schema.String, key: Schema.Redacted(Schema.String) },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ draft, attempt, key }) =>
		Effect.promise(async (signal) => {
			const send = () =>
				createProviderCredential({ ...draft, key: Redacted.value(key) }, attempt, signal).catch(
					() => undefined,
				)
			const first = await send()
			const saved =
				(first?.credential ?? null) === null && unconfirmed(first?.status) ? await send() : first
			const credential = saved?.credential ?? null
			if (credential !== null) {
				return Message.Saved({ credential })
			}
			return Message.SaveFailed({
				message: unconfirmed(saved?.status)
					? "Could not confirm the credential. Try again to check the same save."
					: "Could not add the credential. Check the key and try again.",
			})
		}),
	)
}

export const ProviderCredentialForm = Html.component({
	name: "ProviderCredentialForm",
	props: Schema.Struct({
		provider: Schema.optionalKey(Provider),
		embedded: Schema.optionalKey(Schema.Boolean),
	}),
	model: Schema.Struct({
		provider: Provider,
		name: Schema.String,
		attempt: Schema.NullOr(Schema.String),
		formVersion: Schema.Int,
		saving: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: ({ props }) => ({
			provider: props.provider ?? "openai",
			name: "",
			attempt: null,
			formVersion: 0,
			saving: false,
			error: null,
		}),
		update: {
			ChangedProvider: ($, { value }) => $.evolve({ provider: value, attempt: null, error: null }),
			ChangedName: ($, { value }) => $.evolve({ name: value, attempt: null, error: null }),
			EditedKey: ($) => $.evolve({ attempt: null, error: null }),
			Submitted: ($, { key }) => {
				const { attempt, name, provider, saving } = $.model
				const display_name = name.trim()
				if (saving || display_name === "" || Redacted.value(key) === "") {
					return $.model
				}
				const id = attempt ?? crypto.randomUUID()
				return $.evolve({ saving: true, error: null, attempt: id }).run(
					Save.make({ draft: { provider, display_name }, attempt: id, key }),
				)
			},
			Saved: ($, { credential }) =>
				$.evolve({
					name: "",
					attempt: null,
					saving: false,
					formVersion: $.model.formVersion + 1,
				}).emit(Events.Saved({ credential })),
			SaveFailed: ($, { message }) => $.evolve({ saving: false, error: message }),
			Canceled: ($) => ($.model.saving ? $.model : $.emit(Events.Canceled())),
		},
		view: (h, { formVersion, provider, name, saving, error }) => {
			const embedded = h.props.embedded === true
			return h.form
				.attrs(sx(styles.form))
				.on("submit", ({ fields }) => Message.Submitted({ key: Redacted.make(fields.key ?? "") }))
				.children(
					h.fieldset
						.attrs(sx(ui.shrinkable, styles.fields))
						.disabled(saving)
						.children(
							embedded ? h.h2.attrs(sx(ui.label)).children("Add a provider key") : null,
							Field(h, { id: "provider-credential-provider", label: "Provider" }, (attrs) => [
								Select(h)
									.attrs(attrs)
									.value(provider)
									.on("change", ({ value }) =>
										isProvider(value) ? Message.ChangedProvider({ value }) : undefined,
									)
									.children(
										Provider.literals.map((value) =>
											h.option.key(value).attr("value", value).children(providerNames[value]),
										),
									),
							]),
							Field(h, { id: "provider-credential-name", label: "Credential name" }, (attrs) => [
								Input(h)
									.onMount(FocusOnMount({ enabled: embedded, preserveFormFocus: true }))
									.attrs({ ...attrs, required: "", maxlength: "255" })
									.value(name)
									.on("input", ({ value }) => Message.ChangedName({ value })),
							]),
							Field(h, { id: "provider-credential-key", label: "API key" }, (attrs) => [
								Input(h)
									.key(`secret-${formVersion}`)
									.attrs({
										...attrs,
										name: "key",
										type: "password",
										autocomplete: "new-password",
										spellcheck: "false",
										required: "",
									})
									.on("input", Message.EditedKey()),
							]),
							error === null ? null : Callout(h, "error", [error]),
							h.div.attrs(sx(styles.actions)).children(
								Button(h, { type: "submit", size: "sm" })
									.disabled(saving || name.trim() === "")
									.children(saving ? "Saving…" : "Add credential"),
								embedded
									? Button(h, { type: "button", size: "sm", variant: "outline" })
											.on("click", Message.Canceled())
											.children("Cancel")
									: null,
							),
						),
				)
		},
	})
	.pipe(Component.provide(Save.layer))
