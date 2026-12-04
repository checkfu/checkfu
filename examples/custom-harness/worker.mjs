const providerUrl = "https://api.openai.com/v1/chat/completions"
const failure = () => Response.json({ version: 1, type: "error" })
const encoder = new TextEncoder()
const replyLimit = 16_384
const toolArgumentLimit = 16_384
const tokenLimit = 100_000_000
const toolIdentifier = /^[A-Za-z0-9_-]{1,128}$/u

const boundReply = (text) => {
	const prefix = text.slice(0, replyLimit)
	const malformed = /\p{Surrogate}/u.exec(prefix)
	return malformed === null ? prefix : prefix.slice(0, malformed.index)
}

const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0 && value <= tokenLimit

const terminalUsage = (usage) => {
	const prompt = usage?.prompt_tokens
	const output = usage?.completion_tokens
	const details = usage?.prompt_tokens_details
	if (
		!Number.isSafeInteger(prompt) ||
		!isTokenCount(output) ||
		(details !== undefined &&
			details !== null &&
			(typeof details !== "object" || Array.isArray(details)))
	) {
		return undefined
	}
	const cached = details?.cached_tokens ?? 0
	if (!isTokenCount(cached)) {
		return undefined
	}
	const input = prompt - cached
	if (!isTokenCount(input)) {
		return undefined
	}
	return { input_tokens: input, output_tokens: output, cache_read_input_tokens: cached }
}

const authorized = (request, token) => {
	if (!token) {
		return false
	}
	const actual = encoder.encode(request.headers.get("authorization") ?? "")
	const expected = encoder.encode(`Bearer ${token}`)
	return actual.length === expected.length && crypto.subtle.timingSafeEqual(actual, expected)
}

export default {
	async fetch(request, env) {
		if (request.method !== "POST") {
			return new Response(null, { status: 405 })
		}
		if (!authorized(request, env.CHECKFU_CUSTOM_HARNESS_TOKEN)) {
			return new Response(null, { status: 401 })
		}
		try {
			const step = await request.json()
			if (step.version !== 1) {
				return new Response(null, { status: 400 })
			}
			const system = [step.system, step.system_context].filter(Boolean).join("\n\n")
			const messages = [
				...(system === "" ? [] : [{ role: "system", content: system }]),
				...step.history.flatMap(({ user, assistant }) => [
					{ role: "user", content: user },
					{ role: "assistant", content: assistant },
				]),
				{ role: "user", content: step.input },
			]
			for (const result of step.tool_results) {
				messages.push(
					{
						role: "assistant",
						tool_calls: [
							{
								id: result.id,
								type: "function",
								function: { name: result.name, arguments: JSON.stringify(result.arguments) },
							},
						],
					},
					{
						role: "tool",
						tool_call_id: result.id,
						content: JSON.stringify({
							text: result.text,
							is_error: result.is_error,
							truncated: result.truncated === true,
						}),
					},
				)
			}
			const tools = step.tools.map(({ name, description, parameters }) => ({
				type: "function",
				function: { name, description, parameters },
			}))
			const response = await fetch(providerUrl, {
				method: "POST",
				headers: {
					authorization: `Bearer ${env.OPENAI_API_KEY}`,
					"content-type": "application/json",
				},
				redirect: "manual",
				signal: request.signal,
				body: JSON.stringify({
					model: step.model,
					messages,
					...(tools.length === 0 ? {} : { tools, parallel_tool_calls: false }),
				}),
			})
			if (!response.ok) {
				void response.body?.cancel().catch(() => undefined)
				return failure()
			}
			const answer = await response.json()
			const choice = answer?.choices?.[0]
			const message = choice?.message
			const calls = message?.tool_calls
			if (choice?.finish_reason === "tool_calls") {
				if (!Array.isArray(calls) || calls.length !== 1) {
					return failure()
				}
				const tool = calls[0]
				if (
					tool?.type !== "function" ||
					typeof tool.id !== "string" ||
					!toolIdentifier.test(tool.id) ||
					typeof tool.function?.name !== "string" ||
					!toolIdentifier.test(tool.function.name) ||
					!step.tools.some(({ name }) => name === tool.function.name) ||
					typeof tool.function?.arguments !== "string"
				) {
					return failure()
				}
				const args = JSON.parse(tool.function.arguments)
				if (args === null || typeof args !== "object" || Array.isArray(args)) {
					return failure()
				}
				const argumentText = JSON.stringify(args, (_key, value) => {
					if (typeof value === "number" && !Number.isFinite(value)) {
						throw new Error("Tool arguments must contain finite numbers.")
					}
					return value
				})
				if (argumentText.length > toolArgumentLimit) {
					return failure()
				}
				return Response.json({
					version: 1,
					type: "tool_call",
					id: tool.id,
					name: tool.function.name,
					arguments: args,
				})
			}
			if (calls !== undefined && (!Array.isArray(calls) || calls.length > 0)) {
				return failure()
			}
			const reason = choice?.finish_reason
			const explicitRefusal =
				(reason === "stop" || reason === "length" || reason === "refusal") &&
				typeof message?.refusal === "string" &&
				message.refusal !== ""
					? message.refusal
					: undefined
			const refused =
				reason === "content_filter" || reason === "refusal" || explicitRefusal !== undefined
			const content = refused
				? (explicitRefusal ?? "The model refused to complete the request.")
				: message?.content
			if ((!refused && reason !== "stop" && reason !== "length") || typeof content !== "string") {
				return failure()
			}
			const bounded = boundReply(content)
			return Response.json({
				version: 1,
				type: "reply",
				text: bounded,
				usage: terminalUsage(answer?.usage),
				...(refused ? { stop_reason: "refusal" } : {}),
				...((reason === "length" && !refused) || bounded !== content ? { truncated: true } : {}),
			})
		} catch {
			return failure()
		}
	},
}
