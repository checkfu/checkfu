const providerUrl = "https://api.openai.com/v1/chat/completions"
const failure = () => Response.json({ version: 1, type: "error" })
const encoder = new TextEncoder()
const replyLimit = 16_384

const boundReply = (text) => {
	const prefix = text.slice(0, replyLimit)
	const malformed = /\p{Surrogate}/u.exec(prefix)
	return malformed === null ? prefix : prefix.slice(0, malformed.index)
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
				await response.body?.cancel()
				return failure()
			}
			const answer = await response.json()
			const message = answer.choices?.[0]?.message
			const tool = message?.tool_calls?.[0]
			if (tool !== undefined && message.tool_calls.length === 1) {
				return Response.json({
					version: 1,
					type: "tool_call",
					id: tool.id,
					name: tool.function.name,
					arguments: JSON.parse(tool.function.arguments),
				})
			}
			if (typeof message?.content !== "string") {
				return failure()
			}
			return Response.json({
				version: 1,
				type: "reply",
				text: boundReply(message.content),
			})
		} catch {
			return failure()
		}
	},
}
