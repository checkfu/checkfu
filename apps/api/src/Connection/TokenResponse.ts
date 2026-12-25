import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export interface Bearer {
	readonly token: string
	readonly expiresAt: number
}

interface TokenAnswer {
	readonly access_token: string
	readonly token_type: string
	readonly expires_in?: number
	readonly refresh_token?: string
	readonly scope?: string
}

const decodeAnswer = Schema.decodeUnknownOption(
	Schema.Struct({
		access_token: Schema.String.check(Schema.isMinLength(1)),
		token_type: Schema.optionalKey(Schema.NullOr(Schema.String)),
		expires_in: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.Finite, Schema.String]))),
		refresh_token: Schema.optionalKey(Schema.NullOr(Schema.String)),
		scope: Schema.optionalKey(
			Schema.NullOr(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
		),
		error: Schema.optionalKey(Schema.Unknown),
	}),
)

/**
 * A token endpoint's answer as every token request reads it. Services differ in all but the access
 * token: a null or empty field is an absent one, a missing type is Bearer, a lifetime may be a
 * numeric string, and the scopes may be a list. Null when the body holds no token or names an error.
 */
export const tokenAnswer = (body: unknown): TokenAnswer | null => {
	const read = Option.getOrNull(decodeAnswer(body))
	if (read === null || typeof read.error === "string") {
		return null
	}
	const stated = read.expires_in ?? undefined
	const lifetime =
		typeof stated === "string" ? (stated.trim() === "" ? Number.NaN : Number(stated)) : stated
	if (lifetime !== undefined && !Number.isFinite(lifetime)) {
		return null
	}
	const refresh = read.refresh_token === "" ? undefined : (read.refresh_token ?? undefined)
	const scope = typeof read.scope === "string" ? read.scope : read.scope?.join(" ")
	return {
		access_token: read.access_token,
		token_type: read.token_type ?? "Bearer",
		...(lifetime === undefined ? {} : { expires_in: lifetime }),
		...(refresh === undefined ? {} : { refresh_token: refresh }),
		...(scope === undefined || scope.trim() === "" ? {} : { scope }),
	}
}

const readJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const headerSafe = Schema.is(Schema.String.check(Schema.isPattern(/^[!-~]{1,8192}$/u)))
// A minted token whose answer states no lifetime is earned again after this long.
const UNSTATED_LIFETIME_SECONDS = 300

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
	const body = tokenAnswer(Option.getOrNull(readJson(await boundedText(response, 64 * 1024))))
	if (
		body === null ||
		body.token_type.toLowerCase() !== "bearer" ||
		!headerSafe(body.access_token) ||
		(body.expires_in !== undefined && !(body.expires_in > 0))
	) {
		return null
	}
	const lifetime = body.expires_in === undefined ? undefined : Math.min(body.expires_in, 86_400)
	const held =
		lifetime === undefined ? UNSTATED_LIFETIME_SECONDS : Math.max(lifetime - 300, lifetime / 2)
	return { token: body.access_token, expiresAt: nowMs + held * 1000 }
}
