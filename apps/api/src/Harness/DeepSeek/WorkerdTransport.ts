import manifest from "@deepseek-ai/dsh-llm/package.json" with { type: "json" }

/** The bundled LLM package reads its version through Node's createRequire. */
export const createRequire = () => (specifier: string) => {
	if (specifier !== "../package.json") {
		throw new TypeError("Unsupported DeepSeek LLM manifest import.")
	}
	return { version: manifest.version }
}

/** Preserve the provider's redirect refusal on Workers, which rejects redirect: "error". */
export const fetch: typeof globalThis.fetch = async (input, init) => {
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
