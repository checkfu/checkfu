import { Button, Callout } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import { Redacted, Schema } from "effect"
import { ConfirmAction } from "./ConfirmAction.ts"
import { ReceiptNotice, SecretField, styles } from "./VaultControls.ts"
import {
	Checked,
	CheckVaultReceipt,
	Credential,
	Custody,
	Outcome,
	Receipt,
	WriteVault,
} from "./VaultData.ts"

const tokenField = (id: string) => `vault-credential-${id}-token`
const DeleteTrigger = Html.ref("VaultCredentialActions.deleteTrigger", "button")

const ReceiptKind = Schema.Literals(["rotateReceipt", "archiveReceipt"])
const Message = UiSchema.TaggedEnum({
	ToggledRotate: {},
	EditedToken: { filled: Schema.Boolean },
	SubmittedToken: { token: Schema.Redacted(Schema.String) },
	ClickedArchive: {},
	AskDelete: {},
	CancelDelete: {},
	ConfirmDelete: {},
	Updated: { result: Outcome },
	Check: { kind: ReceiptKind },
	Checked: { kind: ReceiptKind, result: Checked },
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
		rotateReceipt: Schema.NullOr(Receipt),
		archiveReceipt: Schema.NullOr(Receipt),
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
			rotateReceipt: null,
			archiveReceipt: null,
		}),
		update: ($, message) => {
			const { vaultId, credential, vaultEnded, vaultUpdatedAt } = $.props
			const { busy, rotating, confirming, before, rotateReceipt, archiveReceipt } = $.model
			const active = !vaultEnded && credential.archived_at === null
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
					return active && !busy && rotateReceipt === null
						? $.evolve({ rotating: !rotating, filled: false })
						: $.model
				case "EditedToken":
					return $.evolve({ filled: message.filled })
				case "SubmittedToken":
					return active &&
						rotating &&
						!busy &&
						rotateReceipt === null &&
						archiveReceipt === null &&
						Redacted.value(message.token) !== ""
						? $.evolve({ busy: true, error: null }).run(
								command({
									_tag: "RotateCredential",
									id: credential.id,
									updated: credential.updated_at,
									token: message.token,
								}),
							)
						: $.model
				case "ClickedArchive":
					return active && !busy && archiveReceipt === null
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
						case "Waiting":
							return result.action === "RotateCredential"
								? $.evolve({ busy: false, rotateReceipt: result.receipt, filled: false })
								: $.evolve({ busy: false, archiveReceipt: result.receipt })
						case "Failed":
							return $.evolve({
								busy: false,
								error: result.signedOut ? null : result.message,
							}).emit(changed(null))
						default:
							return $.model
					}
				}
				case "Check": {
					const receipt = $.model[message.kind]
					return receipt === null
						? $.model
						: $.run(
								CheckVaultReceipt.make({ vaultId, receipt }).pipe(
									Command.map((result) => Message.Checked({ kind: message.kind, result })),
								),
							)
				}
				case "Checked": {
					const receipt = $.model[message.kind]
					if (receipt === null) {
						return $.model
					}
					return message.result._tag === "ReceiptWaiting"
						? $.evolve({ [message.kind]: { ...receipt, signedOut: message.result.signedOut } })
						: $.evolve({
								[message.kind]: null,
								...(message.kind === "rotateReceipt" ? { rotating: false, filled: false } : {}),
							}).emit(changed(message.kind === "archiveReceipt" ? message.result.custody : null))
				}
			}
		},
		view: (h, { busy, rotating, confirming, filled, error, rotateReceipt, archiveReceipt }) => {
			const active = !h.props.vaultEnded && h.props.credential.archived_at === null
			const replacing = active && rotating
			const id = `vault-credential-${h.props.credential.id}`
			return h.div.attrs(sx(styles.panel)).children(
				h.div.attrs(sx(styles.actions, styles.alignEnd)).children(
					active
						? [
								Button(h, { variant: "ghost", size: "sm" })
									.disabled(busy || rotateReceipt !== null)
									.on("click", Message.ToggledRotate())
									.children(replacing ? "Cancel" : "Replace token"),
								Button(h, { variant: "outline", size: "sm" })
									.disabled(busy || archiveReceipt !== null)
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
									.disabled(busy || rotateReceipt !== null || archiveReceipt !== null)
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
				rotateReceipt === null
					? null
					: ReceiptNotice(
							h,
							rotateReceipt,
							h.isRunning(CheckVaultReceipt),
							Message.Check({ kind: "rotateReceipt" }),
						),
				archiveReceipt === null
					? null
					: ReceiptNotice(
							h,
							archiveReceipt,
							h.isRunning(CheckVaultReceipt),
							Message.Check({ kind: "archiveReceipt" }),
						),
				error === null ? null : Callout(h, "error", [error]),
			)
		},
	})
	.pipe(Component.provide([WriteVault.layer, CheckVaultReceipt.layer]))
