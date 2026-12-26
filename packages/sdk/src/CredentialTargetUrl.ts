export const MAX_CREDENTIAL_TARGETS = 8
export const MAX_CREDENTIAL_TARGET_LENGTH = 2048
export const MAX_SEND_TEMPLATE_LENGTH = 512
export const TOKEN_PLACEHOLDER = "{token}"

export const BEARER_SEND = {
	type: "header",
	name: "Authorization",
	value: `Bearer ${TOKEN_PLACEHOLDER}`,
} as const

export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u

export const REFUSED_HEADERS = new Set([
	"accept",
	"content-type",
	"host",
	"content-length",
	"cookie",
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
])

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

export const parsedUrl = (input: string, loopback: boolean): URL | undefined => {
	if (!URL.canParse(input)) {
		return undefined
	}
	const url = new URL(input)
	const scheme =
		url.protocol === "https:" ||
		(loopback && url.protocol === "http:" && LOOPBACK.has(url.hostname))
	return scheme && url.username === "" && url.password === "" ? url : undefined
}

const withoutTrailingSlash = (pathname: string): string =>
	pathname.length > 1 && pathname.endsWith("/") ? pathname.replace(/\/+$/u, "") || "/" : pathname

export const canonicalCredentialTarget = (input: string): string => {
	const url = new URL(input)
	url.hash = ""
	url.search = ""
	url.pathname = withoutTrailingSlash(url.pathname)
	return url.href
}

export const credentialHostTarget = (host: string): string => `https://${host}/`

/** The host an input names, lowercased; the HTTPS port, :443, is the bare host. */
export const credentialHost = (input: string): string | undefined => {
	const url = input.includes("*") ? undefined : parsedUrl(credentialHostTarget(input), false)
	const written = input.toLowerCase()
	return url !== undefined &&
		(url.host === written || `${url.host}:443` === written) &&
		url.pathname === "/"
		? url.host
		: undefined
}

export const ENCODED_SEPARATOR = /%(?:2f|5c)/iu
const PATH_PARAMETER = /;|%3b/iu

export const matchesTarget = (url: string, target: string): boolean => {
	const request = parsedUrl(url, true)
	const allowed = parsedUrl(target, true)
	if (
		request === undefined ||
		allowed === undefined ||
		request.protocol !== allowed.protocol ||
		request.host !== allowed.host
	) {
		return false
	}
	const prefix = withoutTrailingSlash(allowed.pathname)
	if (prefix === "/") {
		return true
	}
	if (ENCODED_SEPARATOR.test(request.pathname) || PATH_PARAMETER.test(request.pathname)) {
		return false
	}
	return request.pathname === prefix || request.pathname.startsWith(`${prefix}/`)
}

export const matchesAnyTarget = (url: string, targets: ReadonlyArray<string>): boolean =>
	targets.some((target) => matchesTarget(url, target))

export type TargetMatch = "exact" | "prefix"

const hrefOf = (input: string): string | undefined => {
	if (!URL.canParse(input)) {
		return undefined
	}
	const url = new URL(input)
	url.hash = ""
	return url.href
}

export const matchesBinding = (
	binding: { readonly match: TargetMatch; readonly targets: ReadonlyArray<string> },
	url: string,
): boolean => {
	if (binding.match === "prefix") {
		return matchesAnyTarget(url, binding.targets)
	}
	const href = hrefOf(url)
	return href !== undefined && binding.targets.some((target) => hrefOf(target) === href)
}

/** GitHub serves a repository at its name and at its name with .git, and lets no name end in .git. */
const withoutGitEnding = (input: string): string => {
	const url = parsedUrl(input, false)
	if (url?.host !== "github.com") {
		return input
	}
	url.pathname = url.pathname.replace(/^(\/[^/]+\/[^/%]*[\w-])\.git(?=\/|$)/u, "$1")
	return url.href
}

/** Whether a binding covers a URL, or the same GitHub repository's other address. */
export const matchesRepositoryBinding: typeof matchesBinding = (binding, url) =>
	matchesBinding(binding, url) ||
	(binding.match === "prefix" &&
		matchesAnyTarget(withoutGitEnding(url), binding.targets.map(withoutGitEnding)))
