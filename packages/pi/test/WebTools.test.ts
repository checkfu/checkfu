import { compile } from "@earendil-works/pi-schema"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { EnvironmentNetworking } from "../src/Protocol/ProtocolSchemas.ts"
import {
	builtinPermission,
	builtinToolOf,
	disabledBuiltinTools,
} from "../src/Protocol/BuiltinTools.ts"
import {
	loadWebTools,
	mainContentHtml,
	webExtension,
	webHostAllowed,
	webSearchAllowed,
} from "../src/Pi/PiWeb.ts"

const limited = (allowed_hosts: ReadonlyArray<string>): EnvironmentNetworking => ({
	type: "limited",
	allow_mcp_servers: false,
	allow_package_managers: false,
	allowed_hosts: [...allowed_hosts],
})

describe("web tools are opt-in", () => {
	it("stays off without an agent_toolset, under a default_config, or when named without enabled", () => {
		expect(builtinPermission(undefined, "web_fetch")).toBeNull()
		expect(builtinPermission(undefined, "bash")).toBe("allow")
		expect(builtinPermission({ default: { enabled: true } }, "web_search")).toBeNull()
		expect(
			builtinPermission({ tools: { web_fetch: { policy: "always_ask" } } }, "web_fetch"),
		).toBeNull()
		expect(builtinPermission(undefined, "web_extract")).toBeNull()
		expect(disabledBuiltinTools(undefined)).toEqual([
			"web_fetch",
			"web_extract",
			"web_search",
			"web_screenshot",
			"history_search",
			"history_read",
			"ask_user",
		])
		expect(disabledBuiltinTools({})).toEqual([
			"web_fetch",
			"web_extract",
			"web_search",
			"web_screenshot",
			"history_search",
			"history_read",
			"ask_user",
		])
	})

	it("turns on when a named config says enabled: true, with its permission policy", () => {
		const config = {
			default: { policy: "always_ask" as const },
			tools: {
				web_fetch: { enabled: true },
				web_extract: { enabled: true },
				web_screenshot: { enabled: true },
				web_search: { enabled: true, policy: "always_allow" as const },
			},
		}
		expect(builtinPermission(config, "web_fetch")).toBe("ask")
		expect(builtinPermission(config, "web_search")).toBe("allow")
		expect(builtinToolOf(config, "web_fetch")).toEqual({
			server: "builtin",
			tool: "web_fetch",
			permission: "ask",
		})
		expect(disabledBuiltinTools(config)).toEqual(["history_search", "history_read", "ask_user"])
	})

	it("never removes a name an agent's custom tool already uses", () => {
		expect(disabledBuiltinTools(undefined, ["web_search"])).toEqual([
			"web_fetch",
			"web_extract",
			"web_screenshot",
			"history_search",
			"history_read",
			"ask_user",
		])
		expect(webExtension(undefined, ["web_search"]).tools?.map(({ name }) => name)).toEqual([
			"web_fetch",
			"web_extract",
			"web_screenshot",
		])
	})
})

describe("web tool networking", () => {
	it("follows the environment's allowed_hosts and keeps search to unrestricted networking", () => {
		expect(webHostAllowed(undefined, "example.com")).toBe(true)
		expect(webHostAllowed({ type: "unrestricted" }, "example.com")).toBe(true)
		expect(webHostAllowed(limited(["Example.com"]), "example.com")).toBe(true)
		expect(webHostAllowed(limited(["example.com"]), "example.com:8443")).toBe(false)
		expect(webHostAllowed(limited([]), "example.com")).toBe(false)
		expect(webSearchAllowed(undefined)).toBe(true)
		expect(webSearchAllowed(limited(["example.com"]))).toBe(false)
	})

	it("offers tools that say they are unavailable on a deployment without Workers AI, whatever a call passes", async () => {
		const calls = {
			web_fetch: { url: "https://example.com/" },
			web_screenshot: { url: "https://example.com/" },
			web_extract: { url: "https://example.com/" },
			web_search: { query: "x" },
		}
		for (const tool of webExtension(undefined, []).tools ?? []) {
			const input = calls[tool.name as keyof typeof calls]
			expect(compile(tool.parameters).errors(input), tool.name).toEqual([])
			const result = await tool.execute(input, {} as never, {} as never)
			expect(result).toMatchObject({
				isError: true,
				output: [
					{
						text: `This deployment has no Workers AI binding, so ${tool.name} is not available. Tell the user.`,
					},
				],
			})
		}
	})
})

describe("web tools over the bindings", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	const tools = async (
		networking: EnvironmentNetworking | undefined,
		extra: Partial<Parameters<typeof loadWebTools>[0]> = {},
	) => {
		const websearch = vi.fn(async () => new Response("{}"))
		const converted: Array<string> = []
		// Stands in for Workers AI: it hands back the HTML it was given, so a test reads what was converted.
		const toMarkdown = async (file: { readonly name: string; readonly blob: Blob }) => {
			const text = await file.blob.text()
			converted.push(text)
			return {
				name: file.name,
				mimeType: "text/markdown",
				format: "markdown",
				tokens: 0,
				data: text,
			}
		}
		const ai = { toMarkdown, websearch } as never
		const [fetchTool, extractTool, searchTool, shot] = await loadWebTools(
			{ ai, gateway: "gw", ...extra },
			() => networking,
		)
		if (fetchTool === undefined || extractTool === undefined || searchTool === undefined) {
			throw new Error("Expected the three web tools.")
		}
		const run = (
			tool: typeof fetchTool,
			input: { readonly url: string } | { readonly query: string },
		) => tool.execute(input, {} as never, {} as never)
		return {
			websearch,
			converted,
			extractName: extractTool.name,
			fetch: (url: string) => run(fetchTool, { url }),
			extract: (url: string) => run(extractTool, { url }),
			screenshot: (url: string) => {
				if (shot === undefined) {
					throw new Error("Expected the screenshot tool.")
				}
				return run(shot, { url })
			},
			search: (query: string) => run(searchTool, { query }),
		}
	}

	const textOf = (result: unknown): string => JSON.stringify(result)

	it("fetches an allowed host and refuses others, redirects included", async () => {
		const served = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input)
			return url === "https://docs.example.com/moved"
				? new Response(null, { status: 302, headers: { location: "https://evil.test/" } })
				: new Response("hello", { headers: { "content-type": "text/plain" } })
		})
		vi.stubGlobal("fetch", served)
		const web = await tools(limited(["docs.example.com"]))

		const ok = await web.fetch("https://docs.example.com/page")
		expect(ok).not.toMatchObject({ isError: true })
		expect(textOf(ok)).toContain("hello")

		const refused = await web.fetch("https://other.example.com/")
		expect(refused).toMatchObject({ isError: true })
		expect(textOf(refused)).toContain("allowed_hosts")

		const redirected = await web.fetch("https://docs.example.com/moved")
		expect(redirected).toMatchObject({ isError: true })
		expect(served.mock.calls.map(([input]) => String(input))).not.toContain("https://evil.test/")
	})

	it("extracts a page's main content for conversion, without its navigation, header, footer, sidebar or scripts", async () => {
		const page = `<!doctype html><html><head><title>Field notes</title><script>track()</script></head><body>
<header><a href="/">Home</a> <a href="/about">About</a></header>
<nav><ul><li>Menu one</li><li>Menu two</li></ul></nav>
<main><article><header><h1>Owls at dusk</h1></header><p>Owls hunt by ear.</p>
<aside>Related: bats</aside><form><input name="q"></form><div role="navigation">Next page</div></article></main>
<footer>Copyright</footer></body></html>`
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(page, { headers: { "content-type": "text/html" } })),
		)
		const web = await tools(limited(["birds.example.com"]))
		expect(web.extractName).toBe("web_extract")
		const extracted = await web.extract("https://birds.example.com/owls")
		expect(extracted).not.toMatchObject({ isError: true })
		const [html] = web.converted
		expect(html).toContain("<title>Field notes</title>")
		expect(html).toContain("<h1>Owls at dusk</h1>")
		expect(html).toContain("Owls hunt by ear.")
		for (const around of [
			"Home",
			"Menu one",
			"Related: bats",
			'name="q"',
			"Next page",
			"Copyright",
			"track()",
		]) {
			expect(html, around).not.toContain(around)
		}
		expect(textOf(extracted)).toContain("Owls hunt by ear.")

		const refused = await web.extract("https://other.example.com/")
		expect(refused).toMatchObject({ isError: true })
		expect(textOf(refused)).toContain("allowed_hosts")
		expect(web.converted).toHaveLength(1)

		await web.fetch("https://birds.example.com/owls")
		expect(web.converted[1]).toContain("Menu one")
	})

	it("reads a page in the charset its header or a meta tag names before cutting it to its main content", async () => {
		const bytes = (html: string) => Uint8Array.from(html, (char) => char.charCodeAt(0))
		const web = await tools(limited(["menu.example.com"]))
		for (const { type, head } of [
			{ type: "text/html; charset=ISO-8859-1", head: "" },
			{ type: "text/html", head: '<head><meta charset="windows-1252"></head>' },
		]) {
			const html = `<html>${head}<body><main><p>Cr\u00e8me</p></main></body></html>`
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response(bytes(html), { headers: { "content-type": type } })),
			)
			const extracted = await web.extract("https://menu.example.com/")
			expect(extracted, type).not.toMatchObject({ isError: true })
			expect(web.converted.at(-1), type).toContain("<p>Cr\u00e8me</p>")
		}
		expect(web.converted).toHaveLength(2)
	})

	it("cuts a page that marks no main part to its body, less the page's header and footer", () => {
		expect(
			mainContentHtml(
				"<html><body><header>Site</header><p>Body text</p><footer>Legal</footer></body></html>",
			),
		).toBe("<html><head></head><body><p>Body text</p></body></html>")
	})

	it("always refuses private and local addresses", async () => {
		const served = vi.fn(async () => new Response("secret"))
		vi.stubGlobal("fetch", served)
		const web = await tools(undefined)
		expect(await web.fetch("http://169.254.169.254/latest/meta-data")).toMatchObject({
			isError: true,
		})
		expect(await web.fetch("http://localhost:8080/")).toMatchObject({ isError: true })
		expect(served).not.toHaveBeenCalled()
	})

	it("sends nothing to a private or local address, listed in allowed_hosts or reached by a redirect", async () => {
		const served = vi.fn(
			async () =>
				new Response(null, { status: 302, headers: { location: "https://wiki.localdomain/" } }),
		)
		vi.stubGlobal("fetch", served)
		const hosts = ["wiki.localdomain", "wiki.localdomain.", "10.0.0.8", "localhost"]
		for (const networking of [undefined, limited([...hosts, "docs.example.com"])]) {
			const web = await tools(networking)
			for (const host of hosts) {
				for (const read of [web.fetch, web.extract]) {
					const refused = await read(`https://${host}/`)
					expect(refused, host).toMatchObject({ isError: true })
					expect(textOf(refused), host).toContain("private or local address")
				}
			}
			expect(served).not.toHaveBeenCalled()
			expect(await web.fetch("https://docs.example.com/moved")).toMatchObject({ isError: true })
			expect(served).toHaveBeenCalledTimes(1)
			served.mockClear()
		}
	})

	it("renders a static page with no browser network and rechecks every redirect", async () => {
		const png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
		const screenshot = vi.fn(
			async () =>
				new Response(
					Uint8Array.from(atob(png), (c) => c.charCodeAt(0)),
					{ headers: { "content-type": "image/png" } },
				),
		)
		const served = vi.fn(async (input: RequestInfo | URL) =>
			String(input).endsWith("/redirect")
				? new Response(null, { status: 302, headers: { location: "https://outside.example/" } })
				: new Response("<html><article>News</article></html>", {
						headers: { "content-type": "text/html" },
					}),
		)
		vi.stubGlobal("fetch", served)
		const web = await tools(limited(["docs.example.com"]), { screenshot })
		expect(await web.screenshot("https://outside.example/")).toMatchObject({ isError: true })
		expect(await web.screenshot("http://127.0.0.1/")).toMatchObject({ isError: true })
		expect(served).not.toHaveBeenCalled()
		expect(await web.screenshot("https://docs.example.com/redirect")).toMatchObject({
			isError: true,
		})
		expect(screenshot).not.toHaveBeenCalled()
		expect(await web.screenshot("https://docs.example.com/")).toMatchObject({
			output: [{ type: "image", mimeType: "image/png", data: png }],
		})
		expect(screenshot).toHaveBeenCalledWith(
			expect.objectContaining({
				html: expect.stringContaining("News"),
				setJavaScriptEnabled: false,
				rejectRequestPattern: ["/.*/"],
			}),
		)
		expect(served).toHaveBeenCalledTimes(2)
	})

	it("uses the saved search first, never repeats a 2xx and falls back after a service failure", async () => {
		const savedSearch = vi.fn(async () =>
			Response.json({ items: [{ url: "https://example.com", title: "Saved search" }] }),
		)
		const web = await tools({ type: "unrestricted" }, { savedSearch })
		expect(textOf(await web.search("news"))).toContain("Saved search")
		for (const status of [200, 202, 204]) {
			savedSearch.mockResolvedValueOnce(
				new Response(status === 204 ? null : '{"error":true}', { status }),
			)
			expect(await web.search("news")).toMatchObject({ isError: true })
		}
		expect(web.websearch).not.toHaveBeenCalled()
		savedSearch.mockResolvedValueOnce(new Response(null, { status: 503 }))
		await web.search("news")
		expect(web.websearch).toHaveBeenCalledTimes(1)
		const blocked = await tools(limited([]), { savedSearch })
		await blocked.search("news")
		expect(savedSearch).toHaveBeenCalledTimes(5)
	})

	it("can search with only the saved provider", async () => {
		const savedSearch = vi.fn(async () =>
			Response.json({ items: [{ url: "https://example.com", title: "Independent" }] }),
		)
		const web = await tools({ type: "unrestricted" }, { ai: undefined, savedSearch })
		expect(textOf(await web.search("news"))).toContain("Independent")
		expect(web.websearch).not.toHaveBeenCalled()
	})

	it("searches through the gateway only with unrestricted networking", async () => {
		const blocked = await tools(limited(["example.com"]))
		const refused = await blocked.search("checkfu")
		expect(refused).toMatchObject({ isError: true })
		expect(textOf(refused)).toContain("unrestricted networking")
		expect(blocked.websearch).not.toHaveBeenCalled()

		const open = await tools({ type: "unrestricted" })
		expect(await open.search("checkfu")).toMatchObject({
			isError: true,
			details: { retryable: false },
		})
		expect(open.websearch).toHaveBeenCalledWith(
			expect.objectContaining({ gatewayId: "gw", query: "checkfu" }),
		)
	})
})
