import { createHash } from "node:crypto"
import { Checkfu } from "@checkfu/sdk"
import { FILE_PART_BYTES, MAX_MULTIPART_FILE_BYTES } from "@checkfu/sdk/Limits"
import { expect, it } from "vitest"
import { AUTH_HEADERS, TEST_API_KEY, apiAt, startAlchemyDev } from "./WorkerdStack.ts"

const sha256Hex = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

it(
	"joins a file uploaded in parts through R2 multipart, resuming after a part is sent again",
	{ timeout: 240_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const logs: Array<string> = []
		const unusedProvider = "http://127.0.0.1:1"
		const worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, {
			signal,
			logs,
		})
		const { apiFetch, apiJson } = apiAt(() => worker.baseUrl)
		try {
			const data = Uint8Array.from(
				{ length: FILE_PART_BYTES + 4096 },
				(_, index) => (index * 31 + 7) % 251,
			)
			const started = await apiJson<{ readonly id: string; readonly parts: number }>(
				"/v1/files/uploads",
				{ method: "POST", body: { filename: "large.bin", size: data.byteLength } },
			)
			expect(started.status, JSON.stringify(started.body)).toBe(201)
			expect(started.body.parts).toBe(2)
			const id = started.body.id
			const sendPart = (part: number, bytes: Uint8Array) =>
				fetch(`${worker.baseUrl}/v1/files/${id}/parts/${part}`, {
					method: "PUT",
					headers: {
						...AUTH_HEADERS,
						"content-type": "application/octet-stream",
						"content-length": String(bytes.byteLength),
					},
					body: new Blob([new Uint8Array(bytes)]),
				})
			const last = data.subarray(FILE_PART_BYTES)
			expect((await sendPart(2, last)).status).toBe(200)
			expect((await sendPart(2, last)).status).toBe(200)
			const missing = await apiFetch(`/v1/files/${id}/complete`, {
				method: "POST",
				body: { sha256: sha256Hex(data) },
			})
			expect(missing.status).toBe(409)
			const first = await sendPart(1, data.subarray(0, FILE_PART_BYTES))
			expect(first.status).toBe(200)
			expect(((await first.json()) as { uploaded_parts: Array<number> }).uploaded_parts).toEqual([
				1, 2,
			])
			const done = await apiJson<{ readonly size: number; readonly sha256: string }>(
				`/v1/files/${id}/complete`,
				{ method: "POST", body: { sha256: sha256Hex(data) } },
			)
			expect(done.status, JSON.stringify(done.body)).toBe(201)
			expect(done.body).toMatchObject({ size: data.byteLength, sha256: sha256Hex(data) })
			const content = await apiFetch(`/v1/files/${id}/content`)
			expect(content.headers.get("content-length")).toBe(String(data.byteLength))
			expect(new Uint8Array(await content.arrayBuffer())).toEqual(data)
			expect((await apiFetch(`/v1/files/${id}/upload`)).status).toBe(404)

			const client = new Checkfu({ baseURL: worker.baseUrl, apiKey: TEST_API_KEY })
			try {
				const large = Uint8Array.from(
					{ length: MAX_MULTIPART_FILE_BYTES + 3 },
					(_, index) => (index * 7) % 253,
				)
				const uploaded = await client.files.upload({ body: large, filename: "from-sdk.bin" })
				expect(uploaded).toMatchObject({ size: large.byteLength, sha256: sha256Hex(large) })
				expect(await client.files.bytes(uploaded.id)).toEqual(large)
			} finally {
				await client.close()
			}
		} catch (error) {
			throw new Error(`${String(error)}\n${logs.slice(-40).join("\n")}`, { cause: error })
		} finally {
			await worker.stop()
		}
	},
)
