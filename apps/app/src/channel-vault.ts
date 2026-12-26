import { pageCursor } from "./page-cursor.ts"
import { isTransientHttpStatus } from "@checkfu/sdk/Errors"
import { vaultsCreate, vaultsCredentialsDelete, vaultsList } from "@checkfu/sdk/fetch"
import type { Schema } from "effect"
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

/**
 * Removes the token stored for a channel that Checkfu refused, and says whether it did refuse.
 * Without an answer, or once the page is left, the channel may already use the token, so it stays.
 */
export const removeRefusedToken = async (
	error: unknown,
	path: { readonly vault_id: string; readonly credential_id: string },
): Promise<boolean> => {
	const refused = wasRefused(error)
	if (refused) {
		await apiRequest(vaultsCredentialsDelete, { path }).catch(() => undefined)
	}
	return refused
}
