import type { Ai } from "@cloudflare/workers-types"
import { defineExtension } from "@earendil-works/pi-durable"
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable"
import { obj } from "@earendil-works/pi-schema"
import type { EnvironmentNetworking } from "../Protocol/ProtocolSchemas.ts"

/** The name of the Pi extension that installs `web_fetch`, `web_extract` and `web_search`. */
export const WEB_EXTENSION = "checkfu.web"

const WEB_FETCH_TOOL = "web_fetch"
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
	readonly ai: Ai
	readonly gateway?: string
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
 * Builds `web_fetch`, `web_extract` and `web_search` over the bindings. Each reads the turn's networking on
 * every call, and the two fetches check every hop of a redirect chain against it.
 */
export const loadWebTools = async (
	bindings: PiWebBindings,
	networking: () => EnvironmentNetworking | undefined,
): Promise<ReadonlyArray<ToolRegistration>> => {
	const [
		{ DEFAULT_WEB_FETCH_MAX_BYTES, WebFetchError, createDirectWebFetch },
		{ webFetchTool },
		search,
		{ webSearchTool },
	] = await Promise.all([
		import("agents/webfetch"),
		import("agents/webfetch/pi"),
		import("agents/websearch"),
		import("agents/websearch/pi"),
	])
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
		return fetch(input, init)
	}
	const direct = createDirectWebFetch({ binding: bindings.ai, fetch: guardedFetch })
	// A body larger than a fetch may read goes on unchanged, so the fetch refuses it as it would any page.
	const mainContentResponse = async (response: Response): Promise<Response> => {
		const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()
		if (!response.ok || type !== "text/html" || response.body === null) {
			return response
		}
		const read = await readUpTo(response.body, DEFAULT_WEB_FETCH_MAX_BYTES)
		const body =
			read.rest === undefined
				? mainContentHtml(new TextDecoder().decode(read.bytes))
				: joined(read.bytes, read.rest)
		return new Response(body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		})
	}
	const fetchSource = {
		fetch: async (...args: Parameters<typeof direct.fetch>) => {
			const host = hostOf(args[0].url.trim())
			if (host !== undefined && !webHostAllowed(networking(), host)) {
				throw refused(args[0].url, host)
			}
			return direct.fetch(...args)
		},
	}
	const searcher = search.createAIWebSearch({
		binding: bindings.ai,
		...(bindings.gateway === undefined ? {} : { gateway: bindings.gateway }),
	})
	const searchSource = {
		...searcher,
		search: async (...args: Parameters<typeof searcher.search>) => {
			if (!webSearchAllowed(networking())) {
				throw new search.WebSearchError(
					"The session's environment has limited networking, so web_search is off. It needs unrestricted networking.",
					{ status: 403, code: "web_search_unauthorized" },
				)
			}
			return searcher.search(...args)
		},
	}
	// The same fetch, with each HTML page cut to its main content before Workers AI converts it.
	const extracting = createDirectWebFetch({
		binding: bindings.ai,
		fetch: async (input, init) => mainContentResponse(await guardedFetch(input, init)),
	})
	const extractSource = {
		fetch: async (...args: Parameters<typeof extracting.fetch>) => {
			const host = hostOf(args[0].url.trim())
			if (host !== undefined && !webHostAllowed(networking(), host)) {
				throw refused(args[0].url, host)
			}
			return extracting.fetch(...args)
		},
	}
	return [
		webFetchTool({ source: fetchSource }),
		{
			...webFetchTool({ source: extractSource }),
			name: WEB_EXTRACT_TOOL,
			description: WEB_EXTRACT_DESCRIPTION,
		},
		webSearchTool({ source: searchSource }),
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
		tools: (
			tools ?? [
				unavailable(WEB_FETCH_TOOL, "Read a web page."),
				unavailable(WEB_EXTRACT_TOOL, "Read the main content of a web page."),
				unavailable(WEB_SEARCH_TOOL, "Search the web."),
			]
		).filter((tool) => !claimed.includes(tool.name)),
	})
