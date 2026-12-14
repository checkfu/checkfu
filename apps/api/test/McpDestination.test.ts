import { describe, expect, it } from "@effect/vitest"
import { MAX_MCP_REDIRECTS, makeMcpNetwork } from "../src/Connection/McpDestination.ts"

interface Sent {
	readonly address: string
	readonly method: string | undefined
	readonly headers: Record<string, string>
	readonly body: unknown
	readonly redirect: string | undefined
}

const recording = (answer: (address: string, hop: number) => Response) => {
	const sent: Array<Sent> = []
	const network = makeMcpNetwork(async (input, init) => {
		const address = String(input)
		sent.push({
			address,
			method: init?.method,
			headers: Object.fromEntries(new Headers(init?.headers)),
			body: init?.body,
			redirect: init?.redirect,
		})
		return answer(address, sent.length - 1)
	}, false)
	return { sent, network }
}

const moved = (status: number, location: string) =>
	new Response(null, { status, headers: { location } })

const call = {
	method: "POST",
	headers: {
		authorization: "Bearer secret",
		"x-api-key": "key",
		"content-type": "application/json",
		"mcp-session-id": "s1",
	},
	body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
}

describe("MCP network", () => {
	it("refuses a private address before sending anything", async () => {
		const { sent, network } = recording(() => new Response("ok"))
		await expect(network("https://169.254.169.254/mcp")).rejects.toThrow("public HTTPS address")
		expect(sent).toEqual([])
	})

	it("follows a 307 on the same origin with the method, body and credentials", async () => {
		const { sent, network } = recording((_address, hop) =>
			hop === 0 ? moved(307, "/mcp/") : new Response("ok"),
		)
		const response = await network("https://vendor.example/mcp", { ...call, redirect: "follow" })
		expect(await response.text()).toBe("ok")
		expect(sent.map(({ address, method, redirect }) => [address, method, redirect])).toEqual([
			["https://vendor.example/mcp", "POST", "manual"],
			["https://vendor.example/mcp/", "POST", "manual"],
		])
		expect(sent[1]?.headers).toEqual(call.headers)
		expect(sent[1]?.body).toBe(call.body)
	})

	it("sends only protocol headers to another origin and says so when it asks for credentials", async () => {
		const { sent, network } = recording((_address, hop) =>
			hop === 0 ? moved(308, "https://new.example/mcp") : new Response("ok"),
		)
		expect(await (await network("https://vendor.example/mcp", call)).text()).toBe("ok")
		expect(sent[1]?.headers).toEqual({
			"content-type": "application/json",
			"mcp-session-id": "s1",
		})

		const refused = recording((_address, hop) =>
			hop === 0 ? moved(308, "https://new.example/mcp") : new Response(null, { status: 401 }),
		)
		await expect(refused.network("https://vendor.example/mcp", call)).rejects.toThrow(
			"sent only to https://vendor.example",
		)
	})

	it("checks the destination of every hop", async () => {
		const { sent, network } = recording(() => moved(307, "https://169.254.169.254/latest"))
		await expect(network("https://vendor.example/mcp", call)).rejects.toThrow(
			"public HTTPS address",
		)
		expect(sent.map(({ address }) => address)).toEqual(["https://vendor.example/mcp"])

		const plain = recording(() => moved(307, "http://vendor.example/mcp"))
		await expect(plain.network("https://vendor.example/mcp", call)).rejects.toThrow(
			"public HTTPS address",
		)
		expect(plain.sent).toHaveLength(1)
	})

	it("refuses a redirect that would turn a call into a request without its body", async () => {
		for (const status of [301, 302, 303]) {
			const { sent, network } = recording(() => moved(status, "https://vendor.example/v2"))
			await expect(network("https://vendor.example/mcp", call)).rejects.toThrow(
				`answered POST with ${status}`,
			)
			expect(sent).toHaveLength(1)
		}
		const { sent, network } = recording((_address, hop) =>
			hop === 0 ? moved(302, "https://vendor.example/v2") : new Response("ok"),
		)
		expect(await (await network("https://vendor.example/mcp")).text()).toBe("ok")
		expect(sent.map(({ method }) => method)).toEqual([undefined, "GET"])
	})

	it(`follows at most ${MAX_MCP_REDIRECTS} redirects`, async () => {
		const within = recording((_address, hop) =>
			hop < MAX_MCP_REDIRECTS ? moved(307, `/hop/${hop}`) : new Response("ok"),
		)
		expect(await (await within.network("https://vendor.example/mcp", call)).text()).toBe("ok")
		expect(within.sent).toHaveLength(MAX_MCP_REDIRECTS + 1)

		const beyond = recording((_address, hop) => moved(307, `/hop/${hop}`))
		await expect(beyond.network("https://vendor.example/mcp", call)).rejects.toThrow(
			`more than ${MAX_MCP_REDIRECTS} times`,
		)
		expect(beyond.sent).toHaveLength(MAX_MCP_REDIRECTS + 1)
	})

	it("follows none when asked to", async () => {
		const sent: Array<string> = []
		const network = makeMcpNetwork(
			async (input) => {
				sent.push(String(input))
				return moved(307, "/mcp/")
			},
			false,
			0,
		)
		await expect(network("https://vendor.example/mcp", call)).rejects.toThrow("redirected")
		expect(sent).toEqual(["https://vendor.example/mcp"])
	})
})
