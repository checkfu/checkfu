import { isTransientHttpStatus } from "@checkfu/sdk/Errors"
import { vaultsCreate, vaultsCredentialsDelete, vaultsList } from "@checkfu/sdk/fetch"
import { ApiError, apiRequest, newIdempotencyKey } from "./api.ts"
import { CHANNEL_VAULT_NAME } from "./channel-setup.ts"

/** The vault named for channel credentials, made when the workspace has none. */
export const findOrCreateChannelVault = async (signal: AbortSignal) => {
	let page: string | undefined
	for (let round = 0; round < 10; round++) {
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
		if (listed.next_page === null) {
			break
		}
		page = listed.next_page
	}
	const created = await apiRequest(vaultsCreate, {
		body: { display_name: CHANNEL_VAULT_NAME },
		idempotencyKey: newIdempotencyKey(),
		signal,
	})
	return created.id
}

/**
 * Removes the token stored for a channel that Checkfu refused, and says whether it did refuse.
 * Without an answer, or once the page is left, the channel may already use the token, so it stays.
 */
export const removeRefusedToken = async (
	error: unknown,
	path: { readonly vault_id: string; readonly credential_id: string },
): Promise<boolean> => {
	const refused =
		error instanceof ApiError && error.status >= 400 && !isTransientHttpStatus(error.status)
	if (refused) {
		await apiRequest(vaultsCredentialsDelete, { path }).catch(() => undefined)
	}
	return refused
}
