import * as Hex from "effect/encoding/Hex"

const utf8 = new TextEncoder()

/** The lowercase hex SHA-256 digest of bytes, or of a string's UTF-8 bytes. */
export const sha256Hex = async (data: string | Uint8Array<ArrayBuffer>): Promise<string> =>
	Hex.encode(
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", typeof data === "string" ? utf8.encode(data) : data),
		),
	)
