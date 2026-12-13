import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Checkfu, { toFile } from "@checkfu/sdk"
import { CheckfuClient } from "@checkfu/sdk/effect"
import * as Effect from "effect/Effect"

const [baseUrl, apiKey] = process.argv.slice(2)
const client = new Checkfu({ baseURL: baseUrl, apiKey, maxRetries: 0 })
/**
 * @template A, E
 * @param {(sdk: typeof CheckfuClient.Service) => Effect.Effect<A, E>} use
 */
const effect = (use) =>
	Effect.runPromise(
		Effect.flatMap(CheckfuClient, use).pipe(
			Effect.provide(CheckfuClient.layerFetch({ baseURL: baseUrl, apiKey, maxRetries: 0 })),
		),
	)

const directory = await mkdtemp(join(tmpdir(), "checkfu-file-transfer-"))
try {
	const bytes = Uint8Array.of(0, 127, 255, 128, 10, 0)
	const sha256 = createHash("sha256").update(bytes).digest("hex")
	const etag = `"${sha256}"`
	const upload = {
		filename: "file-download-qualification.bin",
		content_type: "application/octet-stream",
	}
	const path = join(directory, upload.filename)
	await writeFile(path, bytes)
	const options = { idempotencyKey: "installed-file-download-fixture" }
	const file = await client.files.upload(
		{ body: createReadStream(path), content_type: upload.content_type },
		options,
	)
	const normalized = await toFile(createReadStream(path), undefined, { type: upload.content_type })
	const retried = await effect((sdk) => sdk.files.upload({ body: normalized }, options))
	assert.equal(retried.id, file.id)
	const metadata = await client.files.retrieve(file.id)
	assert.equal(metadata.size, bytes.length)
	assert.equal(metadata.sha256, sha256)
	assert.equal(metadata.filename, upload.filename)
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
	const unavailable = { headers: { range: "bytes=99-101" } }
	const unsatisfiableRange = (error) => {
		assert.equal(error.status, 416)
		assert.equal(error.headers?.get("content-range"), `bytes */${bytes.length}`)
		return true
	}
	for (const method of ["content", "download"]) {
		for (const { headers, status, data, contentRange } of cases) {
			const promised = await client.files[method](file.id, { headers }).withResponse()
			assert.equal(promised.response.status, status)
			assert.equal(promised.response.headers.get("etag"), etag)
			assert.equal(promised.response.headers.get("content-range"), contentRange)
			assert.equal(promised.response.headers.get("accept-ranges"), "bytes")
			if (status !== 304) {
				assert.equal(promised.response.headers.get("content-type"), upload.content_type)
			}
			assert.equal(promised.data, promised.response)
			assert.equal(promised.response.body === null, status === 304)
			assert.deepEqual(new Uint8Array(await promised.response.arrayBuffer()), data)
			assert.deepEqual(await client.files.bytes(file.id, { headers }), data)

			const evaluated = await effect((sdk) =>
				sdk.files[method](file.id, { headers, withResponse: true }),
			)
			assert.equal(evaluated.status, status)
			assert.equal(evaluated.headers.etag, etag)
			assert.equal(evaluated.headers["content-range"] ?? null, contentRange)
			assert.equal(evaluated.headers["accept-ranges"], "bytes")
			if (status !== 304) {
				assert.equal(evaluated.headers["content-type"], upload.content_type)
			}
			assert.deepEqual(evaluated.data, data)
		}
		await assert.rejects(client.files[method](file.id, unavailable), unsatisfiableRange)
		await assert.rejects(
			effect((sdk) => sdk.files[method](file.id, unavailable)),
			unsatisfiableRange,
		)
	}
} finally {
	await Promise.all([client.close(), rm(directory, { recursive: true, force: true })])
}
