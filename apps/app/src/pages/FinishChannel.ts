import { inboundChannelsUpdate, vaultsCatalogCredentialsCreate } from "@checkfu/sdk/fetch"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { apiRequest, errorMessage, newIdempotencyKey } from "../api.ts"
import { redact, refusalField, TOKEN_FIELD } from "../channel-setup.ts"
import {
	attemptKey,
	findOrCreateChannelVault,
	removeRefusedToken,
	removalWarning,
	RetryTokenRemoval,
	TokenPath,
	wasRefused,
} from "../channel-vault.ts"
import { GetAgentChannel, ListAgentChannels } from "../effect-ui/ChannelData.ts"

const SECRET_FIELD = "signing_secret"
const FIELDS = [TOKEN_FIELD, SECRET_FIELD]

const styles = stylex.create({
	form: { display: "grid", gap: space.md, maxWidth: "32rem" },
})

const Message = UiSchema.TaggedEnum({
	Submit: { token: Schema.Redacted(Schema.String), secret: Schema.Redacted(Schema.String) },
	Finished: {},
	RetryRemoval: {},
	RemovalChecked: { pending: Schema.NullOr(TokenPath) },
	Failed: {
		cleanup: Schema.optionalKey(Schema.NullOr(TokenPath)),
		retryStore: Schema.Boolean,
		field: Schema.NullOr(Schema.String),
		message: Schema.String,
	},
})

/** Stores the app's bot token and gives the pending channel it and the signing secret. */
class FinishPendingChannel extends Command.Service<FinishPendingChannel>()(
	"dashboard/FinishPendingChannel",
	{
		args: {
			attempt: Schema.String,
			id: Schema.String,
			agent: Schema.String,
			source: Schema.String,
			credential: Schema.String,
			token: Schema.Redacted(Schema.String),
			secret: Schema.Redacted(Schema.String),
		},
		success: Message,
		invalidates: ({ id, agent }) => [
			GetAgentChannel.entry({ id }),
			ListAgentChannels.entry({ agent }),
		],
	},
) {
	static readonly layer = this.toLayer((input) =>
		Effect.promise(async (signal) => {
			const token = Redacted.value(input.token)
			const secret = Redacted.value(input.secret)
			const refused = (
				error: unknown,
				fallback: string | null,
				retryStore = false,
				cleanup: typeof TokenPath.Type | null = null,
			) => {
				const message = redact(errorMessage(error), [token, secret])
				return Message.Failed({
					cleanup,
					retryStore,
					field: refusalField(message, FIELDS) ?? fallback,
					message,
				})
			}
			let vault: string
			let credential: string
			try {
				vault = await findOrCreateChannelVault(signal)
				const body = { service: input.source, credential: input.credential, token }
				const stored = await apiRequest(vaultsCatalogCredentialsCreate, {
					path: { vault_id: vault },
					body,
					idempotencyKey: await attemptKey(input.attempt, { vault, ...body }),
					signal,
				})
				credential = stored.id
			} catch (error) {
				return refused(error, TOKEN_FIELD, !wasRefused(error))
			}
			try {
				await apiRequest(inboundChannelsUpdate, {
					path: { channel_id: input.id },
					body: {
						credential: { vault_id: vault, credential_id: credential },
						signing_secret: secret,
					},
					signal,
				})
				return Message.Finished()
			} catch (error) {
				return wasRefused(error)
					? refused(
							error,
							null,
							false,
							await removeRefusedToken({ vault_id: vault, credential_id: credential }),
						)
					: Message.Failed({
							retryStore: false,
							field: null,
							message: `${redact(errorMessage(error), [token, secret])} The channel may have been finished. Reload this page before you try again.`,
						})
			}
		}),
	)
}

export const FinishChannel = Html.component({
	name: "FinishChannel",
	props: Schema.Struct({
		id: Schema.String,
		agent: Schema.String,
		source: Schema.String,
		vendor: Schema.String,
		credential: Schema.String,
	}),
	model: Schema.Struct({
		attempt: Schema.NullOr(Schema.String),
		cleanup: Schema.NullOr(TokenPath),
		busy: Schema.Boolean,
		error: Schema.NullOr(
			Schema.Struct({ field: Schema.NullOr(Schema.String), message: Schema.String }),
		),
	}),
	message: Message,
	restore: false,
})
	.make({
		init: () => ({ attempt: null, cleanup: null, busy: false, error: null }),
		update: {
			Submit: ($, { token, secret }) => {
				if ($.model.busy || $.model.cleanup !== null) {
					return $.model
				}
				const missing =
					Redacted.value(token).trim() === ""
						? TOKEN_FIELD
						: Redacted.value(secret).trim() === ""
							? SECRET_FIELD
							: null
				if (missing !== null) {
					return $.evolve({ error: { field: missing, message: "Enter a value." } })
				}
				const { id, agent, source, credential } = $.props
				const attempt = $.model.attempt ?? newIdempotencyKey()
				return $.evolve({ attempt, busy: true, error: null }).run(
					FinishPendingChannel.make({
						attempt,
						id,
						agent,
						source,
						credential,
						token: Redacted.make(Redacted.value(token).trim()),
						secret: Redacted.make(Redacted.value(secret).trim()),
					}),
				)
			},
			Finished: ($) => $.evolve({ attempt: null, busy: false, error: null }),
			RetryRemoval: ($) =>
				$.model.cleanup === null || $.model.busy
					? $.model
					: $.evolve({ busy: true }).run(RetryTokenRemoval.make($.model.cleanup)),
			RemovalChecked: ($, { pending }) => $.evolve({ cleanup: pending, busy: false }),
			Failed: ($, { field, message, cleanup = null, retryStore }) =>
				$.evolve({
					attempt: retryStore ? $.model.attempt : null,
					busy: false,
					error: { field, message },
					cleanup,
				}),
		},
		view: (h, model) => {
			const { id, vendor } = h.props
			const secretInput = (field: string, label: string, description: string) =>
				Field(
					h,
					{
						id: `finish-${field}`,
						label,
						description,
						...(model.error?.field === field ? { error: model.error.message } : {}),
					},
					(attrs) => [
						Input(h, { invalid: model.error?.field === field }).attrs({
							...attrs,
							name: field,
							type: "password",
							autocomplete: "off",
							spellcheck: "false",
							required: "",
						}),
					],
				)
			return h.form
				.key(id)
				.attrs({ ...sx(styles.form), autocomplete: "off", "aria-label": "Finish the channel" })
				.on("submit", ({ fields }) =>
					Message.Submit({
						token: Redacted.make(fields[TOKEN_FIELD] ?? ""),
						secret: Redacted.make(fields[SECRET_FIELD] ?? ""),
					}),
				)
				.children(
					h.fieldset
						.attrs(sx(styles.form))
						.disabled(model.busy || model.cleanup !== null)
						.children(
							secretInput(
								TOKEN_FIELD,
								`${vendor} bot token`,
								"Checked with the vendor, then stored in a vault. It is never shown again.",
							),
							secretInput(
								SECRET_FIELD,
								`${vendor} signing secret`,
								`Proves that deliveries came from ${vendor}. It is never shown again.`,
							),
						),
					model.error !== null && model.error.field === null
						? Callout(h, "error", [model.error.message])
						: null,
					h.div.children(
						removalWarning(h, model.cleanup, model.busy, Message.RetryRemoval()),
						Button(h, { type: "submit" })
							.disabled(model.busy || model.cleanup !== null)
							.children(model.busy && model.cleanup === null ? "Finishing…" : "Finish"),
					),
				)
		},
	})
	.pipe(Component.provide([FinishPendingChannel.layer, RetryTokenRemoval.layer]))
