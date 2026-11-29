import type { JsonVault } from "@checkfu/sdk/client"
import { useInfiniteQuery } from "@tanstack/react-query"
import { errorMessage } from "./api.ts"
import { vaultChoices } from "./queries.ts"

export interface VaultList {
	readonly items: ReadonlyArray<JsonVault>
	readonly more: (() => void) | null
	readonly loading: boolean
	readonly error: string | undefined
	readonly moreError: string | undefined
	readonly retry: () => void
}

export function useVaultList(enabled: boolean): VaultList {
	const query = useInfiniteQuery({ ...vaultChoices, enabled })
	return {
		items: enabled ? (query.data?.pages.flatMap((page) => page.data) ?? []) : [],
		more: enabled && query.hasNextPage ? () => void query.fetchNextPage() : null,
		loading: enabled && query.isPending,
		error:
			!enabled || query.error === null || query.isFetchNextPageError
				? undefined
				: errorMessage(query.error),
		moreError:
			enabled && query.isFetchNextPageError && query.error !== null
				? errorMessage(query.error)
				: undefined,
		retry: () => void query.refetch(),
	}
}
