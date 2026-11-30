import manifest from "@deepseek-ai/dsh-llm/package.json" with { type: "json" }
import { modelDispatch } from "./RequestUsage.ts"

/** The bundled LLM package reads its version through Node's createRequire. */
export const createRequire = () => (specifier: string) => {
	if (specifier !== "../package.json") {
		throw new TypeError("Unsupported DeepSeek LLM manifest import.")
	}
	return { version: manifest.version }
}

/** Preserve the provider's redirect refusal on Workers, which rejects redirect: "error". */
export const fetch: typeof globalThis.fetch = async (input, init) => {
	const send = async () => {
		const response = await globalThis.fetch(input, { ...init, redirect: "manual" })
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
		return send()
	}
	const dispatch = modelDispatch.getStore()
	if (dispatch === undefined) {
		throw new Error("No active turn owns the provider request.")
	}
	return dispatch(send, init?.signal ?? request?.signal)
}
