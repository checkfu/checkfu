import { Button, Callout } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Redacted, Schema } from "effect"
import { ConfirmAction } from "./ConfirmAction.ts"
import { SecretField, styles } from "./VaultControls.ts"
import { Credential, Custody, Outcome, WriteVault } from "./VaultData.ts"

const tokenField = (id: string) => `vault-credential-${id}-token`
const DeleteTrigger = Html.ref("VaultCredentialActions.deleteTrigger", "button")

const Message = UiSchema.TaggedEnum({
	ToggledRotate: {},
	EditedToken: { filled: Schema.Boolean },
	SubmittedToken: { token: Schema.Redacted(Schema.String) },
	ClickedArchive: {},
	AskDelete: {},
	CancelDelete: {},
	ConfirmDelete: {},
	Updated: { result: Outcome },
})
const Events = UiSchema.TaggedEnum({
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
		confirming: Schema.Boolean,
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
			confirming: false,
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
				case "ClickedArchive":
					return active && !busy
						? $.evolve({ busy: true, error: null, before: vaultUpdatedAt }).run(
								command({ _tag: "ArchiveCredential", id: credential.id }),
							)
						: $.model
				case "AskDelete":
					return busy ? $.model : $.evolve({ confirming: true })
				case "CancelDelete":
					return busy || !confirming
						? $.model
						: $.evolve({ confirming: false }).run(
								HtmlCommand.focus(DeleteTrigger, () => Component.noop),
							)
				case "ConfirmDelete":
					return !confirming || busy
						? $.model
						: $.evolve({ busy: true, error: null, before: vaultUpdatedAt }).run(
								command({ _tag: "DeleteCredential", id: credential.id }),
							)
				case "Updated": {
					const { result } = message
					switch (result._tag) {
						case "Completed":
							return result.action === "RotateCredential"
								? $.evolve({ busy: false, rotating: false, filled: false }).emit(changed(null))
								: $.evolve({ busy: false, confirming: false }).emit(changed(result.custody))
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
								Button(h, { variant: "outline", size: "sm" })
									.disabled(busy)
									.on("click", Message.ClickedArchive())
									.children("Archive"),
							]
						: null,
					confirming
						? null
						: Button(h, { variant: "destructive", size: "sm" })
								.ref(DeleteTrigger)
								.disabled(busy)
								.on("click", Message.AskDelete())
								.children("Delete"),
				),
				confirming
					? ConfirmAction(h, {
							id: `${id}-delete`,
							label: "Delete credential",
							description: "Delete this credential? Its secret is erased. This cannot be undone.",
							pending: busy,
							confirm: Message.ConfirmDelete(),
							cancel: Message.CancelDelete(),
						})
					: null,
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
