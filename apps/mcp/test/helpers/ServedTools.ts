import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import * as Context from "effect/Context"
import type * as Schema from "effect/Schema"
import { ApiBinding } from "../../src/GeneratedRuntime.ts"
import { CREDENTIAL_CHECK_PATH, MCP_PATH, makeMcpWebHandler } from "../../src/Server.ts"

const MCP_URL = `https://mcp.checkfu.test${MCP_PATH}`

export interface ApiCall {
	readonly method: string
	readonly path: string
	readonly body: Schema.Json | undefined
}

/**
 * Calls one of the Code Mode tools the MCP worker serves, against an API that answers each call
 * with `respond`. Returns the tool result and the API calls it made.
 */
export const callServedTool = async (
	name: string,
	args: Schema.JsonObject,
	respond: (call: ApiCall) => { readonly status: number; readonly body: Schema.Json } = () => ({
		status: 200,
		body: {},
	}),
	token = "cfk_served_tools_test",
) => {
	const calls: Array<ApiCall> = []
	const queries: Array<Array<[string, string]>> = []
	const api: ApiBinding["Service"] = {
		fetch: async (input, init) => {
			const request = new Request(input, init)
			const { pathname, searchParams } = new URL(request.url)
			if (pathname === CREDENTIAL_CHECK_PATH) {
				return Response.json({ type: "authentication_verified" })
			}
			const text = await request.text()
			const call = {
				method: request.method,
				path: pathname,
				body: text === "" ? undefined : (JSON.parse(text) as Schema.Json),
			}
			calls.push(call)
			queries.push([...searchParams])
			const answer = respond(call)
			return typeof answer.body === "string"
				? new Response(answer.body, { status: answer.status })
				: Response.json(answer.body, { status: answer.status })
		},
	}
	const mcp = makeMcpWebHandler()
	const client = new Client(
		{ name: "checkfu-served-tools-test", version: "1.0.0" },
		{ versionNegotiation: { mode: "auto" } },
	)
	try {
		await client.connect(
			new StreamableHTTPClientTransport(new URL(MCP_URL), {
				requestInit: { headers: { authorization: "Bearer " + token } },
				fetch: (input, init) =>
					mcp.handler(
						typeof input === "string" || "href" in input ? new Request(input, init) : input,
						Context.make(ApiBinding, api),
					),
			}),
		)
		const result = await client.callTool({ name, arguments: args })
		return { result, calls, queries }
	} finally {
		await client.close()
		await mcp.dispose()
	}
}
