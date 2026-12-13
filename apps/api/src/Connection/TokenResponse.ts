import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export interface Bearer {
	readonly token: string
	readonly expiresAt: number
}

const decodeTokenResponse = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			access_token: Schema.String.check(Schema.isPattern(/^[!-~]{1,8192}$/u)),
			token_type: Schema.String,
			expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
		}),
	),
)

const boundedText = async (response: Response, limit: number): Promise<string | null> => {
	const reader = response.body?.getReader()
	if (reader === undefined) {
		return null
	}
	const chunks: Array<Uint8Array> = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) {
			break
		}
		size += value.byteLength
		if (size > limit) {
			await reader.cancel().catch(() => undefined)
			return null
		}
		chunks.push(value)
	}
	const bytes = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return new TextDecoder().decode(bytes)
}

export const readBearer = async (response: Response, nowMs: number): Promise<Bearer | null> => {
	const body = Option.getOrNull(decodeTokenResponse(await boundedText(response, 64 * 1024)))
	if (body === null || body.token_type.toLowerCase() !== "bearer") {
		return null
	}
	const lifetime = Math.min(body.expires_in, 86_400)
	return {
		token: body.access_token,
		expiresAt: nowMs + Math.max(lifetime - 300, lifetime / 2) * 1000,
	}
}
