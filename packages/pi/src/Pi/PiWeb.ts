import type { Ai } from "@cloudflare/workers-types"
import { defineExtension } from "@earendil-works/pi-durable"
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable"
import { obj } from "@earendil-works/pi-schema"
import type { EnvironmentNetworking } from "../Protocol/ProtocolSchemas.ts"

/** The name of the Pi extension that installs `web_fetch` and `web_search`. */
export const WEB_EXTENSION = "checkfu.web"

const WEB_FETCH_TOOL = "web_fetch"
const WEB_SEARCH_TOOL = "web_search"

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

/**
 * Builds `web_fetch` and `web_search` over the bindings. Both read the turn's networking on every
 * call, and `web_fetch` checks every hop of a redirect chain against it.
 */
export const loadWebTools = async (
	bindings: PiWebBindings,
	networking: () => EnvironmentNetworking | undefined,
): Promise<ReadonlyArray<ToolRegistration>> => {
	const [{ WebFetchError, createDirectWebFetch }, { webFetchTool }, search, { webSearchTool }] =
		await Promise.all([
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
	const direct = createDirectWebFetch({
		binding: bindings.ai,
		// The source calls this once per hop, so a redirect to a host outside allowed_hosts fails.
		fetch: async (input, init) => {
			const url = typeof input === "string" ? input : "href" in input ? input.href : input.url
			const host = hostOf(url) ?? url
			if (!webHostAllowed(networking(), host)) {
				throw refused(url, host)
			}
			return fetch(input, init)
		},
	})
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
	return [webFetchTool({ source: fetchSource }), webSearchTool({ source: searchSource })]
}

const unavailable = (name: string, description: string): ToolRegistration => ({
	name,
	description,
	parameters: obj({}),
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
				unavailable(WEB_SEARCH_TOOL, "Search the web."),
			]
		).filter((tool) => !claimed.includes(tool.name)),
	})
