import { apiSetup } from "@checkfu/integrations/api"
import { Button, ButtonLink, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Redacted, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { toolStyles as styles } from "../agent-tool-styles.ts"
import { defaultSettings, signInOption } from "../api-sign-in.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ListWorkspaceItems, ReloadWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { oauthReasons, startOAuthConnection } from "../mcp-connection-api.ts"

const Values = Schema.Record(Schema.String, Schema.String)
const Outcome = UiSchema.TaggedEnum({
	Authorized: { url: Schema.String },
	Refused: { reason: Schema.String, redirect: Schema.NullOr(Schema.String) },
	Failed: { message: Schema.String },
})

class StartSignIn extends Command.Service<StartSignIn>()("dashboard/StartCatalogApiSignIn", {
	args: {
		service: Schema.String,
		vault: Schema.String,
		credential: Schema.optionalKey(Schema.String),
		settings: Values,
		client: Schema.String,
		secret: Schema.Redacted(Schema.String),
	},
	success: Outcome,
}) {
	static readonly layer = this.toLayer(({ service, vault, credential, settings, client, secret }) =>
		Effect.promise(async () => {
			const body = new URLSearchParams({ vault_id: vault, service })
			if (credential !== undefined) {
				body.set("credential_id", credential)
			}
			for (const [name, value] of Object.entries(settings)) {
				body.set(`setting.${name}`, value)
			}
			if (client !== "") {
				body.set("client_id", client)
				body.set("client_secret", Redacted.value(secret))
			}
			try {
				const first = await startOAuthConnection(body)
				const result =
					credential === undefined &&
					first.type === "refused" &&
					first.reason === "already_exists" &&
					first.credential !== undefined
						? await startOAuthConnection(
								new URLSearchParams([...body, ["credential_id", first.credential]]),
							)
						: first
				return result.type === "redirect"
					? Outcome.Authorized({ url: result.url })
					: Outcome.Refused({ reason: result.reason, redirect: result.redirect ?? null })
			} catch (error) {
				return Outcome.Failed({ message: errorMessage(error) })
			}
		}),
	)
}

class OpenAuthorization extends Command.Service<OpenAuthorization>()(
	"dashboard/OpenCatalogApiAuthorization",
	{ args: { url: Schema.String } },
) {
	static readonly layer = this.toLayer(({ url }) => Effect.sync(() => window.location.assign(url)))
}

const Message = UiSchema.TaggedEnum({
	Vault: { value: Schema.String },
	Setting: { name: Schema.String, value: Schema.String },
	Client: { value: Schema.String },
	Submit: { vault: Schema.String, secret: Schema.Redacted(Schema.String) },
	Outcome: { outcome: Outcome },
	More: {},
	Retry: {},
})

export const CatalogApiSignIn = Html.component({
	name: "CatalogApiSignIn",
	props: Schema.Struct({
		service: Schema.String,
		reconnect: Schema.optionalKey(
			Schema.Struct({ vaultId: Schema.String, credentialId: Schema.String }),
		),
	}),
	model: Schema.Struct({
		vault: Schema.String,
		settings: Values,
		client: Schema.String,
		starting: Schema.Boolean,
		callback: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		vaults: {
			query: ListWorkspaceItems,
			args: ({ props }) =>
				props.reconnect === undefined ? { kind: "vaults" as const } : undefined,
		},
	},
})
	.make({
		init: ({ props }) => ({
			vault: "",
			settings: defaultSettings(props.service),
			client: "",
			starting: false,
			callback: null,
			error: null,
		}),
		update: {
			Vault: ($, { value }) => $.evolve({ vault: value }),
			Setting: ($, { name, value }) =>
				$.evolve({ settings: { ...$.model.settings, [name]: value }, callback: null }),
			Client: ($, { value }) => $.evolve({ client: value }),
			More: ($) => $.loadMore("vaults"),
			Retry: ($) => $.run(ReloadWorkspaceItems.make({ kind: "vaults" })),
			Submit: ($, { vault, secret }) =>
				$.model.starting || vault === ""
					? $.model
					: $.evolve({ starting: true, error: null }).run(
							StartSignIn.make({
								service: $.props.service,
								vault,
								...($.props.reconnect === undefined
									? {}
									: { credential: $.props.reconnect.credentialId }),
								settings: $.model.settings,
								client: $.model.client.trim(),
								secret,
							}).pipe(Command.map((outcome) => Message.Outcome({ outcome }))),
						),
			Outcome: ($, { outcome }) => {
				if (outcome._tag === "Authorized") {
					return $.run(OpenAuthorization.make({ url: outcome.url }))
				}
				if (outcome._tag === "Failed") {
					return $.evolve({ starting: false, error: outcome.message })
				}
				const required = outcome.reason === "client_required"
				return $.evolve({
					starting: false,
					callback: required ? outcome.redirect : $.model.callback,
					error:
						required && $.model.client.trim() === ""
							? null
							: outcome.reason === "invalid_server"
								? "This service cannot be signed in to with these settings."
								: (oauthReasons.get(outcome.reason) ??
									"The sign-in could not be started. Check the client details, then try again."),
				})
			},
		},
		view: (h, model) => {
			const option = signInOption(h.props.service, model.settings)
			const setup = apiSetup(h.props.service)
			if (option === undefined || setup === null) {
				return h.div
			}
			const listing = valueOf(h.queries.vaults)
			const vaults = listing?.items.filter(({ archived }) => !archived) ?? []
			const { reconnect } = h.props
			const vault =
				reconnect?.vaultId ?? vaults.find(({ id }) => id === model.vault)?.id ?? vaults[0]?.id ?? ""
			const formId =
				reconnect === undefined ? "catalog-api-sign-in" : `reconnect-${reconnect.credentialId}`
			const callback = model.callback ?? "the callback address shown below"
			const ready = model.client.trim() !== ""
			return h.form
				.attrs({ "aria-labelledby": formId, ...sx(styles.toolCard) })
				.on("submit", ({ fields }) =>
					Message.Submit({ vault, secret: Redacted.make(fields["client_secret"] ?? "") }),
				)
				.children(
					h.h3.attr("id", formId).attrs(sx(ui.label)).children(option.label),
					option.permissions === undefined
						? null
						: h.p.attrs(sx(ui.hint)).children(option.permissions),
					option.clientSetup.length === 0
						? null
						: h.ol.children(
								option.clientSetup.map((step, index) =>
									h.li.key(String(index)).children(step.replaceAll("{redirect_url}", callback)),
								),
							),
					h.fieldset
						.attrs(sx(styles.stack))
						.disabled(model.starting)
						.children(
							reconnect === undefined
								? Field(h, { id: "catalog-api-sign-in-vault", label: "Vault" }, (attrs) => [
										Select(h)
											.attrs(attrs)
											.value(vault)
											.on("change", ({ value }) => Message.Vault({ value }))
											.children(
												vaults.length === 0
													? h.option
															.attr("value", "")
															.children(
																h.queries.vaults.waiting ? "Loading vaults…" : "Choose a vault",
															)
													: null,
												vaults.map(({ id, name }) =>
													h.option.key(id).attr("value", id).children(name),
												),
											),
									])
								: null,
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
							setup.settings.map(({ id, label, help }) =>
								Field(
									h,
									{
										id: `${formId}-setting-${id}`,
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
							model.callback === null
								? null
								: Field(h, { id: `${formId}-callback`, label: "Callback URL" }, (attrs) => [
										Input(h, { style: ui.code })
											.attrs({ ...attrs, readonly: "" })
											.value(model.callback ?? ""),
									]),
							Field(h, { id: `${formId}-client`, label: "Client ID" }, (attrs) => [
								Input(h)
									.attrs({ ...attrs, autocomplete: "off", spellcheck: "false" })
									.value(model.client)
									.on("input", ({ value }) => Message.Client({ value })),
							]),
							Field(
								h,
								{
									id: `${formId}-secret`,
									label: "Client secret",
									description:
										"Stored with the credential to refresh its token. Never shown again.",
								},
								(attrs) => [
									Input(h, { style: ui.code }).attrs({
										...attrs,
										name: "client_secret",
										type: "password",
										autocomplete: "off",
										spellcheck: "false",
									}),
								],
							),
							model.error === null ? null : Callout(h, "error", [model.error]),
							Button(h, { type: "submit", size: "sm", variant: ready ? "default" : "outline" })
								.disabled(vault === "" || model.starting)
								.children(
									model.starting
										? "Starting sign-in…"
										: ready
											? "Start sign-in"
											: "Show callback URL",
								),
						),
				)
		},
	})
	.pipe(
		Component.provide([
			StartSignIn.layer,
			OpenAuthorization.layer,
			ListWorkspaceItems.layer,
			ReloadWorkspaceItems.layer,
		]),
	)
