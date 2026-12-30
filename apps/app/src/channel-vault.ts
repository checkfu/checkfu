import { pageCursor } from "./page-cursor.ts"
import { isTransientHttpStatus } from "@checkfu/sdk/Errors"
import { vaultsCreate, vaultsCredentialsDelete, vaultsList } from "@checkfu/sdk/fetch"
import { Button, ButtonLink, Callout } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"
import { vaultCredentialPath } from "./effect-ui/Navigation.ts"
import { Effect, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import * as Hex from "effect/encoding/Hex"
import { ApiError, apiRequest, newIdempotencyKey } from "./api.ts"
import { CHANNEL_VAULT_NAME } from "./channel-setup.ts"

/** The vault named for channel credentials, made when the workspace has none. */
export const findOrCreateChannelVault = async (signal: AbortSignal) => {
	let page: string | undefined
	const advance = pageCursor()
	for (let remaining = 10; ; remaining--) {
		const listed = await apiRequest(vaultsList, {
			query: { limit: 100, ...(page === undefined ? {} : { page }) },
			signal,
		})
		const found = listed.data.find(
			({ display_name, archived_at }) =>
				archived_at === null && display_name === CHANNEL_VAULT_NAME,
		)
		if (found !== undefined) {
			return found.id
		}
		const next = advance(listed.next_page)
		if (next === null) {
			break
		}
		if (remaining === 1) {
			throw new Error("Could not check all vaults for channel credentials. No vault was created.")
		}
		page = next
	}
	const created = await apiRequest(vaultsCreate, {
		body: { display_name: CHANNEL_VAULT_NAME },
		idempotencyKey: newIdempotencyKey(),
		signal,
	})
	return created.id
}

/** Whether Checkfu answered that it did not do it. Without such an answer it may have. */
export const wasRefused = (error: unknown) =>
	error instanceof ApiError && error.status >= 400 && !isTransientHttpStatus(error.status)

/** The Idempotency-Key of one attempt with these values: the same again for the same values only. */
export const attemptKey = async (attempt: string, values: Schema.Json) => {
	const bytes = new TextEncoder().encode(JSON.stringify([attempt, values]))
	return Hex.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
}

export const TokenPath = Schema.Struct({ vault_id: Schema.String, credential_id: Schema.String })

export const removalWarning = <M>(
	h: Html.H<M>,
	path: typeof TokenPath.Type | null,
	busy: boolean,
	retry: M,
) =>
	path === null
		? null
		: Callout(h, "error", [
				"The token may still be in the vault. Retry removal before you submit again.",
				Button(h, { type: "button" })
					.disabled(busy)
					.on("click", retry)
					.children(busy ? "Removing…" : "Retry removal"),
				ButtonLink(h, vaultCredentialPath(path.vault_id, path.credential_id), {
					variant: "outline",
				})
					.attrs({ target: "_blank", rel: "noopener" })
					.children("Open credential in Vault (new tab)"),
			])

/** Only after a definite refusal. A lost response may mean the channel is using this token. */
export const removeRefusedToken = async (path: typeof TokenPath.Type) => {
	try {
		await apiRequest(vaultsCredentialsDelete, { path })
		return null
	} catch (error) {
		return error instanceof ApiError && error.status === 404 ? null : path
	}
}

const Result = UiSchema.TaggedEnum({ RemovalChecked: { pending: Schema.NullOr(TokenPath) } })

export class RetryTokenRemoval extends Command.Service<RetryTokenRemoval>()(
	"dashboard/RetryTokenRemoval",
	{ args: TokenPath.fields, success: Result },
) {
	static readonly layer = this.toLayer((path) =>
		Effect.promise(async () => Result.RemovalChecked({ pending: await removeRefusedToken(path) })),
	)
}
