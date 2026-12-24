import { isRepositoryUrl } from "@checkfu/sdk/Repository"
import { repositoryUrlOf } from "./session-resources.ts"
import type { ResourceDraft } from "./session-resources.ts"

const PINNED_REPOSITORY_LINK =
	/^(https:\/\/github\.com\/[^/?#]+\/[^/?#]+)\/(?:commit\/([0-9a-fA-F]{40})\/?|blob\/([0-9a-fA-F]{40})\/[^?#\s]+|pull\/([1-9]\d*)(?:\/[^?#\s]*)?)(?:[?#]\S*)?$/u
const REPOSITORY_SCOPE = /^(https:\/\/github\.com\/[^/?#]+\/[^/?#]+)(?:[/?#]|$)/u

const repositoryScope = (text: string): string | undefined => {
	const base = REPOSITORY_SCOPE.exec(text.trim())?.[1]
	const url = base === undefined ? undefined : repositoryUrlOf(base)
	return url !== undefined && isRepositoryUrl(url) ? url.toLowerCase() : undefined
}

export const editRepositoryUrl = (
	draft: Extract<ResourceDraft, { type: "github_repository" }>,
	value: string,
): Pick<typeof draft, "url" | "token" | "checkoutKind" | "checkout"> => {
	const [, linkedRepository, commitPage, filePermalink, pullRequest] =
		PINNED_REPOSITORY_LINK.exec(value.trim()) ?? []
	const linkAccepted = linkedRepository !== undefined && isRepositoryUrl(linkedRepository)
	const url = linkAccepted ? linkedRepository : value
	const sha = linkAccepted ? (commitPage ?? filePermalink)?.toLowerCase() : undefined
	const pull = linkAccepted ? pullRequest : undefined
	const previous = repositoryScope(draft.url)
	const changed = previous !== undefined && previous !== repositoryScope(url)
	return {
		url,
		token: changed ? "" : draft.token,
		checkoutKind:
			sha !== undefined
				? "commit"
				: pull !== undefined
					? "pull_request"
					: changed
						? "default"
						: draft.checkoutKind,
		checkout: sha ?? pull ?? (changed ? "" : draft.checkout),
	}
}
