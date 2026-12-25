import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import type { ProviderCredentialProvider } from "@checkfu/sdk/Schemas"
import {
	Credential,
	credentialChoice,
	isProvider,
	Provider,
	providerCredentialsPath,
	providerName,
} from "../model-provider-credentials.ts"
import type { CredentialChoice } from "../model-provider-credentials.ts"
import { dashboardFetch } from "../dashboard-fetch.ts"

const apiMessage = (body: unknown) =>
	typeof body === "object" &&
	body !== null &&
	"error" in body &&
	typeof body.error === "object" &&
	body.error !== null &&
	"message" in body.error &&
	typeof body.error.message === "string"
		? body.error.message
		: null

async function createProviderCredential(
	body: {
		readonly provider: ProviderCredentialProvider
		readonly display_name: string
		readonly key: string
		readonly definition?: typeof ProviderDefinition.Type
	},
	idempotencyKey: string,
	signal: AbortSignal,
): Promise<{
	readonly status: number
	readonly credential: CredentialChoice | null
	readonly message: string | null
}> {
	const response = await dashboardFetch(providerCredentialsPath, {
		signal,
		method: "POST",
		mode: "same-origin",
		redirect: "error",
		headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
		body: JSON.stringify(body),
	})
	const returned: unknown = await response.json().catch(() => null)
	return {
		status: response.status,
		credential: response.ok ? (credentialChoice(returned) ?? null) : null,
		message: response.ok ? null : apiMessage(returned),
	}
}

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
	described: { display: "contents" },
})

const OTHER = "(other)"
const ProviderFormat = Schema.Literals([
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
])
const ProviderDefinition = Schema.Struct({
	name: Schema.String,
	base_url: Schema.String,
	format: ProviderFormat,
	auth: Schema.Union([
		Schema.Struct({ type: Schema.Literal("bearer") }),
		Schema.Struct({ type: Schema.Literal("header"), name: Schema.String }),
	]),
})
const formats: ReadonlyArray<readonly [typeof ProviderFormat.Type, string]> = [
	["openai-completions", "Chat Completions"],
	["openai-responses", "Responses"],
	["anthropic-messages", "Messages"],
]
const Described = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	base_url: Schema.String,
	format: Schema.String,
	header: Schema.String,
})
const Message = UiSchema.TaggedEnum({
	ChangedProvider: { value: Schema.String },
	ChangedName: { value: Schema.String },
	EditedKey: {},
	Submitted: { key: Schema.Redacted(Schema.String), described: Schema.optionalKey(Described) },
	Saved: { credential: Credential },
	SaveFailed: { message: Schema.String },
	Canceled: {},
})
const Events = UiSchema.TaggedEnum({ Saved: { credential: Credential }, Canceled: {} })

const unconfirmed = (status: number | undefined) =>
	status === undefined || status === 408 || status === 429 || status >= 500

const Draft = Schema.Struct({
	provider: Schema.String,
	display_name: Schema.String,
	definition: Schema.optionalKey(ProviderDefinition),
})

const isFormat = (value: string): value is typeof ProviderFormat.Type =>
	formats.some(([format]) => format === value)

const describe = ({ id, name, base_url, format, header }: typeof Described.Type) => {
	const provider = id.trim()
	if (!/^[a-z][a-z0-9-]{0,63}$/u.test(provider)) {
		return "A provider ID starts with a lowercase letter and has only lowercase letters, digits and hyphens, at most 64 characters."
	}
	if (isProvider(provider)) {
		return `Provider "${provider}" is already defined. Describe a provider under an ID of the workspace's own.`
	}
	const address = URL.parse(base_url.trim())
	if (
		address === null ||
		address.protocol !== "https:" ||
		address.username !== "" ||
		address.password !== "" ||
		address.search !== "" ||
		address.hash !== ""
	) {
		return "A provider's base URL must be a public HTTPS address without credentials, a query or a fragment."
	}
	if (name.trim() === "" || !isFormat(format)) {
		return "Name the provider and choose its format."
	}
	const definition: typeof ProviderDefinition.Type = {
		name: name.trim(),
		base_url: base_url.trim(),
		format,
		auth: header.trim() === "" ? { type: "bearer" } : { type: "header", name: header.trim() },
	}
	return { provider, definition }
}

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
					: (saved?.message ?? "Could not add the credential. Check the key and try again."),
			})
		}),
	)
}

const describedField = <M>(
	h: Html.H<M>,
	edited: M,
	name: string,
	label: string,
	attrs: Record<string, string>,
	description?: string,
) =>
	Field(
		h,
		{
			id: `provider-credential-${name}`,
			label,
			...(description === undefined ? {} : { description }),
		},
		(field) => [
			Input(h)
				.attrs({ ...field, name, spellcheck: "false", ...attrs })
				.on("input", edited),
		],
	)

const describedFields = <M>(h: Html.H<M>, edited: M) => [
	describedField(h, edited, "provider_id", "Provider ID", {
		required: "",
		maxlength: "64",
	}),
	describedField(h, edited, "provider_name", "Provider name", { required: "", maxlength: "120" }),
	describedField(h, edited, "base_url", "Base URL", {
		type: "url",
		required: "",
		maxlength: "2048",
		placeholder: "https://",
	}),
	Field(h, { id: "provider-credential-format", label: "Format" }, (attrs) => [
		Select(h)
			.attrs({ ...attrs, name: "format" })
			.on("change", edited)
			.children(
				formats.map(([value, label]) => h.option.key(value).attr("value", value).children(label)),
			),
	]),
	describedField(
		h,
		edited,
		"header",
		"Key header",
		{ maxlength: "128" },
		"Leave empty to send the key as a bearer token.",
	),
]

export const ProviderCredentialForm = Html.component({
	name: "ProviderCredentialForm",
	props: Schema.Struct({
		provider: Schema.optionalKey(Provider),
		embedded: Schema.optionalKey(Schema.Boolean),
	}),
	model: Schema.Struct({
		provider: Schema.String,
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
			ChangedProvider: ($, { value }) =>
				isProvider(value) || value === OTHER
					? $.evolve({ provider: value, attempt: null, error: null })
					: $.model,
			ChangedName: ($, { value }) => $.evolve({ name: value, attempt: null, error: null }),
			EditedKey: ($) => $.evolve({ attempt: null, error: null }),
			Submitted: ($, { key, described }) => {
				const { attempt, name, provider, saving } = $.model
				const display_name = name.trim()
				if (saving || display_name === "" || Redacted.value(key) === "") {
					return $.model
				}
				const custom =
					provider !== OTHER
						? undefined
						: described === undefined
							? "Describe the provider."
							: describe(described)
				if (typeof custom === "string") {
					return $.evolve({ error: custom })
				}
				const draft =
					custom === undefined ? { provider, display_name } : { ...custom, display_name }
				const id = attempt ?? crypto.randomUUID()
				return $.evolve({ saving: true, error: null, attempt: id }).run(
					Save.make({ draft, attempt: id, key }),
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
				.on("submit", ({ fields }) =>
					Message.Submitted({
						key: Redacted.make(fields.key ?? ""),
						...(provider === OTHER
							? {
									described: {
										id: fields.provider_id ?? "",
										name: fields.provider_name ?? "",
										base_url: fields.base_url ?? "",
										format: fields.format ?? "",
										header: fields.header ?? "",
									},
								}
							: {}),
					}),
				)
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
									.on("change", ({ value }) => Message.ChangedProvider({ value }))
									.children(
										Provider.literals.map((value) =>
											h.option.key(value).attr("value", value).children(providerName(value)),
										),
										h.option.key(OTHER).attr("value", OTHER).children("Other provider"),
									),
							]),
							h.div
								.attrs(sx(styles.described))
								.children(provider === OTHER ? describedFields(h, Message.EditedKey()) : []),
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
