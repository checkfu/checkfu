import githubIntegration from "@checkfu/integrations/services/github"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as PubSub from "effect/PubSub"
import { CREDENTIAL_LOCKED_MESSAGE } from "../Connection/CustodyCipher.ts"
import { readRequestBodyBounded } from "./BoundedBody.ts"
import type { RepositoryMount } from "./WorkspaceShapes.ts"
import type { WorkspaceToolResult } from "./WorkspaceTools.ts"
import { localDevBaseUrl } from "../Pi/PiModels.ts"

export const GITHUB_ORIGIN = "https://github.com"
export const GITHUB_HOST = "github.com"
export const GITHUB_API_ORIGIN = githubIntegration.reference.surfaces.api.base_url
export const GITHUB_API_HOST = new URL(GITHUB_API_ORIGIN).hostname
export const GITHUB_BASE_URL_ENV = "CHECKFU_GITHUB_BASE_URL"
export const GITHUB_API_BASE_URL_ENV = "CHECKFU_GITHUB_API_BASE_URL"
export const GITHUB_TOKEN_ENV = "GH_TOKEN"
export const REPOSITORY_GH_TOKEN_PLACEHOLDER = "checkfu-repository-token"

export type { RepositoryMount, WorkspacePreparation } from "./WorkspaceShapes.ts"

export const githubBaseUrl = localDevBaseUrl(GITHUB_BASE_URL_ENV)
export const githubApiBaseUrl = localDevBaseUrl(GITHUB_API_BASE_URL_ENV)

export const repositoryTokenGate = (hasToken: (id: string) => boolean) =>
	Effect.map(PubSub.unbounded<string>(), (tokens) => ({
		awaitToken: (id: string) =>
			Effect.gen(function* () {
				const stored = yield* PubSub.subscribe(tokens)
				if (!hasToken(id)) {
					yield* Effect.repeat(PubSub.take(stored), { until: (arrived) => arrived === id })
				}
			}).pipe(Effect.scoped, Effect.timeoutOption("30 seconds"), Effect.map(Option.isSome)),
		stored: (id: string) => PubSub.publish(tokens, id),
	}))

type Mounted = Pick<RepositoryMount, "id" | "url" | "access" | "requires_token">

const GIT_SUFFIX = ".git"
const MAX_GRAPHQL_BODY_BYTES = 256 * 1024
// A commit made through GraphQL carries its files.
const MAX_GRAPHQL_CHANGE_BYTES = 10 * 1024 * 1024
const MAX_GRAPHQL_TOKENS = 10_000

export const repositoryOf = (href: string): string | undefined => {
	const url = URL.parse(href)
	if (url === null) {
		return undefined
	}
	if (url.origin === GITHUB_ORIGIN) {
		const [, owner, name] = url.pathname.split("/")
		if (!owner || !name) {
			return undefined
		}
		const repository = name.endsWith(GIT_SUFFIX) ? name.slice(0, -GIT_SUFFIX.length) : name
		return `${owner}/${repository}`.toLowerCase()
	}
	if (url.origin === GITHUB_API_ORIGIN) {
		const [, prefix, owner, name] = url.pathname.split("/")
		if (prefix !== "repos" || !owner || !name) {
			return undefined
		}
		const repository = name.endsWith(GIT_SUFFIX) ? name.slice(0, -GIT_SUFFIX.length) : name
		return `${owner}/${repository}`.toLowerCase()
	}
	return undefined
}

const isGitHubApiRequest = (href: string): boolean => URL.parse(href)?.origin === GITHUB_API_ORIGIN

const isGitHubApiGraphql = (href: string): boolean => {
	const url = URL.parse(href)
	return url?.origin === GITHUB_API_ORIGIN && url.pathname === "/graphql"
}

const isGitHubApiUser = (href: string): boolean => {
	const url = URL.parse(href)
	return url?.origin === GITHUB_API_ORIGIN && url.pathname === "/user"
}

const isGitRead = (request: Request): boolean => {
	const url = new URL(request.url)
	const endpoint = url.pathname.split("/").slice(3).join("/")
	if (request.method === "POST") {
		return endpoint === "git-upload-pack" && !request.url.includes("?")
	}
	return (
		request.method === "GET" &&
		endpoint === "info/refs" &&
		url.search === "?service=git-upload-pack"
	)
}

const graphqlQueryOf = (value: unknown): string | undefined => {
	if (typeof value !== "object" || value === null || Array.isArray(value) || !("query" in value)) {
		return undefined
	}
	const { query } = value
	return typeof query === "string" ? query : undefined
}

/** The GraphQL changes a mounted repository's token makes: to its code, issues, pull requests, discussions and checks. */
const REPOSITORY_MUTATIONS = new Set(
	`addAssigneesToAssignable addBlockedBy addComment addDiscussionComment addLabelsToLabelable addPullRequestReview
	addPullRequestReviewComment addPullRequestReviewThread addPullRequestReviewThreadReply addReaction addSubIssue
	clearLabelsFromLabelable closeDiscussion closeIssue closePullRequest convertPullRequestToDraft createCheckRun
	createCheckSuite createCommitOnBranch createDeployment createDeploymentStatus createDiscussion createIssue createLabel
	createLinkedBranch createPullRequest createRef deleteDeployment deleteDiscussion deleteDiscussionComment deleteIssue
	deleteIssueComment deleteLabel deleteLinkedBranch deletePullRequestReview deletePullRequestReviewComment deleteRef
	dequeuePullRequest disablePullRequestAutoMerge dismissPullRequestReview enablePullRequestAutoMerge enqueuePullRequest
	lockLockable markDiscussionCommentAsAnswer markFileAsViewed markPullRequestReadyForReview mergeBranch mergePullRequest
	minimizeComment pinIssue removeAssigneesFromAssignable removeBlockedBy removeLabelsFromLabelable removeReaction
	removeSubIssue reopenDiscussion reopenIssue reopenPullRequest replaceActorsForAssignable reprioritizeSubIssue
	requestCopilotCodeReview requestReviews requestReviewsByLogin rerequestCheckSuite rerequestReviews resolveReviewThread
	revertPullRequest submitPullRequestReview unlockLockable unmarkDiscussionCommentAsAnswer unmarkFileAsViewed
	unmarkIssueAsDuplicate unminimizeComment unpinIssue unresolveReviewThread updateCheckRun updateDiscussion
	updateDiscussionComment updateIssue updateIssueComment updateIssueIssueType updateLabel updatePullRequest
	updatePullRequestBranch updatePullRequestReview updatePullRequestReviewComment updateRef updateRefs`.split(
		/\s+/u,
	),
)

/**
 * The changes a GitHub GraphQL request body (one object or a batch) asks for by name, read with a real GraphQL parser.
 * `null` when they cannot be told: the body does not parse, holds anything but queries and mutations, or names a
 * change through a fragment.
 */
const graphqlMutations = async (raw: Uint8Array): Promise<ReadonlyArray<string> | null> => {
	let parsed: unknown
	try {
		parsed = JSON.parse(new TextDecoder().decode(raw))
	} catch {
		return null
	}
	const entries = Array.isArray(parsed) ? parsed : [parsed]
	if (entries.length === 0) {
		return null
	}
	const { Kind, OperationTypeNode, parse } = await import("graphql/language")
	const mutations: Array<string> = []
	for (const entry of entries) {
		const query = graphqlQueryOf(entry)
		if (query === undefined) {
			return null
		}
		try {
			let operations = 0
			for (const definition of parse(query, { maxTokens: MAX_GRAPHQL_TOKENS }).definitions) {
				if (definition.kind === Kind.FRAGMENT_DEFINITION) {
					continue
				}
				if (definition.kind !== Kind.OPERATION_DEFINITION) {
					return null
				}
				operations += 1
				if (definition.operation === OperationTypeNode.QUERY) {
					continue
				}
				if (definition.operation !== OperationTypeNode.MUTATION) {
					return null
				}
				for (const selection of definition.selectionSet.selections) {
					if (selection.kind !== Kind.FIELD) {
						return null
					}
					mutations.push(selection.name.value)
				}
			}
			if (operations === 0) {
				return null
			}
		} catch {
			return null
		}
	}
	return mutations
}

export interface RepositoryCredentials {
	readonly repositories: () => ReadonlyArray<Mounted>
	readonly token: (resourceId: string) => string | undefined | { readonly locked: true }
	readonly baseUrl: string | null
	readonly apiBaseUrl?: string | null
	readonly fetch: (request: Request) => Promise<Response>
}

export const mountedRepository = <M extends Mounted>(
	repositories: ReadonlyArray<M>,
	target: string,
): M | undefined => {
	const wanted = repositoryOf(target)
	return wanted === undefined
		? undefined
		: repositories.find(({ url }) => repositoryOf(url) === wanted)
}

const singleTokenRepository = <M extends Mounted>(
	repositories: ReadonlyArray<M>,
	hasToken: (resourceId: string) => boolean,
): M | undefined => {
	const withTokens = repositories.filter(
		(repository) => repository.requires_token === true || hasToken(repository.id),
	)
	return withTokens.length === 1 ? withTokens[0] : undefined
}

const targetRepositoryForCredentials = <M extends Mounted>(
	repositories: ReadonlyArray<M>,
	href: string,
	hasToken: (resourceId: string) => boolean,
): M | undefined => {
	const direct = mountedRepository(repositories, href)
	if (direct !== undefined) {
		return direct
	}
	if (isGitHubApiGraphql(href) || isGitHubApiUser(href)) {
		return singleTokenRepository(repositories, hasToken)
	}
	return undefined
}

export const repositoryEnvironment = (
	repositories: ReadonlyArray<Mounted>,
	hasToken: (resourceId: string) => boolean,
	existing: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> => {
	if (Object.hasOwn(existing, GITHUB_TOKEN_ENV)) {
		return existing
	}
	const hasAnyToken = repositories.some(
		(repository) => repository.requires_token === true || hasToken(repository.id),
	)
	return hasAnyToken
		? { ...existing, [GITHUB_TOKEN_ENV]: REPOSITORY_GH_TOKEN_PLACEHOLDER }
		: existing
}

export const ownTokenRepository =
	(repositories: () => ReadonlyArray<Mounted>, hasToken: (resourceId: string) => boolean) =>
	(request: Request): boolean => {
		const repository = targetRepositoryForCredentials(repositories(), request.url, hasToken)
		return (
			repository !== undefined && (repository.requires_token === true || hasToken(repository.id))
		)
	}

const READ_ONLY_RESPONSE = () =>
	new Response("This repository is mounted read-only.\n", { status: 403 })

export const enforceRepositoryAccess =
	(options: {
		readonly repositories: () => ReadonlyArray<Mounted>
		readonly hasToken?: (resourceId: string) => boolean
		readonly fetch: (request: Request) => Promise<Response>
	}) =>
	async (request: Request): Promise<Response> => {
		const repositories = options.repositories()
		const direct = mountedRepository(repositories, request.url)
		if (direct !== undefined) {
			if (direct.access !== "read_only") {
				return options.fetch(request)
			}
			if (isGitHubApiRequest(request.url)) {
				return request.method === "GET" || request.method === "HEAD"
					? options.fetch(request)
					: READ_ONLY_RESPONSE()
			}
			return isGitRead(request) ? options.fetch(request) : READ_ONLY_RESPONSE()
		}
		if (isGitHubApiGraphql(request.url) && repositories.length > 0) {
			const hasToken = options.hasToken ?? (() => false)
			const resolved = singleTokenRepository(repositories, hasToken)
			const readOnly =
				resolved !== undefined
					? resolved.access === "read_only"
					: repositories.every((repository) => repository.access === "read_only")
			if (readOnly || resolved !== undefined) {
				if (request.method !== "POST") {
					return !readOnly || request.method === "GET" || request.method === "HEAD"
						? options.fetch(request)
						: READ_ONLY_RESPONSE()
				}
				const body = await readRequestBodyBounded(
					request,
					readOnly ? MAX_GRAPHQL_BODY_BYTES : MAX_GRAPHQL_CHANGE_BYTES,
				)
				if (!body.ok) {
					return new Response("GraphQL request body exceeds the maximum allowed size.\n", {
						status: 413,
					})
				}
				const mutations = await graphqlMutations(body.bytes)
				if (readOnly && mutations?.length !== 0) {
					return READ_ONLY_RESPONSE()
				}
				if (mutations === null) {
					return new Response(
						"This GraphQL request could not be read. Send queries and mutations as JSON, and name each mutation outside a fragment.\n",
						{ status: 403 },
					)
				}
				const refused = mutations.find((name) => !REPOSITORY_MUTATIONS.has(name))
				if (refused !== undefined) {
					return new Response(
						`A mounted repository's token cannot run the GraphQL mutation ${refused}. It changes the repository's code, issues, pull requests, discussions and checks. To run ${refused}, mount the repository without a token and give the session a Vault credential for GitHub.\n`,
						{ status: 403 },
					)
				}
				return options.fetch(
					new Request(request.url, {
						method: request.method,
						headers: request.headers,
						body: body.bytes,
						redirect: "manual",
					}),
				)
			}
		}
		if (
			isGitHubApiUser(request.url) &&
			request.method !== "GET" &&
			request.method !== "HEAD" &&
			repositories.length > 0 &&
			(singleTokenRepository(repositories, options.hasToken ?? (() => false)) !== undefined ||
				repositories.every((repository) => repository.access === "read_only"))
		) {
			return new Response("A mounted repository's token cannot change the GitHub account.\n", {
				status: 403,
			})
		}
		return options.fetch(request)
	}

export const gitHubAddress = (
	baseUrl: string | null,
	href: string,
	apiBaseUrl: string | null = null,
): string => {
	const origin = URL.parse(href)?.origin
	if (baseUrl !== null && origin === GITHUB_ORIGIN) {
		return `${baseUrl}${href.slice(GITHUB_ORIGIN.length)}`
	}
	if (apiBaseUrl !== null && origin === GITHUB_API_ORIGIN) {
		return `${apiBaseUrl}${href.slice(GITHUB_API_ORIGIN.length)}`
	}
	return href
}

export const withRepositoryCredentials =
	(options: RepositoryCredentials) =>
	(request: Request): Promise<Response> => {
		const repositories = options.repositories()
		const hasToken = (resourceId: string): boolean => options.token(resourceId) !== undefined
		const repository = targetRepositoryForCredentials(repositories, request.url, hasToken)
		if (repository === undefined) {
			return options.fetch(request)
		}
		const headers = new Headers(request.headers)
		const token = options.token(repository.id)
		if (typeof token === "object") {
			return Promise.resolve(new Response(CREDENTIAL_LOCKED_MESSAGE, { status: 503 }))
		}
		if (token === undefined) {
			headers.delete("authorization")
		} else if (isGitHubApiRequest(request.url)) {
			headers.set("authorization", `Bearer ${token}`)
		} else {
			headers.set("authorization", `Basic ${btoa(`x-access-token:${token}`)}`)
		}
		const forwarded = options.fetch(
			new Request(
				gitHubAddress(options.baseUrl, request.url, options.apiBaseUrl ?? null),
				new Request(request, { headers }),
			),
		)
		return token === undefined || isGitHubApiRequest(request.url)
			? forwarded
			: forwarded.then((response) =>
					response.status === 401 ? refusedTokenResponse(repository.url) : response,
				)
	}

/**
 * Git answers a 401 by asking for a username it has no terminal to read, so a refused token
 * reaches it as a 403 whose text git prints, naming the token and how to replace it.
 */
const refusedTokenResponse = (url: string) =>
	new Response(
		`GitHub refused the repository token for ${repositoryOf(url) ?? url} (401). Replace it with sessions.resources.update and run the turn again.\n`,
		{ status: 403, headers: { "content-type": "text/plain; charset=utf-8" } },
	)

export type RepositoryCloneDepth = number | "full" | null

/** A resource's depth: omitted keeps the one-commit clone, 0 clones the whole history. */
export const cloneDepthOf = (depth: number | undefined): RepositoryCloneDepth | undefined =>
	depth === undefined ? undefined : depth === 0 ? "full" : depth

export const CLONE = `set -e
url=$1 dir=$2 kind=$3 ref=$4 depth=$5 task=$6
shift 5
[ $# -eq 0 ] || shift
hold=
[ $# -eq 0 ] || hold=--no-checkout
if [ -e "$dir" ] || [ -L "$dir" ]; then
	if [ -e "$dir/.git" ] && [ ! -L "$dir" ]; then
		exit 0
	fi
	echo "The repository's mount path $dir already exists and is not a clone, so $url was not cloned there." >&2
	exit 3
fi
parent=$(dirname -- "$dir")
if [ ! -e "$parent" ] && [ ! -L "$parent" ]; then
	mkdir -p -- "$parent"
	if [ "$(id -u)" -eq 0 ] && [ "$parent" != "/" ] && [ "\${parent#/workspace}" != "$parent" ] && id -u agent >/dev/null 2>&1; then
		chown agent:agent -- "$parent"
		chmod 2775 -- "$parent"
	fi
fi
next=$(mktemp -d "$parent/.clone-XXXXXX")
trap 'rm -rf -- "$next"' EXIT
trap 'exit 143' TERM INT HUP
chmod 755 "$next"
sparse() {
	[ $# -eq 0 ] || printf '%s\n' "$@" | git -C "$next" sparse-checkout set --cone --stdin
}
if [ "$kind" = default ]; then
	if [ "$depth" = full ]; then
		git clone -q $hold -- "$url" "$next"
	else
		git clone -q $hold --depth "$depth" -- "$url" "$next"
	fi
	if [ -n "$hold" ]; then
		sparse "$@"
		git -C "$next" checkout -q
	fi
else
	(
		cd "$next"
		git init -q
		git remote add origin "$url"
		sparse "$@"
		if [ "$kind" = branch ]; then
			if [ "$depth" = full ]; then
				git fetch -q origin "+refs/heads/$ref:refs/remotes/origin/$ref"
			else
				git fetch -q --depth "$depth" origin "+refs/heads/$ref:refs/remotes/origin/$ref"
			fi
			git checkout -q -b "$ref" --track "origin/$ref"
		else
			from=$ref
			[ "$kind" = commit ] || from="refs/pull/$ref/head"
			if [ "$depth" = full ]; then
				git fetch -q origin "$from"
			else
				git fetch -q --depth "$depth" origin "$from"
			fi
			if [ "$kind" = commit ]; then
				git checkout -q --detach FETCH_HEAD
			else
				git checkout -q -b "pull/$ref" FETCH_HEAD
			fi
		fi
	)
fi
if [ -n "$task" ]; then
 git -C "$next" update-ref refs/checkfu/base HEAD
 git -C "$next" checkout -qb "$task"
 git -C "$next" config user.name "Checkfu"
 git -C "$next" config user.email "agent@checkfu.invalid"
fi
if [ "$(id -u)" -eq 0 ] && id -u agent >/dev/null 2>&1; then
	chown -hR agent:agent -- "$next"
fi
mv -- "$next" "$dir"`

const normalizeCloneDepth = (depth: RepositoryCloneDepth | undefined): string => {
	if (depth === "full" || depth === null) {
		return "full"
	}
	if (depth === undefined) {
		return "1"
	}
	if (!Number.isInteger(depth) || depth < 1) {
		throw new RangeError(`Invalid git clone depth: ${String(depth)}`)
	}
	return String(depth)
}

export const cloneCommand = (
	repository: RepositoryMount,
	options?: { readonly depth?: RepositoryCloneDepth | undefined },
): ReadonlyArray<string> => {
	const { checkout } = repository
	const [kind, ref] =
		checkout === null
			? ["default", ""]
			: checkout.type === "branch"
				? ["branch", checkout.name]
				: checkout.type === "commit"
					? ["commit", checkout.sha]
					: ["pull_request", String(checkout.number)]
	return [
		"sh",
		"-c",
		CLONE,
		"sh",
		repository.url,
		repository.mount_path,
		kind,
		ref,
		normalizeCloneDepth(options?.depth),
		...(repository.coding_task === undefined && repository.sparse_paths === undefined
			? []
			: [repository.coding_task?.branch ?? "", ...(repository.sparse_paths ?? [])]),
	]
}

/** Export committed work as a binary-safe diff and a mailbox without changing the checkout. */
export const codingArtifacts = (directory: string, outputs: string, branch: string) =>
	[
		"sh",
		"-ec",
		`cd "$1"
[ "$(git symbolic-ref --short HEAD)" = "$3" ]
base=$(git rev-parse --verify refs/checkfu/base)
head=$(git rev-parse --verify HEAD)
[ "$head" != "$base" ] || exit 0
git merge-base --is-ancestor "$base" "$head"
out=$(mktemp -d "$2/.task-XXXXXX")
trap 'rm -rf -- "$out"' EXIT
name=coding-$base-$head
git diff --binary --no-ext-diff "$base" "$head" > "$out/$name.diff"
mv -f -- "$out/$name.diff" "$2/"
if [ -z "$(git rev-list --merges "$base..$head")" ]; then
 git format-patch --stdout --binary "$base..$head" > "$out/$name.patch"
 mv -f -- "$out/$name.patch" "$2/"
fi`,
		"sh",
		directory,
		outputs,
		branch,
	] as const

export const CLONE_SECONDS = 600

export const cloneRepository = (
	machine: {
		readonly command: (
			argv: ReadonlyArray<string>,
			settings: { readonly cwd: string; readonly seconds: number; readonly internal: true },
			signal: AbortSignal | undefined,
		) => Promise<WorkspaceToolResult>
	},
	repository: RepositoryMount,
	signal: AbortSignal | undefined,
	options?: { readonly depth?: RepositoryCloneDepth | undefined },
): Promise<WorkspaceToolResult> =>
	machine.command(
		cloneCommand(repository, options),
		{ cwd: "/", seconds: CLONE_SECONDS, internal: true },
		signal,
	)
