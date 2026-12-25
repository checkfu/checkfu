import { PendingBlock } from "@checkfu/ui/pending-block"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AgentCredentials, ListModels } from "../effect-ui/AgentData.ts"
import { catalogQueries } from "../effect-ui/catalog-queries.ts"
import { mcpConnector } from "../mcp-connectors.ts"
import {
	Credential,
	credentialLabels,
	isProvider,
	listProviderCredentials,
	Provider,
	deleteProviderCredential,
} from "../model-provider-credentials.ts"
import { Catalog } from "./Catalog.ts"

const CredentialForm = Component.lazy("ProviderCredentialForm", () =>
	import("./ProviderCredentialForm.ts").then(
		({ ProviderCredentialForm }) => ProviderCredentialForm,
	),
)

const DefaultModels = Component.lazy("WorkspaceDefaultModels", () =>
	import("./WorkspaceDefaultModels.ts").then(
		({ WorkspaceDefaultModels }) => WorkspaceDefaultModels,
	),
)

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
	confirmText: { marginBlockEnd: space.md },
	actions: { display: "flex", gap: space.md },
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

const providerCredentialReads = [ListCredentials, AgentCredentials, ListModels]

const Message = UiSchema.TaggedEnum({
	ClickedRefresh: {},
	RequestedRevoke: { credential: Credential },
	CanceledRevoke: {},
	ConfirmedRevoke: {},
	Revoked: {},
	RevokeFailed: {},
})

class Revoke extends Command.Service<Revoke>()("dashboard/RevokeProviderCredential", {
	args: { id: Schema.String },
	success: Message,
	invalidates: () => providerCredentialReads,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: (signal) => deleteProviderCredential(id, signal),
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
	invalidates: () => providerCredentialReads,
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
		revoking: Schema.Boolean,
		target: Schema.NullOr(Credential),
		revokeFailed: Schema.Boolean,
	}),
	message: Message,
	restore: false,
	queries: { credentials: { query: ListCredentials, args: () => ({}) } },
})
	.make({
		init: () => ({
			revoking: false,
			target: null,
			revokeFailed: false,
		}),
		update: {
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
			const { target, revoking, revokeFailed } = model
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
						? PendingBlock(h, "Loading credentials", 1)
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
										`Revoke ${target.display_name} for ${target.provider_label}? Credential ID ${target.id}. Every Agent version that uses it, including those pinned by existing Sessions, will lose access.`,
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
					CredentialForm(h, {
						props: h.props,
						onEmit: { Saved: () => Message.ClickedRefresh(), Canceled: () => undefined },
						fallback: (result) =>
							result._tag === "Failure"
								? Callout(h, "error", ["Could not load the credential form."])
								: PendingBlock(h, "Loading credential form", 3),
					}),
				)
		},
	})
	.pipe(Component.provide([ListCredentials.layer, Revoke.layer, Refresh.layer]))

export const VaultsIndex = Html.component({
	name: "VaultsIndex",
	props: Schema.Struct({
		page: Schema.optionalKey(Schema.String),
		include_archived: Schema.optionalKey(Schema.String),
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
			const { page, connector, include_archived, provider: selected } = h.props
			const entry = mcpConnector(connector)
			const provider =
				entry === undefined && selected !== undefined && isProvider(selected) ? selected : undefined
			return h.div.attrs(sx(styles.root)).children(
				Catalog(h, {
					props: {
						kind: "vaults",
						...(page === undefined ? {} : { page }),
						...(entry === undefined && include_archived === "true" ? { include_archived } : {}),
						...(connector === undefined || entry === undefined ? {} : { connector }),
						...(provider === undefined ? {} : { provider }),
					},
				}),
				entry === undefined &&
					ProviderCredentialsPanel(h, {
						key: provider ?? "provider-credentials",
						props: provider === undefined ? {} : { provider },
					}),
				entry === undefined &&
					DefaultModels(h, {
						props: {},
						fallback: (result) =>
							result._tag === "Failure"
								? Callout(h, "error", ["Could not load the default models. Reload the page."])
								: PendingBlock(h, "Loading default models", 2),
					}),
			)
		},
	})
	.pipe(Component.provide(catalogQueries()))
