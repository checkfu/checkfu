import { Button, Callout } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Redacted, Schema } from "effect"
import { ConfirmAction, Erasure } from "./ConfirmAction.ts"
import { loadingPart } from "./loadingPart.ts"
import { SecretField, styles } from "./VaultControls.ts"
import { Credential, Custody, Outcome, WriteVault } from "./VaultData.ts"

const VaultUses = Component.lazy("VaultUses", () =>
	import("../pages/VaultUses.ts").then(({ VaultUses }) => VaultUses),
)

const tokenField = (id: string) => `vault-credential-${id}-token`
const ArchiveTrigger = Html.ref("VaultCredentialActions.archiveTrigger", "button")
const DeleteTrigger = Html.ref("VaultCredentialActions.deleteTrigger", "button")

const Message = UiSchema.TaggedEnum({
	ToggledRotate: {},
	EditedToken: { filled: Schema.Boolean },
	SubmittedToken: { token: Schema.Redacted(Schema.String) },
	Ask: { action: Erasure },
	Cancel: {},
	Confirm: {},
	Updated: { result: Outcome },
	Open: { href: Schema.String },
})
const Events = UiSchema.TaggedEnum({
	Open: { href: Schema.String },
	ChangedVault: { custody: Schema.NullOr(Custody), before: Schema.String },
})

export const VaultCredentialActions = Html.component({
	name: "VaultCredentialActions",
	props: Schema.Struct({
		vaultId: Schema.String,
		vaultEnded: Schema.Boolean,
		vaultUpdatedAt: Schema.String,
		credential: Credential,
	}),
	model: Schema.Struct({
		busy: Schema.Boolean,
		rotating: Schema.Boolean,
		confirming: Schema.NullOr(Erasure),
		filled: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
		before: Schema.String,
	}),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: ({ props }) => ({
			busy: false,
			rotating: false,
			confirming: null,
			filled: false,
			error: null,
			before: props.vaultUpdatedAt,
		}),
		update: ($, message) => {
			const { vaultId, credential, vaultEnded, vaultUpdatedAt } = $.props
			const { busy, rotating, confirming, before } = $.model
			const active = !vaultEnded && credential.archived_at === null
			const canReplaceToken = active && !credential.oauth
			const command = (action: Parameters<typeof WriteVault.make>[0]["action"]) =>
				WriteVault.make({
					vaultId,
					action,
					...(action._tag === "RotateCredential" ? { secretField: tokenField(credential.id) } : {}),
				}).pipe(Command.map((result) => Message.Updated({ result })))
			const changed = (custody: typeof Custody.Type | null) =>
				Events.ChangedVault({ custody, before })
			switch (message._tag) {
				case "Open":
					return $.emit(Events.Open({ href: message.href }))
				case "ToggledRotate":
					return canReplaceToken && !busy
						? $.evolve({ rotating: !rotating, filled: false })
						: $.model
				case "EditedToken":
					return $.evolve({ filled: message.filled })
				case "SubmittedToken":
					return canReplaceToken && rotating && !busy && Redacted.value(message.token) !== ""
						? $.evolve({ busy: true, error: null }).run(
								command({
									_tag: "RotateCredential",
									id: credential.id,
									token: message.token,
								}),
							)
						: $.model
				case "Ask":
					return busy || (message.action === "archive" && !active)
						? $.model
						: $.evolve({ confirming: message.action })
				case "Cancel":
					return busy || confirming === null
						? $.model
						: $.evolve({ confirming: null }).run(
								HtmlCommand.focus(
									confirming === "archive" ? ArchiveTrigger : DeleteTrigger,
									() => Component.noop,
								),
							)
				case "Confirm":
					return confirming === null || busy
						? $.model
						: $.evolve({ busy: true, error: null, before: vaultUpdatedAt }).run(
								command({
									_tag: confirming === "archive" ? "ArchiveCredential" : "DeleteCredential",
									id: credential.id,
								}),
							)
				case "Updated": {
					const { result } = message
					switch (result._tag) {
						case "Completed":
							return result.action === "RotateCredential"
								? $.evolve({ busy: false, rotating: false, filled: false }).emit(changed(null))
								: $.evolve({ busy: false, confirming: null }).emit(changed(result.custody))
						case "Failed":
							return $.evolve({
								busy: false,
								error: result.signedOut ? null : result.message,
							}).emit(changed(null))
						default:
							return $.model
					}
				}
			}
		},
		view: (h, { busy, rotating, confirming, filled, error }) => {
			const active = !h.props.vaultEnded && h.props.credential.archived_at === null
			const canReplaceToken = active && !h.props.credential.oauth
			const replacing = canReplaceToken && rotating
			const id = `vault-credential-${h.props.credential.id}`
			return h.div.attrs(sx(styles.panel)).children(
				h.div.attrs(sx(styles.actions, styles.alignEnd)).children(
					active
						? [
								canReplaceToken
									? Button(h, { variant: "ghost", size: "sm" })
											.disabled(busy)
											.on("click", Message.ToggledRotate())
											.children(replacing ? "Cancel" : "Replace token")
									: null,
								confirming === "archive"
									? null
									: Button(h, { variant: "outline", size: "sm" })
											.ref(ArchiveTrigger)
											.disabled(busy)
											.on("click", Message.Ask({ action: "archive" }))
											.children("Archive"),
							]
						: null,
					confirming === "delete"
						? null
						: Button(h, { variant: "destructive", size: "sm" })
								.ref(DeleteTrigger)
								.disabled(busy)
								.on("click", Message.Ask({ action: "delete" }))
								.children("Delete"),
				),
				confirming === null
					? null
					: ConfirmAction(h, {
							id: `${id}-${confirming}`,
							label: confirming === "archive" ? "Archive credential" : "Delete credential",
							description:
								confirming === "archive"
									? "Archive this credential? Its secret is erased and cannot be brought back. Sessions that use it lose it too. Its record is kept."
									: "Delete this credential? Its secret is erased and cannot be brought back. Sessions that use it lose it too.",
							effects: active
								? [
										VaultUses(h, {
											props: { vaultId: h.props.vaultId, credential: true },
											onEmit: { Open: ({ href }) => Message.Open({ href }) },
											fallback: (result) => loadingPart(h, result, "Automations that use it"),
										}),
									]
								: [],
							pending: busy,
							confirm: Message.Confirm(),
							cancel: Message.Cancel(),
						}),
				replacing
					? h.form
							.on("submit", ({ fields }) =>
								Message.SubmittedToken({
									token: Redacted.make(fields.token ?? ""),
								}),
							)
							.children(
								h.fieldset
									.attrs(sx(styles.fields))
									.disabled(busy)
									.children(
										SecretField(h, {
											id: tokenField(h.props.credential.id),
											label: "New token",
											change: (filled) => Message.EditedToken({ filled }),
										}),
										Button(h, { size: "sm", type: "submit" })
											.disabled(busy || !filled)
											.children("Save new token"),
									),
							)
					: null,
				error === null ? null : Callout(h, "error", [error]),
			)
		},
	})
	.pipe(Component.provide([WriteVault.layer]))
