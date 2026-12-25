import { Button, ButtonLink } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { vaultCredentialPath } from "../effect-ui/Navigation.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", rowGap: space.xs },
	turnFooter: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm },
	errorPanel: {
		borderRadius: radius.lg,
		backgroundColor: `color-mix(in oklab, ${color.redSurface} 50%, transparent)`,
		color: color.red,
		paddingInline: space.lg,
		paddingBlock: space.md,
	},
	disclosure: { cursor: "pointer", color: color.red, fontSize: font.control },
})
const keyErrors = new Set(["model_authentication_error", "missing_api_key_error"])
const Message = UiSchema.TaggedEnum({ Review: {} })
export const SessionError = Html.component({
	name: "SessionError",
	props: Schema.Struct({
		type: Schema.String,
		message: Schema.String,
		server: Schema.NullOr(Schema.String),
		account: Schema.NullOr(
			Schema.Struct({ vault_id: Schema.String, credential_id: Schema.String }),
		),
		reviewRepositories: Schema.Boolean,
	}),
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: ($) => $.set(null),
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { type, message, server, account, reviewRepositories } = h.props
		if (server !== null) {
			const warning = h.p
				.attrs(sx(ui.controlHint))
				.children(`The turn continued without ${server}: ${message}`)
			return account === null
				? warning
				: h.div.attrs(sx(styles.turnFooter)).children(
						warning,
						ButtonLink(h, vaultCredentialPath(account.vault_id, account.credential_id), {
							size: "sm",
							variant: "outline",
						})
							.attrs({
								target: "_blank",
								rel: "noopener",
								"aria-label": `Open current account in Vault (new tab) for ${server}`,
							})
							.children("Open current account in Vault (new tab)"),
					)
		}
		return h.div
			.attrs(sx(styles.stack, styles.errorPanel))
			.children(
				h.p.attrs(sx(ui.body)).children(message),
				!keyErrors.has(type)
					? null
					: h.div.children(
							ButtonLink(h, "/models#provider-credentials", { size: "sm", variant: "outline" })
								.attrs({ target: "_blank", rel: "noopener" })
								.children("Open model provider keys (new tab)"),
						),
				!reviewRepositories
					? null
					: h.div
							.attrs(sx(styles.stack))
							.children(
								h.p
									.attrs(sx(ui.controlHint))
									.children("Check the repository access, then send a new message to try again."),
								h.div.children(
									Button(h, { variant: "outline", size: "sm" })
										.on("click", Message.Review())
										.children("Review repository access"),
								),
							),
				h.details.children(
					h.summary.attrs(sx(styles.disclosure)).children("Error details"),
					h.code.attrs(sx(ui.codeSmall)).children(type),
				),
			)
	},
})
