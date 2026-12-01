import type { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Redacted, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { catalogQueries } from "../effect-ui/catalog-queries.ts"
import { mcpConnector } from "../mcp-connectors.ts"
import {
	credentialLabels,
	isProvider,
	listProviderCredentials,
	providerNames,
	revokeProviderCredential,
	writeProviderCredential,
} from "../model-provider-credentials.ts"
import { Catalog } from "./Catalog.ts"

const styles = stylex.create({
	root: { display: "contents" },
	panel: { maxWidth: "42rem", display: "flex", flexDirection: "column", rowGap: space.xl },
	title: { fontWeight: 600 },
	card: {
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
	},
	credential: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.lg,
		paddingInline: space.xl,
		paddingBlock: space.md,
	},
	form: { padding: space.xl },
	fields: { display: "flex", flexDirection: "column", rowGap: space.lg },
	confirmText: { marginBlockEnd: space.md },
	actions: { display: "flex", gap: space.md },
})

const Provider = Schema.Literals(["openai", "anthropic", "openrouter", "typesafe"])
const Credential = Schema.Struct({
	id: Schema.String,
	provider: Provider,
	display_name: Schema.String,
})

class ListCredentials extends Query.Service<ListCredentials>()(
	"dashboard/ListProviderCredentials",
	{
		success: Schema.Array(Credential),
		error: Schema.String,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: listProviderCredentials,
			catch: () => "Provider credentials could not be loaded.",
		}),
	)
}

const Message = UiSchema.TaggedEnum({
	ChangedProvider: { value: Provider },
	ChangedName: { value: Schema.String },
	EditedKey: {},
	Submitted: { key: Schema.Redacted(Schema.String) },
	Saved: {},
	SaveFailed: { message: Schema.String },
	ClickedRefresh: {},
	RequestedRevoke: { credential: Credential },
	CanceledRevoke: {},
	ConfirmedRevoke: {},
	Revoked: {},
	RevokeFailed: {},
})

class Save extends Command.Service<Save>()("dashboard/SaveProviderCredential", {
	args: {
		id: Schema.String,
		provider: Provider,
		name: Schema.String,
		key: Schema.Redacted(Schema.String),
	},
	success: Message,
	invalidates: () => [ListCredentials.entry({})],
}) {
	static readonly layer = this.toLayer(({ id, provider, name, key }) => {
		const rejected = "Could not add the credential. Check the key and try again."
		return Effect.tryPromise({
			try: (signal) =>
				writeProviderCredential(
					id,
					{ provider, display_name: name, key: Redacted.value(key) },
					signal,
				),
			catch: () => rejected,
		}).pipe(
			Effect.match({
				onFailure: (message) => Message.SaveFailed({ message }),
				onSuccess: (response) =>
					response.ok
						? Message.Saved()
						: Message.SaveFailed({
								message:
									response.status === 409
										? "This credential was already saved or revoked. Refresh the list before trying again."
										: rejected,
							}),
			}),
		)
	})
}

class Revoke extends Command.Service<Revoke>()("dashboard/RevokeProviderCredential", {
	args: { id: Schema.String },
	success: Message,
	invalidates: () => [ListCredentials.entry({})],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: (signal) => revokeProviderCredential(id, signal),
			catch: () => undefined,
		}).pipe(
			Effect.match({
				onFailure: () => Message.RevokeFailed(),
				onSuccess: (response) => (response.ok ? Message.Revoked() : Message.RevokeFailed()),
			}),
		),
	)
}

class Refresh extends Command.Service<Refresh>()("dashboard/RefreshProviderCredentials", {
	invalidates: () => [ListCredentials.entry({})],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Title = Html.ref("ProviderCredentials.title", "h2")
const RevokeTrigger = Html.ref("ProviderCredentials.revokeTrigger", "button")
const Cancel = Html.ref("ProviderCredentials.cancel", "button")
const silent = () => Component.noop

export const ProviderCredentialsPanel = Html.component({
	name: "ProviderCredentials",
	props: Schema.Struct({ provider: Schema.optionalKey(Provider) }),
	model: Schema.Struct({
		provider: Provider,
		name: Schema.String,
		attempt: Schema.NullOr(Schema.String),
		formVersion: Schema.Int,
		saving: Schema.Boolean,
		revoking: Schema.Boolean,
		target: Schema.NullOr(Credential),
		saveError: Schema.NullOr(Schema.String),
		revokeFailed: Schema.Boolean,
	}),
	message: Message,
	restore: false,
	queries: { credentials: { query: ListCredentials, args: () => ({}) } },
})
	.make({
		init: ({ props }) => ({
			provider: props.provider ?? "openai",
			name: "",
			attempt: null,
			formVersion: 0,
			saving: false,
			revoking: false,
			target: null,
			saveError: null,
			revokeFailed: false,
		}),
		update: {
			ChangedProvider: ($, { value }) => $.evolve({ provider: value, attempt: null }),
			ChangedName: ($, { value }) => $.evolve({ name: value, attempt: null }),
			EditedKey: ($) => $.evolve({ attempt: null }),
			Submitted: ($, { key }) => {
				const { attempt, name, provider, saving } = $.model
				if (saving || name.trim() === "" || Redacted.value(key) === "") {
					return $.model
				}
				const id: ProviderCredentialId =
					attempt ?? `pcrd_${crypto.randomUUID().replaceAll("-", "")}`
				return $.evolve({ saving: true, saveError: null, attempt: id }).run(
					Save.make({ id, name: name.trim(), provider, key }),
				)
			},
			Saved: ($) =>
				$.evolve({
					name: "",
					attempt: null,
					saving: false,
					formVersion: $.model.formVersion + 1,
				}),
			SaveFailed: ($, { message }) => $.evolve({ saving: false, saveError: message }),
			ClickedRefresh: ($) => $.run(Refresh.make()),
			RequestedRevoke: ($, { credential }) =>
				$.model.revoking
					? $.model
					: $.evolve({ target: credential, revokeFailed: false }).run(
							HtmlCommand.focus(Cancel, silent),
						),
			CanceledRevoke: ($) => {
				const { target, revoking } = $.model
				if (target === null || revoking) {
					return $.model
				}
				const entries = Option.getOrUndefined(AsyncResult.value($.queries.credentials))
				const focus =
					entries?.some(({ id }) => id === target.id) === true
						? HtmlCommand.focus(RevokeTrigger.at(target.id), silent)
						: HtmlCommand.focus(Title, silent)
				return $.evolve({ target: null, revokeFailed: false }).run(focus)
			},
			ConfirmedRevoke: ($) => {
				const { target, revoking } = $.model
				const inventory = $.queries.credentials
				return target === null ||
					revoking ||
					!AsyncResult.isSuccess(inventory) ||
					inventory.waiting ||
					!inventory.value.some(({ id }) => id === target.id)
					? $.model
					: $.evolve({ revoking: true, revokeFailed: false }).run(Revoke.make({ id: target.id }))
			},
			Revoked: ($) =>
				$.evolve({ target: null, revoking: false }).run(HtmlCommand.focus(Title, silent)),
			RevokeFailed: ($) =>
				$.evolve({ revoking: false, revokeFailed: true }).run(HtmlCommand.focus(Cancel, silent)),
		},
		view: (h, model) => {
			const { target, formVersion, name, provider, revoking, saving, saveError, revokeFailed } =
				model
			const credentials = Option.getOrUndefined(AsyncResult.value(h.queries.credentials))
			const error = Option.getOrUndefined(AsyncResult.error(h.queries.credentials))
			const labelForCredential = credentialLabels(credentials ?? [])
			const inventory = h.queries.credentials
			const inventoryReady = AsyncResult.isSuccess(inventory) && !inventory.waiting
			const targetAvailable = inventoryReady && inventory.value.some(({ id }) => id === target?.id)
			return h.section
				.attrs({ "aria-labelledby": "provider-credentials", ...sx(styles.panel) })
				.children(
					h.h2
						.ref(Title)
						.attrs({ id: "provider-credentials", tabindex: "-1", ...sx(ui.label, styles.title) })
						.children("Model provider credentials"),
					h.p
						.attrs(sx(ui.hint))
						.children(
							"Save a named key, then select it under Model credential in the ",
							h.a.attr("href", "/agents").attrs(sx(ui.link)).children("agent’s settings"),
							".",
						),
					error === undefined
						? null
						: Callout(h, "error", [
								error,
								" ",
								Button(h, { size: "sm", variant: "outline" })
									.on("click", Message.ClickedRefresh())
									.children("Try again"),
							]),
					credentials === undefined && error === undefined
						? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Loading credentials…")
						: null,
					credentials?.length === 0
						? h.p.attrs(sx(ui.hint)).children("No model credentials yet.")
						: null,
					...(credentials ?? []).map((credential) => {
						const trigger = Button(h, { variant: "ghost", size: "sm" })
							.attr("aria-label", `Revoke ${labelForCredential(credential)}`)
							.disabled(revoking)
							.on("click", Message.RequestedRevoke({ credential }))
						return h.div
							.key(credential.id)
							.attrs(sx(styles.card, styles.credential))
							.children(
								h.div.children(
									h.div
										.attrs(sx(ui.label, ui.breakAnywhere))
										.children(labelForCredential(credential)),
								),
								trigger.ref(RevokeTrigger.at(credential.id)).children("Revoke"),
							)
					}),
					target === null
						? null
						: Callout(h, "info", [
								h.p
									.attrs({ id: "revoke-provider-description", ...sx(styles.confirmText) })
									.children(
										`Revoke ${target.display_name} for ${providerNames[target.provider]}? Credential ID ${target.id}. Every Agent version that uses it, including those pinned by existing Sessions, will lose access.`,
									),
								!inventoryReady
									? h.p
											.attr("role", "status")
											.children("Confirm after the credential list loads successfully.")
									: !targetAvailable
										? h.p
												.attr("role", "status")
												.children(
													"That credential is no longer listed. Choose a current credential.",
												)
										: null,
								revokeFailed ? Callout(h, "error", ["Could not revoke the credential."]) : null,
								h.div.attrs(sx(styles.actions)).children(
									Button(h, { size: "sm", variant: "destructive" })
										.attr("aria-describedby", "revoke-provider-description")
										.disabled(revoking || !targetAvailable)
										.on("click", Message.ConfirmedRevoke())
										.children("Revoke credential"),
									Button(h, { size: "sm", variant: "ghost" })
										.ref(Cancel)
										.attr("aria-describedby", "revoke-provider-description")
										.disabled(revoking)
										.on("click", Message.CanceledRevoke())
										.children("Cancel"),
								),
							]).attrs({ role: "group", "aria-labelledby": "revoke-provider-description" }),
					h.form
						.attrs(sx(styles.card, styles.form))
						.on("submit", ({ fields }) =>
							Message.Submitted({ key: Redacted.make(fields.key ?? "") }),
						)
						.children(
							h.fieldset
								.attrs(sx(ui.shrinkable, styles.fields))
								.disabled(saving)
								.children(
									Field(h, { id: "provider-credential-provider", label: "Provider" }, (attrs) => [
										Select(h)
											.attrs(attrs)
											.on("change", ({ value }) =>
												isProvider(value) ? Message.ChangedProvider({ value }) : undefined,
											)
											.children(
												...Provider.literals.map((value) =>
													h.option
														.key(value)
														.attr("value", value)
														.selected(value === provider)
														.children(providerNames[value]),
												),
											),
									]),
									Field(
										h,
										{ id: "provider-credential-name", label: "Credential name" },
										(attrs) => [
											Input(h)
												.attrs({ ...attrs, required: "", maxlength: "255" })
												.value(name)
												.on("input", ({ value }) => Message.ChangedName({ value })),
										],
									),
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
									saveError === null ? null : Callout(h, "error", [saveError]),
									Button(h, { type: "submit", size: "sm" })
										.disabled(saving || name.trim() === "")
										.children(saving ? "Saving…" : "Add credential"),
								),
						),
				)
		},
	})
	.pipe(Component.provide([ListCredentials.layer, Save.layer, Revoke.layer, Refresh.layer]))

export const VaultsIndex = Html.component({
	name: "VaultsIndex",
	props: Schema.Struct({
		page: Schema.optionalKey(Schema.String),
		connector: Schema.optionalKey(Schema.String),
		provider: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({}),
	message: Schema.Never,
	restore: false,
})
	.make({
		init: () => ({}),
		update: ($) => $.model,
		view: (h) => {
			const { page, connector } = h.props
			const selected = h.props.provider
			const provider = selected !== undefined && isProvider(selected) ? selected : undefined
			const entry = mcpConnector(connector)
			return h.div.attrs(sx(styles.root)).children(
				Catalog(h, {
					props: {
						kind: "vaults",
						...(page === undefined ? {} : { page }),
						...(connector === undefined || entry === undefined ? {} : { connector }),
						...(provider === undefined ? {} : { provider }),
					},
				}),
				ProviderCredentialsPanel(h, {
					key: provider ?? "provider-credentials",
					props: provider === undefined ? {} : { provider },
				}),
			)
		},
	})
	.pipe(Component.provide(catalogQueries()))
