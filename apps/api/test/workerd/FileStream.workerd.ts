import { expect, it } from "vitest"
import { outboxCrashFixture, parseResponseJson, sha256, startAlchemyDev } from "./WorkerdStack.ts"

const UNUSED_UPSTREAM = "http://127.0.0.1:1"

// A call to a Durable Object carries at most 32 MiB of values, so more than that arrives only as a stream.
const SIZE = 40 * 1024 * 1024

it(
	"streams a large File into R2, and leaves nothing there when the bytes are not the declared ones",
	{ timeout: 240_000 },
	async () => {
		const worker = await startAlchemyDev(UNUSED_UPSTREAM, UNUSED_UPSTREAM, undefined, {
			fixture: outboxCrashFixture,
		})
		try {
			const bytes = Uint8Array.from({ length: SIZE + 1 }, (_, index) => (index * 31 + 7) % 251)
			const send = async (id: string, length: number, query = "") => {
				const path = `/stream?id=${id}&declared=${SIZE}${query}`
				const response = await fetch(`${worker.baseUrl}${path}`, {
					method: "POST",
					body: new Blob([bytes.subarray(0, length)]),
				})
				const raw = await response.text()
				expect(response.status, raw).toBe(200)
				return parseResponseJson<unknown>("POST", path, response.status, raw)
			}
			const stored = {
				outcome: { _tag: "Stored", size: SIZE, sha256: sha256(bytes.subarray(0, SIZE)) },
				stored: [SIZE],
			}
			const refused = (received: number) => ({
				outcome: { _tag: "SizeMismatch", declared: SIZE, received },
				stored: [],
			})

			expect(await send("file_whole", SIZE)).toEqual(stored)
			expect(await send("file_long", SIZE + 1)).toEqual(refused(SIZE + 1))
			expect(await send("file_short", SIZE - 1)).toEqual(refused(SIZE - 1))
			expect(await send("file_cut", SIZE / 2, "&cut")).toEqual({
				outcome: { _tag: "Failed" },
				stored: [],
			})

			expect(await send("file_cut", SIZE)).toEqual(stored)
		} finally {
			await worker.stop()
		}
	},
)
