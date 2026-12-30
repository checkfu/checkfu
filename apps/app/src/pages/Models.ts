import { PendingBlock } from "@checkfu/ui/pending-block"
import { PageHeader } from "@checkfu/ui/collection"
import { capabilitiesRetrieve } from "@checkfu/sdk/fetch"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { apiRequest, errorMessage } from "../api.ts"
import { refuseOtherKey } from "../other-key.ts"
import { AgentCredentials, ListModels, ModelRetirement } from "../effect-ui/AgentData.ts"
import { listOf } from "../effect-ui/query-result.ts"
import { mayAdminister, ReadRole, RetryRole, accessFailure } from "../effect-ui/WorkspaceRole.ts"
import { FocusFragmentTarget } from "../effect-ui/FocusOnMount.ts"
import {
	Credential,
	credentialLabels,
	isProvider,
	listProviderCredentials,
	Provider,
	deleteProviderCredential,
} from "../model-provider-credentials.ts"

const CredentialForm = Component.lazy("ProviderCredentialForm", () =>
	import("./ProviderCredentialForm.ts").then(
		({ ProviderCredentialForm }) => ProviderCredentialForm,
	),
)

const KeyReplacement = Component.lazy("ProviderKeyReplacement", () =>
	import("./ProviderKeyReplacement.ts").then(
		({ ProviderKeyReplacement }) => ProviderKeyReplacement,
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

const providerCredentialReads = [ListCredentials, AgentCredentials, ListModels, ModelRetirement]

const Message = UiSchema.TaggedEnum({
	RetryAccess: {},
	ClickedRefresh: {},
	RequestedRevoke: { credential: Credential },
	CanceledRevoke: {},
	ConfirmedRevoke: {},
	Revoked: {},
	RevokeFailed: { message: Schema.String },
	RequestedReplace: { credential: Credential },
	CanceledReplace: {},
	SavingKey: {},
	ReplacedKey: {},
	KeyNotReplaced: {},
})

const REVOKE_FAILED = "Could not revoke the credential."

class Revoke extends Command.Service<Revoke>()("dashboard/RevokeProviderCredential", {
	args: { id: Schema.String },
	success: Message,
	invalidates: () => providerCredentialReads,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const response = await deleteProviderCredential(id, signal)
				refuseOtherKey(response)
				if (!response.ok) {
					throw new Error(REVOKE_FAILED)
				}
			},
			catch: errorMessage,
		}).pipe(
			Effect.match({
				onFailure: (message) => Message.RevokeFailed({ message }),
				onSuccess: () => Message.Revoked(),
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
const ReplaceTrigger = Html.ref("ProviderCredentials.replaceTrigger", "button")
const Cancel = Html.ref("ProviderCredentials.cancel", "button")
const silent = () => Component.noop

export const ProviderCredentialsPanel = Html.component({
	name: "ProviderCredentials",
	props: Schema.Struct({ provider: Schema.optionalKey(Provider) }),
	model: Schema.Struct({
		revoking: Schema.Boolean,
		target: Schema.NullOr(Credential),
		revokeProblem: Schema.NullOr(Schema.String),
		replacing: Schema.NullOr(Credential),
		savingKey: Schema.Boolean,
		replaced: Schema.NullOr(Credential),
	}),
	message: Message,
	restore: false,
	queries: {
		credentials: { query: ListCredentials, args: () => ({}) },
		role: { query: ReadRole, args: () => ({ visit: 0 }), restore: false },
	},
})
	.make({
		init: () => ({
			revoking: false,
			target: null,
			revokeProblem: null,
			replacing: null,
			savingKey: false,
			replaced: null,
		}),
		update: {
			RetryAccess: ($) => $.run(RetryRole.make({ visit: 0 })),
			ClickedRefresh: ($) => $.run(Refresh.make()),
			RequestedRevoke: ($, { credential }) =>
				!mayAdminister($.queries.role) || $.model.revoking || $.model.savingKey
					? $.model
					: $.evolve({
							target: credential,
							revokeProblem: null,
							replacing: null,
							replaced: null,
						}).run(HtmlCommand.focus(Cancel, silent)),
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
				return $.evolve({ target: null, revokeProblem: null }).run(focus)
			},
			ConfirmedRevoke: ($) => {
				const { target, revoking } = $.model
				const inventory = $.queries.credentials
				return !mayAdminister($.queries.role) ||
					target === null ||
					revoking ||
					!AsyncResult.isSuccess(inventory) ||
					inventory.waiting ||
					!inventory.value.some(({ id }) => id === target.id)
					? $.model
					: $.evolve({ revoking: true, revokeProblem: null }).run(Revoke.make({ id: target.id }))
			},
			Revoked: ($) =>
				$.evolve({ target: null, revoking: false }).run(HtmlCommand.focus(Title, silent)),
			RequestedReplace: ($, { credential }) =>
				!mayAdminister($.queries.role) || $.model.revoking || $.model.savingKey
					? $.model
					: $.evolve({ replacing: credential, replaced: null, target: null, revokeProblem: null }),
			CanceledReplace: ($) => {
				const { replacing } = $.model
				return replacing === null
					? $.model
					: $.evolve({ replacing: null }).run(
							HtmlCommand.focus(ReplaceTrigger.at(replacing.id), silent),
						)
			},
			SavingKey: ($) => $.evolve({ savingKey: true }),
			KeyNotReplaced: ($) => $.evolve({ savingKey: false }),
			ReplacedKey: ($) => {
				const { replacing } = $.model
				return replacing === null
					? $.model
					: $.evolve({ replacing: null, savingKey: false, replaced: replacing }).run(
							Refresh.make(),
							HtmlCommand.focus(ReplaceTrigger.at(replacing.id), silent),
						)
			},
			RevokeFailed: ($, { message }) =>
				$.evolve({ revoking: false, revokeProblem: message }).run(
					HtmlCommand.focus(Cancel, silent),
				),
		},
		view: (h, model) => {
			const { target, revoking, revokeProblem, replacing, savingKey, replaced } = model
			const canManage = mayAdminister(h.queries.role)
			const credentials = listOf(h.queries.credentials, (rows) => rows)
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
						.onMount(FocusFragmentTarget({ anchor: "provider-credentials" }))
						.children("Model provider credentials"),
					accessFailure(h, h.queries.role, Message.RetryAccess()),
					canManage
						? h.p
								.attrs(sx(ui.hint))
								.children(
									"Save a named key, then select it under Model credential below or in the ",
									h.a.attr("href", "/agents").attrs(sx(ui.link)).children("agent’s settings"),
									".",
								)
						: null,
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
					...(credentials ?? []).flatMap((credential) => {
						const trigger = Button(h, { variant: "ghost", size: "sm" })
							.attr("aria-label", `Revoke ${labelForCredential(credential)}`)
							.disabled(revoking || savingKey)
							.on("click", Message.RequestedRevoke({ credential }))
						const row = h.div
							.key(credential.id)
							.attrs(sx(styles.card, styles.credential))
							.children(
								h.div.children(
									h.div
										.attrs(sx(ui.label, ui.breakAnywhere))
										.children(labelForCredential(credential)),
								),
								h.div.attrs(sx(styles.actions)).children(
									canManage
										? Button(h, { variant: "ghost", size: "sm" })
												.ref(ReplaceTrigger.at(credential.id))
												.attr("aria-label", `Replace key of ${labelForCredential(credential)}`)
												.disabled(revoking || savingKey)
												.on("click", Message.RequestedReplace({ credential }))
												.children("Replace key")
										: null,
									canManage
										? trigger.ref(RevokeTrigger.at(credential.id)).children("Revoke")
										: null,
								),
							)
						return [
							row,
							replaced?.id === credential.id
								? h.p
										.key(`replaced-${credential.id}`)
										.attr("role", "status")
										.children(`The key of ${replaced.display_name} was replaced.`)
								: null,
							canManage && replacing?.id === credential.id
								? KeyReplacement(h, {
										key: `replace-${credential.id}`,
										props: { credential: replacing },
										onEmit: {
											Saving: () => Message.SavingKey(),
											Replaced: () => Message.ReplacedKey(),
											Failed: () => Message.KeyNotReplaced(),
											Canceled: () => Message.CanceledReplace(),
										},
										fallback: (result) =>
											result._tag === "Failure"
												? Callout(h, "error", ["Could not load the form. Reload the page."])
												: PendingBlock(h, "Loading the form", 1),
									})
								: null,
						]
					}),
					!canManage || target === null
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
								revokeProblem === null ? null : Callout(h, "error", [revokeProblem]),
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
					canManage
						? CredentialForm(h, {
								props: h.props,
								onEmit: { Saved: () => Message.ClickedRefresh(), Canceled: () => undefined },
								fallback: (result) =>
									result._tag === "Failure"
										? Callout(h, "error", ["Could not load the credential form."])
										: PendingBlock(h, "Loading credential form", 3),
							})
						: null,
				)
		},
	})
	.pipe(
		Component.provide([
			ListCredentials.layer,
			ReadRole.layer,
			RetryRole.layer,
			Revoke.layer,
			Refresh.layer,
		]),
	)

/** Whether the server lets a workspace name default models: it lists what it can do. */
class OffersDefaultModels extends Query.Service<OffersDefaultModels>()(
	"dashboard/OffersDefaultModels",
	{ success: Schema.Boolean, error: Schema.String, staleTime: "5 minutes" },
) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: async () =>
				(await apiRequest(capabilitiesRetrieve, {})).capabilities.includes("workspace_models"),
			catch: errorMessage,
		}),
	)
}

/** The keys a workspace runs models with, and the models its agents run on when they name none of their own. */
export const Models = Html.component({
	name: "Models",
	props: Schema.Struct({ provider: Schema.optionalKey(Schema.String) }),
	model: Schema.Struct({}),
	message: Schema.Never,
	restore: false,
	queries: { offered: { query: OffersDefaultModels, args: () => ({}) } },
})
	.make({
		init: () => ({}),
		update: ($) => $.model,
		view: (h) => {
			const { provider: selected } = h.props
			const { offered } = h.queries
			const withDefaults = !AsyncResult.isSuccess(offered) || offered.value
			const provider = selected !== undefined && isProvider(selected) ? selected : undefined
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title: "Models",
					description: withDefaults
						? "The provider keys and default models of this workspace."
						: "The provider keys of this workspace.",
				}),
				ProviderCredentialsPanel(h, {
					key: provider ?? "provider-credentials",
					props: provider === undefined ? {} : { provider },
				}),
				withDefaults && !AsyncResult.isInitial(offered)
					? DefaultModels(h, {
							props: {},
							fallback: (result) =>
								result._tag === "Failure"
									? Callout(h, "error", ["Could not load the default models. Reload the page."])
									: PendingBlock(h, "Loading default models", 2),
						})
					: null,
			)
		},
	})
	.pipe(Component.provide(OffersDefaultModels.layer))
