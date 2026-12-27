import githubIntegration from "@checkfu/integrations/services/github"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as PubSub from "effect/PubSub"
import { CREDENTIAL_LOCKED_MESSAGE } from "../Connection/CustodyCipher.ts"
import { readRequestBodyBounded } from "./BoundedBody.ts"
import type { MachineCredentialBinding } from "./MachineCredentials.ts"
import type { RepositoryMount } from "./WorkspaceShapes.ts"
import type { WorkspaceToolResult } from "./WorkspaceTools.ts"
import { localDevBaseUrl } from "../Pi/PiModels.ts"

const GITHUB_ORIGIN = "https://github.com"
export const GITHUB_HOST = "github.com"
const GITHUB_API_ORIGIN = githubIntegration.reference.surfaces.api.base_url
const GITHUB_BASE_URL_ENV = "CHECKFU_GITHUB_BASE_URL"
const GITHUB_API_BASE_URL_ENV = "CHECKFU_GITHUB_API_BASE_URL"
const GITHUB_TOKEN_ENV = "GH_TOKEN"
export const REPOSITORY_GH_TOKEN_PLACEHOLDER = "checkfu-repository-token"

export type { RepositoryMount } from "./WorkspaceShapes.ts"

export const githubBaseUrl = localDevBaseUrl(GITHUB_BASE_URL_ENV)
export const githubApiBaseUrl = localDevBaseUrl(GITHUB_API_BASE_URL_ENV)

export const REPOSITORY_TOKEN_MISSING =
	"The session has no token for this repository. Set one with sessions.resources.update, then send the next message. A fork or a subagent starts without the tokens of its source."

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

/** GitHub takes a release's files here, at the paths of its API. */
const GITHUB_UPLOADS_ORIGIN = "https://uploads.github.com"

/** A host with a final dot is the same host. */
const originOf = (url: URL): string => url.origin.replace(/\.$/u, "")

/** A GitHub address's path as GitHub may route it, or null for one it cannot be read from. */
const pathSegments = (url: URL): ReadonlyArray<string> | null => {
	try {
		const segments = decodeURIComponent(url.pathname)
			.toLowerCase()
			.split("/")
			.filter((segment) => segment !== "")
		return segments.some((segment) => segment === "." || segment === "..") ? null : segments
	} catch {
		return null
	}
}

/** The repositories that a path's name may mean: a wiki is part of its repository. */
const namesOf = (segment = ""): ReadonlyArray<string> => {
	const name = segment.replace(/\.git$/u, "")
	return [name, name.replace(/\.wiki$/u, "")]
}

/**
 * The mount a request names in any of the ways GitHub reads an address, or "unknown" when it names a
 * repository without its name. It only decides what is refused: a token goes by `repositoryOf`.
 */
const namedRepository = <M extends Mounted>(
	repositories: ReadonlyArray<M>,
	url: URL,
): M | "unknown" | undefined => {
	const origin = originOf(url)
	const web = origin === GITHUB_ORIGIN
	if (!web && origin !== GITHUB_API_ORIGIN && origin !== GITHUB_UPLOADS_ORIGIN) {
		return undefined
	}
	const segments = pathSegments(url)
	if (segments === null || (!web && segments[0] === "repositories")) {
		return "unknown"
	}
	const owners = web
		? [0]
		: segments[0] === "repos"
			? [1]
			: segments.flatMap((name, index) => (name === "repos" ? [index + 1] : []))
	return repositories.find((repository) => {
		const mounted = repositoryOf(repository.url)
		return owners.some((at) =>
			namesOf(segments[at + 1]).some((name) => `${segments[at]}/${name}` === mounted),
		)
	})
}

const isGitHubApiPath = (href: string, name: string): boolean => {
	const url = URL.parse(href)
	return (
		url !== null && originOf(url) === GITHUB_API_ORIGIN && pathSegments(url)?.join("/") === name
	)
}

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
	const endpoint = pathSegments(url)?.slice(2).join("/")
	if (originOf(url) !== GITHUB_ORIGIN) {
		return false
	}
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

/**
 * Verifies a GitHub GraphQL request body (single object or batched JSON array) with a real
 * GraphQL parser. Returns true strictly when every entry parses cleanly and contains only query
 * operations (rejecting mutations, subscriptions, SDL definitions, missing queries, and parse errors).
 */
export const isReadOnlyGraphqlBody = async (raw: Uint8Array): Promise<boolean> => {
	if (raw.byteLength === 0 || raw.byteLength > MAX_GRAPHQL_BODY_BYTES) {
		return false
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(new TextDecoder().decode(raw))
	} catch {
		return false
	}
	const entries = Array.isArray(parsed) ? parsed : [parsed]
	if (entries.length === 0) {
		return false
	}
	const { Kind, OperationTypeNode, parse } = await import("graphql/language")
	for (const entry of entries) {
		const rawQuery = graphqlQueryOf(entry)
		if (rawQuery === undefined) {
			return false
		}
		const query = rawQuery.trim()
		if (query.length === 0) {
			return false
		}
		try {
			const document = parse(query, { maxTokens: MAX_GRAPHQL_TOKENS })
			let operations = 0
			for (const definition of document.definitions) {
				if (definition.kind === Kind.OPERATION_DEFINITION) {
					if (definition.operation !== OperationTypeNode.QUERY) {
						return false
					}
					operations += 1
				} else if (definition.kind !== Kind.FRAGMENT_DEFINITION) {
					return false
				}
			}
			if (operations === 0) {
				return false
			}
		} catch {
			return false
		}
	}
	return true
}

export interface RepositoryCredentials {
	readonly repositories: () => ReadonlyArray<Mounted>
	readonly token: (resourceId: string) => string | undefined | { readonly locked: true }
	readonly baseUrl: string | null
	readonly apiBaseUrl?: string | null
	readonly fetch: (request: Request) => Promise<Response>
}

const mountedRepository = <M extends Mounted>(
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
		const named = namedRepository(repositories, new URL(request.url))
		if (
			request.method !== "GET" &&
			request.method !== "HEAD" &&
			!isGitRead(request) &&
			(named === "unknown"
				? repositories.some(({ access }) => access === "read_only")
				: named?.access === "read_only")
		) {
			return READ_ONLY_RESPONSE()
		}
		if (isGitHubApiPath(request.url, "graphql") && repositories.length > 0) {
			const hasToken = options.hasToken ?? (() => false)
			const resolved = singleTokenRepository(repositories, hasToken)
			const enforceReadOnly =
				resolved !== undefined
					? resolved.access === "read_only"
					: repositories.every((repository) => repository.access === "read_only")
			if (enforceReadOnly) {
				if (request.method !== "POST") {
					return request.method === "GET" || request.method === "HEAD"
						? options.fetch(request)
						: READ_ONLY_RESPONSE()
				}
				const body = await readRequestBodyBounded(request, MAX_GRAPHQL_BODY_BYTES)
				if (!body.ok) {
					return new Response("GraphQL request body exceeds the maximum allowed size.\n", {
						status: 413,
					})
				}
				if (!(await isReadOnlyGraphqlBody(body.bytes))) {
					return READ_ONLY_RESPONSE()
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
			isGitHubApiPath(request.url, "user") &&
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
		return isGitHubApiRequest(request.url)
			? forwarded
			: forwarded.then((response) => {
					const name = repositoryOf(repository.url) ?? repository.url
					if (response.status === 401) {
						return gitRefusal(
							token === undefined
								? `GitHub asks for a token for ${name}, and this session has none for it. The repository is private, its address is wrong, or this is a push. Set a token with sessions.resources.update and run the turn again.`
								: `GitHub refused the repository token for ${name} (401). Replace it with sessions.resources.update and run the turn again.`,
						)
					}
					return response.status === 404 && token !== undefined && isGitDiscovery(request.url)
						? gitRefusal(
								`GitHub shows no repository ${name} to the session's token. Replace it with a token that covers this repository with sessions.resources.update, or start a new session with the right address.`,
								404,
							)
						: response
				})
	}

/**
 * An answer whose text git prints. Git answers a 401 by asking for a username it has no terminal
 * to read, so a 401 reaches it as a 403.
 */
const gitRefusal = (message: string, status: 403 | 404 = 403) =>
	new Response(`${message}\n`, {
		status,
		headers: { "content-type": "text/plain; charset=utf-8" },
	})

/** GitHub's answer to a request with a vault's credential, where a refusal says which one it was. */
export const vaultCredentialAnswer = (
	binding: Pick<MachineCredentialBinding, "credential_id">,
	request: Request,
	response: Response,
): Response => {
	const url = new URL(request.url)
	const repository = url.origin === GITHUB_ORIGIN ? repositoryOf(url.href) : undefined
	return response.status === 401 && repository !== undefined
		? gitRefusal(
				`GitHub refused the credential ${binding.credential_id} for ${repository} (401). Replace its token in the vault and run the turn again.`,
			)
		: response
}

const isGitDiscovery = (href: string): boolean =>
	URL.parse(href)?.pathname.endsWith("/info/refs") === true

export type RepositoryCloneDepth = number | "full" | null

/** A resource's depth: omitted keeps the one-commit clone, 0 clones the whole history. */
export const cloneDepthOf = (depth: number | undefined): RepositoryCloneDepth | undefined =>
	depth === undefined ? undefined : depth === 0 ? "full" : depth

/** Written once, by the clone, and copied with it: a session's context, and its prompt cache, stay the same. */
const LACKS = ".git/checkfu-lacks"
const LACKS_SUBMODULES = "submodules"
const LACKS_LFS = "lfs"
const LACKS_FOLDER = "folder "
const readLacks = (dir: string) => `[ ! -f "${dir}/${LACKS}" ] || head -c 65536 "${dir}/${LACKS}"`

/** Clones a repository that is not there yet, and names on stdout what its checkout lacked then. */
export const CLONE = `set -e
url=$1 dir=$2 kind=$3 ref=$4 depth=$5 task=$6
shift 5
[ $# -eq 0 ] || shift
hold=
[ $# -eq 0 ] || hold=--no-checkout
if [ -e "$dir" ] || [ -L "$dir" ]; then
	if [ -e "$dir/.git" ] && [ ! -L "$dir" ]; then
		${readLacks("$dir")}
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
 if git -C "$next" show-ref --verify --quiet refs/heads/checkfu; then
  git -C "$next" branch -m checkfu checkfu-base
 fi
 git -C "$next" checkout -qb "$task"
 git -C "$next" config user.name "Checkfu"
 git -C "$next" config user.email "agent@checkfu.invalid"
fi
{
	[ ! -f "$next/.gitmodules" ] || echo ${LACKS_SUBMODULES}
	if [ -f "$next/.gitattributes" ] && grep -q filter=lfs "$next/.gitattributes" && ! command -v git-lfs >/dev/null 2>&1; then
		echo ${LACKS_LFS}
	fi
	for at in "$@"; do
		[ -d "$next/$at" ] || echo "${LACKS_FOLDER}$at"
	done
} > "$next/${LACKS}"
if [ "$(id -u)" -eq 0 ] && id -u agent >/dev/null 2>&1; then
	chown -hR agent:agent -- "$next"
fi
mv -- "$next" "$dir"
cat "$dir/${LACKS}"`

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

/** A saved checkout starts on the source task's branch. A retry keeps the new branch. */
export const reuseTaskCommand = (branch: string, sourceTask: string) =>
	[
		"sh",
		"-ec",
		`git show-ref --verify --quiet "refs/heads/$1" || git branch -m "checkfu/$2" "$1"
${readLacks(".")}`,
		"sh",
		branch,
		sourceTask,
	] as const

/** Export committed work as a binary-safe diff and a mailbox, also from a branch the agent made itself. */
export const codingArtifacts = (directory: string, outputs: string, branch: string) =>
	[
		"sh",
		"-ec",
		`cd "$1"
base=$(git rev-parse --verify refs/checkfu/base)
head=$(git rev-parse -q --verify HEAD || echo "$base")
task=$(git rev-parse -q --verify "refs/heads/$3" || echo "$base")
git merge-base --is-ancestor "$task" "$head" || head=$task
[ "$head" != "$base" ] || exit 0
git merge-base --is-ancestor "$base" "$head"
out=$(mktemp -d "$2/.task-XXXXXX")
trap 'rm -rf -- "$out"' EXIT
name=coding-$base-$head
git diff-tree -p -M --binary "$base" "$head" > "$out/$name.diff"
mv -f -- "$out/$name.diff" "$2/"
if [ -z "$(git rev-list --merges "$base..$head")" ]; then
 git format-patch --src-prefix=a/ --dst-prefix=b/ --stdout --binary "$base..$head" > "$out/$name.patch"
 mv -f -- "$out/$name.patch" "$2/"
fi`,
		"sh",
		directory,
		outputs,
		branch,
	] as const

const CLONE_SECONDS = 600

interface CloneMachine {
	readonly command: (
		argv: ReadonlyArray<string>,
		settings: { readonly cwd: string; readonly seconds: number; readonly internal: true },
		signal: AbortSignal | undefined,
	) => Promise<WorkspaceToolResult>
}

export const outputOf = ({ content }: WorkspaceToolResult): string =>
	content.map((part) => (part.type === "text" ? part.text : "")).join("")

const NO_SUCH_REF = /couldn't find remote ref|not our ref/u

const checkoutName = (checkout: NonNullable<RepositoryMount["checkout"]>): string =>
	checkout.type === "branch"
		? `branch "${checkout.name}"`
		: checkout.type === "commit"
			? `commit ${checkout.sha}`
			: `pull request #${checkout.number}`

export const cloneRepository = async (
	machine: CloneMachine,
	repository: RepositoryMount,
	signal: AbortSignal | undefined,
	options?: { readonly depth?: RepositoryCloneDepth | undefined },
): Promise<WorkspaceToolResult> => {
	const cloned = await machine.command(
		cloneCommand(repository, options),
		{ cwd: "/", seconds: CLONE_SECONDS, internal: true },
		signal,
	)
	return cloned.isError && repository.checkout !== null && NO_SUCH_REF.test(outputOf(cloned))
		? {
				content: [
					{
						type: "text",
						text: `The repository has no ${checkoutName(repository.checkout)}. A session keeps its checkout, so start a new session with another one. If it is created later, the next turn clones it.`,
					},
				],
				isError: true,
			}
		: cloned
}

/** What the agent is told of a clone's gaps. The repository's own text stays out of it. */
export const cloneNotes = (
	{ sparse_paths = [] }: Pick<RepositoryMount, "sparse_paths">,
	cloned: WorkspaceToolResult,
): ReadonlyArray<string> => {
	const lacks = new Set(outputOf(cloned).split("\n"))
	return [
		...(lacks.has(LACKS_SUBMODULES)
			? [
					"cloned without its submodules: git submodule update --init brings them, a private one only when its repository is mounted here too",
				]
			: []),
		...(lacks.has(LACKS_LFS)
			? [
					"its Git LFS files were cloned as pointers, without git-lfs: do not commit a new or changed one",
				]
			: []),
		...sparse_paths
			.filter((path) => lacks.has(`${LACKS_FOLDER}${path}`))
			.map((path) => `it had no folder ${path} when it was cloned`),
	]
}

const NOT_CLONED = "not cloned"

/** Keeps the clone a copied session has. Only a check that ran says that its token is missing. */
export const keepClone = async (
	machine: CloneMachine,
	{ mount_path }: Pick<RepositoryMount, "mount_path">,
	signal: AbortSignal | undefined,
): Promise<WorkspaceToolResult> => {
	const checked = await machine.command(
		[
			"sh",
			"-c",
			`if [ ! -e "$1/.git" ]; then echo "${NOT_CLONED}"; else ${readLacks("$1")}; fi`,
			"sh",
			mount_path,
		],
		{ cwd: "/", seconds: 30, internal: true },
		signal,
	)
	return !checked.isError && outputOf(checked) === NOT_CLONED
		? { content: [{ type: "text", text: REPOSITORY_TOKEN_MISSING }], isError: true }
		: checked
}
