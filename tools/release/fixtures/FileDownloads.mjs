import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import Checkfu, { CheckfuClient } from "@checkfu/sdk"
import * as Effect from "effect/Effect"

const [baseUrl, apiKey] = process.argv.slice(2)
const client = new Checkfu({ baseUrl, apiKey, maxRetries: 0 })
/**
 * @template A, E
 * @param {(sdk: typeof CheckfuClient.Service) => Effect.Effect<A, E>} use
 */
const effect = (use) =>
	Effect.runPromise(
		Effect.flatMap(CheckfuClient, use).pipe(
			Effect.provide(CheckfuClient.layerFetch({ baseUrl, apiKey, maxRetries: 0 })),
		),
	)

try {
	const bytes = Uint8Array.of(0, 127, 255, 128, 10, 0)
	const sha256 = createHash("sha256").update(bytes).digest("hex")
	const etag = `"${sha256}"`
	const upload = {
		filename: "file-download-qualification.bin",
		content_type: "application/octet-stream",
	}
	const options = { idempotencyKey: "installed-file-download-fixture" }
	const file = await client.files.upload({ ...upload, body: bytes }, options)
	const retried = await effect((sdk) =>
		sdk.files.upload({ ...upload, body: new Blob([bytes]) }, options),
	)
	assert.equal(retried.id, file.id)
	const metadata = await client.files.retrieve(file.id)
	assert.equal(metadata.size, bytes.length)
	assert.equal(metadata.sha256, sha256)
	assert.equal(metadata.content_type, upload.content_type)
	for (const resource of [file, retried, metadata]) {
		assert.equal(resource.size_bytes, bytes.length)
		assert.equal(resource.mime_type, upload.content_type)
	}

	const range = "bytes=1-3"
	const cases = [
		{
			headers: { range, "if-range": etag },
			status: 206,
			data: bytes.slice(1, 4),
			contentRange: `bytes 1-3/${bytes.length}`,
		},
		{ headers: { range, "if-range": '"older"' }, status: 200, data: bytes, contentRange: null },
		{
			headers: { "if-none-match": etag },
			status: 304,
			data: new Uint8Array(0),
			contentRange: null,
		},
	]
	for (const { headers, status, data, contentRange } of cases) {
		const promised = await client.files.download(file.id, { headers }).withResponse()
		assert.equal(promised.response.status, status)
		assert.equal(promised.response.headers.get("etag"), etag)
		assert.equal(promised.response.headers.get("content-range"), contentRange)
		assert.deepEqual(promised.data, data)
		assert.equal(promised.response.body === null, status === 304)
		assert.deepEqual(new Uint8Array(await promised.response.arrayBuffer()), data)

		const evaluated = await effect((sdk) =>
			sdk.files.download(file.id, { headers, withResponse: true }),
		)
		assert.equal(evaluated.status, status)
		assert.equal(evaluated.headers.etag, etag)
		assert.equal(evaluated.headers["content-range"] ?? null, contentRange)
		assert.deepEqual(evaluated.data, data)
	}

	const unavailable = { headers: { range: "bytes=99-101" } }
	await assert.rejects(client.files.download(file.id, unavailable), { status: 416 })
	await assert.rejects(
		effect((sdk) => sdk.files.download(file.id, unavailable)),
		{ status: 416 },
	)
} finally {
	await client.close()
}
