import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import {
	BUILTIN_TOOL_NAMES,
	BUILTIN_TOOL_SERVER,
	BuiltinTools,
	builtinPermission,
	builtinToolOf,
} from "../src/Protocol/BuiltinTools.ts"
import {
	REMEMBER_MAX_CONTENT_BYTES,
	WEB_FETCH_ALLOWED_HEADERS,
	WEB_FETCH_MAX_BYTES,
	executeRemember,
	executeWebFetch,
	executeWebSearch,
	isBlockedFetchHost,
	makeBotWorkspaceTools,
	normalizeMemoryPath,
	runBotWorkspaceTool,
} from "../src/Workspace/BotTools.ts"
import { REPLAY_SAFE_WORKSPACE_TOOLS } from "../src/Workspace/PiWorkspace.ts"

const makeFetch = (
	impl: (url: string, init: RequestInit | undefined) => Promise<Response>,
): typeof globalThis.fetch =>
	Object.assign(
		(input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : "href" in input ? input.href : input.url
			return impl(url, init)
		},
		{ preconnect: () => {} },
	)

describe("BuiltinTools bot registration and review policy", () => {
	it("registers web_search, web_fetch, and remember as built-in tools", () => {
		expect(BUILTIN_TOOL_NAMES).toContain("web_search")
		expect(BUILTIN_TOOL_NAMES).toContain("web_fetch")
		expect(BUILTIN_TOOL_NAMES).toContain("remember")
		expect(REPLAY_SAFE_WORKSPACE_TOOLS.has("web_search")).toBe(true)
		expect(REPLAY_SAFE_WORKSPACE_TOOLS.has("web_fetch")).toBe(true)
		expect(REPLAY_SAFE_WORKSPACE_TOOLS.has("remember")).toBe(false)
	})

	it("accepts review policy in schema and fails closed to ask unless reviewed", () => {
		const decoded = Schema.decodeSync(BuiltinTools)({
			tools: {
				web_fetch: { policy: "review" },
				remember: { policy: "always_ask" },
				web_search: { policy: "always_allow" },
			},
		})
		expect(builtinPermission(decoded, "web_fetch")).toBe("review")
		expect(builtinPermission(decoded, "remember")).toBe("ask")
		expect(builtinPermission(decoded, "web_search")).toBe("allow")

		expect(builtinToolOf(decoded, "web_fetch")).toEqual({
			server: BUILTIN_TOOL_SERVER,
			tool: "web_fetch",
			permission: "ask",
		})
		expect(builtinToolOf(decoded, "web_fetch", { reviewed: false })).toEqual({
			server: BUILTIN_TOOL_SERVER,
			tool: "web_fetch",
			permission: "ask",
		})
		expect(builtinToolOf(decoded, "web_fetch", { reviewed: true })).toBeUndefined()
		expect(builtinToolOf(decoded, "remember", { reviewed: true })).toEqual({
			server: BUILTIN_TOOL_SERVER,
			tool: "remember",
			permission: "ask",
		})
		expect(builtinToolOf(decoded, "web_search")).toBeUndefined()
	})
})

describe("isBlockedFetchHost", () => {
	it("blocks localhost, private, loopback, metadata, CGNAT, and local IPv6 hosts", () => {
		const blocked = [
			"",
			"localhost",
			"LOCALHOST.",
			"api.localhost",
			"printer.local",
			"metadata.google.internal",
			"metadata.azure.com",
			"127.0.0.1",
			"127.255.255.254",
			"127.1",
			"0x7f000001",
			"2130706433",
			"10.0.0.1",
			"10.255.255.255",
			"172.16.0.1",
			"172.31.255.255",
			"192.168.0.1",
			"192.168.255.254",
			"169.254.169.254",
			"0.0.0.0",
			"0.1.2.3",
			"100.64.0.1",
			"100.127.255.255",
			"::1",
			"[::1]",
			"::",
			"[::]",
			"fc00::1",
			"fd12:3456:789a::1",
			"fe80::1",
			"febf::1",
			"fe80::1%eth0",
			"::ffff:127.0.0.1",
			"[::ffff:127.0.0.1]",
			"::ffff:7f00:1",
			"::ffff:169.254.169.254",
		]
		for (const host of blocked) {
			expect(isBlockedFetchHost(host), `expected ${host} to be blocked`).toBe(true)
		}
	})

	it("allows public hostnames and public IPv4/IPv6 addresses", () => {
		const allowed = [
			"example.com",
			"docs.checkfu.dev",
			"1.1.1.1",
			"93.184.216.34",
			"172.15.255.255",
			"172.32.0.1",
			"100.63.255.255",
			"100.128.0.1",
			"2606:2800:220:1:248:1893:25c8:1946",
			"[2606:2800:220:1:248:1893:25c8:1946]",
		]
		for (const host of allowed) {
			expect(isBlockedFetchHost(host), `expected ${host} to be allowed`).toBe(false)
		}
	})
})

describe("executeWebFetch", () => {
	it("enforces the strict 6-header allowlist and strips Authorization and Cookie", async () => {
		expect(WEB_FETCH_ALLOWED_HEADERS.size).toBe(6)
		let capturedHeaders: Headers | undefined
		const fakeFetch = makeFetch(async (_url, init) => {
			capturedHeaders = new Headers(init?.headers)
			return new Response("hello public web", {
				status: 200,
				headers: { "content-type": "text/plain" },
			})
		})

		const result = await executeWebFetch(
			{
				url: "https://example.com/article",
				headers: {
					Accept: "text/plain",
					"Accept-Language": "en-US",
					"If-None-Match": '"abc"',
					"If-Modified-Since": "Wed, 21 Oct 2025 07:28:00 GMT",
					Range: "bytes=0-1023",
					"User-Agent": "checkfu-test/1.0",
					Authorization: "Bearer super-secret",
					Cookie: "session=secret-cookie",
					"X-Internal-Token": "nope",
				},
			},
			{ fetch: fakeFetch },
		)

		expect(result.ok).toBe(true)
		expect(result.body).toBe("hello public web")
		expect(result.strippedHeaders).toEqual(["Authorization", "Cookie", "X-Internal-Token"])
		expect(capturedHeaders?.get("authorization")).toBeNull()
		expect(capturedHeaders?.get("cookie")).toBeNull()
		expect(capturedHeaders?.get("x-internal-token")).toBeNull()
		expect(capturedHeaders?.get("accept")).toBe("text/plain")
		expect(capturedHeaders?.get("accept-language")).toBe("en-US")
		expect(capturedHeaders?.get("if-none-match")).toBe('"abc"')
		expect(capturedHeaders?.get("if-modified-since")).toBe("Wed, 21 Oct 2025 07:28:00 GMT")
		expect(capturedHeaders?.get("range")).toBe("bytes=0-1023")
		expect(capturedHeaders?.get("user-agent")).toBe("checkfu-test/1.0")
	})

	it("rejects non-HTTPS URLs and SSRF targets without calling fetch", async () => {
		let calls = 0
		const fakeFetch = makeFetch(async () => {
			calls += 1
			return new Response("should not happen")
		})

		const httpResult = await executeWebFetch(
			{ url: "http://example.com/data" },
			{ fetch: fakeFetch },
		)
		expect(httpResult.ok).toBe(false)
		expect(httpResult.error).toContain("https")

		const ssrfResult = await executeWebFetch(
			{ url: "https://169.254.169.254/latest/meta-data/" },
			{ fetch: fakeFetch },
		)
		expect(ssrfResult.ok).toBe(false)
		expect(ssrfResult.error).toContain("Blocked host")
		expect(calls).toBe(0)
	})

	it("blocks SSRF redirects and caps redirect hops at 5", async () => {
		const ssrfRedirectFetch = makeFetch(
			async () =>
				new Response(null, {
					status: 302,
					headers: { location: "https://127.0.0.1/admin" },
				}),
		)
		const blockedRedirect = await executeWebFetch(
			{ url: "https://example.com/start" },
			{ fetch: ssrfRedirectFetch },
		)
		expect(blockedRedirect.ok).toBe(false)
		expect(blockedRedirect.error).toContain("Blocked redirect target")

		let hop = 0
		const loopRedirectFetch = makeFetch(async () => {
			hop += 1
			return new Response(null, {
				status: 302,
				headers: { location: `https://example.com/hop-${hop}` },
			})
		})
		const tooMany = await executeWebFetch(
			{ url: "https://example.com/start" },
			{ fetch: loopRedirectFetch },
		)
		expect(tooMany.ok).toBe(false)
		expect(tooMany.redirects).toBe(5)
		expect(tooMany.error).toContain("Too many redirects")
	})

	it("caps response bodies at 512 KiB with an explicit truncation notice", async () => {
		const oversized = new Uint8Array(WEB_FETCH_MAX_BYTES + 4096)
		oversized.fill(0x61)
		const fakeFetch = makeFetch(
			async () =>
				new Response(oversized, {
					status: 200,
					headers: { "content-type": "text/plain" },
				}),
		)

		const result = await executeWebFetch({ url: "https://example.com/huge" }, { fetch: fakeFetch })
		expect(result.ok).toBe(true)
		expect(result.truncated).toBe(true)
		expect(result.bytes).toBe(WEB_FETCH_MAX_BYTES)
		expect(result.body).toContain(`...[truncated at ${WEB_FETCH_MAX_BYTES} bytes]`)
	})

	it("supports HEAD requests without reading a body", async () => {
		const fakeFetch = makeFetch(
			async () =>
				new Response("ignored", {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		)
		const result = await executeWebFetch(
			{ url: "https://example.com/meta", method: "HEAD" },
			{ fetch: fakeFetch },
		)
		expect(result.ok).toBe(true)
		expect(result.status).toBe(200)
		expect(result.contentType).toBe("application/json")
		expect(result.body).toBe("")
		expect(result.bytes).toBe(0)
	})
})

describe("executeWebSearch", () => {
	it("rejects empty queries and missing search providers cleanly", async () => {
		const empty = await executeWebSearch({ query: "   " }, undefined)
		expect(empty.ok).toBe(false)
		expect(empty.error).toContain("empty")

		const unconfigured = await executeWebSearch({ query: "checkfu" }, undefined)
		expect(unconfigured.ok).toBe(false)
		expect(unconfigured.error).toContain("no search provider")
	})

	it("bounds max_results to 1..10 and slices provider output", async () => {
		let requestedMax = 0
		const provider = {
			search: async (_query: string, options: { readonly maxResults: number }) => {
				requestedMax = options.maxResults
				return Array.from({ length: 15 }, (_, idx) => ({
					title: `Result ${idx + 1}`,
					url: `https://example.com/${idx + 1}`,
					snippet: `Snippet ${idx + 1}`,
				}))
			},
		}

		const high = await executeWebSearch({ query: "test", max_results: 99 }, provider)
		expect(high.ok).toBe(true)
		expect(requestedMax).toBe(10)
		expect(high.results).toHaveLength(10)

		const low = await executeWebSearch({ query: "test", max_results: 0 }, provider)
		expect(low.ok).toBe(true)
		expect(requestedMax).toBe(1)
		expect(low.results).toHaveLength(1)
	})
})

describe("executeRemember", () => {
	it("rejects traversal, absolute paths, NUL bytes, and oversized payloads", async () => {
		const badPaths = [
			"",
			"   ",
			"../secret.md",
			"notes/../../secret.md",
			String.raw`..\secret.md`,
			"/etc/passwd",
			String.raw`\windows\system.ini`,
			String.raw`C:\secret.txt`,
			"notes/bad\0name.md",
			"notes/dir/",
		]
		for (const bad of badPaths) {
			expect(normalizeMemoryPath(bad).ok, `expected ${bad} to be rejected`).toBe(false)
		}

		const writes: Array<string> = []
		const writer = {
			write: async (path: string, content: string) => {
				writes.push(path)
				return { bytesWritten: content.length }
			},
		}

		const traversal = await executeRemember({ path: "../escape.md", content: "hi" }, writer)
		expect(traversal.ok).toBe(false)

		const oversized = await executeRemember(
			{ path: "notes/big.md", content: "x".repeat(REMEMBER_MAX_CONTENT_BYTES + 1) },
			writer,
		)
		expect(oversized.ok).toBe(false)
		expect(oversized.error).toContain("exceeds maximum size")
		expect(writes).toHaveLength(0)
	})

	it("normalizes relative paths and supports write and append modes", async () => {
		const store = new Map<string, string>()
		const writer = {
			write: async (
				path: string,
				content: string,
				options: { readonly mode: "write" | "append" },
			) => {
				const next = options.mode === "append" ? `${store.get(path) ?? ""}${content}` : content
				store.set(path, next)
				return { bytesWritten: new TextEncoder().encode(content).byteLength }
			},
		}

		const first = await executeRemember(
			{ path: "./notes//daily.md", content: "line 1\n", mode: "write" },
			writer,
		)
		expect(first).toEqual({ ok: true, path: "notes/daily.md", mode: "write", bytesWritten: 7 })

		const second = await executeRemember(
			{ path: "notes/daily.md", content: "line 2\n", mode: "append" },
			writer,
		)
		expect(second).toEqual({ ok: true, path: "notes/daily.md", mode: "append", bytesWritten: 7 })
		expect(store.get("notes/daily.md")).toBe("line 1\nline 2\n")
	})
})

describe("makeBotWorkspaceTools and runBotWorkspaceTool", () => {
	it("builds self-contained WorkspaceTool definitions and dispatches calls", async () => {
		const tools = makeBotWorkspaceTools()
		expect(tools.map((tool) => tool.name)).toEqual(["web_fetch", "web_search", "remember"])
		expect(tools[0]?.parallel).toBe(true)
		expect(tools[1]?.parallel).toBe(true)
		expect(tools[2]?.parallel).toBeUndefined()
		for (const tool of tools) {
			expect(tool.parameters.type).toBe("object")
		}

		const searchResult = await runBotWorkspaceTool(
			{ id: "c1", name: "web_search", arguments: { query: "docs", max_results: 2 } },
			{
				searchProvider: {
					search: async (query) => [
						{ title: query, url: "https://example.com/docs", snippet: "ok" },
					],
				},
			},
		)
		expect(searchResult?.isError).toBe(false)
		expect(searchResult?.content[0]).toMatchObject({ type: "text" })
	})
})
