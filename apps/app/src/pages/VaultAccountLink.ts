import { ButtonLink } from "@checkfu/ui/controls"
import { Schema } from "effect"
import type { Html } from "effect/ui/html"
import { vaultCredentialPath } from "../effect-ui/Navigation.ts"

export const VaultAccount = Schema.Struct({ vault_id: Schema.String, credential_id: Schema.String })

export const VaultAccountLink = <M>(
	h: Html.H<M>,
	server: string,
	{ vault_id, credential_id }: typeof VaultAccount.Type,
) =>
	ButtonLink(h, vaultCredentialPath(vault_id, credential_id), { size: "sm", variant: "outline" })
		.attrs({
			target: "_blank",
			rel: "noopener",
			"aria-label": `Open current account in Vault (new tab) for ${server}`,
		})
		.children("Open current account in Vault (new tab)")
