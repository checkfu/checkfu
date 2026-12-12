import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { truncateText } from "../Protocol/TextBounds.ts"
import { toolParameters } from "./Tools.ts"
import type { WorkspaceTool, WorkspaceToolCall, WorkspaceToolResult } from "./Tools.ts"

export const WEB_FETCH_ALLOWED_HEADERS: ReadonlySet<string> = new Set([
	"accept",
	"accept-language",
	"if-none-match",
	"if-modified-since",
	"range",
	"user-agent",
])

export const WEB_FETCH_MAX_BYTES = 512 * 1024
export const WEB_FETCH_MAX_REDIRECTS = 5
export const WEB_SEARCH_DEFAULT_RESULTS = 5
export const WEB_SEARCH_MAX_RESULTS = 10
export const REMEMBER_MAX_CONTENT_BYTES = 64 * 1024

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const DOTTED_IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u
const IPV6_GROUP = /^[0-9a-f]{1,4}$/u
const WINDOWS_DRIVE = /^[a-z]:/iu
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: false })

const parseDottedIpv4 = (host: string): readonly [number, number, number, number] | null => {
	const match = DOTTED_IPV4.exec(host)
	if (match === null) {
		return null
	}
	const a = Number(match[1])
	const b = Number(match[2])
	const c = Number(match[3])
	const d = Number(match[4])
	if (a > 255 || b > 255 || c > 255 || d > 255) {
		return null
	}
	return [a, b, c, d]
}

const isBlockedIpv4 = ([a, b]: readonly [number, number, number, number]): boolean =>
	a === 0 ||
	a === 10 ||
	a === 127 ||
	(a === 100 && b >= 64 && b <= 127) ||
	(a === 169 && b === 254) ||
	(a === 172 && b >= 16 && b <= 31) ||
	(a === 192 && b === 168) ||
	a >= 224

const parseIpv6Half = (
	segment: string,
	allowEmbeddedIpv4: boolean,
): ReadonlyArray<number> | null => {
	if (segment.length === 0) {
		return []
	}
	const parts = segment.split(":")
	const words: Array<number> = []
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i] ?? ""
		if (allowEmbeddedIpv4 && i === parts.length - 1 && part.includes(".")) {
			const ipv4 = parseDottedIpv4(part)
			if (ipv4 === null) {
				return null
			}
			words.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3])
			continue
		}
		if (!IPV6_GROUP.test(part)) {
			return null
		}
		words.push(Number.parseInt(part, 16))
	}
	return words
}

const parseIpv6 = (host: string): ReadonlyArray<number> | null => {
	const halves = host.split("::")
	if (halves.length > 2) {
		return null
	}
	if (halves.length === 1) {
		const words = parseIpv6Half(halves[0] ?? "", true)
		return words !== null && words.length === 8 ? words : null
	}
	const left = parseIpv6Half(halves[0] ?? "", false)
	const right = parseIpv6Half(halves[1] ?? "", true)
	if (left === null || right === null) {
		return null
	}
	const missing = 8 - left.length - right.length
	if (missing < 1) {
		return null
	}
	return [...left, ...Array.from({ length: missing }, () => 0), ...right]
}

const isBlockedIpv6Words = (words: ReadonlyArray<number>): boolean => {
	const w0 = words[0] ?? 0
	const w1 = words[1] ?? 0
	const w2 = words[2] ?? 0
	const w3 = words[3] ?? 0
	const w4 = words[4] ?? 0
	const w5 = words[5] ?? 0
	// ::/96 covers ::, ::1, and deprecated IPv4-compatible addresses.
	if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
		return true
	}
	// ::ffff:0:0/96 (IPv4-mapped IPv6) and ::ffff:0:0:0/96 (IPv4-translated).
	if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xff_ff) {
		return true
	}
	if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xff_ff && w5 === 0) {
		return true
	}
	// fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast).
	if ((w0 & 0xfe_00) === 0xfc_00 || (w0 & 0xff_c0) === 0xfe_80 || (w0 & 0xff_00) === 0xff_00) {
		return true
	}
	return false
}

export const isBlockedFetchHost = (hostname: string): boolean => {
	const trimmed = hostname.trim()
	if (trimmed.length === 0 || trimmed.includes("%")) {
		return true
	}
	const unwrapped =
		trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed
	if (unwrapped.includes("[") || unwrapped.includes("]")) {
		return true
	}
	const host = unwrapped.toLowerCase().replace(/\.+$/u, "")
	if (host.length === 0) {
		return true
	}
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host === "metadata.azure.com"
	) {
		return true
	}
	if (host.includes(":")) {
		const words = parseIpv6(host)
		return words === null ? true : isBlockedIpv6Words(words)
	}
	const directIpv4 = parseDottedIpv4(host)
	if (directIpv4 !== null) {
		return isBlockedIpv4(directIpv4)
	}
	if (URL.canParse(`http://${host}/`)) {
		const normalized = new URL(`http://${host}/`).hostname.toLowerCase().replace(/\.+$/u, "")
		if (normalized.startsWith("[") && normalized.endsWith("]")) {
			const words = parseIpv6(normalized.slice(1, -1))
			return words === null ? true : isBlockedIpv6Words(words)
		}
		const normalizedIpv4 = parseDottedIpv4(normalized)
		if (normalizedIpv4 !== null) {
			return isBlockedIpv4(normalizedIpv4)
		}
	}
	return false
}

export interface WebFetchInput {
	readonly url: string
	readonly method?: "GET" | "HEAD"
	readonly headers?: Readonly<Record<string, string>>
}

export interface WebFetchOptions {
	readonly fetch?: typeof globalThis.fetch
	readonly signal?: AbortSignal
	readonly maxBytes?: number
	readonly maxRedirects?: number
}

export interface WebFetchResult {
	readonly ok: boolean
	readonly url: string
	readonly status?: number
	readonly contentType?: string
	readonly body: string
	readonly bytes: number
	readonly truncated: boolean
	readonly redirects: number
	readonly strippedHeaders: ReadonlyArray<string>
	readonly error?: string
}

interface SanitizedFetchHeaders {
	readonly allowed: Headers
	readonly stripped: ReadonlyArray<string>
}

const sanitizeFetchHeaders = (
	headers: Readonly<Record<string, string>> | undefined,
): SanitizedFetchHeaders => {
	const allowed = new Headers()
	const stripped: Array<string> = []
	if (headers === undefined) {
		return { allowed, stripped }
	}
	for (const [key, value] of Object.entries(headers)) {
		const lower = key.trim().toLowerCase()
		if (!WEB_FETCH_ALLOWED_HEADERS.has(lower)) {
			stripped.push(key)
			continue
		}
		const sanitizedValue = value.replaceAll(/[\r\n]+/gu, " ").trim()
		if (sanitizedValue.length > 0) {
			allowed.set(lower, sanitizedValue)
		}
	}
	return { allowed, stripped }
}

const validateFetchUrl = (
	rawUrl: string,
): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly error: string } => {
	if (!URL.canParse(rawUrl)) {
		return { ok: false, error: `Invalid URL: ${rawUrl}` }
	}
	const parsed = new URL(rawUrl)
	if (parsed.protocol !== "https:") {
		return { ok: false, error: `Only https URLs are permitted (got ${parsed.protocol}).` }
	}
	if (parsed.username.length > 0 || parsed.password.length > 0) {
		return { ok: false, error: "URLs with embedded credentials are not permitted." }
	}
	if (isBlockedFetchHost(parsed.hostname)) {
		return { ok: false, error: `Blocked host: ${parsed.hostname}` }
	}
	return { ok: true, url: parsed }
}

const readBoundedBody = async (
	response: Response,
	maxBytes: number,
): Promise<{ readonly body: string; readonly bytes: number; readonly truncated: boolean }> => {
	if (response.body === null) {
		const buf = new Uint8Array(await response.arrayBuffer())
		if (buf.byteLength <= maxBytes) {
			return { body: decoder.decode(buf), bytes: buf.byteLength, truncated: false }
		}
		const slice = buf.subarray(0, maxBytes)
		return {
			body: `${decoder.decode(slice)}\n...[truncated at ${maxBytes} bytes]`,
			bytes: maxBytes,
			truncated: true,
		}
	}
	const reader = response.body.getReader()
	const chunks: Array<Uint8Array> = []
	let total = 0
	let truncated = false
	try {
		while (true) {
			const step = await reader.read()
			if (step.done) {
				break
			}
			const chunk = step.value
			if (total + chunk.byteLength > maxBytes) {
				const remaining = maxBytes - total
				if (remaining > 0) {
					chunks.push(chunk.subarray(0, remaining))
					total += remaining
				}
				truncated = true
				await reader.cancel()
				break
			}
			chunks.push(chunk)
			total += chunk.byteLength
		}
	} finally {
		reader.releaseLock()
	}
	const merged = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		merged.set(chunk, offset)
		offset += chunk.byteLength
	}
	const decoded = decoder.decode(merged)
	return {
		body: truncated ? `${decoded}\n...[truncated at ${maxBytes} bytes]` : decoded,
		bytes: total,
		truncated,
	}
}

export const executeWebFetch = async (
	input: WebFetchInput,
	options?: WebFetchOptions,
): Promise<WebFetchResult> => {
	const method = input.method ?? "GET"
	if (method !== "GET" && method !== "HEAD") {
		return {
			ok: false,
			url: input.url,
			body: "",
			bytes: 0,
			truncated: false,
			redirects: 0,
			strippedHeaders: [],
			error: `Only GET and HEAD methods are permitted (got ${String(method)}).`,
		}
	}
	const { allowed, stripped } = sanitizeFetchHeaders(input.headers)
	const initial = validateFetchUrl(input.url)
	if (!initial.ok) {
		return {
			ok: false,
			url: input.url,
			body: "",
			bytes: 0,
			truncated: false,
			redirects: 0,
			strippedHeaders: stripped,
			error: initial.error,
		}
	}

	const fetchImpl = options?.fetch ?? globalThis.fetch
	const maxBytes = Math.max(
		0,
		Math.min(WEB_FETCH_MAX_BYTES, Math.trunc(options?.maxBytes ?? WEB_FETCH_MAX_BYTES)),
	)
	const maxRedirects = Math.max(
		0,
		Math.min(WEB_FETCH_MAX_REDIRECTS, Math.trunc(options?.maxRedirects ?? WEB_FETCH_MAX_REDIRECTS)),
	)

	let currentUrl = initial.url
	let redirects = 0
	try {
		while (true) {
			const response = await fetchImpl(currentUrl.toString(), {
				method,
				headers: allowed,
				redirect: "manual",
				...(options?.signal === undefined ? {} : { signal: options.signal }),
			})
			const location = response.headers.get("location")
			if (REDIRECT_STATUSES.has(response.status) && location !== null) {
				await response.body?.cancel()
				if (redirects >= maxRedirects) {
					return {
						ok: false,
						url: currentUrl.toString(),
						status: response.status,
						body: "",
						bytes: 0,
						truncated: false,
						redirects,
						strippedHeaders: stripped,
						error: `Too many redirects (max ${maxRedirects}).`,
					}
				}
				if (!URL.canParse(location, currentUrl)) {
					return {
						ok: false,
						url: currentUrl.toString(),
						status: response.status,
						body: "",
						bytes: 0,
						truncated: false,
						redirects,
						strippedHeaders: stripped,
						error: `Invalid redirect location: ${location}`,
					}
				}
				const nextUrl = new URL(location, currentUrl)
				const checked = validateFetchUrl(nextUrl.toString())
				if (!checked.ok) {
					return {
						ok: false,
						url: nextUrl.toString(),
						status: response.status,
						body: "",
						bytes: 0,
						truncated: false,
						redirects,
						strippedHeaders: stripped,
						error: `Blocked redirect target: ${checked.error}`,
					}
				}
				currentUrl = checked.url
				redirects += 1
				continue
			}

			const contentType = response.headers.get("content-type") ?? undefined
			if (method === "HEAD") {
				await response.body?.cancel()
				return {
					ok: true,
					url: currentUrl.toString(),
					status: response.status,
					...(contentType === undefined ? {} : { contentType }),
					body: "",
					bytes: 0,
					truncated: false,
					redirects,
					strippedHeaders: stripped,
				}
			}
			const { body, bytes, truncated } = await readBoundedBody(response, maxBytes)
			return {
				ok: true,
				url: currentUrl.toString(),
				status: response.status,
				...(contentType === undefined ? {} : { contentType }),
				body,
				bytes,
				truncated,
				redirects,
				strippedHeaders: stripped,
			}
		}
	} catch (error) {
		return {
			ok: false,
			url: currentUrl.toString(),
			body: "",
			bytes: 0,
			truncated: false,
			redirects,
			strippedHeaders: stripped,
			error: error instanceof Error ? error.message : String(error),
		}
	}
}

export interface WebSearchInput {
	readonly query: string
	readonly max_results?: number
}

export interface WebSearchHit {
	readonly title: string
	readonly url: string
	readonly snippet: string
}

export interface WebSearchProvider {
	readonly search: (
		query: string,
		options: { readonly maxResults: number; readonly signal?: AbortSignal },
	) => Promise<ReadonlyArray<WebSearchHit>>
}

export interface WebSearchResult {
	readonly ok: boolean
	readonly query: string
	readonly results: ReadonlyArray<WebSearchHit>
	readonly error?: string
}

const MAX_SEARCH_TITLE_CHARS = 300
const MAX_SEARCH_URL_CHARS = 2048
const MAX_SEARCH_SNIPPET_CHARS = 1000

const clampSearchMaxResults = (value: number | undefined): number => {
	if (value === undefined || !Number.isFinite(value)) {
		return WEB_SEARCH_DEFAULT_RESULTS
	}
	return Math.max(1, Math.min(WEB_SEARCH_MAX_RESULTS, Math.trunc(value)))
}

export const executeWebSearch = async (
	input: WebSearchInput,
	searchProvider: WebSearchProvider | undefined,
	options?: { readonly signal?: AbortSignal },
): Promise<WebSearchResult> => {
	const query = input.query.trim()
	if (query.length === 0) {
		return { ok: false, query, results: [], error: "Search query must not be empty." }
	}
	if (searchProvider === undefined) {
		return {
			ok: false,
			query,
			results: [],
			error: "Web search is unavailable because no search provider is configured.",
		}
	}
	const maxResults = clampSearchMaxResults(input.max_results)
	try {
		const rawHits = await searchProvider.search(query, {
			maxResults,
			...(options?.signal === undefined ? {} : { signal: options.signal }),
		})
		const results = rawHits.slice(0, maxResults).map((hit) => ({
			title: truncateText(hit.title, MAX_SEARCH_TITLE_CHARS),
			url: truncateText(hit.url, MAX_SEARCH_URL_CHARS),
			snippet: truncateText(hit.snippet, MAX_SEARCH_SNIPPET_CHARS),
		}))
		return { ok: true, query, results }
	} catch (error) {
		return {
			ok: false,
			query,
			results: [],
			error: error instanceof Error ? error.message : String(error),
		}
	}
}

export type RememberMode = "write" | "append"

export interface RememberInput {
	readonly path: string
	readonly content: string
	readonly mode?: RememberMode
}

export interface MemoryWriter {
	readonly write: (
		path: string,
		content: string,
		options: { readonly mode: RememberMode; readonly signal?: AbortSignal },
	) => Promise<{ readonly bytesWritten: number }>
}

export interface RememberResult {
	readonly ok: boolean
	readonly path: string
	readonly mode: RememberMode
	readonly bytesWritten: number
	readonly error?: string
}

export const normalizeMemoryPath = (
	rawPath: string,
):
	| { readonly ok: true; readonly path: string }
	| { readonly ok: false; readonly error: string } => {
	if (rawPath.includes("\0")) {
		return { ok: false, error: "Memory path must not contain NUL bytes." }
	}
	const trimmed = rawPath.trim()
	if (trimmed.length === 0) {
		return { ok: false, error: "Memory path must not be empty." }
	}
	if (trimmed.startsWith("/") || trimmed.startsWith("\\") || WINDOWS_DRIVE.test(trimmed)) {
		return { ok: false, error: "Memory path must be a relative path." }
	}
	if (trimmed.endsWith("/") || trimmed.endsWith("\\")) {
		return { ok: false, error: "Memory path must point to a file, not a directory." }
	}
	const normalizedSegments: Array<string> = []
	for (const segment of trimmed.split(/[\\/]+/u)) {
		if (segment.length === 0 || segment === ".") {
			continue
		}
		if (segment === "..") {
			return { ok: false, error: "Memory path must not traverse parent directories ('..')." }
		}
		for (let i = 0; i < segment.length; i++) {
			if (segment.charCodeAt(i) < 0x20) {
				return { ok: false, error: "Memory path must not contain control characters." }
			}
		}
		normalizedSegments.push(segment)
	}
	if (normalizedSegments.length === 0) {
		return { ok: false, error: "Memory path must contain at least one path segment." }
	}
	return { ok: true, path: normalizedSegments.join("/") }
}

export const executeRemember = async (
	input: RememberInput,
	memoryWriter: MemoryWriter | undefined,
	options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
): Promise<RememberResult> => {
	const mode: RememberMode = input.mode ?? "write"
	if (mode !== "write" && mode !== "append") {
		return {
			ok: false,
			path: input.path,
			mode: "write",
			bytesWritten: 0,
			error: `Invalid remember mode: ${String(mode)}. Expected "write" or "append".`,
		}
	}
	const normalized = normalizeMemoryPath(input.path)
	if (!normalized.ok) {
		return {
			ok: false,
			path: input.path,
			mode,
			bytesWritten: 0,
			error: normalized.error,
		}
	}
	const maxBytes = Math.max(
		1,
		Math.min(
			REMEMBER_MAX_CONTENT_BYTES,
			Math.trunc(options?.maxBytes ?? REMEMBER_MAX_CONTENT_BYTES),
		),
	)
	const contentBytes = encoder.encode(input.content).byteLength
	if (contentBytes > maxBytes) {
		return {
			ok: false,
			path: normalized.path,
			mode,
			bytesWritten: 0,
			error: `Memory content exceeds maximum size (${contentBytes} > ${maxBytes} bytes).`,
		}
	}
	if (memoryWriter === undefined) {
		return {
			ok: false,
			path: normalized.path,
			mode,
			bytesWritten: 0,
			error: "Memory store is unavailable because no memory writer is configured.",
		}
	}
	try {
		const written = await memoryWriter.write(normalized.path, input.content, {
			mode,
			...(options?.signal === undefined ? {} : { signal: options.signal }),
		})
		return {
			ok: true,
			path: normalized.path,
			mode,
			bytesWritten: written.bytesWritten,
		}
	} catch (error) {
		return {
			ok: false,
			path: normalized.path,
			mode,
			bytesWritten: 0,
			error: error instanceof Error ? error.message : String(error),
		}
	}
}

const WebFetchArguments = Schema.Struct({
	url: Schema.String.check(Schema.isMinLength(1)),
	method: Schema.optionalKey(Schema.Literals(["GET", "HEAD"])),
	headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})

const WebSearchArguments = Schema.Struct({
	query: Schema.String.check(Schema.isMinLength(1)),
	max_results: Schema.optionalKey(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(1),
			Schema.isLessThanOrEqualTo(WEB_SEARCH_MAX_RESULTS),
		),
	),
})

const RememberArguments = Schema.Struct({
	path: Schema.String.check(Schema.isMinLength(1)),
	content: Schema.String,
	mode: Schema.optionalKey(Schema.Literals(["write", "append"])),
})

const decodeWebFetchArguments = Schema.decodeUnknownOption(WebFetchArguments)
const decodeWebSearchArguments = Schema.decodeUnknownOption(WebSearchArguments)
const decodeRememberArguments = Schema.decodeUnknownOption(RememberArguments)

export const WEB_FETCH_TOOL: WorkspaceTool = {
	name: "web_fetch",
	description:
		"Fetch a public HTTPS URL using GET or HEAD. Private/internal hosts and non-allowlisted headers are blocked, and responses are capped at 512 KiB.",
	parameters: toolParameters(WebFetchArguments),
	parallel: true,
}

export const WEB_SEARCH_TOOL: WorkspaceTool = {
	name: "web_search",
	description:
		"Search the public web and return up to 10 structured results with title, url, and snippet.",
	parameters: toolParameters(WebSearchArguments),
	parallel: true,
}

export const REMEMBER_TOOL: WorkspaceTool = {
	name: "remember",
	description:
		"Write or append durable notes to a relative file path in the session's mounted memory store.",
	parameters: toolParameters(RememberArguments),
}

export interface BotWorkspaceToolsDeps {
	readonly fetch?: typeof globalThis.fetch
	readonly searchProvider?: WebSearchProvider
	readonly memoryWriter?: MemoryWriter
	readonly enableWebFetch?: boolean
	readonly enableWebSearch?: boolean
	readonly enableRemember?: boolean
}

export const makeBotWorkspaceTools = (
	deps: BotWorkspaceToolsDeps = {},
): ReadonlyArray<WorkspaceTool> => {
	const tools: Array<WorkspaceTool> = []
	if (deps.enableWebFetch !== false) {
		tools.push(WEB_FETCH_TOOL)
	}
	if (deps.enableWebSearch !== false) {
		tools.push(WEB_SEARCH_TOOL)
	}
	if (deps.enableRemember !== false) {
		tools.push(REMEMBER_TOOL)
	}
	return tools
}

const toolError = (message: string): WorkspaceToolResult => ({
	content: [{ type: "text", text: message }],
	isError: true,
})

const toolText = (text: string): WorkspaceToolResult => ({
	content: [{ type: "text", text }],
	isError: false,
})

export const runBotWorkspaceTool = async (
	call: WorkspaceToolCall,
	deps: BotWorkspaceToolsDeps = {},
	signal?: AbortSignal,
): Promise<WorkspaceToolResult | undefined> => {
	if (call.name === "web_fetch") {
		const decoded = decodeWebFetchArguments(call.arguments)
		if (Option.isNone(decoded)) {
			return toolError("Invalid web_fetch arguments.")
		}
		const result = await executeWebFetch(decoded.value, {
			...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
			...(signal === undefined ? {} : { signal }),
		})
		return result.ok
			? toolText(
					JSON.stringify({
						url: result.url,
						status: result.status,
						contentType: result.contentType,
						truncated: result.truncated,
						body: result.body,
					}),
				)
			: toolError(result.error ?? "web_fetch failed.")
	}
	if (call.name === "web_search") {
		const decoded = decodeWebSearchArguments(call.arguments)
		if (Option.isNone(decoded)) {
			return toolError("Invalid web_search arguments.")
		}
		const result = await executeWebSearch(
			decoded.value,
			deps.searchProvider,
			signal === undefined ? undefined : { signal },
		)
		return result.ok
			? toolText(JSON.stringify({ query: result.query, results: result.results }))
			: toolError(result.error ?? "web_search failed.")
	}
	if (call.name === "remember") {
		const decoded = decodeRememberArguments(call.arguments)
		if (Option.isNone(decoded)) {
			return toolError("Invalid remember arguments.")
		}
		const result = await executeRemember(
			decoded.value,
			deps.memoryWriter,
			signal === undefined ? undefined : { signal },
		)
		return result.ok
			? toolText(
					JSON.stringify({
						path: result.path,
						mode: result.mode,
						bytesWritten: result.bytesWritten,
					}),
				)
			: toolError(result.error ?? "remember failed.")
	}
	return undefined
}
