import { expect, it } from "vitest"
import { outboxCrashFixture, parseResponseJson, startAlchemyDev } from "./WorkerdStack.ts"

const UNUSED_UPSTREAM = "http://127.0.0.1:1"
const start = (stage?: string) =>
	startAlchemyDev(UNUSED_UPSTREAM, UNUSED_UPSTREAM, stage, { fixture: outboxCrashFixture })

const READY = { status: "ready", stored: true, announced: 0 }
const DELETED = { status: "deleted", stored: false, announced: 1 }

it(
	"deletes a File and its bytes when its lifetime ends, also when the Worker was killed before that",
	{ timeout: 240_000 },
	async () => {
		let worker = await start()
		try {
			const call = async (method: "GET" | "POST", query: string) => {
				const path = `/lifetime?${query}`
				const response = await fetch(`${worker.baseUrl}${path}`, { method })
				const raw = await response.text()
				expect(response.status, raw).toBe(200)
				return parseResponseJson<unknown>(method, path, response.status, raw)
			}
			const read = (id: string) => call("GET", `id=${id}`)

			expect(await call("POST", "id=file_kept&seconds=0")).toEqual(READY)
			expect(await call("POST", "id=file_short&seconds=5")).toEqual(READY)
			await expect.poll(() => read("file_short"), { timeout: 30_000 }).toEqual(DELETED)

			expect(await call("POST", "id=file_killed&seconds=15")).toEqual(READY)
			const { stage } = worker
			await worker.crash()
			worker = await start(stage)
			await expect.poll(() => read("file_killed"), { timeout: 45_000 }).toEqual(DELETED)

			expect(await read("file_short")).toEqual(DELETED)
			expect(await read("file_kept")).toEqual(READY)
		} finally {
			await worker.stop()
		}
	},
)
