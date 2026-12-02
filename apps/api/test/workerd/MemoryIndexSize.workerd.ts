import { readdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { stageAlchemyDirectory, startAlchemyDev } from "./WorkerdStack.ts"

type Footprint = {
	readonly entries: number
	readonly layoutVersion: number
	readonly stateBytes: number
	readonly snapshotBytes: number
	readonly checkpoints: number
	readonly emitted: number
}

// Read Workerd's serialized record from the stage after its only writer stops.
const storedSnapshotSizes = (stage: string): ReadonlyArray<number> => {
	const local = join(stageAlchemyDirectory(stage), "local")
	const namespace = readdirSync(local).find((entry) => entry.endsWith("-Memories.Domain"))
	if (namespace === undefined) {
		throw new Error("The domain storage directory is missing.")
	}
	const directory = join(local, namespace)
	const sizes: Array<number> = []
	const files = readdirSync(directory).filter((file) => /^[0-9a-f]{64}\.sqlite$/u.test(file))
	for (const file of files) {
		const storage = new DatabaseSync(join(directory, file), { readOnly: true })
		try {
			const row = storage
				.prepare(
					"SELECT length(value) AS bytes FROM _cf_KV WHERE CAST(key AS TEXT) = ? AND instr(value, CAST(? AS BLOB)) > 0",
				)
				.get("snapshot", "layout_version")
			const bytes = row?.["bytes"]
			if (typeof bytes === "number") {
				sizes.push(bytes)
			}
		} finally {
			storage.close()
		}
	}
	return sizes.toSorted((left, right) => left - right)
}

it(
	"persists distinct Memory checkpoints and discards replay after an owner restart",
	{ timeout: 480_000 },
	async ({ task, signal }) => {
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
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
			expect(
				distinct.map(({ entries, layoutVersion, checkpoints, emitted }) => [
					entries,
					layoutVersion,
					checkpoints,
					emitted,
				]),
			).toEqual([
				[0, 2, 1, 1],
				[0, 8, 4, 4],
			])
			expect(repeated.map(({ checkpoints, emitted }) => [checkpoints, emitted])).toEqual([
				[1, 1],
				[1, 1],
			])
			expect(distinct[1].stateBytes).toBe(repeated[1].stateBytes)
			expect(distinct[1].snapshotBytes).toBeGreaterThan(repeated[1].snapshotBytes * 2)
			const stage = worker.stage
			await worker.crash()
			const sizes = storedSnapshotSizes(stage)

			expect(sizes).toHaveLength(2)
			expect(sizes[1]).toBeGreaterThan((sizes[0] ?? 0) * 2)
			worker = await start(stage)
			expect(await post("/inspect")).toEqual(distinct[1])
			expect(await post("/replay")).toEqual(distinct[1])
			expect(await post("/recreate")).toMatchObject({
				entries: ["/note-1.md"],
				footprint: { entries: 1, layoutVersion: 9, checkpoints: 4, emitted: 4 },
			})
		} finally {
			await worker.stop()
		}
	},
)
