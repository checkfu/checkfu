import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { AutomationHttpNode, OpenApiBaseUrl } from "@checkfu/sdk/Schemas"
import { Button, ButtonLink, Field, Select } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { ListVaultCredentials, RefreshVault } from "../effect-ui/VaultData.ts"
import { ListWorkspaceItems, ReloadWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { distinctOptionLabels } from "../option-labels.ts"

const Credential = Schema.Struct({ vault_id: Schema.String, credential_id: Schema.String })
const Endpoint = Schema.optionalKey(OpenApiBaseUrl)
const isEndpoint = Schema.is(OpenApiBaseUrl)
const Message = UiSchema.TaggedEnum({
	Open: {},
	Vault: { id: Schema.String },
	Choose: { id: Schema.String, endpoint: Endpoint },
	Clear: {},
	MoreVaults: {},
	MoreCredentials: {},
	ReloadVaults: {},
	ReloadCredentials: {},
})
const Events = UiSchema.TaggedEnum({
	Changed: { credential: Schema.NullOr(Credential), endpoint: Endpoint },
})
const OpenButton = Html.ref("WorkflowCredentialPicker.open", "button")
const VaultSelect = Html.ref("WorkflowCredentialPicker.vault", "select")

const styles = stylex.create({
	stack: { display: "grid", minWidth: 0, gap: space.sm },
	actions: { display: "flex", flexWrap: "wrap", gap: space.sm, alignItems: "center" },
})

export const WorkflowCredentialPicker = Html.component({
	name: "WorkflowCredentialPicker",
	props: Schema.Struct({
		field: Schema.String,
		url: Schema.String,
		fillExactUrl: Schema.optionalKey(Schema.Boolean),
		parameterized: Schema.optionalKey(Schema.Boolean),
		busy: Schema.Boolean,
		credential: Schema.toEncoded(AutomationHttpNode.fields.credential),
	}),
	model: Schema.Struct({ open: Schema.Boolean, vault: Schema.String }),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		vaults: {
			query: ListWorkspaceItems,
			args: ({ model }) => (model.open ? { kind: "vaults" as const } : undefined),
		},
		credentials: {
			query: ListVaultCredentials,
			args: ({ model }) =>
				model.open && model.vault !== "" ? { vaultId: model.vault } : undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) => ({
			open: props.credential !== undefined,
			vault: props.credential?.vault_id ?? "",
		}),
		update: {
			Open: ($) =>
				$.evolve({ open: true }).run(HtmlCommand.focus(VaultSelect, () => Component.noop)),
			Vault: ($, { id }) => $.evolve({ vault: id }),
			Choose: ($, { id, endpoint }) =>
				id === "" || $.model.vault === ""
					? $.model
					: $.emit(
							Events.Changed({
								credential: { vault_id: $.model.vault, credential_id: id },
								...(endpoint === undefined ? {} : { endpoint }),
							}),
						),
			Clear: ($) =>
				$.evolve({ open: false, vault: "" })
					.run(HtmlCommand.focus(OpenButton, () => Component.noop))
					.emit(Events.Changed({ credential: null })),
			MoreVaults: ($) => $.loadMore("vaults"),
			MoreCredentials: ($) => $.loadMore("credentials"),
			ReloadVaults: ($) => $.run(ReloadWorkspaceItems.make({ kind: "vaults" })),
			ReloadCredentials: ($) => $.run(RefreshVault.make({ vaultId: $.model.vault })),
		},
		view: (h, model) => {
			const { busy, credential, field, url, parameterized, fillExactUrl } = h.props
			const { vaults, credentials } = h.queries
			const vaultPage = valueOf(vaults)
			const credentialPage = valueOf(credentials)
			const vaultChoices = (vaultPage?.items ?? [])
				.filter(({ archived }) => !archived)
				.map(({ id, name }) => ({ id, text: name }))
			const templated = url.includes("{{")
			const choosingEndpoint = fillExactUrl === true && url.trim() === ""
			const requestOrigin = parameterized && URL.canParse(url) ? new URL(url).origin : undefined
			const appliesTo = (scope: Parameters<typeof matchesBinding>[0]) =>
				templated ||
				(requestOrigin === undefined
					? matchesBinding(scope, url)
					: scope.targets.some(
							(target) => URL.canParse(target) && new URL(target).origin === requestOrigin,
						))
			const options = (credentialPage?.items ?? []).flatMap(
				({ id, display_name, archived_at, custody, auth }) => {
					if (archived_at !== null || custody !== "held") {
						return []
					}
					const { match, targets } = auth.scope
					const [target] = targets
					const endpoint =
						choosingEndpoint && match === "exact" && targets.length === 1 && isEndpoint(target)
							? target
							: undefined
					return (choosingEndpoint ? endpoint !== undefined : appliesTo(auth.scope))
						? [{ id, text: display_name || shortId(id), endpoint }]
						: []
				},
			)
			const chosen = credential?.vault_id === model.vault ? credential.credential_id : undefined
			const chosenUnavailable =
				chosen !== undefined &&
				credentialPage?.more._tag === "End" &&
				!options.some(({ id }) => id === chosen)
			const vaultLabel = distinctOptionLabels(vaultChoices)
			const credentialLabel = distinctOptionLabels(options)
			const button = (label: string, message: typeof Message.Type) =>
				Button(h, { size: "sm", variant: "outline" })
					.disabled(busy)
					.on("click", message)
					.children(label)
			return h.div.attrs(sx(styles.stack)).children(
				!model.open
					? h.div
							.attrs(sx(styles.actions))
							.children(button("Choose Vault credential", Message.Open()).ref(OpenButton))
					: [
							Field(h, { id: `${field}-vault`, label: "Vault" }, (attrs) => [
								Select(h)
									.ref(VaultSelect)
									.attrs(attrs)
									.value(model.vault)
									.disabled(busy)
									.on("change", ({ value }) => Message.Vault({ id: value }))
									.children(
										h.option
											.attr("value", "")
											.children(vaults.waiting ? "Loading Vaults…" : "Choose a Vault"),
										model.vault !== "" && !vaultChoices.some(({ id }) => id === model.vault)
											? h.option.attr("value", model.vault).children(shortId(model.vault))
											: null,
										vaultChoices.map((entry) =>
											h.option.key(entry.id).attr("value", entry.id).children(vaultLabel(entry)),
										),
									),
							]),
							errorOf(vaults) === undefined
								? null
								: button("Retry loading Vaults", Message.ReloadVaults()),
							vaultPage === undefined || vaultPage.more._tag === "End"
								? null
								: button("Load more Vaults", Message.MoreVaults()),
							model.vault !== "" &&
								Field(
									h,
									{
										id: `${field}-credential`,
										label: "Credential",
										...(templated || parameterized
											? {
													description:
														"The credential scope is checked against the rendered URL at run time.",
												}
											: {}),
									},
									(attrs) => [
										Select(h)
											.attrs(attrs)
											.value(chosen ?? "")
											.disabled(busy)
											.on("change", ({ value }) => {
												const endpoint = options.find(({ id }) => id === value)?.endpoint
												return Message.Choose({
													id: value,
													...(endpoint === undefined ? {} : { endpoint }),
												})
											})
											.children(
												h.option
													.attrs({ value: "", disabled: "" })
													.children(
														credentials.waiting ? "Loading credentials…" : "Choose a credential",
													),
												chosen !== undefined && !options.some(({ id }) => id === chosen)
													? h.option
															.attrs({ value: chosen, disabled: "" })
															.children(`Saved credential · ${shortId(chosen)}`)
													: null,
												options.map((entry) =>
													h.option
														.key(entry.id)
														.attr("value", entry.id)
														.children(credentialLabel(entry)),
												),
											),
									],
								),
							chosenUnavailable
								? h.p
										.attrs(sx(ui.controlHint))
										.children("The saved credential is unavailable for this request URL.")
								: model.vault !== "" && credentialPage?.more._tag === "End" && options.length === 0
									? h.p
											.attrs(sx(ui.controlHint))
											.children(
												choosingEndpoint
													? "Enter the MCP server URL to see matching credentials."
													: "This Vault has no active credentials for the request URL.",
											)
									: null,
							h.div.attrs(sx(styles.actions)).children(
								errorOf(credentials) === undefined
									? null
									: button("Retry loading credentials", Message.ReloadCredentials()),
								credentialPage === undefined || credentialPage.more._tag === "End"
									? null
									: button("Load more credentials", Message.MoreCredentials()),
								credential === undefined ? null : button("Remove credential", Message.Clear()),
								model.vault === ""
									? errorOf(vaults) === undefined &&
											button("Refresh Vaults", Message.ReloadVaults())
									: errorOf(credentials) === undefined &&
											button("Refresh credentials", Message.ReloadCredentials()),
								ButtonLink(
									h,
									model.vault === "" ? "/vaults" : `/vaults/${encodeURIComponent(model.vault)}`,
									{
										size: "sm",
										variant: "ghost",
									},
								)
									.attrs({ target: "_blank", rel: "noopener" })
									.children("Open Vaults (new tab)"),
							),
						],
			)
		},
	})
	.pipe(
		Component.provide([
			ListWorkspaceItems.layer,
			ListVaultCredentials.layer,
			ReloadWorkspaceItems.layer,
			RefreshVault.layer,
		]),
	)
