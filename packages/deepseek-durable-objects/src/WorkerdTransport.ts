import manifest from "@deepseek-ai/dsh-llm/package.json" with { type: "json" }
import { openRouterMessagesInit, openRouterMessagesResponse } from "./OpenRouterMessages.ts"
import { AsyncLocalStorage } from "node:async_hooks"

export type DeepSeekDispatch = (
	send: () => Promise<Response>,
	signal?: AbortSignal | null,
) => Promise<Response>

const modelDispatch = new AsyncLocalStorage<{
	readonly provider: string
	readonly dispatch: DeepSeekDispatch
}>()

export const withDeepSeekDispatch = <Value>(
	provider: string,
	dispatch: DeepSeekDispatch,
	read: () => Value,
): Value => modelDispatch.run({ provider, dispatch }, read)

/** The bundled LLM package reads its version through Node's createRequire. */
export const createRequire = () => (specifier: string) => {
	if (specifier !== "../package.json") {
		throw new TypeError("Unsupported DeepSeek LLM manifest import.")
	}
	return { version: manifest.version }
}

/** Preserve the provider's redirect refusal on Workers, which rejects redirect: "error". */
export const fetch: typeof globalThis.fetch = async (input, init) => {
	const send = async (options: RequestInit | undefined) => {
		const response = await globalThis.fetch(input, { ...options, redirect: "manual" })
		if (
			response.redirected ||
			response.type === "opaqueredirect" ||
			(response.status >= 300 && response.status < 400)
		) {
			void response.body?.cancel().catch(() => undefined)
			throw new TypeError("DeepSeek provider redirects are not allowed.")
		}
		return response
	}
	const request = typeof input === "object" && "method" in input ? input : undefined
	const method = (init?.method ?? request?.method ?? "GET").toUpperCase()
	const url = new URL(typeof input === "object" && "url" in input ? input.url : String(input))
	if (method !== "POST" || !url.pathname.endsWith("/messages")) {
		return send(init)
	}
	const requestScope = modelDispatch.getStore()
	if (requestScope === undefined) {
		throw new Error("No active turn owns the provider request.")
	}
	const openRouter = requestScope.provider === "openrouter"
	const options = openRouter ? openRouterMessagesInit(init ?? {}) : init
	return requestScope.dispatch(async () => {
		const response = await send(options)
		return openRouter ? openRouterMessagesResponse(response) : response
	}, init?.signal ?? request?.signal)
}
