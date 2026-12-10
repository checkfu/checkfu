import { CatalogCredentialPreview } from "@checkfu/api/Connection/CatalogCredentialPreview"
import { apiSetup, bodyCredentialCheckField } from "@checkfu/integrations/api"
import { Button, ButtonLink, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Redacted, Schema } from "effect"
import { errorMessage, newIdempotencyKey } from "../api.ts"
import { toolStyles as styles } from "../agent-tool-styles.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { SecretField } from "../effect-ui/VaultControls.ts"
import { ListWorkspaceItems, ReloadWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { vaultCredentialWrites } from "../vault-credential-api.ts"

const Values = Schema.Record(Schema.String, Schema.String)
const Result = UiSchema.TaggedEnum({
	Saved: { account: Schema.NullOr(Schema.String) },
	Failed: { message: Schema.String },
})
const previewResult = Schema.decodeUnknownOption(CatalogCredentialPreview)

async function validateKey(
	input: { service: string; credential: string; settings: typeof Values.Type; token: string },
	signal: AbortSignal,
): Promise<Response> {
	return fetch("/dashboard/catalog-credential-check", {
		method: "POST",
		credentials: "same-origin",
		redirect: "error",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
		signal,
	})
}

class SaveApiKey extends Command.Service<SaveApiKey>()("dashboard/SaveCatalogApiKey", {
	args: {
		service: Schema.String,
		credential: Schema.String,
		vault: Schema.String,
		token: Schema.Redacted(Schema.String),
		settings: Values,
		key: Schema.String,
	},
	success: Result,
}) {
	static readonly layer = this.toLayer(({ service, credential, settings, token, vault, key }) =>
		Effect.promise(async (signal) => {
			const secret = Redacted.value(token)
			try {
				const response = await validateKey({ service, credential, settings, token: secret }, signal)
				if (response.status === 401) {
					return Result.Failed({ message: "Sign in again to check the credential." })
				}
				const checked = previewResult(await response.json())
				if (checked._tag === "None") {
					return Result.Failed({ message: "The service could not confirm the credential." })
				}
				if (!checked.value.ok) {
					return Result.Failed({ message: checked.value.message })
				}
				await vaultCredentialWrites.create(
					vault,
					{ auth: { ...checked.value.auth, token: secret }, display_name: service },
					key,
				)
				return Result.Saved({ account: checked.value.account })
			} catch (error) {
				return Result.Failed({ message: errorMessage(error).replaceAll(secret, "[redacted]") })
			}
		}),
	)
}

const Message = UiSchema.TaggedEnum({
	Vault: { value: Schema.String },
	Credential: { value: Schema.String },
	Setting: { name: Schema.String, value: Schema.String },
	TokenEdit: { filled: Schema.Boolean },
	Submit: {
		vault: Schema.String,
		credential: Schema.String,
		token: Schema.Redacted(Schema.String),
	},
	Result: { result: Result },
	More: {},
	Retry: {},
})

export const CatalogApiKey = Html.component({
	name: "CatalogApiKey",
	props: Schema.Struct({ service: Schema.String }),
	model: Schema.Struct({
		vault: Schema.String,
		credential: Schema.String,
		settings: Values,
		filled: Schema.Boolean,
		saving: Schema.Boolean,
		key: Schema.NullOr(Schema.String),
		result: Schema.NullOr(Result),
	}),
	message: Message,
	restore: false,
	queries: { vaults: { query: ListWorkspaceItems, args: () => ({ kind: "vaults" as const }) } },
})
	.make({
		init: ({ props }) => ({
			vault: "",
			credential: "",
			settings: Object.fromEntries(
				apiSetup(props.service)?.settings.map(({ id, default: value }) => [id, value ?? ""]) ?? [],
			),
			filled: false,
			saving: false,
			key: null,
			result: null,
		}),
		update: {
			Vault: ($, { value }) => $.evolve({ vault: value, key: null }),
			Credential: ($, { value }) => $.evolve({ credential: value, key: null }),
			Setting: ($, { name, value }) =>
				$.evolve({ settings: { ...$.model.settings, [name]: value }, key: null }),
			TokenEdit: ($, { filled }) => $.evolve({ filled, key: null }),
			More: ($) => $.loadMore("vaults"),
			Retry: ($) => $.run(ReloadWorkspaceItems.make({ kind: "vaults" })),
			Submit: ($, { vault, credential, token }) => {
				if ($.model.saving || vault === "" || credential === "" || Redacted.value(token) === "") {
					return $.model
				}
				const key = $.model.key ?? newIdempotencyKey()
				return $.evolve({ saving: true, result: null, key }).run(
					SaveApiKey.make({
						service: $.props.service,
						vault,
						credential,
						token,
						settings: $.model.settings,
						key,
					}).pipe(Command.map((result) => Message.Result({ result }))),
				)
			},
			Result: ($, { result }) => $.evolve({ saving: false, result }),
		},
		view: (h, model) => {
			const setup = apiSetup(h.props.service)
			const credentials =
				setup?.credentials.filter(
					({ id }) => bodyCredentialCheckField(h.props.service, id) === null,
				) ?? []
			if (setup === null || credentials.length === 0) {
				return h.div
			}
			if (model.result?._tag === "Saved") {
				return h.p
					.attr("role", "status")
					.attrs(sx(ui.hint))
					.children(
						model.result.account === null
							? "Credential checked and saved."
							: `Credential checked and saved for ${model.result.account}.`,
					)
			}
			const listing = valueOf(h.queries.vaults)
			const vaults = listing?.items.filter(({ archived }) => !archived) ?? []
			const vault = vaults.find(({ id }) => id === model.vault)?.id ?? vaults[0]?.id ?? ""
			const selected =
				credentials.find(({ id }) => id === model.credential)?.id ?? credentials[0]?.id ?? ""
			return h.form
				.attrs({ "aria-labelledby": "catalog-api-key", ...sx(styles.toolCard) })
				.on("submit", ({ fields }) =>
					Message.Submit({ vault, credential: selected, token: Redacted.make(fields.token ?? "") }),
				)
				.children(
					h.h3.attr("id", "catalog-api-key").attrs(sx(ui.label)).children("API key"),
					h.fieldset
						.attrs(sx(styles.stack))
						.disabled(model.saving)
						.children(
							Field(h, { id: "catalog-api-vault", label: "Vault" }, (attrs) => [
								Select(h)
									.attrs(attrs)
									.value(vault)
									.on("change", ({ value }) => Message.Vault({ value }))
									.children(
										vaults.length === 0
											? h.option
													.attr("value", "")
													.children(h.queries.vaults.waiting ? "Loading vaults…" : "Choose a vault")
											: null,
										vaults.map(({ id, name }) => h.option.key(id).attr("value", id).children(name)),
									),
							]),
							errorOf(h.queries.vaults) === undefined
								? null
								: Button(h, { type: "button", size: "sm", variant: "outline" })
										.on("click", Message.Retry())
										.children("Retry loading vaults"),
							listing === undefined || listing.more._tag === "End"
								? null
								: Button(h, { type: "button", size: "sm", variant: "ghost" })
										.disabled(listing.more._tag === "Loading")
										.on("click", Message.More())
										.children("Load more vaults"),
							listing !== undefined && vaults.length === 0 && listing.more._tag === "End"
								? ButtonLink(h, "/vaults/new", { size: "sm", variant: "outline" }).children(
										"Create a vault",
									)
								: null,
							credentials.length === 1
								? null
								: Field(
										h,
										{ id: "catalog-api-credential-type", label: "Credential type" },
										(attrs) => [
											Select(h)
												.attrs(attrs)
												.value(selected)
												.on("change", ({ value }) => Message.Credential({ value }))
												.children(
													credentials.map(({ id, label }) =>
														h.option.key(id).attr("value", id).children(label),
													),
												),
										],
									),
							setup.settings.map(({ id, label, help }) =>
								Field(
									h,
									{
										id: `catalog-api-setting-${id}`,
										label,
										...(help === undefined ? {} : { description: help }),
									},
									(attrs) => [
										Input(h)
											.attrs(attrs)
											.value(model.settings[id] ?? "")
											.on("input", ({ value }) => Message.Setting({ name: id, value })),
									],
								),
							),
							SecretField(h, {
								id: "catalog-api-token",
								label: credentials.length === 1 ? (credentials[0]?.label ?? "Token") : "Token",
								change: (filled) => Message.TokenEdit({ filled }),
							}),
							model.result?._tag === "Failed" ? Callout(h, "error", [model.result.message]) : null,
							Button(h, { type: "submit", size: "sm" })
								.disabled(vault === "" || !model.filled || model.saving)
								.children(model.saving ? "Checking credential…" : "Check and save credential"),
						),
				)
		},
	})
	.pipe(Component.provide([SaveApiKey.layer, ListWorkspaceItems.layer, ReloadWorkspaceItems.layer]))
