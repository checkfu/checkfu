import * as Base64 from "effect/encoding/Base64"
import * as Schema from "effect/Schema"
import * as Option from "effect/Option"
import type { Ai, BrowserRunScreenshotOptions } from "@cloudflare/workers-types"
import { defineExtension } from "@earendil-works/pi-durable"
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable"
import { obj, str } from "@earendil-works/pi-schema"
import { hasPublicHost } from "@checkfu/sdk/WebhookUrl"
import type { EnvironmentNetworking } from "../Protocol/ProtocolSchemas.ts"

/** The session extension for web tools. */
const WEB_EXTENSION = "checkfu.web"

const WEB_FETCH_TOOL = "web_fetch"
const screenshotError = (text: string) => ({
	isError: true,
	output: [{ type: "text" as const, text }],
})
const SCREENSHOT = "web_screenshot"
const screenshotDescription =
	"Capture a static HTML page as PNG without scripts or external assets."
const parseSearch = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			items: Schema.Array(
				Schema.Struct({
					title: Schema.String,
					url: Schema.String,
					description: Schema.optionalKey(Schema.String),
				}),
			),
		}),
	),
)
const WEB_SEARCH_TOOL = "web_search"
const WEB_EXTRACT_TOOL = "web_extract"
const WEB_EXTRACT_DESCRIPTION =
	"Read the main content of a web page as Markdown: its article or main section, without the navigation, header, footer, sidebars, forms and scripts. Use web_fetch for the whole page."

// Never content, wherever they are.
const NEVER_CONTENT = ["script", "style", "noscript", "template", "iframe", "svg"]
// Around the content inside a page's main part too.
const BESIDE_CONTENT = ["nav", "aside", "form"]
// Around the content when the page marks no main part; inside an article a header holds its headline.
const PAGE_FRAME = ["header", "footer"]
const FRAME_ROLES =
	/<([a-z][a-z0-9]*)\b[^>]*\brole\s*=\s*["']?(?:navigation|banner|contentinfo|complementary|search)\b[^>]*>[\s\S]*?<\/\1\s*>/giu

const withoutTags = (html: string, tags: ReadonlyArray<string>): string =>
	tags.reduce(
		(rest, tag) =>
			rest.replaceAll(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "giu"), ""),
		html,
	)

/** From the first opening of `tag` to its last closing, or undefined when the page has none. */
const spanOf = (html: string, tag: string): string | undefined => {
	const start = html.search(new RegExp(`<${tag}[\\s>]`, "iu"))
	const end = html.toLowerCase().lastIndexOf(`</${tag}>`)
	return start === -1 || end <= start ? undefined : html.slice(start, end + tag.length + 3)
}

/**
 * The main content of an HTML page: its `<main>`, else its `<article>`, else its `<body>` without the page's header
 * and footer; then without navigation, sidebars and forms. A string pass, not a parser: it runs wherever the tool
 * does, and the Markdown conversion that follows tolerates what it leaves.
 */
export const mainContentHtml = (html: string): string => {
	const clean = withoutTags(html.replaceAll(/<!--[\s\S]*?-->/gu, ""), NEVER_CONTENT)
	const marked = spanOf(clean, "main") ?? spanOf(clean, "article")
	const body =
		marked === undefined
			? withoutTags(spanOf(clean, "body") ?? `<body>${clean}</body>`, PAGE_FRAME)
			: `<body>${marked}</body>`
	const title = /<title\b[^>]*>[\s\S]*?<\/title\s*>/iu.exec(html)?.[0] ?? ""
	return `<html><head>${title}</head>${withoutTags(body, BESIDE_CONTENT).replaceAll(FRAME_ROLES, "")}</html>`
}

/** The Workers AI binding the web tools run through, and the AI Gateway searches are billed to. */
export interface PiWebBindings {
	readonly ai?: Ai | undefined
	readonly gateway?: string
	readonly screenshot?: (input: BrowserRunScreenshotOptions) => Promise<Response>
	readonly savedSearch?: (
		session: string,
		query: string,
		limit: number,
		signal?: AbortSignal,
	) => Promise<Response | undefined>
}

/**
 * Whether the session's environment lets `web_fetch` reach `host` (as `URL.host` gives it). No
 * networking means unrestricted. Private and local addresses are refused separately, always.
 */
export const webHostAllowed = (
	networking: EnvironmentNetworking | undefined,
	host: string,
): boolean =>
	networking === undefined ||
	networking.type === "unrestricted" ||
	networking.allowed_hosts.some((allowed) => allowed.toLowerCase() === host.toLowerCase())

/** Search sends the model's query out of the session, so it needs unrestricted networking. */
export const webSearchAllowed = (networking: EnvironmentNetworking | undefined): boolean =>
	networking === undefined || networking.type === "unrestricted"

const hostOf = (url: string): string | undefined => {
	try {
		return new URL(url).host
	} catch {
		return undefined
	}
}

/** Reads a body up to `limit` bytes; past it, `rest` holds the unread stream. */
const readUpTo = async (
	body: ReadableStream<Uint8Array>,
	limit: number,
): Promise<{
	readonly bytes: Uint8Array
	readonly rest?: ReadableStreamDefaultReader<Uint8Array>
}> => {
	const reader = body.getReader()
	const chunks: Array<Uint8Array> = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) {
			break
		}
		chunks.push(value)
		size += value.byteLength
		if (size > limit) {
			return { bytes: concatenated(chunks, size), rest: reader }
		}
	}
	return { bytes: concatenated(chunks, size) }
}

const concatenated = (chunks: ReadonlyArray<Uint8Array>, size: number): Uint8Array => {
	const bytes = new Uint8Array(size)
	let at = 0
	for (const chunk of chunks) {
		bytes.set(chunk, at)
		at += chunk.byteLength
	}
	return bytes
}

const META_CHARSET = /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/iu

/** A page's text in the charset its Content-Type names, else the one a meta tag at its start names, else UTF-8. */
const decodedHtml = (bytes: Uint8Array, contentTypeParameters: ReadonlyArray<string>): string => {
	const named = contentTypeParameters
		.map((parameter) => parameter.split("="))
		.find(([name]) => name?.trim().toLowerCase() === "charset")?.[1]
	const charset =
		named?.trim().replaceAll('"', "") ??
		META_CHARSET.exec(new TextDecoder("latin1").decode(bytes.subarray(0, 1024)))?.[1]
	try {
		return new TextDecoder(charset).decode(bytes)
	} catch {
		return new TextDecoder().decode(bytes)
	}
}

const joined = (
	head: Uint8Array,
	rest: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> =>
	new ReadableStream<Uint8Array>({
		start: (controller) => controller.enqueue(head),
		pull: async (controller) => {
			const { done, value } = await rest.read()
			if (done) {
				controller.close()
				return
			}
			controller.enqueue(value)
		},
		cancel: (reason) => rest.cancel(reason),
	})

/**
 * Builds the web tools over the bindings. Each reads the turn's networking on
 * every call, and the two fetches check every hop of a redirect chain against it.
 */
export const loadWebTools = async (
	bindings: PiWebBindings,
	networking: () => EnvironmentNetworking | undefined,
	sessionId = "",
): Promise<ReadonlyArray<ToolRegistration>> => {
	const {
		DEFAULT_WEB_FETCH_MAX_BYTES,
		WebFetchError,
		createDirectWebFetch,
		webFetchTool,
		createAIWebSearch,
		WebSearchError,
		webSearchTool,
	} = await import("./WebRuntime.ts")
	const searcher =
		bindings.ai &&
		createAIWebSearch({
			binding: bindings.ai,
			...(bindings.gateway === undefined ? {} : { gateway: bindings.gateway }),
		})
	const invalidResults = (status: number) =>
		new WebSearchError("Invalid search response.", {
			status,
			code: "web_search_unavailable",
			retryable: false,
		})
	const searchSource = {
		...searcher,
		search: async (...args: Parameters<NonNullable<typeof searcher>["search"]>) => {
			if (!webSearchAllowed(networking())) {
				throw new WebSearchError(
					"The session's environment has limited networking, so web_search is off. It needs unrestricted networking.",
					{ status: 403, code: "web_search_unauthorized" },
				)
			}
			const [{ query, limit = 5 }, call] = args
			if (!query.trim() || query.trim().length > 1024) {
				throw new WebSearchError("Expected a query of 1 to 1024 characters.", {
					status: 400,
					code: "invalid_web_search_input",
				})
			}
			if (bindings.savedSearch) {
				const response = await bindings
					.savedSearch(sessionId, query, limit, call?.signal)
					.catch(() => undefined)
				call?.signal?.throwIfAborted()
				if (response?.ok) {
					const read = response.body && (await readUpTo(response.body, 256 * 1024))
					if (read?.rest) {
						await read.rest.cancel()
					}
					const decoded =
						read && !read.rest ? parseSearch(new TextDecoder().decode(read.bytes)) : Option.none()
					if (Option.isNone(decoded)) {
						throw invalidResults(response.status)
					}
					return {
						items: decoded.value.items.slice(0, limit),
						metadata: { query, requestId: "", latencyMs: 0 },
					}
				}
				await response?.body?.cancel()
			}
			if (!searcher) {
				throw new WebSearchError("No search provider available.", {
					status: 503,
					code: "web_search_unavailable",
					retryable: false,
				})
			}
			try {
				return await searcher.search(...args)
			} catch (error) {
				if (error instanceof WebSearchError && error.status >= 200 && error.status < 300) {
					throw invalidResults(error.status)
				}
				throw error
			}
		},
	}
	const searchTool = webSearchTool({ source: searchSource })
	if (!bindings.ai) {
		return withoutAi(searchTool)
	}
	const refused = (url: string, host: string) =>
		new WebFetchError(
			`The session's environment does not let web_fetch reach ${host}: add it to its networking's allowed_hosts.`,
			{ status: 403, code: "web_fetch_disallowed_url", url },
		)
	// The source calls this once per hop, so a redirect to a host outside allowed_hosts fails.
	const guardedFetch: typeof fetch = async (input, init) => {
		const url = typeof input === "string" ? input : "href" in input ? input.href : input.url
		const host = hostOf(url) ?? url
		if (!webHostAllowed(networking(), host)) {
			throw refused(url, host)
		}
		if (!hasPublicHost(url)) {
			throw new WebFetchError(`The host ${host} is a private or local address.`, {
				status: 403,
				code: "web_fetch_disallowed_url",
				url,
			})
		}
		return fetch(input, init)
	}
	const direct = createDirectWebFetch({ binding: bindings.ai, fetch: guardedFetch })
	// A body larger than a fetch may read goes on unchanged, so the fetch refuses it as it would any page.
	const mainContentResponse = async (response: Response): Promise<Response> => {
		const [type, ...parameters] = (response.headers.get("content-type") ?? "").split(";")
		if (!response.ok || type?.trim().toLowerCase() !== "text/html" || response.body === null) {
			return response
		}
		const { status, statusText } = response
		const read = await readUpTo(response.body, DEFAULT_WEB_FETCH_MAX_BYTES)
		if (read.rest !== undefined) {
			const body = joined(read.bytes, read.rest)
			return new Response(body, { status, statusText, headers: response.headers })
		}
		// The cut page goes on as UTF-8, whatever charset it came in.
		const headers = new Headers(response.headers)
		headers.set("content-type", "text/html; charset=utf-8")
		const html = mainContentHtml(decodedHtml(read.bytes, parameters))
		return new Response(html, { status, statusText, headers })
	}
	// The same fetch, with each HTML page cut to its main content before Workers AI converts it.
	const extracting = createDirectWebFetch({
		binding: bindings.ai,
		fetch: async (input, init) => mainContentResponse(await guardedFetch(input, init)),
	})
	return [
		webFetchTool({ source: direct }),
		{
			...webFetchTool({ source: extracting }),
			name: WEB_EXTRACT_TOOL,
			description: WEB_EXTRACT_DESCRIPTION,
		},
		searchTool,
		{
			name: SCREENSHOT,
			description: screenshotDescription,
			parameters: obj({ url: str() }),
			callers: ["model"],
			replay: "safe",
			execute: async ({ url }: { readonly url: string }, _api, context) => {
				if (!bindings.screenshot) {
					return screenshotError("No screenshot service is configured.")
				}
				try {
					const page = await direct.fetch(
						{ url, format: "raw" },
						{
							signal: AbortSignal.any([
								AbortSignal.timeout(30_000),
								...(context.abortSignal ? [context.abortSignal] : []),
							]),
						},
					)
					if (page.contentType !== "text/html" || page.status < 200 || page.status >= 300) {
						return screenshotError("Expected a successful HTML page.")
					}
					const response = await bindings.screenshot({
						html: `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'">${page.content}`,
						setJavaScriptEnabled: false,
						rejectRequestPattern: ["/.*/"],
						viewport: { width: 960, height: 640 },
						screenshotOptions: { type: "png" },
					})
					if (response.ok && response.body) {
						const { bytes, rest } = await readUpTo(response.body, 1024 * 1024)
						if (rest) {
							await rest.cancel()
						} else if ([137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b)) {
							return {
								output: [
									{ type: "image" as const, mimeType: "image/png", data: Base64.encode(bytes) },
								],
							}
						}
					}
					return screenshotError("The screenshot service did not return a PNG under 1 MiB.")
				} catch {
					return screenshotError("Cannot capture that page. Check the URL and allowed_hosts.")
				}
			},
		},
	]
}

// It takes any arguments, so a call shaped for the real tool gets this message rather than a validation error.
const unavailable = (name: string, description: string): ToolRegistration => ({
	name,
	description,
	parameters: obj({}, { open: true }),
	callers: ["model"],
	replay: "safe",
	execute: async () => ({
		output: [
			{
				type: "text",
				text: `This deployment has no Workers AI binding, so ${name} is not available. Tell the user.`,
			},
		],
		isError: true,
	}),
})

const withoutAi = (search = unavailable(WEB_SEARCH_TOOL, "Search the web.")) => [
	unavailable(WEB_FETCH_TOOL, "Read a web page."),
	unavailable(WEB_EXTRACT_TOOL, "Read the main content of a web page."),
	search,
	unavailable(SCREENSHOT, screenshotDescription),
]

/**
 * The web tools, less any name one of the agent's custom tools already uses. Without bindings
 * (`tools` undefined) they say they are unavailable instead of vanishing. Each turn removes them
 * unless the agent's toolset turns them on.
 */
export const webExtension = (
	tools: ReadonlyArray<ToolRegistration> | undefined,
	claimed: ReadonlyArray<string>,
): Extension =>
	defineExtension({
		name: WEB_EXTENSION,
		tools: (tools ?? withoutAi()).filter((tool) => !claimed.includes(tool.name)),
	})
