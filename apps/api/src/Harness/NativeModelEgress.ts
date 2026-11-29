import { NATIVE_ANTHROPIC, NATIVE_OPENAI } from "./NativeCli.ts"

export interface NativeModelGrant {
	readonly harness: "codex" | "claude-code"
	readonly model: string
	readonly turn: number
}

export const nativeModelHost = (host: string): boolean =>
	host === NATIVE_OPENAI || host === NATIVE_ANTHROPIC

export const forwardNativeModelRequest = async (
	request: Request,
	grant: NativeModelGrant | undefined,
	key: string | null,
	baseUrl: string,
): Promise<Response> => {
	const url = new URL(request.url)
	const codex = grant?.harness === "codex"
	const matches = codex
		? url.hostname === NATIVE_OPENAI && url.pathname === "/v1/responses"
		: url.hostname === NATIVE_ANTHROPIC && url.pathname === "/v1/messages"
	if (grant === undefined || key === null || request.method !== "POST" || !matches) {
		return new Response("Model endpoint unavailable.", { status: 403 })
	}

	// Preserve the requested body while enforcing the agent version's model at egress.
	let body: unknown
	let text: string
	try {
		text = await request.text()
		body = JSON.parse(text)
	} catch {
		return new Response("Invalid model request.", { status: 400 })
	}
	if (
		typeof body !== "object" ||
		body === null ||
		!("model" in body) ||
		body.model !== grant.model
	) {
		return new Response("The request does not use this session's model.", { status: 403 })
	}
	const headers = new Headers()
	headers.set("content-type", "application/json")
	if (codex) {
		headers.set("authorization", `Bearer ${key}`)
	} else {
		headers.set("x-api-key", key)
		for (const header of ["anthropic-version", "anthropic-beta"]) {
			const value = request.headers.get(header)
			if (value !== null) {
				headers.set(header, value)
			}
		}
	}
	const upstream = await fetch(new URL(`${url.pathname}${url.search}`, baseUrl), {
		method: "POST",
		headers,
		body: text,
		redirect: "manual",
		signal: request.signal,
	})
	if (upstream.status >= 300 && upstream.status < 400) {
		await upstream.body?.cancel()
		return new Response("The model endpoint redirected.", { status: 502 })
	}
	return upstream
}
