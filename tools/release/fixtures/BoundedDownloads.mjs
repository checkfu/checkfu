import assert from "node:assert/strict"
import Checkfu from "@checkfu/sdk"
import { CheckfuClient } from "@checkfu/sdk/effect"
import * as Effect from "effect/Effect"

const baseUrl = "https://downloads.example.test"
const apiKey = "fixture-key"
const cap = 23
const artifactId = "art_capture"
const fileId = "file_capture"
const version = 2
const file = "content.txt"
const options = { maxBytes: cap }
const bytes = Uint8Array.from({ length: cap }, (_, index) => index)
const downloads = [
	{
		path: `/v1/artifacts/${artifactId}/versions/${version}/content?file=${file}`,
		label: "Artifact file content",
		target: "artifact",
	},
	{
		path: `/v1/files/${fileId}/content`,
		label: "File content",
		target: "file",
	},
]

for (const { path, label, target } of downloads) {
	for (const facade of ["promise", "effect"]) {
		let requests = 0
		let pulls = 0
		let cancellations = 0
		const streamed = new ReadableStream(
			{
				pull(controller) {
					pulls += 1
					if (pulls === 3) {
						controller.close()
					} else {
						controller.enqueue(new Uint8Array(12))
					}
				},
				cancel() {
					cancellations += 1
				},
			},
			{ highWaterMark: 0 },
		)
		const fetch = async (input, init) => {
			const request = new Request(input, init)
			assert.equal(request.url, baseUrl + path)
			assert.equal(request.headers.get("authorization"), `Bearer ${apiKey}`)
			assert.equal(request.method, "GET")
			requests += 1
			return new Response(requests === 1 ? bytes : streamed)
		}
		const config = { baseURL: baseUrl, apiKey, fetch, maxRetries: 0 }
		const client = new Checkfu(config)
		try {
			const download = () =>
				facade === "promise"
					? target === "artifact"
						? client.artifacts.versions.bytes(artifactId, version, { file }, options)
						: client.files.bytes(fileId, options)
					: Effect.runPromise(
							Effect.flatMap(CheckfuClient, (sdk) =>
								target === "artifact"
									? sdk.artifacts.versions.content(artifactId, version, { file }, options)
									: sdk.files.content(fileId, options),
							).pipe(Effect.provide(CheckfuClient.layerFetch(config))),
						)
			assert.deepEqual(await download(), bytes)
			await assert.rejects(download(), (error) => {
				assert.equal(error._tag, "APIConnectionError")
				assert.equal(error.retryable, false)
				assert.equal(error.message, `${label} exceeds ${cap} bytes.`)
				return true
			})
			assert.equal(requests, 2)
			assert.equal(pulls, 2)
			assert.equal(cancellations, 1)
			assert.equal(streamed.locked, false)
		} finally {
			await client.close()
		}
	}
}
