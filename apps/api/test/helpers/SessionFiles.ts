import { createHash } from "node:crypto"
import { expect } from "vitest"
import * as Effect from "effect/Effect"
import * as Digest from "effect/crypto/Digest"
import { sessionFileId } from "../../src/Files/OutputsSaverLive.ts"
import { sessionArtifactId } from "../../src/SessionArtifactSaves.ts"

export const captureIds = (
	sessionId: string,
	name: string,
	directory: string,
	path: string,
	content: string,
) =>
	Effect.gen(function* () {
		const digest = yield* Digest.Digest
		const sha256 = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(content))
		return {
			file: yield* sessionFileId(
				digest,
				sessionId,
				{ type: "artifact-tool", directory, path },
				sha256,
			),
			artifact: yield* sessionArtifactId(digest, sessionId, name),
		}
	}).pipe(Effect.provide(Digest.layerWebCrypto))

export const saved = (
	sessionId: string,
	turn: number,
	path: string,
	content: string,
	type: string,
) => {
	const size = Buffer.byteLength(content)
	return {
		id: expect.stringMatching(/^file_[0-9a-f]{32}$/) as unknown,
		type: "file",
		filename: path.slice(path.lastIndexOf("/") + 1),
		content_type: type,
		mime_type: type,
		size,
		size_bytes: size,
		sha256: createHash("sha256").update(content, "utf8").digest("hex"),
		origin: { type: "session", session_id: sessionId, turn, path },
		created_at: expect.any(String) as unknown,
		expires_at: null,
	}
}
