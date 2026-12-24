import * as Context from "effect/Context"
import { ApiBinding } from "./GeneratedRuntime.ts"
import { makeMcpWebHandler } from "./Server.ts"

interface Env {
	readonly API: { readonly fetch: typeof globalThis.fetch }
	readonly CHECKFU_PUBLIC_API_URL?: string
}

const CALLER_HEADERS = ["cf-connecting-ip", "cf-worker"]

const mcp = makeMcpWebHandler()

/**
 * Calls the API as the caller would have: at its public address, which the API builds links from,
 * and with the address the call came from, which wrong API keys are counted against.
 */
const apiFor = (caller: Request, env: Env): Env["API"] => ({
	fetch: (input, init) => {
		const request = new Request(input, init)
		const url = new URL(request.url)
		const headers = new Headers(request.headers)
		for (const name of CALLER_HEADERS) {
			const value = caller.headers.get(name)
			if (value !== null) {
				headers.set(name, value)
			}
		}
		return env.API.fetch(
			new Request(
				new URL(url.pathname + url.search, env.CHECKFU_PUBLIC_API_URL ?? url.origin),
				new Request(request, { headers }),
			),
		)
	},
})

export default {
	fetch: (request: Request, env: Env): Promise<Response> =>
		mcp.handler(request, Context.make(ApiBinding, apiFor(request, env))),
}
