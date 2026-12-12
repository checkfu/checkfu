import { expect, it } from "vitest"
import { startAlchemyDev } from "./WorkerdStack.ts"

type Footprint = {
	readonly entries: number
	readonly paths: ReadonlyArray<string>
	readonly contentBytes: number
}

it(
	"keeps SQLite Memory index bounded across deletes and durable across Worker restarts",
	{ timeout: 480_000 },
	async ({ signal }) => {
		const logs: Array<string> = []
		const unused = "http://127.0.0.1:1"
		const start = (stage?: string) =>
			startAlchemyDev(unused, unused, stage, {
				signal,
				logs,
				fixture: {
					config: "apps/api/test/workerd/MemoryIndexSizeFixture.stack.ts",
					stack: "MemoryIndexSizeFixture",
					worker: "MemoryIndexSizeWorker",
				},
			})
		let worker = await start()
		const post = async (path: string) => {
			const response = await fetch(worker.baseUrl + path, { method: "POST", signal })
			const raw = await response.text()
			expect(response.status, raw).toBe(200)
			return JSON.parse(raw) as unknown
		}
		try {
			const { distinct, repeated } = (await post("/populate")) as {
				readonly distinct: readonly [Footprint, Footprint]
				readonly repeated: readonly [Footprint, Footprint]
			}
			expect(distinct).toEqual([
				{ entries: 0, paths: [], contentBytes: 0 },
				{ entries: 0, paths: [], contentBytes: 0 },
			])
			expect(repeated).toEqual([
				{ entries: 0, paths: [], contentBytes: 0 },
				{ entries: 0, paths: [], contentBytes: 0 },
			])
			const stage = worker.stage
			await worker.crash()
			worker = await start(stage)
			expect(await post("/inspect")).toEqual({ entries: 0, paths: [], contentBytes: 0 })
			expect(await post("/recreate")).toMatchObject({
				entries: ["/note-1.md"],
				footprint: { entries: 1, paths: ["/note-1.md"] },
			})
		} finally {
			await worker.stop()
		}
	},
)
